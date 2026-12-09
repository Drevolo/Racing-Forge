/**
 * Estado global mÃ­nimo do Racing Forge.
 *
 * ATENÃ‡ÃƒO: este arquivo Ã© APENAS estrutura/tipos (fase F0 â€” scaffold).
 * Nenhuma lÃ³gica de fÃ­sica, economia ou simulaÃ§Ã£o deve ser adicionada aqui.
 * O estado deve evoluir de forma determinÃ­stica (sem RNG e sem relÃ³gio de parede).
 */

import { createEconomyState } from '../sim/economy/index';
import type { EconomyState } from '../sim/economy/contracts';
import { createEmptySeasonState } from '../sim/season/index';
import type { SeasonState } from '../sim/season/contracts';
import type { EngineAssemblyState } from '../sim/engine/contracts';
import type { RaceSessionState } from '../sim/race/contracts';

/** VersÃ£o do schema de estado/save. Incrementar quando o formato mudar.
 * v2 (F3): embute EconomyState; saves v1 sÃ£o rejeitados sem migraÃ§Ã£o silenciosa.
 * v3 (F5): `season` vira SeasonState (substitui SeasonInfo do scaffold) e o
 * estado embute `engineAssembly`/`raceSession` (integraÃ§Ãµes F1/F4, spec F5
 * Â§8.1/M6). MigraÃ§Ã£o mÃ­nima v2â†’v3 sem perda em `src/core/save.ts` (Â§8.4). */
export const SCHEMA_VERSION = 3;

/** Ano da era inicial, conforme plano do produto. */
export const ERA_YEAR = 1985;

/** PontuaÃ§Ã£o da era 1985 (top 6), conforme plano do produto. */
export const POINTS_TOP6 = [9, 6, 4, 3, 2, 1] as const;

/** Identificadores das telas roteÃ¡veis do jogo. */
export type ScreenId =
  | 'home'
  | 'garage'
  | 'dyno'
  | 'team'
  | 'race'
  | 'championship';

/** OpÃ§Ãµes de motor permitidas na era 1985. */
export type EngineLayout = 'turbo-1.5' | 'na-3.0';

/**
 * ConfiguraÃ§Ã£o do motor escolhida pelo jogador.
 * Os valores sÃ£o definidos pelo jogador dentro das regras da era.
 */
export interface EngineConfig {
  layout: EngineLayout;
  cylinders: number;
  boreMm: number;
  strokeMm: number;
}

export interface TeamInfo {
  name: string;
  /**
   * ESPELHO de exibiÃ§Ã£o de `economy.cashBalanceUsd` (fonte Ãºnica â€” spec F3 M8).
   * Nunca editar independentemente: usar `syncTeamBalanceMirror` apÃ³s atos de economia.
   */
  balance: number;
}

/**
 * @deprecated Schema v2 apenas (leitura da migraÃ§Ã£o em save.ts). Na v3 a
 * fonte de rodada/pontos Ã© `SeasonState` (`src/sim/season/contracts.ts`).
 */
export interface SeasonInfo {
  year: number;
  /** Rodada atual. 0 = temporada ainda nÃ£o iniciada. */
  round: number;
  points: number;
}

export interface GameState {
  schemaVersion: number;
  eraYear: number;
  team: TeamInfo;
  engine: EngineConfig | null;
  /**
   * Campeonato F5 (schema v3): calendÃ¡rio/standings/histÃ³rico persistidos e
   * recomputÃ¡veis. Em `not-started` atÃ© `createSeasonState` ser chamado.
   */
  season: SeasonState;
  /** Contador de ticks fixos jÃ¡ executados (determinÃ­stico). */
  ticks: number;
  /** Economia F3 (fonte Ãºnica do saldo). SerializÃ¡vel; ver src/sim/economy/*. */
  economy: EconomyState;
  /** Montagem do motor F1 em andamento, quando houver (integraÃ§Ã£o F1; serializÃ¡vel). */
  engineAssembly: EngineAssemblyState | null;
  /** SessÃ£o de corrida F4 em andamento, quando houver (integraÃ§Ã£o F4; serializÃ¡vel). */
  raceSession: RaceSessionState | null;
}

/** Devolve cÃ³pia com `team.balance` sincronizado a `economy.cashBalanceUsd` (M8). */
export function syncTeamBalanceMirror(state: GameState): GameState {
  return {
    ...state,
    team: { ...state.team, balance: state.economy.cashBalanceUsd },
  };
}

/**
 * Cria o estado inicial de forma puramente determinÃ­stica.
 * Sem RNG, sem Date, sem leitura de ambiente.
 */
export function createInitialState(): GameState {
  const economy = createEconomyState();
  return {
    schemaVersion: SCHEMA_VERSION,
    eraYear: ERA_YEAR,
    team: {
      name: 'Nova Equipe',
      balance: economy.cashBalanceUsd,
    },
    engine: null,
    season: createEmptySeasonState(ERA_YEAR),
    ticks: 0,
    economy,
    engineAssembly: null,
    raceSession: null,
  };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Store global compartilhado (UI/app) - fonte unica do GameState em memoria.
// Mantem determinismo: sem RNG/relogio; apenas guarda/atualiza estado.
// Inicialização lazy-safe: NÃO importa save.ts no topo (evita ciclo de módulo).
// ---------------------------------------------------------------------------

let gameState: GameState = createInitialState();

/** Le o estado global atual (mesma instancia ate ser substituida). */
export function getGameState(): GameState {
  return gameState;
}

/** Substitui o estado global (usar com estados ja montados/clonados). */
export function setGameState(next: GameState): GameState {
  gameState = next;
  return gameState;
}

/** Atualiza o estado global de forma funcional. */
export function updateGameState(updater: (state: GameState) => GameState): GameState {
  gameState = updater(gameState);
  return gameState;
}

/** Reinicia para uma carreira nova deterministica. */
export function resetGameState(): GameState {
  gameState = createInitialState();
  return gameState;
}
