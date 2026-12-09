/**
 * Racing Forge — F5 Campeonato / Progressão / Save 1985: contratos de dados
 * (referência para rf-sim/rf-ui).
 *
 * FONTES: `Racing-Forge-plano-execucao.txt` (F5) + `docs/f5-championship-spec.md`
 * + contratos F4 (`RaceResult`/`RaceResultEntry`) e F3 (bookings, `closeWeek`).
 * ESCOPO: SOMENTE tipos, interfaces e constantes/tabelas de contrato.
 *   - Sem lógica de simulação, sem funções de cálculo, sem UI.
 *   - rf-sim copia este arquivo para `src/sim/season/contracts.ts` e troca os
 *     imports abaixo para os caminhos relativos corretos a partir de src/
 *     (`../race/contracts`, `../economy/contracts`).
 *   - `TODO_BALANCEAMENTO`: estimativa inicial a calibrar; mudar qualquer valor
 *     exige spec + contrato + testes golden no mesmo passo.
 *
 * REGRA DE OURO (determinismo): pontos são INTEIROS da tabela 9-6-4-3-2-1 e só
 * de quem termina (`finishPosition` F4); standings são counters persistidos com
 * recompute a partir do histórico lite; desempates são cadeias fixas terminadas
 * por id asc — nunca RNG/relógio. Dinheiro NÃO vive aqui: prêmio de campeonato
 * é lançado pela F3 a partir de `ChampionshipEconomyBookingInput` (spec §3.3).
 */
import type { RaceResult, RaceResultEntry } from '../src/sim/race/contracts';
import type {
  ChampionshipEconomyBookingInput,
  EconomyState,
} from '../src/sim/economy/contracts';

/** Versão do contrato de campeonato (F5). Incrementar junto com a spec. */
export const CHAMP_CONTRACT_VERSION = 1;

/** Era inicial travada no plano. */
export const CHAMP_ERA_YEAR = 1985;

/**
 * Pontuação da era (top 6). DEVE ser idêntica a `POINTS_TOP6` em
 * `src/core/state.ts`, `RACE_POINTS_TOP6` (F4) e `ECONOMY_POINTS_TOP6` (F3).
 * Pontos NÃO são dólares: o prêmio usa as tabelas da F3.
 */
export const CHAMP_POINTS_TOP6 = [9, 6, 4, 3, 2, 1] as const;

/** Nº de posições que pontuam (comprimento de `CHAMP_POINTS_TOP6`). */
export const CHAMP_POINTS_POSITIONS = 6;

/** Tamanho mínimo/máximo de um calendário aceito na criação (spec §2.2). */
export const CHAMP_MIN_ROUNDS = 1;
export const CHAMP_MAX_ROUNDS = 24;

/** Tamanho do calendário MVP 1985 (semente abaixo). */
export const CHAMP_MVP_ROUNDS = 16;

/** Semanas entre rodadas no MVP (cadência fixa — spec §2.3). TODO_BALANCEAMENTO */
export const CHAMP_WEEKS_BETWEEN_ROUNDS = 1;

/** Grid da F4: exatamente 20 carros (10 equipes × 2 pilotos). */
export const CHAMP_GRID_SIZE = 20;
export const CHAMP_TEAM_SIZE = 2;
export const CHAMP_TEAM_COUNT = 10;
/** Equipes AI no registro congelado (a do jogador é a 10ª). */
export const CHAMP_AI_TEAM_COUNT = 9;

/** `teamId` estável da equipe do jogador dentro do campeonato (spec §5.3). */
export const CHAMP_PLAYER_TEAM_ID = 'player-team';

// ---------------------------------------------------------------------------
// 1) Calendário (dado de catálogo congelado na criação — spec §2.2)
// ---------------------------------------------------------------------------

/** Definição de uma rodada do calendário (entrada de `src/data/season.json`). */
export interface CalendarRoundDefinition {
  /** 1-based, contíguo 1..N, na ordem do array (nunca reordenar silenciosamente). */
  roundNumber: number;
  /** Chave em `src/data/tracks.json` (existência é gate F4 ao montar a corrida). */
  trackId: string;
  /** Nome genérico PT-BR do GP, sem marca/licença. */
  namePtBr: string;
}

/**
 * Calendário-semente MVP 1985 (16 rodadas genéricas) — rf-sim move para
 * `src/data/season.json` (v2) mantendo IDs/valores. `trackId`s são referências:
 * rf-sim deve criar as definições correspondentes em `tracks.json`; enquanto
 * ausentes, a montagem da corrida falha no gate de pista da F4 (§2.2/M7).
 */
export const CHAMPIONSHIP_CALENDAR_SEED_1985_MVP: readonly CalendarRoundDefinition[] = [
  { roundNumber: 1, trackId: 'circuito-atlantico', namePtBr: 'Grande Prêmio do Atlântico' },
  { roundNumber: 2, trackId: 'circuito-serra', namePtBr: 'Grande Prêmio da Serra' },
  { roundNumber: 3, trackId: 'circuito-porto', namePtBr: 'Grande Prêmio do Porto' },
  { roundNumber: 4, trackId: 'circuito-verde', namePtBr: 'Grande Prêmio Verde' },
  { roundNumber: 5, trackId: 'circuito-deserto', namePtBr: 'Grande Prêmio do Deserto' },
  { roundNumber: 6, trackId: 'circuito-norte', namePtBr: 'Grande Prêmio do Norte' },
  { roundNumber: 7, trackId: 'circuito-capital', namePtBr: 'Grande Prêmio da Capital' },
  { roundNumber: 8, trackId: 'circuito-litoral', namePtBr: 'Grande Prêmio do Litoral' },
  { roundNumber: 9, trackId: 'circuito-montanha', namePtBr: 'Grande Prêmio da Montanha' },
  { roundNumber: 10, trackId: 'circuito-vale', namePtBr: 'Grande Prêmio do Vale' },
  { roundNumber: 11, trackId: 'circuito-sul', namePtBr: 'Grande Prêmio do Sul' },
  { roundNumber: 12, trackId: 'circuito-central', namePtBr: 'Grande Prêmio Central' },
  { roundNumber: 13, trackId: 'circuito-floresta', namePtBr: 'Grande Prêmio da Floresta' },
  { roundNumber: 14, trackId: 'circuito-ilha', namePtBr: 'Grande Prêmio da Ilha' },
  { roundNumber: 15, trackId: 'circuito-planalto', namePtBr: 'Grande Prêmio do Planalto' },
  { roundNumber: 16, trackId: 'circuito-encerramento', namePtBr: 'Grande Prêmio de Encerramento' },
] as const; // TODO_BALANCEAMENTO (nomes/ordem de catálogo; rf-sim pode ajustar com revisão)

// ---------------------------------------------------------------------------
// 2) Registro de entrantes (congelado na criação — spec §4.4/§5.3)
// ---------------------------------------------------------------------------

/** Uma equipe AI do registro congelado (2 pilotos de catálogo, nomes genéricos). */
export interface AiTeamRegistration {
  teamId: string; // estável de catálogo
  namePtBr: string;
  driverIds: readonly [string, string]; // exatamente 2, únicos
}

/** Piloto do jogador presente na criação ou registrado em aparição (M5). */
export interface PlayerDriverRegistration {
  driverId: string; // id F3 do piloto
  namePtBr: string; // nome da primeira aparição (snapshot)
  /** `teamCarIndex` da primeira aparição; null se veio da criação sem corrida ainda. */
  firstTeamCarIndex: 0 | 1 | null;
  /** Rodada da primeira aparição; 0 antes da primeira corrida. */
  firstRoundNumber: number;
}

/**
 * Registro congelado de entrantes. As equipes/pilotos AI nunca mudam após a
 * criação; só `playerDriverRegistrations` cresce (substituição de piloto).
 */
export interface EntrantRegistry {
  playerTeamId: typeof CHAMP_PLAYER_TEAM_ID;
  /** Nome da equipe do jogador na criação (exibição; o histórico usa o da corrida). */
  playerTeamNamePtBr: string;
  aiTeams: AiTeamRegistration[]; // exatamente CHAMP_AI_TEAM_COUNT, ordem de catálogo
  /** `driverId` AI → `teamId` (resolução de equipe de construtores, spec §5.3). */
  aiDriverTeamById: Record<string, string>;
  playerDriverRegistrations: PlayerDriverRegistration[];
}

/**
 * Catálogo-semente de entrantes AI do MVP (9 equipes × 2 pilotos, nomes
 * fictícios genéricos) — rf-sim move para `src/data/*` mantendo IDs/valores.
 * Atributos de pilotagem e perfis de estratégia AI são dado F4 de rf-sim;
 * aqui vivem só identidade/equipe.
 */
export const CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP: readonly AiTeamRegistration[] = [
  { teamId: 'ai-team-aurora', namePtBr: 'Equipe Aurora', driverIds: ['ai-pilot-aurora-1', 'ai-pilot-aurora-2'] },
  { teamId: 'ai-team-vetor', namePtBr: 'Equipe Vetor', driverIds: ['ai-pilot-vetor-1', 'ai-pilot-vetor-2'] },
  { teamId: 'ai-team-montanha', namePtBr: 'Equipe Montanha', driverIds: ['ai-pilot-montanha-1', 'ai-pilot-montanha-2'] },
  { teamId: 'ai-team-prisma', namePtBr: 'Equipe Prisma', driverIds: ['ai-pilot-prisma-1', 'ai-pilot-prisma-2'] },
  { teamId: 'ai-team-horizonte', namePtBr: 'Equipe Horizonte', driverIds: ['ai-pilot-horizonte-1', 'ai-pilot-horizonte-2'] },
  { teamId: 'ai-team-atlantica', namePtBr: 'Equipe Atlântica', driverIds: ['ai-pilot-atlantica-1', 'ai-pilot-atlantica-2'] },
  { teamId: 'ai-team-vulcano', namePtBr: 'Equipe Vulcano', driverIds: ['ai-pilot-vulcano-1', 'ai-pilot-vulcano-2'] },
  { teamId: 'ai-team-orion', namePtBr: 'Equipe Órion', driverIds: ['ai-pilot-orion-1', 'ai-pilot-orion-2'] },
  { teamId: 'ai-team-ciclone', namePtBr: 'Equipe Ciclone', driverIds: ['ai-pilot-ciclone-1', 'ai-pilot-ciclone-2'] },
] as const; // TODO_BALANCEAMENTO (catálogo; nomes/IDs genéricos, sem marcas)

// ---------------------------------------------------------------------------
// 3) Standings (counters persistidos; ordem = cadeia da spec §3.2)
// ---------------------------------------------------------------------------

/**
 * Contadores de posição: índice 0 = vitórias (1º) … índice 5 = 6º lugares.
 * Comprimento exatamente `CHAMP_POINTS_POSITIONS` (6).
 */
export type ChampionshipPositionCounts = readonly [
  number, number, number, number, number, number,
];

/** Classificação de um piloto (counters seguem o piloto, mesmo se trocar de equipe). */
export interface DriverStandingRecord {
  driverId: string;
  driverNamePtBr: string; // primeira aparição/criação (exibição)
  /** Equipe da última aparição ( exibição; counters passados não migram). */
  teamIdLast: string;
  pointsTotal: number; // inteiro ≥ 0
  positionCounts: ChampionshipPositionCounts;
  starts: number; // corridas largadas (entradas classificadas)
  finishes: number; // terminou (`finishPosition ≠ null`)
  dnfs: number; // starts − finishes
  /** Menor `finishPosition` histórico; null se nunca terminou. */
  bestFinishPosition: number | null;
  /** Pontos na última rodada aplicada (0 antes da primeira). */
  lastRoundPoints: number;
  /** 1..20, recomputado a cada apply pela cadeia §3.2 (drift = permutação). */
  championshipPosition: number;
}

/** Classificação de uma equipe (counters = pontos creditados **enquanto** na equipe). */
export interface TeamStandingRecord {
  teamId: string; // 'player-team' ou id AI do registro
  teamNamePtBr: string;
  isPlayerTeam: boolean;
  pointsTotal: number; // inteiro ≥ 0
  positionCounts: ChampionshipPositionCounts;
  starts: number; // largadas de carro (2 por rodada disputada)
  finishes: number;
  dnfs: number;
  bestFinishPosition: number | null;
  lastRoundPoints: number;
  /** 1..10, recomputado a cada apply pela mesma cadeia (§3.2). */
  championshipPosition: number;
}

/** Linha lite de standings no histórico (auditoria/UI; sem recomputar na tela). */
export interface LiteStandingEntry {
  /** `driverId` (pilotos) ou `teamId` (equipes), conforme a lista. */
  id: string;
  position: number;
  points: number;
}

// ---------------------------------------------------------------------------
// 4) Histórico lite por rodada (fonte do recompute — spec §6)
// ---------------------------------------------------------------------------

/** Entrada classificada de uma rodada, já com equipe resolvida (§5.3). */
export interface RoundHistoryEntry {
  carIndex: number;
  driverId: string;
  teamId: string; // resolvido no apply e congelado aqui (recompute nunca re-resolve)
  driverNamePtBr: string; // snapshot da corrida
  teamNamePtBr: string; // snapshot da corrida
  classificationPosition: number; // 1..20 (ordem F4)
  finishPosition: number | null; // null = DNF
  finished: boolean;
  status: RaceResultEntry['status'];
  retirementRuleId: RaceResultEntry['retirementRuleId'];
  pointsEarned: number; // validado contra a tabela no apply (A8)
}

/** Resumo persistido de uma rodada aplicada (samples/events F4 NÃO viajam — §6.1). */
export interface RoundResultSummary {
  raceId: string; // = RaceResult.id
  outcome: RaceResult['outcome']; // 'completed' | 'timeout'
  trackId: string;
  startTickGlobal: number;
  endTickExclusive: number;
  totalTicksExecuted: number;
  winnerCarIndex: number | null;
  entries: RoundHistoryEntry[]; // ordem de classificationPosition asc
  driverStandingsAfter: LiteStandingEntry[]; // ordem da classificação derivada
  teamStandingsAfter: LiteStandingEntry[];
}

/** Registro de uma rodada do calendário (flags de progresso — spec §4.2). */
export interface RoundRecord {
  roundNumber: number; // 1-based
  trackId: string;
  namePtBr: string;
  /** Semana agendada, resolvida e congelada na criação (§2.3). */
  scheduledWeekIndex: number;
  resultApplied: boolean;
  economyBooked: boolean; // true só após `bookRaceEconomy` (F3) bem-sucedido
  weekAdvanced: boolean; // true após `closeWeek` + `advanceRoundWeek`
  resultSummary: RoundResultSummary | null; // ≠ null ⇔ resultApplied
}

// ---------------------------------------------------------------------------
// 5) Estado da temporada (persistível; substitui `SeasonInfo` no schema v3)
// ---------------------------------------------------------------------------

export type SeasonStatus =
  | 'not-started'
  | 'in-progress'
  | 'awaiting-finalization'
  | 'finished';

/**
 * Estado completo e serializável do campeonato (spec §4.1/§8.1): dado plano,
 * arrays ordenados, `Record` por id, sem `Set`/`Map`/`Date`. Carregamento +
 * mesma sequência de atos/semanas ⇒ futuro idêntico (CHAMP-D9).
 */
export interface SeasonState {
  schemaVersion: 1;
  contractVersion: typeof CHAMP_CONTRACT_VERSION;
  seasonYear: number; // 1985 no MVP
  status: SeasonStatus;
  /** Calendário congelado na criação (vazio em `not-started`). */
  calendar: CalendarRoundDefinition[];
  /** Semana F3 da rodada 1; null em `not-started` (agenda nasce na criação). */
  seasonStartWeekIndex: number | null;
  entrantRegistry: EntrantRegistry;
  rounds: RoundRecord[]; // mesmo tamanho/ordem do calendário após criação
  /** Próxima rodada a correr (1..N); N+1 ⇔ aguardando finalização/finalizada. */
  nextRoundNumber: number;
  driverStandings: DriverStandingRecord[];
  teamStandings: TeamStandingRecord[];
  /** true após `freezeFinalStandings`; congela os dois campos seguintes. */
  finalStandingsFrozen: boolean;
  finalPlayerPosition: number | null; // posição final da equipe do jogador (1..10)
  finalPlayerPoints: number | null; // pontos totais finais da equipe do jogador
  /** true após `markChampionshipBooked` (⇒ `status = 'finished'`). */
  championshipBooked: boolean;
}

// ---------------------------------------------------------------------------
// 6) Entradas/saídas das operações (spec §4.3/§5/§7 — implementação é de rf-sim)
// ---------------------------------------------------------------------------

/** Piloto do jogador informado na criação (lido do elenco F3 vigente). */
export interface PlayerDriverCreationInput {
  driverId: string; // id F3
  namePtBr: string;
  teamCarIndex: 0 | 1;
}

/** Entrada de `createSeasonState` (spec §4.4). */
export interface CreateSeasonStateInput {
  seasonYear: number;
  calendar: readonly CalendarRoundDefinition[];
  aiTeams: readonly AiTeamRegistration[]; // exatamente 9 no MVP
  playerTeamNamePtBr: string;
  /** Pilotos do jogador contratados na criação (0–2; vaga vazia é legal aqui). */
  playerDrivers: readonly PlayerDriverCreationInput[];
  /** `economy.weekIndex` no ato — congela a agenda (§2.3). */
  seasonStartWeekIndex: number;
}

/** Contexto derivado da próxima rodada (montagem do `RaceConfig` F4 — rf-sim). */
export interface NextRoundContext {
  roundNumber: number;
  trackId: string;
  scheduledWeekIndex: number;
  /** Deve ser igual a `economy.weekIndex` para correr (§4.3 passo 1). */
  raceConfigWeekIndex: number;
}

/** Resumo gravado do booking de campeonato para `markChampionshipBooked` (F3 devolve). */
export interface ChampionshipBookedMark {
  finalPosition: number; // deve conferir com o congelado (§7 passo 4)
  bookedWeekIndex: number;
  firstLedgerSeq: number | null;
  lastLedgerSeq: number | null;
}

/**
 * Entrada do booking final (reexportada por conveniência de rf-sim):
 * construída por `buildChampionshipBookingInput` a partir do congelado;
 * consumida por `bookChampionshipEconomy` (F3 §10.3). Tipo dono: F3.
 */
export type { ChampionshipEconomyBookingInput };

/**
 * Resultado completo da corrida consumido pelo apply (spec §5).
 * A sessão abortada (`aborted-operator`) **não** produz este tipo — não há
 * `RaceResult`; a rodada apenas permanece `scheduled` (§5.4).
 */
export type { RaceResult };

// ---------------------------------------------------------------------------
// 7) Issues de gate (erros, nunca warnings — spec §10)
// ---------------------------------------------------------------------------

export type ChampionshipIssueCode =
  | 'champ-season-already-started'
  | 'champ-season-not-in-progress'
  | 'champ-calendar-invalid'
  | 'champ-invalid-week'
  | 'champ-entrant-mismatch'
  | 'champ-round-out-of-sequence'
  | 'champ-round-already-applied'
  | 'champ-round-not-applied'
  | 'champ-round-not-booked'
  | 'champ-week-mismatch'
  | 'champ-result-not-applicable'
  | 'champ-points-mismatch'
  | 'champ-already-finalized'
  | 'champ-final-not-frozen'
  | 'champ-final-position-mismatch'
  | 'champ-not-all-rounds-complete'
  | 'champ-save-incoherent'
  | 'champ-save-migration-lossy'
  | 'champ-save-version-unsupported';

export interface ChampionshipIssue {
  code: ChampionshipIssueCode;
  /** Parâmetros p/ rf-copy (a sim não fixa texto PT-BR — CHAMP-D10). */
  messageParams: Record<string, number | string | boolean | null>;
}

/** Resultado de validação de um `SeasonState` (leitura pura — spec §8.2). */
export interface SeasonStateValidation {
  ok: boolean; // true somente sem issues
  issues: ChampionshipIssue[];
}

// ---------------------------------------------------------------------------
// 8) Save v3 / migração v2→v3 (tipos; algoritmo na spec §8 — código em save.ts)
// ---------------------------------------------------------------------------

/**
 * Projeção mínima de um save v2 necessária à migração (§8.4): só os campos que
 * a conversão lê. O `GameState` v2 completo é tipo de `src/core/state.ts` (v2);
 * rf-sim o projeta para esta forma ao migrar.
 */
export interface LegacyV2SaveProjection {
  schemaVersion: 2;
  state: {
    schemaVersion: 2;
    eraYear: number;
    /** `round == 0 && points == 0` é a única forma migrável sem perda (§8.4). */
    season: {
      year: number;
      round: number;
      points: number;
    };
    economy: EconomyState;
  };
}

/** Resultado da migração mínima v2→v3 (§8.4): sucesso ou rejeição tipada. */
export type SaveMigrationResult =
  | {
      ok: true;
      migratedFromSchemaVersion: 2;
      /** `SeasonState` novo em `not-started` (agenda nasce no `createSeasonState`). */
      season: SeasonState;
    }
  | {
      ok: false;
      issue: ChampionshipIssue; // 'champ-save-migration-lossy' | 'champ-save-version-unsupported'
    };
