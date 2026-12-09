/**
 * Racing Forge — F5 Campeonato: standings determinísticos (spec §3/§6).
 * ZERO RNG/relógio. Pontos são somados do histórico (`pointsEarned` já validado
 * no apply); esta camada nunca recalcula pontos a partir de posição além da
 * conferência de tabela feita no apply/recompute.
 *
 * Ordem canônica dos arrays `driverStandings`/`teamStandings`: sempre ordenados
 * por `championshipPosition` asc após cada recomputação. É isso que torna
 * `standings == recompute(history)` comparável campo a campo.
 */
import {
  CHAMP_POINTS_POSITIONS,
  CHAMP_POINTS_TOP6,
  CHAMP_PLAYER_TEAM_ID,
  type ChampionshipIssue,
  type ChampionshipIssueCode,
  type ChampionshipPositionCounts,
  type DriverStandingRecord,
  type EntrantRegistry,
  type LiteStandingEntry,
  type RoundHistoryEntry,
  type RoundResultSummary,
  type SeasonState,
  type TeamStandingRecord,
} from './contracts';

export function champIssue(
  code: ChampionshipIssueCode,
  messageParams: ChampionshipIssue['messageParams'] = {},
): ChampionshipIssue {
  return { code, messageParams };
}

export type SeasonResult<T = object> =
  | ({ ok: true; state: SeasonState } & T)
  | { ok: false; issue: ChampionshipIssue; state: SeasonState };

export function seasonFail<T>(
  state: SeasonState,
  code: ChampionshipIssueCode,
  messageParams: ChampionshipIssue['messageParams'] = {},
): SeasonResult<T> {
  return { ok: false, issue: champIssue(code, messageParams), state };
}

/** Clone profundo de dado plano serializável (ordem de arrays preservada). */
export function cloneSeasonState(state: SeasonState): SeasonState {
  return JSON.parse(JSON.stringify(state)) as SeasonState;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Pontos esperados da tabela para uma posição de chegada (DNF = 0). */
export function expectedPointsForFinish(finishPosition: number | null): number {
  if (finishPosition === null || finishPosition < 1 || finishPosition > CHAMP_POINTS_POSITIONS) return 0;
  return CHAMP_POINTS_TOP6[finishPosition - 1] as number;
}

function zeroCounts(): ChampionshipPositionCounts {
  return [0, 0, 0, 0, 0, 0];
}

export function createZeroDriverStanding(
  driverId: string,
  driverNamePtBr: string,
  teamIdLast: string,
): DriverStandingRecord {
  return {
    driverId,
    driverNamePtBr,
    teamIdLast,
    pointsTotal: 0,
    positionCounts: zeroCounts(),
    starts: 0,
    finishes: 0,
    dnfs: 0,
    bestFinishPosition: null,
    lastRoundPoints: 0,
    championshipPosition: 1,
  };
}

export function createZeroTeamStanding(
  teamId: string,
  teamNamePtBr: string,
  isPlayerTeam: boolean,
): TeamStandingRecord {
  return {
    teamId,
    teamNamePtBr,
    isPlayerTeam,
    pointsTotal: 0,
    positionCounts: zeroCounts(),
    starts: 0,
    finishes: 0,
    dnfs: 0,
    bestFinishPosition: null,
    lastRoundPoints: 0,
    championshipPosition: 1,
  };
}

// ---------------------------------------------------------------------------
// Cadeia de desempate (§3.2): pontos desc → countback 1º→6º desc → finishes
// desc → bestFinishPosition asc (null por último) → id asc (code unit).
// ---------------------------------------------------------------------------

function compareBestFinish(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function compareById(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface StandingCounters {
  pointsTotal: number;
  positionCounts: ChampionshipPositionCounts;
  finishes: number;
  bestFinishPosition: number | null;
}

function compareCounters(a: StandingCounters, b: StandingCounters): number {
  if (a.pointsTotal !== b.pointsTotal) return b.pointsTotal - a.pointsTotal;
  for (let i = 0; i < CHAMP_POINTS_POSITIONS; i += 1) {
    const diff = (b.positionCounts[i] as number) - (a.positionCounts[i] as number);
    if (diff !== 0) return diff;
  }
  if (a.finishes !== b.finishes) return b.finishes - a.finishes;
  return compareBestFinish(a.bestFinishPosition, b.bestFinishPosition);
}

export function compareDriverStandings(a: DriverStandingRecord, b: DriverStandingRecord): number {
  const byCounters = compareCounters(a, b);
  if (byCounters !== 0) return byCounters;
  return compareById(a.driverId, b.driverId);
}

export function compareTeamStandings(a: TeamStandingRecord, b: TeamStandingRecord): number {
  const byCounters = compareCounters(a, b);
  if (byCounters !== 0) return byCounters;
  return compareById(a.teamId, b.teamId);
}

/**
 * Atribui `championshipPosition` 1..N pela cadeia §3.2 e devolve um NOVO array
 * ordenado por posição (records são os mesmos objetos recebidos).
 */
export function assignDriverPositions(records: DriverStandingRecord[]): DriverStandingRecord[] {
  const sorted = [...records].sort(compareDriverStandings);
  sorted.forEach((record, index) => {
    record.championshipPosition = index + 1;
  });
  return sorted;
}

export function assignTeamPositions(records: TeamStandingRecord[]): TeamStandingRecord[] {
  const sorted = [...records].sort(compareTeamStandings);
  sorted.forEach((record, index) => {
    record.championshipPosition = index + 1;
  });
  return sorted;
}

// ---------------------------------------------------------------------------
// Semente de standings a partir do registro congelado (criação §4.4)
// ---------------------------------------------------------------------------

/**
 * Standings zerados de todos os registrados (AI + pilotos do jogador da
 * criação), já com posições derivadas. Nomes de pilotos AI ainda não têm
 * exposição na corrida: usa-se o `driverId` como nome provisório até a
 * primeira aparição, quando o snapshot da corrida o substitui (§5.1/§6.2) —
 * o recompute semeado faz exatamente o mesmo, preservando o invariante §6.3.
 */
export function buildSeedStandings(registry: EntrantRegistry): {
  driverStandings: DriverStandingRecord[];
  teamStandings: TeamStandingRecord[];
} {
  const drivers: DriverStandingRecord[] = [];
  for (const team of registry.aiTeams) {
    for (const driverId of team.driverIds) {
      drivers.push(createZeroDriverStanding(driverId, driverId, team.teamId));
    }
  }
  for (const registration of registry.playerDriverRegistrations) {
    drivers.push(
      createZeroDriverStanding(
        registration.driverId,
        registration.namePtBr,
        CHAMP_PLAYER_TEAM_ID,
      ),
    );
  }

  // Registro vazio = temporada ainda não iniciada (estado not-started).
  // Não semear a equipe do jogador sem inscritos para preservar o invariante
  // CHAMP-D3/D9: recompute(history vazio, registry vazio) == standings vazios.
  const hasRegisteredEntrants =
    registry.aiTeams.length > 0 || registry.playerDriverRegistrations.length > 0;
  const teams: TeamStandingRecord[] = [];
  if (hasRegisteredEntrants) {
    teams.push(
      createZeroTeamStanding(
        CHAMP_PLAYER_TEAM_ID,
        registry.playerTeamNamePtBr,
        true,
      ),
    );
    for (const team of registry.aiTeams) {
      teams.push(createZeroTeamStanding(team.teamId, team.namePtBr, false));
    }
  }

  return {
    driverStandings: assignDriverPositions(drivers),
    teamStandings: assignTeamPositions(teams),
  };
}

// ---------------------------------------------------------------------------
// Acúmulo de uma rodada (núcleo compartilhado por apply e recompute)
// ---------------------------------------------------------------------------

export interface ResolvedHistoryEntryInput {
  carIndex: number;
  driverId: string;
  teamId: string;
  driverNamePtBr: string;
  teamNamePtBr: string;
  classificationPosition: number;
  finishPosition: number | null;
  finished: boolean;
  status: RoundHistoryEntry['status'];
  retirementRuleId: RoundHistoryEntry['retirementRuleId'];
  pointsEarned: number;
}

/**
 * Acumula as entradas de UMA rodada sobre os arrays dados (mutação dos
 * records). `lastRoundPoints` é zerado para todos antes do acúmulo (quem não
 * largou a rodada fica com 0). Na primeira aparição de um piloto/equipe
 * (`starts == 0` antes), o nome passa a ser o do snapshot daquela corrida.
 * Não atribui posições: o chamador roda `assign*Positions` ao fim (§3.2).
 */
export function accumulateRoundEntries(
  driverStandings: DriverStandingRecord[],
  teamStandings: TeamStandingRecord[],
  entries: readonly ResolvedHistoryEntryInput[],
): void {
  for (const record of driverStandings) record.lastRoundPoints = 0;
  for (const record of teamStandings) record.lastRoundPoints = 0;

  for (const entry of entries) {
    let driver = driverStandings.find((r) => r.driverId === entry.driverId);
    if (!driver) {
      driver = createZeroDriverStanding(entry.driverId, entry.driverNamePtBr, entry.teamId);
      driverStandings.push(driver);
    }
    let team = teamStandings.find((r) => r.teamId === entry.teamId);
    if (!team) {
      team = createZeroTeamStanding(
        entry.teamId,
        entry.teamNamePtBr,
        entry.teamId === CHAMP_PLAYER_TEAM_ID,
      );
      teamStandings.push(team);
    }

    const driverFirstAppearance = driver.starts === 0;
    const teamFirstAppearance = team.starts === 0;
    if (driverFirstAppearance && entry.driverNamePtBr !== '') {
      driver.driverNamePtBr = entry.driverNamePtBr;
    }
    if (teamFirstAppearance && entry.teamNamePtBr !== '') {
      team.teamNamePtBr = entry.teamNamePtBr;
    }

    driver.starts += 1;
    team.starts += 1;
    driver.teamIdLast = entry.teamId;
    driver.pointsTotal += entry.pointsEarned;
    team.pointsTotal += entry.pointsEarned;
    driver.lastRoundPoints += entry.pointsEarned;
    team.lastRoundPoints += entry.pointsEarned;

    if (entry.finished && entry.finishPosition !== null) {
      driver.finishes += 1;
      team.finishes += 1;
      if (entry.finishPosition >= 1 && entry.finishPosition <= CHAMP_POINTS_POSITIONS) {
        const bump = (counts: ChampionshipPositionCounts, position: number): ChampionshipPositionCounts => {
          const next = [...counts] as unknown as number[];
          next[position - 1] = (next[position - 1] as number) + 1;
          return next as unknown as ChampionshipPositionCounts;
        };
        driver.positionCounts = bump(driver.positionCounts, entry.finishPosition);
        team.positionCounts = bump(team.positionCounts, entry.finishPosition);
      }
      driver.bestFinishPosition =
        driver.bestFinishPosition === null
          ? entry.finishPosition
          : Math.min(driver.bestFinishPosition, entry.finishPosition);
      team.bestFinishPosition =
        team.bestFinishPosition === null
          ? entry.finishPosition
          : Math.min(team.bestFinishPosition, entry.finishPosition);
    } else {
      driver.dnfs += 1;
      team.dnfs += 1;
    }
  }
}

export function toLiteDriverStandings(records: readonly DriverStandingRecord[]): LiteStandingEntry[] {
  return records.map((r) => ({ id: r.driverId, position: r.championshipPosition, points: r.pointsTotal }));
}

export function toLiteTeamStandings(records: readonly TeamStandingRecord[]): LiteStandingEntry[] {
  return records.map((r) => ({ id: r.teamId, position: r.championshipPosition, points: r.pointsTotal }));
}

export interface RecomputedStandings {
  driverStandings: DriverStandingRecord[];
  teamStandings: TeamStandingRecord[];
}

/**
 * Recompute puro do histórico (§6.3): refaz counters e posições do zero,
 * rodadas na ordem do array e entradas na ordem gravada.
 *
 * - Com `entrantRegistry` (uso de `validateSeasonState`): semeia com os
 *   registrados na criação — pilotos/equipes ainda sem corrida aparecem
 *   zerados, igual ao estado criado. É a forma que sustenta o invariante
 *   `standings == recompute(history, registry)` em qualquer instante.
 * - Sem registro: descobre pilotos/equipes pela primeira aparição no
 *   histórico (nomes do snapshot gravado). Após a rodada 1 (20 carros) o
 *   resultado coincide com a forma semeada para quem já largou.
 */
export function recomputeStandings(
  history: readonly RoundResultSummary[],
  entrantRegistry?: EntrantRegistry,
): RecomputedStandings {
  const seeded = entrantRegistry
    ? buildSeedStandings(entrantRegistry)
    : { driverStandings: [] as DriverStandingRecord[], teamStandings: [] as TeamStandingRecord[] };
  let drivers = seeded.driverStandings;
  let teams = seeded.teamStandings;
  for (const summary of history) {
    accumulateRoundEntries(drivers, teams, summary.entries);
    drivers = assignDriverPositions(drivers);
    teams = assignTeamPositions(teams);
  }
  return { driverStandings: drivers, teamStandings: teams };
}

// ---------------------------------------------------------------------------
// Leituras (cópias; o chamador nunca muta o estado por elas)
// ---------------------------------------------------------------------------

export function getDriverStandings(season: SeasonState): DriverStandingRecord[] {
  return season.driverStandings.map((r) => ({
    ...r,
    positionCounts: [...r.positionCounts] as ChampionshipPositionCounts,
  }));
}

export function getTeamStandings(season: SeasonState): TeamStandingRecord[] {
  return season.teamStandings.map((r) => ({
    ...r,
    positionCounts: [...r.positionCounts] as ChampionshipPositionCounts,
  }));
}

/** Históricos lite das rodadas aplicadas, em ordem de rodada (fonte do recompute). */
export function getAppliedRoundSummaries(season: SeasonState): RoundResultSummary[] {
  const summaries: RoundResultSummary[] = [];
  for (const round of season.rounds) {
    if (round.resultSummary !== null) summaries.push(round.resultSummary);
  }
  return summaries;
}
