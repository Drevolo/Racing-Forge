/**
 * Racing Forge — F5 Campeonato: criação, progressão rodada a rodada,
 * finalização e validação de save (spec §2–§8).
 *
 * DETERMINÍSTICO: zero RNG/relógio; dinheiro nunca é calculado aqui (booking
 * é da F3 — `bookRaceEconomy`/`bookChampionshipEconomy`/`closeWeek`); pontos
 * nunca são recalculados a partir de `classificationPosition` (só somados de
 * `pointsEarned`, conferidos contra a tabela no gate A8).
 *
 * Ordem canônica por rodada (spec M4/§4.3): corrida F4 → `applyRaceResult`
 * (aqui) → `bookRaceEconomy` (F3) → `markRoundBooked` (aqui) → `closeWeek`
 * (F3) → `advanceRoundWeek` (aqui). Cada função valida TODOS os gates antes
 * de qualquer mutação: rejeição devolve o estado de entrada intacto.
 */
import type { RaceResult } from '../race/contracts';
import {
  CHAMP_AI_TEAM_COUNT,
  CHAMP_CONTRACT_VERSION,
  CHAMP_ERA_YEAR,
  CHAMP_GRID_SIZE,
  CHAMP_MAX_ROUNDS,
  CHAMP_MIN_ROUNDS,
  CHAMP_PLAYER_TEAM_ID,
  CHAMP_TEAM_SIZE,
  CHAMP_WEEKS_BETWEEN_ROUNDS,
  type AiTeamRegistration,
  type CalendarRoundDefinition,
  type ChampionshipBookedMark,
  type ChampionshipEconomyBookingInput,
  type ChampionshipIssue,
  type CreateSeasonStateInput,
  type DriverStandingRecord,
  type EntrantRegistry,
  type NextRoundContext,
  type PlayerDriverCreationInput,
  type PlayerDriverRegistration,
  type RoundRecord,
  type RoundResultSummary,
  type SeasonState,
  type SeasonStateValidation,
  type TeamStandingRecord,
} from './contracts';
import {
  accumulateRoundEntries,
  assignDriverPositions,
  assignTeamPositions,
  buildSeedStandings,
  cloneSeasonState,
  expectedPointsForFinish,
  getAppliedRoundSummaries,
  isNonNegativeInteger,
  isPositiveInteger,
  recomputeStandings,
  seasonFail,
  toLiteDriverStandings,
  toLiteTeamStandings,
  type ResolvedHistoryEntryInput,
  type SeasonResult,
} from './standings';

export type { SeasonResult } from './standings';

// ---------------------------------------------------------------------------
// Estado vazio / criação (§4.1/§4.4)
// ---------------------------------------------------------------------------

export function createEmptyEntrantRegistry(): EntrantRegistry {
  return {
    playerTeamId: CHAMP_PLAYER_TEAM_ID,
    playerTeamNamePtBr: '',
    aiTeams: [],
    aiDriverTeamById: {},
    playerDriverRegistrations: [],
  };
}

/** `SeasonState` em `not-started` (save novo / migração v2→v3 §8.4). */
export function createEmptySeasonState(seasonYear: number = CHAMP_ERA_YEAR): SeasonState {
  return {
    schemaVersion: 1,
    contractVersion: CHAMP_CONTRACT_VERSION,
    seasonYear,
    status: 'not-started',
    calendar: [],
    seasonStartWeekIndex: null,
    entrantRegistry: createEmptyEntrantRegistry(),
    rounds: [],
    nextRoundNumber: 1,
    driverStandings: [],
    teamStandings: [],
    finalStandingsFrozen: false,
    finalPlayerPosition: null,
    finalPlayerPoints: null,
    championshipBooked: false,
  };
}

export function validateCalendar(
  calendar: readonly CalendarRoundDefinition[],
): ChampionshipIssue | null {
  if (!Array.isArray(calendar) || calendar.length < CHAMP_MIN_ROUNDS || calendar.length > CHAMP_MAX_ROUNDS) {
    return {
      code: 'champ-calendar-invalid',
      messageParams: { field: 'calendar.length', length: Array.isArray(calendar) ? calendar.length : -1 },
    };
  }
  for (let i = 0; i < calendar.length; i += 1) {
    const round = calendar[i] as CalendarRoundDefinition;
    if (!round || round.roundNumber !== i + 1) {
      return { code: 'champ-calendar-invalid', messageParams: { field: 'roundNumber', index: i } };
    }
    if (typeof round.trackId !== 'string' || round.trackId === '') {
      return { code: 'champ-calendar-invalid', messageParams: { field: 'trackId', roundNumber: i + 1 } };
    }
    if (typeof round.namePtBr !== 'string' || round.namePtBr === '') {
      return { code: 'champ-calendar-invalid', messageParams: { field: 'namePtBr', roundNumber: i + 1 } };
    }
  }
  return null;
}

function validateEntrantsForCreation(input: CreateSeasonStateInput): ChampionshipIssue | null {
  const bad = (field: string): ChampionshipIssue => ({
    code: 'champ-entrant-mismatch',
    messageParams: { field },
  });
  if (!Array.isArray(input.aiTeams) || input.aiTeams.length !== CHAMP_AI_TEAM_COUNT) {
    return bad('aiTeams.length');
  }
  if (typeof input.playerTeamNamePtBr !== 'string' || input.playerTeamNamePtBr === '') {
    return bad('playerTeamNamePtBr');
  }
  const teamIds = new Set<string>();
  const aiDriverIds = new Set<string>();
  for (const team of input.aiTeams) {
    if (!team || typeof team.teamId !== 'string' || team.teamId === '' || team.teamId === CHAMP_PLAYER_TEAM_ID) {
      return bad('aiTeams.teamId');
    }
    if (teamIds.has(team.teamId)) return bad('aiTeams.teamId');
    teamIds.add(team.teamId);
    if (typeof team.namePtBr !== 'string' || team.namePtBr === '') return bad('aiTeams.namePtBr');
    if (!Array.isArray(team.driverIds) || team.driverIds.length !== CHAMP_TEAM_SIZE) {
      return bad('aiTeams.driverIds.length');
    }
    for (const driverId of team.driverIds) {
      if (typeof driverId !== 'string' || driverId === '' || aiDriverIds.has(driverId)) {
        return bad('aiTeams.driverIds');
      }
      aiDriverIds.add(driverId);
    }
  }
  if (!Array.isArray(input.playerDrivers) || input.playerDrivers.length > CHAMP_TEAM_SIZE) {
    return bad('playerDrivers.length');
  }
  const playerDriverIds = new Set<string>();
  const playerCarIndexes = new Set<number>();
  for (const driver of input.playerDrivers) {
    if (!driver || typeof driver.driverId !== 'string' || driver.driverId === '') return bad('playerDrivers.driverId');
    if (playerDriverIds.has(driver.driverId) || aiDriverIds.has(driver.driverId)) {
      return bad('playerDrivers.driverId');
    }
    playerDriverIds.add(driver.driverId);
    if (driver.teamCarIndex !== 0 && driver.teamCarIndex !== 1) return bad('playerDrivers.teamCarIndex');
    if (playerCarIndexes.has(driver.teamCarIndex)) return bad('playerDrivers.teamCarIndex');
    playerCarIndexes.add(driver.teamCarIndex);
    if (typeof driver.namePtBr !== 'string' || driver.namePtBr === '') return bad('playerDrivers.namePtBr');
  }
  return null;
}

export type CreateSeasonResult = SeasonResult;

function buildEntrantRegistry(input: CreateSeasonStateInput): EntrantRegistry {
  const aiDriverTeamById: Record<string, string> = {};
  const aiTeams: AiTeamRegistration[] = input.aiTeams.map((team) => {
    const driverIds = [team.driverIds[0] as string, team.driverIds[1] as string] as [string, string];
    for (const driverId of driverIds) aiDriverTeamById[driverId] = team.teamId;
    return { teamId: team.teamId, namePtBr: team.namePtBr, driverIds };
  });
  const playerDriverRegistrations: PlayerDriverRegistration[] = input.playerDrivers.map(
    (driver: PlayerDriverCreationInput) => ({
      driverId: driver.driverId,
      namePtBr: driver.namePtBr,
      firstTeamCarIndex: driver.teamCarIndex,
      firstRoundNumber: 0,
    }),
  );
  return {
    playerTeamId: CHAMP_PLAYER_TEAM_ID,
    playerTeamNamePtBr: input.playerTeamNamePtBr,
    aiTeams,
    aiDriverTeamById,
    playerDriverRegistrations,
  };
}

/**
 * Cria a temporada sobre um estado `not-started` (§4.4, gates nesta ordem):
 * já iniciada → calendário → entrantes → semana. Congela calendário,
 * registro e agenda; standings zerados de todos os registrados.
 */
export function createSeasonState(season: SeasonState, input: CreateSeasonStateInput): CreateSeasonResult {
  if (season.status !== 'not-started') {
    return seasonFail(season, 'champ-season-already-started', { status: season.status });
  }
  if (!isPositiveInteger(input.seasonYear)) {
    return seasonFail(season, 'champ-calendar-invalid', { field: 'seasonYear', value: String(input.seasonYear) });
  }
  const calendarIssue = validateCalendar(input.calendar);
  if (calendarIssue) return { ok: false, issue: calendarIssue, state: season };
  const entrantIssue = validateEntrantsForCreation(input);
  if (entrantIssue) return { ok: false, issue: entrantIssue, state: season };
  if (!isNonNegativeInteger(input.seasonStartWeekIndex)) {
    return seasonFail(season, 'champ-invalid-week', {
      field: 'seasonStartWeekIndex',
      value: String(input.seasonStartWeekIndex),
    });
  }

  const calendar: CalendarRoundDefinition[] = input.calendar.map((round) => ({
    roundNumber: round.roundNumber,
    trackId: round.trackId,
    namePtBr: round.namePtBr,
  }));
  const entrantRegistry = buildEntrantRegistry(input);
  const rounds: RoundRecord[] = calendar.map((round) => ({
    roundNumber: round.roundNumber,
    trackId: round.trackId,
    namePtBr: round.namePtBr,
    scheduledWeekIndex: input.seasonStartWeekIndex + (round.roundNumber - 1) * CHAMP_WEEKS_BETWEEN_ROUNDS,
    resultApplied: false,
    economyBooked: false,
    weekAdvanced: false,
    resultSummary: null,
  }));
  const seeded = buildSeedStandings(entrantRegistry);

  const draft = cloneSeasonState(season);
  draft.schemaVersion = 1;
  draft.contractVersion = CHAMP_CONTRACT_VERSION;
  draft.seasonYear = input.seasonYear;
  draft.status = 'in-progress';
  draft.calendar = calendar;
  draft.seasonStartWeekIndex = input.seasonStartWeekIndex;
  draft.entrantRegistry = entrantRegistry;
  draft.rounds = rounds;
  draft.nextRoundNumber = 1;
  draft.driverStandings = seeded.driverStandings;
  draft.teamStandings = seeded.teamStandings;
  draft.finalStandingsFrozen = false;
  draft.finalPlayerPosition = null;
  draft.finalPlayerPoints = null;
  draft.championshipBooked = false;
  return { ok: true, state: draft };
}

/** Atalho: cria a temporada direto da entrada (parte de um estado vazio). */
export function startSeason(input: CreateSeasonStateInput): CreateSeasonResult {
  return createSeasonState(createEmptySeasonState(isPositiveInteger(input.seasonYear) ? input.seasonYear : CHAMP_ERA_YEAR), input);
}

// ---------------------------------------------------------------------------
// Apply do RaceResult (§5 — gates A1–A8, ordem fixa, rejeição sem mutação)
// ---------------------------------------------------------------------------

export type ApplyRaceResultOutput = SeasonResult<{ summary: RoundResultSummary }>;

interface ResolvedRaceEntry extends ResolvedHistoryEntryInput {
  controller: 'player' | 'ai';
}

export function applyRaceResult(season: SeasonState, result: RaceResult): ApplyRaceResultOutput {
  // A1
  if (season.status !== 'in-progress') {
    return seasonFail(season, 'champ-season-not-in-progress', { status: season.status });
  }
  const roundNumber = season.nextRoundNumber;
  const roundRecord = season.rounds[roundNumber - 1];
  // A2
  if (!roundRecord || result.round !== roundNumber || result.seasonYear !== season.seasonYear) {
    return seasonFail(season, 'champ-round-out-of-sequence', {
      expectedRound: roundNumber,
      resultRound: result.round,
      seasonYear: season.seasonYear,
      resultSeasonYear: result.seasonYear,
    });
  }
  // A3
  if (result.outcome !== 'completed' && result.outcome !== 'timeout') {
    return seasonFail(season, 'champ-result-not-applicable', { outcome: String(result.outcome) });
  }
  // A4
  const snapshotWeek = result.configSnapshot?.weekIndex;
  if (snapshotWeek !== roundRecord.scheduledWeekIndex) {
    return seasonFail(season, 'champ-week-mismatch', {
      expectedWeekIndex: roundRecord.scheduledWeekIndex,
      resultWeekIndex: snapshotWeek ?? -1,
    });
  }
  // A5
  if (roundRecord.resultApplied) {
    return seasonFail(season, 'champ-round-already-applied', { roundNumber });
  }
  // A6
  const classification = Array.isArray(result.classification) ? result.classification : [];
  const carIndexes = new Set<number>();
  const classificationPositions = new Set<number>();
  for (const entry of classification) {
    if (
      !entry ||
      !Number.isInteger(entry.carIndex) ||
      entry.carIndex < 0 ||
      entry.carIndex >= CHAMP_GRID_SIZE ||
      carIndexes.has(entry.carIndex)
    ) {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'classification.carIndex' });
    }
    carIndexes.add(entry.carIndex);
    if (
      !Number.isInteger(entry.classificationPosition) ||
      entry.classificationPosition < 1 ||
      entry.classificationPosition > CHAMP_GRID_SIZE ||
      classificationPositions.has(entry.classificationPosition)
    ) {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'classification.classificationPosition' });
    }
    classificationPositions.add(entry.classificationPosition);
  }
  if (classification.length !== CHAMP_GRID_SIZE) {
    return seasonFail(season, 'champ-entrant-mismatch', {
      field: 'classification.length',
      length: classification.length,
    });
  }

  // Snapshot da própria corrida é a identidade de cada carro (§5.1).
  const snapshotByCar = new Map<number, RaceResult['configSnapshot']['entries'][number]>();
  for (const snapEntry of result.configSnapshot.entries ?? []) {
    if (snapEntry && Number.isInteger(snapEntry.carIndex)) snapshotByCar.set(snapEntry.carIndex, snapEntry);
  }

  // A7 (+ resolução de equipes §5.3, sem mutar nada)
  const registry = season.entrantRegistry;
  const playerCarIndexes = new Set<number>();
  const seenDriverIds = new Set<string>();
  const resolved: ResolvedRaceEntry[] = [];
  const ordered = [...classification].sort((a, b) => a.classificationPosition - b.classificationPosition);
  for (const entry of ordered) {
    const snapshot = snapshotByCar.get(entry.carIndex);
    if (!snapshot) {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'configSnapshot.entries', carIndex: entry.carIndex });
    }
    if (snapshot.teamCarIndex !== undefined && snapshot.teamCarIndex !== entry.teamCarIndex) {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'teamCarIndex', carIndex: entry.carIndex });
    }
    const driverId = snapshot.driverId;
    if (typeof driverId !== 'string' || driverId === '') {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'driverId', carIndex: entry.carIndex });
    }
    if (seenDriverIds.has(driverId)) {
      return seasonFail(season, 'champ-entrant-mismatch', { field: 'driverId', driverId });
    }
    seenDriverIds.add(driverId);

    let teamId: string;
    if (entry.teamCarIndex !== null) {
      if (entry.teamCarIndex !== 0 && entry.teamCarIndex !== 1) {
        return seasonFail(season, 'champ-entrant-mismatch', { field: 'teamCarIndex', carIndex: entry.carIndex });
      }
      if (playerCarIndexes.has(entry.teamCarIndex)) {
        return seasonFail(season, 'champ-entrant-mismatch', { field: 'teamCarIndex', carIndex: entry.carIndex });
      }
      playerCarIndexes.add(entry.teamCarIndex);
      if (registry.aiDriverTeamById[driverId] !== undefined) {
        return seasonFail(season, 'champ-entrant-mismatch', { field: 'driverId', driverId });
      }
      teamId = CHAMP_PLAYER_TEAM_ID;
    } else {
      const aiTeamId = registry.aiDriverTeamById[driverId];
      if (aiTeamId === undefined) {
        return seasonFail(season, 'champ-entrant-mismatch', { field: 'aiDriverTeamById', driverId });
      }
      teamId = aiTeamId;
    }
    resolved.push({
      carIndex: entry.carIndex,
      driverId,
      teamId,
      driverNamePtBr: typeof snapshot.driverNamePtBr === 'string' ? snapshot.driverNamePtBr : '',
      teamNamePtBr: typeof snapshot.teamNamePtBr === 'string' ? snapshot.teamNamePtBr : '',
      classificationPosition: entry.classificationPosition,
      finishPosition: entry.finishPosition,
      finished: entry.finished,
      status: entry.status,
      retirementRuleId: entry.retirementRuleId,
      pointsEarned: entry.pointsEarned,
      controller: entry.controller,
    });
  }
  if (playerCarIndexes.size !== CHAMP_TEAM_SIZE || !playerCarIndexes.has(0) || !playerCarIndexes.has(1)) {
    return seasonFail(season, 'champ-entrant-mismatch', { field: 'playerCars', count: playerCarIndexes.size });
  }

  // A8 — integridade de pontos (tabela única; DNF = 0)
  for (const entry of resolved) {
    const finishValid =
      entry.finishPosition === null ||
      (Number.isInteger(entry.finishPosition) && entry.finishPosition >= 1 && entry.finishPosition <= CHAMP_GRID_SIZE);
    const expected = finishValid ? expectedPointsForFinish(entry.finishPosition) : -1;
    if (!finishValid || entry.pointsEarned !== expected || entry.finished !== (entry.finishPosition !== null)) {
      return seasonFail(season, 'champ-points-mismatch', {
        carIndex: entry.carIndex,
        expectedPoints: expected,
        pointsEarned: entry.pointsEarned,
      });
    }
  }

  // --- Mutação sobre clone (todos os gates passaram) ---
  const draft = cloneSeasonState(season);
  const draftRound = draft.rounds[roundNumber - 1] as RoundRecord;

  // Registro de piloto do jogador novo, em ordem de classificação (§5.3/M5).
  for (const entry of resolved) {
    if (entry.teamId !== CHAMP_PLAYER_TEAM_ID) continue;
    const known = draft.entrantRegistry.playerDriverRegistrations.some((r) => r.driverId === entry.driverId);
    if (!known) {
      const teamCarIndex = (entry as ResolvedRaceEntry).controller === 'player'
        ? classification.find((c) => c.carIndex === entry.carIndex)?.teamCarIndex
        : null;
      draft.entrantRegistry.playerDriverRegistrations.push({
        driverId: entry.driverId,
        namePtBr: entry.driverNamePtBr,
        firstTeamCarIndex: teamCarIndex === 0 || teamCarIndex === 1 ? teamCarIndex : null,
        firstRoundNumber: roundNumber,
      });
    }
  }

  accumulateRoundEntries(draft.driverStandings, draft.teamStandings, resolved);
  draft.driverStandings = assignDriverPositions(draft.driverStandings);
  draft.teamStandings = assignTeamPositions(draft.teamStandings);

  const summary: RoundResultSummary = {
    raceId: result.id,
    outcome: result.outcome,
    trackId: result.trackId ?? result.configSnapshot.track?.id ?? draftRound.trackId,
    startTickGlobal: result.startTickGlobal,
    endTickExclusive: result.endTickExclusive,
    totalTicksExecuted: result.totalTicksExecuted,
    winnerCarIndex: result.winnerCarIndex,
    entries: resolved.map((entry) => ({
      carIndex: entry.carIndex,
      driverId: entry.driverId,
      teamId: entry.teamId,
      driverNamePtBr: entry.driverNamePtBr,
      teamNamePtBr: entry.teamNamePtBr,
      classificationPosition: entry.classificationPosition,
      finishPosition: entry.finishPosition,
      finished: entry.finished,
      status: entry.status,
      retirementRuleId: entry.retirementRuleId,
      pointsEarned: entry.pointsEarned,
    })),
    driverStandingsAfter: toLiteDriverStandings(draft.driverStandings),
    teamStandingsAfter: toLiteTeamStandings(draft.teamStandings),
  };
  draftRound.resultApplied = true;
  draftRound.resultSummary = summary;
  return { ok: true, state: draft, summary };
}

// ---------------------------------------------------------------------------
// Booking / avanço de semana (§4.3 passos 5 e 7 — F3 entre eles)
// ---------------------------------------------------------------------------

export function markRoundBooked(season: SeasonState, roundNumber: number): SeasonResult {
  const round = season.rounds[roundNumber - 1];
  if (!round || round.roundNumber !== roundNumber) {
    return seasonFail(season, 'champ-round-out-of-sequence', { roundNumber });
  }
  if (!round.resultApplied) {
    return seasonFail(season, 'champ-round-not-applied', { roundNumber });
  }
  if (round.economyBooked) {
    return seasonFail(season, 'champ-round-already-applied', { roundNumber, field: 'economyBooked' });
  }
  const draft = cloneSeasonState(season);
  (draft.rounds[roundNumber - 1] as RoundRecord).economyBooked = true;
  return { ok: true, state: draft };
}

/**
 * Avança a rodada após `closeWeek` (F3): `weekIndexAfterClose` deve ser
 * `scheduledWeekIndex(r) + 1` (a semana seguinte à agendada). Na última
 * rodada, `status → 'awaiting-finalization'` com `nextRoundNumber = N + 1`.
 */
export function advanceRoundWeek(season: SeasonState, weekIndexAfterClose: number): SeasonResult {
  if (season.status !== 'in-progress') {
    return seasonFail(season, 'champ-season-not-in-progress', { status: season.status });
  }
  const roundNumber = season.nextRoundNumber;
  const round = season.rounds[roundNumber - 1];
  if (!round) {
    return seasonFail(season, 'champ-round-out-of-sequence', { roundNumber });
  }
  if (!round.economyBooked) {
    return seasonFail(season, 'champ-round-not-booked', { roundNumber });
  }
  if (weekIndexAfterClose !== round.scheduledWeekIndex + CHAMP_WEEKS_BETWEEN_ROUNDS) {
    return seasonFail(season, 'champ-week-mismatch', {
      expectedWeekIndex: round.scheduledWeekIndex + CHAMP_WEEKS_BETWEEN_ROUNDS,
      resultWeekIndex: weekIndexAfterClose,
    });
  }
  const draft = cloneSeasonState(season);
  const draftRound = draft.rounds[roundNumber - 1] as RoundRecord;
  draftRound.weekAdvanced = true;
  if (roundNumber >= draft.calendar.length) {
    draft.nextRoundNumber = draft.calendar.length + 1;
    draft.status = 'awaiting-finalization';
  } else {
    draft.nextRoundNumber = roundNumber + 1;
  }
  return { ok: true, state: draft };
}

/** Contexto da próxima rodada para montar o `RaceConfig` F4 (§4.3 passo 1). */
export function getNextRoundContext(season: SeasonState): NextRoundContext | null {
  if (season.status !== 'in-progress') return null;
  const round = season.rounds[season.nextRoundNumber - 1];
  if (!round) return null;
  return {
    roundNumber: round.roundNumber,
    trackId: round.trackId,
    scheduledWeekIndex: round.scheduledWeekIndex,
    raceConfigWeekIndex: round.scheduledWeekIndex,
  };
}

// ---------------------------------------------------------------------------
// Finalização e prêmio de campeonato (§7 — dinheiro é da F3)
// ---------------------------------------------------------------------------

export function freezeFinalStandings(season: SeasonState): SeasonResult {
  if (season.finalStandingsFrozen) {
    return seasonFail(season, 'champ-already-finalized', { field: 'finalStandingsFrozen' });
  }
  const allComplete =
    season.status === 'awaiting-finalization' &&
    season.rounds.length > 0 &&
    season.rounds.every((round) => round.weekAdvanced);
  if (!allComplete) {
    return seasonFail(season, 'champ-not-all-rounds-complete', { status: season.status });
  }
  const playerTeam = season.teamStandings.find((team) => team.teamId === CHAMP_PLAYER_TEAM_ID);
  if (!playerTeam) {
    return seasonFail(season, 'champ-entrant-mismatch', { field: 'teamStandings.playerTeam' });
  }
  const draft = cloneSeasonState(season);
  draft.finalStandingsFrozen = true;
  draft.finalPlayerPosition = playerTeam.championshipPosition;
  draft.finalPlayerPoints = playerTeam.pointsTotal;
  return { ok: true, state: draft };
}

export type BuildChampionshipBookingInputResult =
  | { ok: true; input: ChampionshipEconomyBookingInput }
  | { ok: false; issue: ChampionshipIssue };

/** Leitura pura: entrada do `bookChampionshipEconomy` (F3) a partir do congelado. */
export function buildChampionshipBookingInput(season: SeasonState): BuildChampionshipBookingInputResult {
  if (!season.finalStandingsFrozen || season.finalPlayerPosition === null || season.finalPlayerPoints === null) {
    return {
      ok: false,
      issue: { code: 'champ-final-not-frozen', messageParams: { field: 'finalStandingsFrozen' } },
    };
  }
  return {
    ok: true,
    input: {
      seasonYear: season.seasonYear,
      finalPosition: season.finalPlayerPosition,
      totalPoints: season.finalPlayerPoints,
    },
  };
}

export function markChampionshipBooked(season: SeasonState, mark: ChampionshipBookedMark): SeasonResult {
  if (!season.finalStandingsFrozen) {
    return seasonFail(season, 'champ-final-not-frozen', { field: 'finalStandingsFrozen' });
  }
  if (season.championshipBooked) {
    return seasonFail(season, 'champ-already-finalized', { field: 'championshipBooked' });
  }
  if (mark.finalPosition !== season.finalPlayerPosition) {
    return seasonFail(season, 'champ-final-position-mismatch', {
      expectedFinalPosition: season.finalPlayerPosition ?? -1,
      resultFinalPosition: mark.finalPosition,
    });
  }
  if (!isNonNegativeInteger(mark.bookedWeekIndex)) {
    return seasonFail(season, 'champ-invalid-week', {
      field: 'bookedWeekIndex',
      value: String(mark.bookedWeekIndex),
    });
  }
  const draft = cloneSeasonState(season);
  draft.championshipBooked = true;
  draft.status = 'finished';
  return { ok: true, state: draft };
}

// ---------------------------------------------------------------------------
// Validação de save (§8.2 — leitura pura, sem reparo)
// ---------------------------------------------------------------------------

function driverRecordEquals(a: DriverStandingRecord, b: DriverStandingRecord): boolean {
  return (
    a.driverId === b.driverId &&
    a.driverNamePtBr === b.driverNamePtBr &&
    a.teamIdLast === b.teamIdLast &&
    a.pointsTotal === b.pointsTotal &&
    a.starts === b.starts &&
    a.finishes === b.finishes &&
    a.dnfs === b.dnfs &&
    a.bestFinishPosition === b.bestFinishPosition &&
    a.lastRoundPoints === b.lastRoundPoints &&
    a.championshipPosition === b.championshipPosition &&
    a.positionCounts.length === b.positionCounts.length &&
    a.positionCounts.every((value, index) => value === b.positionCounts[index])
  );
}

function teamRecordEquals(a: TeamStandingRecord, b: TeamStandingRecord): boolean {
  return (
    a.teamId === b.teamId &&
    a.teamNamePtBr === b.teamNamePtBr &&
    a.isPlayerTeam === b.isPlayerTeam &&
    a.pointsTotal === b.pointsTotal &&
    a.starts === b.starts &&
    a.finishes === b.finishes &&
    a.dnfs === b.dnfs &&
    a.bestFinishPosition === b.bestFinishPosition &&
    a.lastRoundPoints === b.lastRoundPoints &&
    a.championshipPosition === b.championshipPosition &&
    a.positionCounts.length === b.positionCounts.length &&
    a.positionCounts.every((value, index) => value === b.positionCounts[index])
  );
}

function liteEquals(
  a: readonly { id: string; position: number; points: number }[],
  b: readonly { id: string; position: number; points: number }[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index] as { id: string; position: number; points: number };
      return entry.id === other.id && entry.position === other.position && entry.points === other.points;
    })
  );
}

/**
 * Valida um `SeasonState` qualquer (tipicamente vindo do JSON do save)
 * contra o invariante `standings == recompute(history, registry)` e as
 * coerências estruturais do §8.2. Nunca lança; nunca repara.
 */
export function validateSeasonState(value: unknown): SeasonStateValidation {
  const issues: ChampionshipIssue[] = [];
  const incoherent = (field: string, extra: ChampionshipIssue['messageParams'] = {}): void => {
    issues.push({ code: 'champ-save-incoherent', messageParams: { field, ...extra } });
  };
  if (typeof value !== 'object' || value === null) {
    return { ok: false, issues: [{ code: 'champ-save-incoherent', messageParams: { field: 'season' } }] };
  }
  const season = value as SeasonState;

  if (season.schemaVersion !== 1 || season.contractVersion !== CHAMP_CONTRACT_VERSION) {
    incoherent('schemaVersion');
  }
  if (!isPositiveInteger(season.seasonYear)) incoherent('seasonYear');
  const validStatuses = ['not-started', 'in-progress', 'awaiting-finalization', 'finished'];
  if (!validStatuses.includes(season.status)) incoherent('status');
  if (!Array.isArray(season.calendar) || !Array.isArray(season.rounds)) {
    incoherent('calendar/rounds');
    return { ok: false, issues };
  }
  if (season.calendar.length !== season.rounds.length) incoherent('calendar.length!=rounds.length');
  if (season.calendar.length > 0) {
    const calendarIssue = validateCalendar(season.calendar);
    if (calendarIssue) issues.push(calendarIssue);
  }

  const registry = season.entrantRegistry as EntrantRegistry | undefined;
  const registryWellFormed =
    !!registry &&
    registry.playerTeamId === CHAMP_PLAYER_TEAM_ID &&
    Array.isArray(registry.aiTeams) &&
    Array.isArray(registry.playerDriverRegistrations);
  if (!registryWellFormed) {
    incoherent('entrantRegistry');
    return { ok: false, issues };
  }

  const started = season.status !== 'not-started';
  if (!started) {
    if (season.calendar.length !== 0 || season.rounds.length !== 0) incoherent('not-started.withCalendar');
    if (season.seasonStartWeekIndex !== null) incoherent('not-started.seasonStartWeekIndex');
    if (season.nextRoundNumber !== 1) incoherent('not-started.nextRoundNumber');
    if (season.driverStandings.length !== 0 || season.teamStandings.length !== 0) {
      incoherent('not-started.standings');
    }
  } else {
    if (!isNonNegativeInteger(season.seasonStartWeekIndex)) incoherent('seasonStartWeekIndex');
    if (registry.aiTeams.length !== CHAMP_AI_TEAM_COUNT) incoherent('entrantRegistry.aiTeams.length');
    const mapFromTeams: Record<string, string> = {};
    for (const team of registry.aiTeams) {
      for (const driverId of team.driverIds ?? []) mapFromTeams[driverId] = team.teamId;
    }
    const registeredMap = registry.aiDriverTeamById ?? {};
    const mapKeys = Object.keys(mapFromTeams).sort();
    const registeredKeys = Object.keys(registeredMap).sort();
    if (
      mapKeys.length !== registeredKeys.length ||
      mapKeys.some((key, index) => key !== registeredKeys[index] || mapFromTeams[key] !== registeredMap[key])
    ) {
      incoherent('entrantRegistry.aiDriverTeamById');
    }
  }

  // Agenda aritmética + flags + coerência de nextRoundNumber (§2.3/§4.2).
  let weekAdvancedCount = 0;
  let seenUnapplied = false;
  season.rounds.forEach((round, index) => {
    if (!round || round.roundNumber !== index + 1) incoherent(`rounds[${index}].roundNumber`);
    const calendarRound = season.calendar[index];
    if (calendarRound && (!round || round.trackId !== calendarRound.trackId || round.namePtBr !== calendarRound.namePtBr)) {
      incoherent(`rounds[${index}].calendarMismatch`);
    }
    if (
      round &&
      isNonNegativeInteger(season.seasonStartWeekIndex) &&
      round.scheduledWeekIndex !==
        season.seasonStartWeekIndex + index * CHAMP_WEEKS_BETWEEN_ROUNDS
    ) {
      incoherent(`rounds[${index}].scheduledWeekIndex`);
    }
    if (!round) return;
    if (round.weekAdvanced) weekAdvancedCount += 1;
    if (round.weekAdvanced && !round.economyBooked) incoherent(`rounds[${index}].flags`);
    if (round.economyBooked && !round.resultApplied) incoherent(`rounds[${index}].flags`);
    if ((round.resultSummary !== null) !== round.resultApplied) incoherent(`rounds[${index}].resultSummary`);
    if (seenUnapplied && round.resultApplied) incoherent(`rounds[${index}].outOfSequenceApplied`);
    if (!round.resultApplied) seenUnapplied = true;
  });
  if (started) {
    const expectedNext =
      season.status === 'in-progress' ? weekAdvancedCount + 1 : season.calendar.length + 1;
    if (season.nextRoundNumber !== expectedNext) {
      incoherent('nextRoundNumber', { expectedNext, nextRoundNumber: season.nextRoundNumber });
    }
    if (season.status !== 'in-progress') {
      if (season.rounds.some((round) => !round.weekAdvanced)) incoherent('finalizedRound.weekAdvanced');
    }
  }

  // finalPlayer* ⇔ finalStandingsFrozen; finished ⇒ booked (§7/§8.2).
  if (season.finalStandingsFrozen) {
    if (!isPositiveInteger(season.finalPlayerPosition) || !isNonNegativeInteger(season.finalPlayerPoints)) {
      incoherent('finalPlayer*');
    }
  } else if (season.finalPlayerPosition !== null || season.finalPlayerPoints !== null) {
    incoherent('finalPlayer*.withoutFreeze');
  }
  if (season.championshipBooked && (!season.finalStandingsFrozen || season.status !== 'finished')) {
    incoherent('championshipBooked');
  }
  if (season.status === 'finished' && !season.championshipBooked) incoherent('finished.withoutBooking');

  // Histórico: pontos conferem com a tabela e lite bate com o recompute parcial.
  const history = getAppliedRoundSummaries(season);
  for (let historyIndex = 0; historyIndex < history.length; historyIndex += 1) {
    const summary = history[historyIndex] as RoundResultSummary;
    if (!Array.isArray(summary.entries) || summary.entries.length !== CHAMP_GRID_SIZE) {
      incoherent('history.entries.length', { raceId: summary.raceId });
      continue;
    }
    for (const entry of summary.entries) {
      if (
        entry.pointsEarned !== expectedPointsForFinish(entry.finishPosition) ||
        entry.finished !== (entry.finishPosition !== null)
      ) {
        incoherent('history.points', { raceId: summary.raceId, carIndex: entry.carIndex });
      }
    }
    // Semeadura parcial: só pilotos do jogador já registrados até esta
    // rodada (substitutos posteriores não existiam no lite da rodada).
    const partialRegistry: EntrantRegistry = {
      ...registry,
      playerDriverRegistrations: registry.playerDriverRegistrations.filter(
        (registration) => registration.firstRoundNumber <= historyIndex + 1,
      ),
    };
    const partial = recomputeStandings(history.slice(0, historyIndex + 1), partialRegistry);
    if (
      !liteEquals(summary.driverStandingsAfter ?? [], toLiteDriverStandings(partial.driverStandings)) ||
      !liteEquals(summary.teamStandingsAfter ?? [], toLiteTeamStandings(partial.teamStandings))
    ) {
      incoherent('history.standingsAfter', { raceId: summary.raceId });
    }
  }

  // Invariante central: standings persistidos == recompute(history, registry).
  if (Array.isArray(season.driverStandings) && Array.isArray(season.teamStandings)) {
    const recomputed = recomputeStandings(history, registry);
    const driversMatch =
      season.driverStandings.length === recomputed.driverStandings.length &&
      season.driverStandings.every((record, index) =>
        driverRecordEquals(record, recomputed.driverStandings[index] as DriverStandingRecord),
      );
    const teamsMatch =
      season.teamStandings.length === recomputed.teamStandings.length &&
      season.teamStandings.every((record, index) =>
        teamRecordEquals(record, recomputed.teamStandings[index] as TeamStandingRecord),
      );
    if (!driversMatch) incoherent('driverStandings!=recompute');
    if (!teamsMatch) incoherent('teamStandings!=recompute');
  } else {
    incoherent('standings');
  }

  return { ok: issues.length === 0, issues };
}
