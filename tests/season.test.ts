/**
 * Racing Forge — testes determinísticos de Campeonato / Progressão 1985 (F5).
 * Alvo: `src/sim/season/*` (spec `docs/f5-championship-spec.md`, §9/§10).
 *
 * Regra de ouro testada aqui: ZERO RNG/relógio de parede; pontos só de
 * `pointsEarned` (fonte F4) conferidos contra 9-6-4-3-2-1; standings ==
 * recompute(histórico); gates de progressão ATÔMICOS (rejeição = estado
 * byte-idêntico). Nenhuma corrida completa é executada: os `RaceResult` são
 * fixtures sintéticas coerentes com os tipos/contratos da F4 (só os campos que
 * o apply consome), montadas deterministicamente.
 *
 * Asserções por CÓDIGO de issue, por VALOR e por ORDEM — nunca por texto PT-BR.
 *
 * COMO RODAR (Node v24 + tsx para imports extensionless):
 *   npx -y tsx --test tests/season.test.ts
 *   npx -y tsx --test tests/engine.test.ts tests/dyno.test.ts tests/economy.test.ts tests/season.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHAMPIONSHIP_CALENDAR_SEED_1985_MVP,
  CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP,
  CHAMP_PLAYER_TEAM_ID,
  CHAMP_POINTS_TOP6,
  advanceRoundWeek,
  applyRaceResult,
  buildChampionshipBookingInput,
  createEmptySeasonState,
  createSeasonState,
  freezeFinalStandings,
  getAppliedRoundSummaries,
  getDriverStandings,
  getNextRoundContext,
  getTeamStandings,
  markChampionshipBooked,
  markRoundBooked,
  recomputeStandings,
  validateSeasonState,
  type ChampionshipIssueCode,
  type CreateSeasonStateInput,
  type SeasonState,
} from '../src/sim/season/index';
import {
  CHAMPIONSHIP_PRIZE_USD_BY_POSITION,
  bookChampionshipEconomy,
  bookRaceEconomy,
  closeWeek,
  createEconomyState,
  type EconomyState,
} from '../src/sim/economy/index';
import { createInitialState, type GameState } from '../src/core/state';
import {
  LEGACY_V2_SAVE_KEY,
  SAVE_KEY,
  loadGame,
  migrateLegacyV2Save,
  saveGame,
} from '../src/core/save';
import type { RaceResult } from '../src/sim/race/contracts';
import type { ChampionshipEconomyBookingInput } from '../src/sim/economy/contracts';

// ---------------------------------------------------------------------------
// Helpers gerais
// ---------------------------------------------------------------------------

/** Snapshot serializável (JSON) de um estado — comparação byte a byte. */
function serialize(value: unknown): string {
  return JSON.stringify(value);
}

/** Resultado de operação da F5/economia (molde `SeasonResult`/`EconomyResult`). */
interface ResultLike {
  ok: boolean;
  state: unknown;
  issue?: { code: string; messageParams: Record<string, unknown> };
}

/** Desembrulha sucesso ou falha o teste com o código da issue. */
function unwrap<T extends ResultLike>(result: T, context: string): T & { state: unknown } {
  if (!result.ok) {
    throw new Error(`${context}: rejeitado (${result.issue?.code ?? 'sem issue'})`);
  }
  return result;
}

/** Gate atômico: rejeita com `code` e NÃO toca o estado (nem o recebido). */
function assertRejectedAtomic(
  before: unknown,
  result: ResultLike,
  code: ChampionshipIssueCode,
  context: string,
): void {
  const beforeJson = serialize(before);
  assert.equal(result.ok, false, `${context}: esperava rejeição ${code}, mas passou`);
  assert.ok(result.issue !== undefined, `${context}: rejeição sem issue`);
  assert.equal(result.issue!.code, code, `${context}: código da issue`);
  assert.equal(serialize(result.state), beforeJson, `${context}: gate ${code} não é atômico`);
  assert.equal(serialize(before), beforeJson, `${context}: operação mutou o estado de entrada`);
}

// ---------------------------------------------------------------------------
// Fixtures: identidade dos 20 carros (2 jogador no canto baixo + 18 AI)
// ---------------------------------------------------------------------------

interface CarIdentity {
  driverId: string;
  driverNamePtBr: string;
  teamNamePtBr: string;
  teamCarIndex: 0 | 1 | null;
  controller: 'player' | 'ai';
}

const PLAYER_IDENTITIES: [CarIdentity, CarIdentity] = [
  {
    driverId: 'player-driver-1',
    driverNamePtBr: 'Piloto Um',
    teamNamePtBr: 'Equipe do Jogador',
    teamCarIndex: 0,
    controller: 'player',
  },
  {
    driverId: 'player-driver-2',
    driverNamePtBr: 'Piloto Dois',
    teamNamePtBr: 'Equipe do Jogador',
    teamCarIndex: 1,
    controller: 'player',
  },
];

/** 18 pilotos AI do catálogo-semente, na ordem de carIndex 2..19. */
const AI_IDENTITIES: CarIdentity[] = CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP.flatMap((team) =>
  team.driverIds.map((driverId) => ({
    driverId,
    driverNamePtBr: driverId,
    teamNamePtBr: team.namePtBr,
    teamCarIndex: null,
    controller: 'ai' as const,
  })),
);

/** Identidade de um carIndex (0/1 jogador; 2..19 AI), com overrides de rodada. */
function identityFor(carIndex: number, carOverrides?: Record<number, Partial<CarIdentity>>): CarIdentity {
  let base: CarIdentity;
  if (carIndex === 0) base = PLAYER_IDENTITIES[0];
  else if (carIndex === 1) base = PLAYER_IDENTITIES[1];
  else {
    const ai = AI_IDENTITIES[carIndex - 2];
    if (!ai) throw new Error(`fixture: carIndex ${carIndex} sem identidade`);
    base = ai;
  }
  const override = carOverrides?.[carIndex];
  return override ? { ...base, ...override } : base;
}

/** Pontos da tabela única (9-6-4-3-2-1; DNF/fora do top 6 = 0). */
function pointsFor(finishPosition: number | null): number {
  if (finishPosition === null || finishPosition < 1 || finishPosition > CHAMP_POINTS_TOP6.length) return 0;
  return CHAMP_POINTS_TOP6[finishPosition - 1] as number;
}

interface ClassificationSpec {
  carIndex: number;
  finishPosition: number | null;
}

/** Classificação: terminados na ordem dada (1º = índice 0) + DNFs no resto. */
function classificationFromFinishOrder(
  finishOrder: readonly number[],
  dnfOrder: readonly number[] = [],
): ClassificationSpec[] {
  const specs: ClassificationSpec[] = finishOrder.map((carIndex, index) => ({
    carIndex,
    finishPosition: index + 1,
  }));
  const present = new Set<number>([...finishOrder, ...dnfOrder]);
  const rest = Array.from({ length: 20 }, (_, index) => index).filter((carIndex) => !present.has(carIndex));
  for (const carIndex of [...dnfOrder, ...rest]) {
    specs.push({ carIndex, finishPosition: null });
  }
  return specs;
}

/** Ordens de chegada determinísticas por rodada (10 terminados, 10 DNFs). */
const ROUND_FINISH_ORDERS: readonly (readonly number[])[] = [
  [0, 2, 3, 4, 1, 5, 6, 7, 8, 9],
  [2, 0, 3, 1, 4, 5, 6, 7, 8, 9],
  [4, 2, 0, 3, 1, 5, 6, 7, 8, 9],
];

function defaultClassification(round: number): ClassificationSpec[] {
  return classificationFromFinishOrder(ROUND_FINISH_ORDERS[(round - 1) % ROUND_FINISH_ORDERS.length] as readonly number[]);
}

// ---------------------------------------------------------------------------
// Fixture: RaceResult mínimo coerente com os tipos F4 (§5.1/§5.2)
// ---------------------------------------------------------------------------

interface MakeRaceResultOptions {
  season: SeasonState;
  round: number;
  classification: readonly ClassificationSpec[];
  raceId?: string;
  seasonYear?: number;
  /** Default: semana agendada da rodada no estado. */
  weekIndex?: number;
  outcome?: 'completed' | 'timeout';
  /** Identidade substituta por carIndex (troca de piloto / intruso AI). */
  carOverrides?: Record<number, Partial<CarIdentity>>;
}

function makeRaceResult(options: MakeRaceResultOptions): RaceResult {
  const roundRecord = options.season.rounds[options.round - 1];
  if (!roundRecord) throw new Error(`fixture: rodada ${options.round} inexistente no calendário`);
  const seasonYear = options.seasonYear ?? options.season.seasonYear;
  const weekIndex = options.weekIndex ?? roundRecord.scheduledWeekIndex;
  const raceId = options.raceId ?? `race-1985-r${options.round}`;

  const classification = options.classification.map((spec, index) => {
    const identity = identityFor(spec.carIndex, options.carOverrides);
    const finished = spec.finishPosition !== null;
    return {
      carIndex: spec.carIndex,
      teamCarIndex: identity.teamCarIndex,
      controller: identity.controller,
      classificationPosition: index + 1,
      finishPosition: spec.finishPosition,
      finished,
      status: finished ? 'finished' : 'retired',
      retirementRuleId: null,
      primaryCauseEventId: null,
      totalProgressM: 0,
      lapsCompleted: finished ? 10 : 2,
      finishElapsedTicks: finished ? (spec.finishPosition as number) * 1000 : null,
      finishGlobalTick: finished ? (spec.finishPosition as number) * 1000 : null,
      raceTimeSec: null,
      bestLapTimeSec: null,
      bestLapNumber: null,
      lapTimesSec: [],
      pitStops: 0,
      tyreSetsUsed: 1,
      fuelUsedL: 0,
      fuelRemainingL: 0,
      pointsEarned: pointsFor(spec.finishPosition),
      componentHealthAfterPercent: {},
      tyreHealthAfterPercent: 100,
      peaks: {
        maxBrakeTempFrontC: 0,
        maxCoolantC: 0,
        maxOilTempC: 0,
        maxKnock01: 0,
        maxRiskIntegral01: 0,
        minTyreHealthPercent: 100,
      },
      causeEventIds: [],
      damageDraft: null,
      updatedEngineParts: null,
    };
  });

  // Snapshot da corrida: identidade dos 20 carros (§5.1) — o apply só lê daqui.
  const snapshotEntries = Array.from({ length: 20 }, (_, carIndex) => {
    const identity = identityFor(carIndex, options.carOverrides);
    return {
      carIndex,
      gridPosition: carIndex + 1,
      controller: identity.controller,
      teamCarIndex: identity.teamCarIndex,
      teamNamePtBr: identity.teamNamePtBr,
      driverNamePtBr: identity.driverNamePtBr,
      driverId: identity.driverId,
    };
  });

  // Draft de booking F3 (2 carros do jogador), coerente com a classificação.
  const bookingCars = [0, 1].map((carIndex) => {
    const entry = classification.find((candidate) => candidate.carIndex === carIndex);
    const identity = identityFor(carIndex, options.carOverrides);
    return {
      carIndex: carIndex as 0 | 1,
      driverId: identity.driverId,
      finishPosition: entry?.finishPosition ?? null,
      finished: entry?.finished ?? false,
      pointsEarned: entry?.pointsEarned ?? 0,
      consumablesUsd: 500,
      entered: true,
    };
  });

  const winner = classification.find((entry) => entry.finishPosition === 1);

  const result = {
    id: raceId,
    trackId: roundRecord.trackId,
    round: options.round,
    seasonYear,
    startTickGlobal: options.round * 100000,
    endTickExclusive: options.round * 100000 + 5000,
    totalTicksExecuted: 5000,
    outcome: options.outcome ?? 'completed',
    winnerCarIndex: winner ? winner.carIndex : null,
    classification,
    events: [],
    samples: [],
    warnings: [],
    updatedPlayerEnginePartsByCarIndex: {},
    economyBookingDraft: {
      round: options.round,
      seasonYear,
      weekIndex,
      cars: bookingCars,
      damageAssessmentInputs: [],
    },
    configSnapshot: {
      schemaVersion: 1,
      id: raceId,
      round: options.round,
      seasonYear,
      weekIndex,
      entries: snapshotEntries,
    },
    commandLog: [],
    rejectedCommands: [],
  };
  return result as unknown as RaceResult;
}

/** Fixture de `GameState` para o teste de save (só o que o save lê). */
function gameStateFor(season: SeasonState, economy: EconomyState): GameState {
  return {
    ...createInitialState(),
    season,
    economy,
    ticks: 0,
  };
}

/** localStorage em memória (Node não tem) isolado por teste. */
function withLocalStorage(run: () => void): void {
  const store = new Map<string, string>();
  const stub = {
    getItem: (key: string): string | null => store.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      store.set(key, String(value));
    },
    removeItem: (key: string): void => {
      store.delete(key);
    },
    clear: (): void => {
      store.clear();
    },
    key: (): string | null => null,
    get length(): number {
      return store.size;
    },
  };
  const globals = globalThis as unknown as { localStorage?: unknown };
  const original = globals.localStorage;
  globals.localStorage = stub;
  try {
    run();
  } finally {
    if (original === undefined) delete globals.localStorage;
    else globals.localStorage = original;
  }
}

// ---------------------------------------------------------------------------
// Fixtures: temporada e sequência canônica da spec §4.3
// ---------------------------------------------------------------------------

function createTestSeason(roundCount = 3, seasonStartWeekIndex = 0): SeasonState {
  const input: CreateSeasonStateInput = {
    seasonYear: 1985,
    calendar: CHAMPIONSHIP_CALENDAR_SEED_1985_MVP.slice(0, roundCount),
    aiTeams: CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP,
    playerTeamNamePtBr: 'Equipe do Jogador',
    playerDrivers: [
      { driverId: 'player-driver-1', namePtBr: 'Piloto Um', teamCarIndex: 0 },
      { driverId: 'player-driver-2', namePtBr: 'Piloto Dois', teamCarIndex: 1 },
    ],
    seasonStartWeekIndex,
  };
  const created = createSeasonState(createEmptySeasonState(1985), input);
  if (!created.ok) throw new Error(`fixture: criação da temporada rejeitada (${created.issue.code})`);
  return created.state;
}

interface CareerState {
  season: SeasonState;
  economy: EconomyState;
  tick: number;
}

/**
 * Uma rodada completa na ordem canônica §4.3:
 * apply → bookRaceEconomy → markRoundBooked → closeWeek → advanceRoundWeek.
 */
function runRound(
  career: CareerState,
  round: number,
  classification: readonly ClassificationSpec[] = defaultClassification(round),
  carOverrides?: Record<number, Partial<CarIdentity>>,
): CareerState {
  const result = makeRaceResult({
    season: career.season,
    round,
    classification,
    carOverrides,
  });
  const bookingTick = round * 1000;

  const applied = unwrap(applyRaceResult(career.season, result), `apply da rodada ${round}`);
  const booked = unwrap(
    bookRaceEconomy(career.economy, result.economyBookingDraft, bookingTick),
    `bookRaceEconomy da rodada ${round}`,
  );
  const marked = unwrap(markRoundBooked(applied.state as SeasonState, round), `markRoundBooked da rodada ${round}`);
  const closed = unwrap(closeWeek(booked.state as EconomyState, bookingTick + 1), `closeWeek da rodada ${round}`);
  const advanced = unwrap(
    advanceRoundWeek(marked.state as SeasonState, (closed.state as EconomyState).weekIndex),
    `advanceRoundWeek da rodada ${round}`,
  );

  return {
    season: advanced.state as SeasonState,
    economy: closed.state as EconomyState,
    tick: bookingTick + 2,
  };
}

/** Roda todas as rodadas; `reloadAfterRound` simula save/load (JSON) no meio. */
function runRounds(
  rounds: number,
  options: {
    reloadAfterRound?: number;
    roundOverrides?: Record<number, Record<number, Partial<CarIdentity>>>;
  } = {},
): CareerState {
  let career: CareerState = {
    season: createTestSeason(rounds),
    economy: createEconomyState(),
    tick: 0,
  };
  for (let round = 1; round <= rounds; round += 1) {
    career = runRound(career, round, defaultClassification(round), options.roundOverrides?.[round]);
    if (options.reloadAfterRound === round) {
      career = JSON.parse(serialize(career)) as CareerState;
    }
  }
  return career;
}

/** Finaliza (§7): freeze → build input → bookChampionshipEconomy → mark. */
function finalizeCareer(career: CareerState): CareerState {
  const frozen = unwrap(freezeFinalStandings(career.season), 'freezeFinalStandings');
  const inputResult = buildChampionshipBookingInput(frozen.state as SeasonState);
  assert.equal(inputResult.ok, true, 'buildChampionshipBookingInput deveria passar após o freeze');
  if (!inputResult.ok) throw new Error('inalcançável');
  const input = inputResult.input as ChampionshipEconomyBookingInput;

  const booked = unwrap(
    bookChampionshipEconomy(career.economy, input, career.tick),
    'bookChampionshipEconomy',
  );
  const ledgerSeqs = (booked as unknown as { ledgerSeqs: number[] }).ledgerSeqs;
  const marked = unwrap(
    markChampionshipBooked(frozen.state as SeasonState, {
      finalPosition: input.finalPosition,
      bookedWeekIndex: (booked.state as EconomyState).weekIndex,
      firstLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[0] : null,
      lastLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[ledgerSeqs.length - 1] : null,
    }),
    'markChampionshipBooked',
  );
  return {
    season: marked.state as SeasonState,
    economy: booked.state as EconomyState,
    tick: career.tick + 100,
  };
}

function driverRecord(season: SeasonState, driverId: string) {
  const record = season.driverStandings.find((candidate) => candidate.driverId === driverId);
  assert.ok(record !== undefined, `piloto ${driverId} ausente dos standings`);
  return record!;
}

function teamRecord(season: SeasonState, teamId: string) {
  const record = season.teamStandings.find((candidate) => candidate.teamId === teamId);
  assert.ok(record !== undefined, `equipe ${teamId} ausente dos standings`);
  return record!;
}

// ---------------------------------------------------------------------------
// CHAMP-T01 — repetibilidade do roteiro completo
// ---------------------------------------------------------------------------

test('CHAMP-T01: mesma sequência (3 rodadas + finalização) 2× = mesmo estado/JSON', () => {
  const first = finalizeCareer(runRounds(3));
  const second = finalizeCareer(runRounds(3));

  assert.equal(serialize(second.season), serialize(first.season), 'SeasonState divergiu entre execuções');
  assert.equal(serialize(second.economy), serialize(first.economy), 'EconomyState divergiu entre execuções');
  assert.equal(first.season.status, 'finished');
  assert.equal(first.season.championshipBooked, true);
  assert.equal(first.season.nextRoundNumber, 4);
  assert.equal(first.season.finalStandingsFrozen, true);
  assert.equal(validateSeasonState(first.season).ok, true, 'estado final deveria validar para save');

  // O booking final acontece uma única vez na economia (fonte única do dinheiro).
  assert.equal(first.economy.championshipBookings.length, 1);
  assert.equal(first.economy.championshipBookings[0].seasonYear, 1985);
  assert.equal(first.economy.championshipBookings[0].finalPosition, first.season.finalPlayerPosition);
});

test('CHAMP-D1: campeonato não usa Math.random nem Date.now', () => {
  const originalRandom = Math.random;
  const originalNow = Date.now;
  const poison = (): never => {
    throw new Error('RNG/relógio proibido no caminho de campeonato (CHAMP-D1)');
  };
  let state: SeasonState | null = null;
  try {
    Math.random = poison;
    Date.now = poison;
    state = finalizeCareer(runRounds(3)).season;
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }
  assert.ok(state !== null);
  assert.equal(state!.status, 'finished');
  assert.equal(validateSeasonState(state!).ok, true);
});

// ---------------------------------------------------------------------------
// CHAMP-T02 — pontos 9-6-4-3-2-1, DNF = 0 e positionCounts
// ---------------------------------------------------------------------------

test('CHAMP-T02: pontos 9-6-4-3-2-1 só dos terminados; DNF com pointsEarned=0', () => {
  const season = createTestSeason(3);
  // Terminados 1º–7º; DNF "no 5º por progresso" (carIndex 1, teamCarIndex 1).
  const classification: ClassificationSpec[] = [
    { carIndex: 0, finishPosition: 1 },
    { carIndex: 2, finishPosition: 2 },
    { carIndex: 3, finishPosition: 3 },
    { carIndex: 4, finishPosition: 4 },
    { carIndex: 1, finishPosition: null }, // DNF classificado à frente de quem andou menos
    { carIndex: 5, finishPosition: 5 },
    { carIndex: 6, finishPosition: 6 },
    { carIndex: 7, finishPosition: 7 },
    ...Array.from({ length: 12 }, (_, index) => ({ carIndex: 8 + index, finishPosition: null })),
  ];
  const result = makeRaceResult({ season, round: 1, classification });
  const applied = unwrap(applyRaceResult(season, result), 'apply da rodada 1');
  const after = applied.state as SeasonState;

  // Pilotos: 1º/2º/3º/4º/5º/6º/7º + DNF.
  const first = driverRecord(after, 'player-driver-1');
  assert.equal(first.pointsTotal, 9);
  assert.deepEqual([...first.positionCounts], [1, 0, 0, 0, 0, 0]);
  assert.equal(first.starts, 1);
  assert.equal(first.finishes, 1);
  assert.equal(first.dnfs, 0);
  assert.equal(first.bestFinishPosition, 1);
  assert.equal(first.lastRoundPoints, 9);

  const second = driverRecord(after, AI_IDENTITIES[0].driverId); // carIndex 2 (aurora-1)
  assert.equal(second.pointsTotal, 6);
  assert.deepEqual([...second.positionCounts], [0, 1, 0, 0, 0, 0]);

  const third = driverRecord(after, AI_IDENTITIES[1].driverId); // carIndex 3 (aurora-2)
  assert.equal(third.pointsTotal, 4);
  assert.deepEqual([...third.positionCounts], [0, 0, 1, 0, 0, 0]);

  const fourth = driverRecord(after, AI_IDENTITIES[2].driverId); // carIndex 4 (vetor-1)
  assert.equal(fourth.pointsTotal, 3);
  const fifth = driverRecord(after, AI_IDENTITIES[3].driverId); // carIndex 5 (vetor-2)
  assert.equal(fifth.pointsTotal, 2);
  assert.deepEqual([...fifth.positionCounts], [0, 0, 0, 0, 1, 0]);
  const sixth = driverRecord(after, AI_IDENTITIES[4].driverId); // carIndex 6 (montanha-1)
  assert.equal(sixth.pointsTotal, 1);
  assert.deepEqual([...sixth.positionCounts], [0, 0, 0, 0, 0, 1]);
  const seventh = driverRecord(after, AI_IDENTITIES[5].driverId); // carIndex 7 (montanha-2)
  assert.equal(seventh.pointsTotal, 0);
  assert.equal(seventh.finishes, 1);
  assert.equal(seventh.bestFinishPosition, 7);

  // DNF: zero pontos, sem finish/count, bestFinish null.
  const dnf = driverRecord(after, 'player-driver-2');
  assert.equal(dnf.pointsTotal, 0);
  assert.equal(dnf.starts, 1);
  assert.equal(dnf.finishes, 0);
  assert.equal(dnf.dnfs, 1);
  assert.equal(dnf.bestFinishPosition, null);
  assert.deepEqual([...dnf.positionCounts], [0, 0, 0, 0, 0, 0]);

  // Histórico lite preserva pointsEarned (fonte do recompute).
  const summary = after.rounds[0].resultSummary!;
  assert.equal(summary.entries.length, 20);
  assert.equal(summary.entries.find((entry) => entry.carIndex === 1)!.pointsEarned, 0);
  assert.equal(summary.entries.find((entry) => entry.carIndex === 0)!.pointsEarned, 9);

  // Equipes: soma dos 2 carros; counters acompanham.
  const playerTeam = teamRecord(after, CHAMP_PLAYER_TEAM_ID);
  assert.equal(playerTeam.pointsTotal, 9, 'equipe do jogador = 9 + 0 (DNF)');
  assert.equal(playerTeam.starts, 2);
  assert.equal(playerTeam.finishes, 1);
  assert.equal(playerTeam.dnfs, 1);
  assert.deepEqual([...playerTeam.positionCounts], [1, 0, 0, 0, 0, 0]);
  const aurora = teamRecord(after, 'ai-team-aurora'); // carros 2 e 3: 6 + 4
  assert.equal(aurora.pointsTotal, 10);
  const vetor = teamRecord(after, 'ai-team-vetor'); // carros 4 e 5: 3 + 2
  assert.equal(vetor.pointsTotal, 5);
  const montanha = teamRecord(after, 'ai-team-montanha'); // carros 6 e 7: 1 + 0
  assert.equal(montanha.pointsTotal, 1);

  // Total de pontos = tabela (25) e casa entre pilotos e equipes.
  const driverSum = after.driverStandings.reduce((acc, record) => acc + record.pointsTotal, 0);
  const teamSum = after.teamStandings.reduce((acc, record) => acc + record.pointsTotal, 0);
  assert.equal(driverSum, 25);
  assert.equal(teamSum, 25);
});

// ---------------------------------------------------------------------------
// CHAMP-T05/T06/T07/T15 — apply idempotente e gates A1–A8 atômicos
// ---------------------------------------------------------------------------

test('CHAMP-T05/T06/T07/T15: apply repetido/fora de sequência/semana/pontos/entrante rejeitam sem mutação', () => {
  const season = createTestSeason(3);
  const result = makeRaceResult({ season, round: 1, classification: defaultClassification(1) });

  // (A2) Rodada 2 com nextRoundNumber = 1.
  const wrongRound = makeRaceResult({ season, round: 2, classification: defaultClassification(2) });
  assertRejectedAtomic(season, applyRaceResult(season, wrongRound), 'champ-round-out-of-sequence', 'rodada fora de sequência');

  // (A2) Ano da temporada divergente.
  const wrongYear = makeRaceResult({ season, round: 1, classification: defaultClassification(1), seasonYear: 1984 });
  assertRejectedAtomic(season, applyRaceResult(season, wrongYear), 'champ-round-out-of-sequence', 'ano divergente');

  // (A4) Snapshot da corrida em semana diferente da agendada.
  const wrongWeek = makeRaceResult({
    season,
    round: 1,
    classification: defaultClassification(1),
    weekIndex: season.rounds[0].scheduledWeekIndex + 1,
  });
  assertRejectedAtomic(season, applyRaceResult(season, wrongWeek), 'champ-week-mismatch', 'semana divergente');

  // (A6) Classificação com 19 entradas.
  const shortResult = makeRaceResult({ season, round: 1, classification: defaultClassification(1) });
  const shortClassification = (shortResult.classification as unknown as { carIndex: number; classificationPosition: number }[]).slice(1);
  shortClassification.forEach((entry, index) => {
    entry.classificationPosition = index + 1;
  });
  (shortResult as unknown as { classification: unknown }).classification = shortClassification;
  assertRejectedAtomic(season, applyRaceResult(season, shortResult), 'champ-entrant-mismatch', 'grid incompleto');

  // (A6) carIndex duplicado.
  const duplicateResult = makeRaceResult({ season, round: 1, classification: defaultClassification(1) });
  const duplicateClassification = (duplicateResult.classification as unknown as { carIndex: number }[]);
  duplicateClassification[1].carIndex = duplicateClassification[0].carIndex;
  assertRejectedAtomic(season, applyRaceResult(season, duplicateResult), 'champ-entrant-mismatch', 'carIndex duplicado');

  // (A7) Piloto AI desconhecido no snapshot.
  const unknownAi = makeRaceResult({
    season,
    round: 1,
    classification: defaultClassification(1),
    carOverrides: { 2: { driverId: 'ai-pilot-desconhecido', driverNamePtBr: 'ai-pilot-desconhecido' } },
  });
  assertRejectedAtomic(season, applyRaceResult(season, unknownAi), 'champ-entrant-mismatch', 'piloto AI desconhecido');

  // (A8) pointsEarned adulterado (DNF com 4 pontos).
  const tampered = JSON.parse(
    serialize(makeRaceResult({ season, round: 1, classification: defaultClassification(1) })),
  ) as RaceResult;
  const dnfEntry = (tampered.classification as unknown as { finishPosition: number | null; pointsEarned: number }[]).find(
    (entry) => entry.finishPosition === null,
  )!;
  dnfEntry.pointsEarned = 4;
  assertRejectedAtomic(season, applyRaceResult(season, tampered), 'champ-points-mismatch', 'DNF com pontos');

  // (A8) finished incoerente com finishPosition.
  const inconsistentFinished = JSON.parse(
    serialize(makeRaceResult({ season, round: 1, classification: defaultClassification(1) })),
  ) as RaceResult;
  (inconsistentFinished.classification as unknown as { finishPosition: number | null; finished: boolean }[])[0].finished = false;
  assertRejectedAtomic(
    season,
    applyRaceResult(season, inconsistentFinished),
    'champ-points-mismatch',
    'finished incoerente',
  );

  // Apply válido + repetição: idempotente e atômico (CHAMP-T05).
  const applied = unwrap(applyRaceResult(season, result), 'apply válido');
  const after = applied.state as SeasonState;
  assert.equal(after.rounds[0].resultApplied, true);
  assert.equal(after.nextRoundNumber, 1, 'apply não avança rodada (só marca o resultado)');

  const repeated = applyRaceResult(after, result);
  assertRejectedAtomic(after, repeated, 'champ-round-already-applied', 'apply repetido');
  assert.equal(serialize(after), serialize(applied.state), 'apply válido mutou o estado de entrada');
});

// ---------------------------------------------------------------------------
// CHAMP-T03/T12 — desempates determinísticos e standings == recompute
// ---------------------------------------------------------------------------

test('CHAMP-T03: desempate por countback (vitória vence três segundos) e por driverId asc', () => {
  // (a) 10 pontos cada: car0 = 1º + 6º (countback [1,0,...]); car2 = 2º + 3º ([0,1,1,...]).
  const season = createTestSeason(2);
  const round1 = classificationFromFinishOrder([0, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // car0 fecha em 6º (1 pt) e car2 em 3º (4 pts): 9+1 = 6+4 = 10 pontos.
  const round2 = classificationFromFinishOrder([4, 5, 2, 3, 6, 0, 7, 8, 9, 10]);
  let career: CareerState = { season, economy: createEconomyState(), tick: 0 };
  career = runRound(career, 1, round1);
  career = runRound(career, 2, round2);

  const a = driverRecord(career.season, 'player-driver-1'); // carIndex 0
  const b = driverRecord(career.season, AI_IDENTITIES[0].driverId); // carIndex 2
  assert.equal(a.pointsTotal, b.pointsTotal, 'fixture deveria empatar em pontos');
  assert.equal(a.pointsTotal, 10);
  assert.deepEqual([...a.positionCounts], [1, 0, 0, 0, 0, 1]);
  assert.deepEqual([...b.positionCounts], [0, 1, 1, 0, 0, 0]);
  assert.ok(a.championshipPosition < b.championshipPosition, 'vitória deve vencer o countback');
  assert.ok(
    career.season.driverStandings.findIndex((r) => r.driverId === a.driverId) <
      career.season.driverStandings.findIndex((r) => r.driverId === b.driverId),
    'array de standings deve seguir a ordem da cadeia',
  );

  // (b) Empate total nos counters até o id: car2 e car3 (mesma equipe) com 2º + DNF.
  const season2 = createTestSeason(2);
  const r1 = classificationFromFinishOrder([0, 2, 4, 5, 6, 7, 8, 9, 10, 11], [3]);
  const r2 = classificationFromFinishOrder([4, 3, 5, 0, 1, 6, 7, 8, 9, 10], [2]);
  let career2: CareerState = { season: season2, economy: createEconomyState(), tick: 0 };
  career2 = runRound(career2, 1, r1);
  career2 = runRound(career2, 2, r2);

  const aurora1 = driverRecord(career2.season, 'ai-pilot-aurora-1'); // carIndex 2
  const aurora2 = driverRecord(career2.season, 'ai-pilot-aurora-2'); // carIndex 3
  assert.equal(aurora1.pointsTotal, 6);
  assert.equal(aurora2.pointsTotal, 6);
  assert.deepEqual([...aurora1.positionCounts], [...aurora2.positionCounts]);
  assert.equal(aurora1.finishes, aurora2.finishes);
  assert.equal(aurora1.bestFinishPosition, aurora2.bestFinishPosition);
  assert.ok(aurora1.championshipPosition < aurora2.championshipPosition, 'desempate final por driverId asc');

  // Posições são permutação 1..N (sem repetição), em ambas as temporadas.
  for (const state of [career.season, career2.season]) {
    const positions = state.driverStandings.map((record) => record.championshipPosition).sort((x, y) => x - y);
    assert.deepEqual(
      positions,
      Array.from({ length: state.driverStandings.length }, (_, index) => index + 1),
      'posições de pilotos devem ser permutação 1..N',
    );
    const teamPositions = state.teamStandings.map((record) => record.championshipPosition).sort((x, y) => x - y);
    assert.deepEqual(
      teamPositions,
      Array.from({ length: state.teamStandings.length }, (_, index) => index + 1),
      'posições de equipes devem ser permutação 1..N',
    );
  }
});

test('CHAMP-T12: standings persistidos == recompute(history, registry) após cada rodada', () => {
  let career: CareerState = { season: createTestSeason(3), economy: createEconomyState(), tick: 0 };
  for (let round = 1; round <= 3; round += 1) {
    career = runRound(career, round);
    const history = getAppliedRoundSummaries(career.season);
    const recomputed = recomputeStandings(history, career.season.entrantRegistry);

    assert.equal(history.length, round);
    assert.deepEqual(career.season.driverStandings, recomputed.driverStandings, `pilotos divergem após r${round}`);
    assert.deepEqual(career.season.teamStandings, recomputed.teamStandings, `equipes divergem após r${round}`);
    assert.deepEqual(getDriverStandings(career.season), career.season.driverStandings, `leitura de pilotos r${round}`);
    assert.deepEqual(getTeamStandings(career.season), career.season.teamStandings, `leitura de equipes r${round}`);
    assert.equal(validateSeasonState(career.season).ok, true, `save deveria validar após r${round}`);
  }
});

test('CHAMP-T04: construtores somam os 2 carros e troca de piloto do jogador no meio é determinística', () => {
  const season = createTestSeason(2);
  let career: CareerState = { season, economy: createEconomyState(), tick: 0 };
  career = runRound(career, 1);
  const afterRound1 = career.season;
  const oldDriver = driverRecord(afterRound1, 'player-driver-1');
  const playerTeamAfter1 = teamRecord(afterRound1, CHAMP_PLAYER_TEAM_ID);
  assert.equal(oldDriver.pointsTotal, 9);

  // Rodada 2 com piloto novo no carro 0.
  const swapCarIndex = 0;
  career = runRound(career, 2, defaultClassification(2), {
    [swapCarIndex]: { driverId: 'player-driver-3', driverNamePtBr: 'Piloto Três' },
  });
  const after = career.season;

  const oldDriverAfter = driverRecord(after, 'player-driver-1');
  assert.equal(oldDriverAfter.pointsTotal, 9, 'pontos do substituído permanecem com ele');
  assert.equal(oldDriverAfter.starts, 1);

  const newDriver = driverRecord(after, 'player-driver-3');
  assert.equal(newDriver.starts, 1);
  assert.equal(newDriver.pointsTotal, pointsFor(2), 'carro 0 terminou 2º na rodada 2');
  assert.equal(newDriver.teamIdLast, CHAMP_PLAYER_TEAM_ID);

  const registration = after.entrantRegistry.playerDriverRegistrations.find(
    (candidate) => candidate.driverId === 'player-driver-3',
  );
  assert.ok(registration !== undefined, 'novo piloto deveria entrar no registro');
  assert.equal(registration!.firstRoundNumber, 2);
  assert.equal(registration!.firstTeamCarIndex, 0);

  // Equipe do jogador soma os dois carros em ambas as rodadas.
  const car1Round1 = pointsFor(5); // carro 1 terminou 5º na rodada 1
  const car0Round2 = pointsFor(2); // carro 0 terminou 2º na rodada 2
  const car1Round2 = pointsFor(4); // carro 1 terminou 4º na rodada 2
  const playerTeam = teamRecord(after, CHAMP_PLAYER_TEAM_ID);
  assert.equal(playerTeamAfter1.pointsTotal, 9 + car1Round1);
  assert.equal(playerTeam.pointsTotal, 9 + car1Round1 + car0Round2 + car1Round2);

  // Invariante vale com o registro crescendo (recompute inclui o novo piloto).
  const recomputed = recomputeStandings(getAppliedRoundSummaries(after), after.entrantRegistry);
  assert.deepEqual(after.driverStandings, recomputed.driverStandings);
  assert.deepEqual(after.teamStandings, recomputed.teamStandings);
  assert.equal(validateSeasonState(after).ok, true);
});

// ---------------------------------------------------------------------------
// CHAMP-T08 — gates de progressão (ordem e atomicidade)
// ---------------------------------------------------------------------------

test('CHAMP-T08: mark antes do apply, advance antes do booking e semana errada rejeitam atômicos', () => {
  const season = createTestSeason(3);

  // Ação fora de ordem: booking/avanço antes de aplicar.
  assertRejectedAtomic(season, advanceRoundWeek(season, season.rounds[0].scheduledWeekIndex + 1), 'champ-round-not-booked', 'advance sem apply/booking');
  assertRejectedAtomic(season, markRoundBooked(season, 1), 'champ-round-not-applied', 'mark sem apply');
  assertRejectedAtomic(season, markRoundBooked(season, 2), 'champ-round-not-applied', 'mark de rodada não aplicada');

  const result = makeRaceResult({ season, round: 1, classification: defaultClassification(1) });
  const applied = unwrap(applyRaceResult(season, result), 'apply r1').state as SeasonState;

  // Aplicado mas não reservado: advance é bloqueado.
  assertRejectedAtomic(applied, advanceRoundWeek(applied, applied.rounds[0].scheduledWeekIndex + 1), 'champ-round-not-booked', 'advance sem booking');

  // Booking repetido / antes do apply.
  assertRejectedAtomic(season, markRoundBooked(season, 1), 'champ-round-not-applied', 'mark antes do apply (2)');
  const marked = unwrap(markRoundBooked(applied, 1), 'mark r1').state as SeasonState;
  assertRejectedAtomic(marked, markRoundBooked(marked, 1), 'champ-round-already-applied', 'mark repetido');

  // Marcar/avançar não altera pontos/histórico/rodada.
  assert.equal(marked.nextRoundNumber, 1);
  assert.equal(serialize(marked.driverStandings), serialize(applied.driverStandings));
  assert.equal(serialize(marked.rounds[0].resultSummary), serialize(applied.rounds[0].resultSummary));

  // Semana errada ao avançar (nem a agendada nem a seguinte).
  assertRejectedAtomic(
    marked,
    advanceRoundWeek(marked, marked.rounds[0].scheduledWeekIndex),
    'champ-week-mismatch',
    'advance com semana agendada',
  );
  assertRejectedAtomic(
    marked,
    advanceRoundWeek(marked, marked.rounds[0].scheduledWeekIndex + 2),
    'champ-week-mismatch',
    'advance com semana saltada',
  );

  // Semana correta: avança rodada e carimba weekAdvanced.
  const advanced = unwrap(
    advanceRoundWeek(marked, marked.rounds[0].scheduledWeekIndex + 1),
    'advance válido',
  ).state as SeasonState;
  assert.equal(advanced.rounds[0].weekAdvanced, true);
  assert.equal(advanced.nextRoundNumber, 2);
  assert.equal(advanced.status, 'in-progress');

  // Fechamento de semana F3 é ato separado: closeWeek move a economia, não a temporada.
  const economy = createEconomyState();
  const closed = unwrap(closeWeek(economy, 1), 'closeWeek');
  assert.equal((closed.state as EconomyState).weekIndex, economy.weekIndex + 1);
});

test('CHAMP-T09: rodada abortada permanece scheduled; re-corrida aplica uma única vez', () => {
  const season = createTestSeason(1);
  const before = serialize(season);

  // Abort do operador: não existe RaceResult/apply; a rodada segue intocada.
  assert.equal(season.rounds[0].resultApplied, false);
  assert.equal(serialize(season), before, 'estado não deveria mudar em abort');
  assert.equal(getNextRoundContext(season)!.roundNumber, 1);

  // Re-corrida na mesma semana aplica normalmente.
  const firstAttempt = makeRaceResult({
    season,
    round: 1,
    classification: defaultClassification(1),
    raceId: 'race-1985-r1-attempt-2',
  });
  const applied = unwrap(applyRaceResult(season, firstAttempt), 'apply após abort').state as SeasonState;
  assert.equal(applied.rounds[0].resultApplied, true);
  assert.equal(applied.rounds[0].resultSummary!.raceId, 'race-1985-r1-attempt-2');
  assert.equal(applied.rounds[0].resultSummary!.entries.length, 20);

  // Um único acúmulo de pontos (9+6+... do fixture), sem duplicação fantasma.
  assert.equal(driverRecord(applied, 'player-driver-1').pointsTotal, 9);
  assert.equal(applied.driverStandings.reduce((acc, record) => acc + record.pointsTotal, 0), 25);
});

// ---------------------------------------------------------------------------
// CHAMP-T10/T16 — finalização, prêmio e temporada mínima
// ---------------------------------------------------------------------------

test('CHAMP-T10: finalização congela, booking F3 é único e repetições são rejeitadas', () => {
  const midSeason = runRounds(3);
  const awaiting = midSeason.season;
  assert.equal(awaiting.status, 'awaiting-finalization');
  assert.equal(awaiting.nextRoundNumber, 4);
  assert.equal(awaiting.rounds.every((round) => round.weekAdvanced), true);
  assert.equal(awaiting.finalStandingsFrozen, false);
  assert.equal(getNextRoundContext(awaiting), null);

  // Antes do freeze: input e mark são bloqueados; freeze repetido idem.
  const notFrozenInput = buildChampionshipBookingInput(awaiting);
  assert.equal(notFrozenInput.ok, false);
  assert.equal((notFrozenInput as { issue: { code: string } }).issue.code, 'champ-final-not-frozen');
  assertRejectedAtomic(
    awaiting,
    markChampionshipBooked(awaiting, { finalPosition: 1, bookedWeekIndex: 3, firstLedgerSeq: null, lastLedgerSeq: null }),
    'champ-final-not-frozen',
    'mark sem freeze',
  );

  // Freeze falha se ainda há rodada pendente (temporada de 3 rodadas após a 1ª).
  const partial = runRound({ season: createTestSeason(3), economy: createEconomyState(), tick: 0 }, 1);
  assertRejectedAtomic(partial.season, freezeFinalStandings(partial.season), 'champ-not-all-rounds-complete', 'freeze cedo');

  const frozen = unwrap(freezeFinalStandings(awaiting), 'freeze válido').state as SeasonState;
  const playerTeam = teamRecord(frozen, CHAMP_PLAYER_TEAM_ID);
  assert.equal(frozen.finalStandingsFrozen, true);
  assert.equal(frozen.finalPlayerPosition, playerTeam.championshipPosition);
  assert.equal(frozen.finalPlayerPoints, playerTeam.pointsTotal);

  // Congelar duas vezes: CHAMP_ALREADY_FINALIZED, sem tocar estado.
  assertRejectedAtomic(frozen, freezeFinalStandings(frozen), 'champ-already-finalized', 'freeze repetido');

  const inputResult = buildChampionshipBookingInput(frozen);
  assert.equal(inputResult.ok, true);
  const input = (inputResult as { input: ChampionshipEconomyBookingInput }).input;
  assert.equal(input.seasonYear, 1985);
  assert.equal(input.finalPosition, frozen.finalPlayerPosition);
  assert.equal(input.totalPoints, frozen.finalPlayerPoints);

  // Posição divergente no mark: rejeição atômica.
  assertRejectedAtomic(
    frozen,
    markChampionshipBooked(frozen, {
      finalPosition: input.finalPosition === 1 ? 2 : 1,
      bookedWeekIndex: midSeason.economy.weekIndex,
      firstLedgerSeq: null,
      lastLedgerSeq: null,
    }),
    'champ-final-position-mismatch',
    'posição final divergente',
  );

  // Booking do prêmio F3: uma vez por temporada, conforme posição da EQUIPE.
  const booked = unwrap(bookChampionshipEconomy(midSeason.economy, input, midSeason.tick), 'bookChampionshipEconomy');
  const ledger = (booked.state as EconomyState).ledger;
  const prizeEntries = ledger.filter((entry) => entry.causeCode === 'championship-prize');
  if (input.finalPosition <= 8) {
    assert.equal(prizeEntries.length, 1);
    assert.equal(prizeEntries[0].amountUsd, CHAMPIONSHIP_PRIZE_USD_BY_POSITION[input.finalPosition - 1]);
    assert.equal(prizeEntries[0].causeParams.finalPosition, input.finalPosition);
  } else {
    assert.equal(prizeEntries.length, 0, 'posição 9–10 não paga prêmio');
  }
  assert.equal((booked.state as EconomyState).championshipBookings.length, 1);

  // Repetir booking: guarda da F3 (não duplica pagamento).
  assertRejectedAtomic(
    booked.state,
    bookChampionshipEconomy(booked.state as EconomyState, input, midSeason.tick + 10),
    'economy-championship-already-booked',
    'booking de campeonato repetido',
  );

  const ledgerSeqs = (booked as unknown as { ledgerSeqs: number[] }).ledgerSeqs;
  const finished = unwrap(
    markChampionshipBooked(frozen, {
      finalPosition: input.finalPosition,
      bookedWeekIndex: (booked.state as EconomyState).weekIndex,
      firstLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[0] : null,
      lastLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[ledgerSeqs.length - 1] : null,
    }),
    'markChampionshipBooked válido',
  ).state as SeasonState;
  assert.equal(finished.status, 'finished');
  assert.equal(finished.championshipBooked, true);
  assertRejectedAtomic(
    finished,
    markChampionshipBooked(finished, {
      finalPosition: input.finalPosition,
      bookedWeekIndex: (booked.state as EconomyState).weekIndex,
      firstLedgerSeq: null,
      lastLedgerSeq: null,
    }),
    'champ-already-finalized',
    'mark repetido',
  );
  assert.equal(validateSeasonState(finished).ok, true);
});

test('CHAMP-T16: temporada mínima de 1 rodada ponta a ponta', () => {
  const career = finalizeCareer(runRounds(1));
  assert.equal(career.season.status, 'finished');
  assert.equal(career.season.nextRoundNumber, 2);
  assert.equal(career.season.finalStandingsFrozen, true);
  assert.equal(career.season.championshipBooked, true);
  assert.equal(career.season.rounds.length, 1);
  assert.equal(validateSeasonState(career.season).ok, true);

  // Antes do freeze (estado após a rodada), nextRoundNumber já era 2.
  const afterRound = runRounds(1);
  assert.equal(afterRound.season.status, 'awaiting-finalization');
  assert.equal(afterRound.season.nextRoundNumber, 2);
  assert.equal(afterRound.season.finalStandingsFrozen, false);
});

test('CHAMP-T10: criação congela agenda a partir da semana inicial', () => {
  const season = createTestSeason(3, 4);
  assert.deepEqual(season.rounds.map((round) => round.scheduledWeekIndex), [4, 5, 6]);
  assert.equal(season.seasonStartWeekIndex, 4);
  const context = getNextRoundContext(season);
  assert.ok(context !== null);
  assert.equal(context!.raceConfigWeekIndex, 4);
  assert.equal(context!.roundNumber, 1);
});

// ---------------------------------------------------------------------------
// CHAMP-T11 — save/load no meio e round-trip v3 válido
// ---------------------------------------------------------------------------

test('CHAMP-T11: save/load (JSON) após a rodada 2 continua idêntico ao fluxo contínuo', () => {
  const continuous = finalizeCareer(runRounds(3));
  const reloaded = finalizeCareer(runRounds(3, { reloadAfterRound: 2 }));

  assert.equal(serialize(reloaded.season), serialize(continuous.season), 'save/load no meio divergiu');
  assert.equal(serialize(reloaded.economy), serialize(continuous.economy), 'economia divergiu no save/load');
  assert.equal(validateSeasonState(reloaded.season).ok, true);

  // Round-trip JSON de um estado de meio de temporada também valida.
  const midSeason = runRounds(2);
  const roundTripped = JSON.parse(serialize(midSeason.season)) as SeasonState;
  assert.deepEqual(roundTripped, midSeason.season);
  assert.equal(validateSeasonState(roundTripped).ok, true);
});

test('CHAMP-T11: GameState v3 save→load via localStorage preserva o campeonato; save adulterado é rejeitado', () => {
  withLocalStorage(() => {
    const career = runRounds(2);
    const state = gameStateFor(career.season, career.economy);

    assert.equal(saveGame(state), true);
    const loaded = loadGame();
    assert.ok(loaded !== null);
    assert.deepEqual(loaded, state, 'loadGame deveria devolver o estado salvo');
    assert.ok(loaded!.season.rounds.every((round, index) => index < 2 && round.weekAdvanced));

    // CHAMP-T13: adulterar pointsTotal torna o save incoerente ⇒ load null (sem reparo).
    const corrupted = JSON.parse(serialize(state)) as GameState;
    corrupted.season.driverStandings[0].pointsTotal += 7;
    assert.equal(saveGame(corrupted), true);
    assert.equal(loadGame(), null, 'save incoerente deveria ser rejeitado');

    // Estado adulterado direto também é reportado por validateSeasonState.
    const validation = validateSeasonState(corrupted.season);
    assert.equal(validation.ok, false);
    assert.equal(validation.issues.some((issue) => issue.code === 'champ-save-incoherent'), true);
  });
});

// ---------------------------------------------------------------------------
// CHAMP-T14 — migração mínima v2 → v3
// ---------------------------------------------------------------------------

function legacyV2Envelope(
  overrides: { round?: number; points?: number; year?: number; envelopeSchemaVersion?: number } = {},
): unknown {
  const economy = createEconomyState();
  return {
    schemaVersion: overrides.envelopeSchemaVersion ?? 2,
    savedAt: '1985-01-01T00:00:00.000Z',
    state: {
      schemaVersion: 2,
      eraYear: 1985,
      season: {
        year: overrides.year ?? 1985,
        round: overrides.round ?? 0,
        points: overrides.points ?? 0,
      },
      economy,
      team: { name: 'Nova Equipe', balance: economy.cashBalanceUsd },
      engine: null,
      ticks: 0,
    },
  };
}

test('CHAMP-T14: v2 scaffold (round=0/points=0) migra sem perda; pontos/rodada != 0 rejeitam', () => {
  const envelope = legacyV2Envelope();
  const legacyState = (envelope as { state: { economy: EconomyState } }).state;

  const migrated = migrateLegacyV2Save(envelope);
  assert.equal(migrated.ok, true);
  if (!migrated.ok) return;
  assert.equal(migrated.migratedFromSchemaVersion, 2);
  assert.equal(migrated.season.status, 'not-started');
  assert.equal(migrated.season.seasonYear, 1985);
  assert.equal(migrated.season.seasonStartWeekIndex, null, 'agenda nasce no createSeasonState');
  assert.deepEqual(migrated.season.calendar, []);
  assert.deepEqual(migrated.season.rounds, []);
  assert.equal(migrated.season.nextRoundNumber, 1);
  assert.equal(validateSeasonState(migrated.season).ok, true);
  // Economia copiada intacta (fonte única do dinheiro/semana).
  assert.equal(serialize(migrated.state.economy), serialize(legacyState.economy));

  // v2 com pontos ou rodada já jogados = perda de histórico ⇒ rejeita.
  const lossyPoints = migrateLegacyV2Save(legacyV2Envelope({ points: 25 }));
  assert.equal(lossyPoints.ok, false);
  assert.equal((lossyPoints as { issue: { code: string } }).issue.code, 'champ-save-migration-lossy');

  const lossyRound = migrateLegacyV2Save(legacyV2Envelope({ round: 1 }));
  assert.equal(lossyRound.ok, false);
  assert.equal((lossyRound as { issue: { code: string } }).issue.code, 'champ-save-migration-lossy');

  // Ano/temporada/versão divergentes ⇒ versão não suportada (sem conversão).
  for (const invalid of [
    legacyV2Envelope({ year: 1984 }),
    legacyV2Envelope({ envelopeSchemaVersion: 1 }),
    null,
  ]) {
    const result = migrateLegacyV2Save(invalid);
    assert.equal(result.ok, false);
    assert.equal((result as { issue: { code: string } }).issue.code, 'champ-save-version-unsupported');
  }
});

test('CHAMP-T14: loadGame migra o v2 da chave legada e grava v3', () => {
  withLocalStorage(() => {
    const envelope = legacyV2Envelope();
    (globalThis as unknown as { localStorage: Storage }).localStorage.setItem(
      LEGACY_V2_SAVE_KEY,
      serialize(envelope),
    );

    const loaded = loadGame();
    assert.ok(loaded !== null, 'loadGame deveria migrar o v2 sem perda');
    assert.equal(loaded!.schemaVersion, 3);
    assert.equal(loaded!.season.status, 'not-started');
    assert.equal(validateSeasonState(loaded!.season).ok, true);

    const ls = (globalThis as unknown as { localStorage: Storage }).localStorage;
    assert.ok(ls.getItem(SAVE_KEY) !== null, 'save v3 deveria ser gravado após a migração');
    assert.equal(ls.getItem(LEGACY_V2_SAVE_KEY), null, 'chave legada pode ser apagada após migrar');

    // v2 com pontos não migra: loadGame devolve null (novo jogo).
    ls.setItem(LEGACY_V2_SAVE_KEY, serialize(legacyV2Envelope({ points: 25 })));
    ls.removeItem(SAVE_KEY);
    assert.equal(loadGame(), null);
  });
});
