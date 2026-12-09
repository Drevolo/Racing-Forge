/**
 * Persistência em localStorage — carreira completa em schema v3 (spec F5 §8).
 *
 * - Envelope `{schemaVersion: 3, savedAt, state}` na chave versionada
 *   `racing-forge:save:v3` (`savedAt` é metadado, fora da simulação).
 * - Load valida a coerência do `SeasonState` (`validateSeasonState`, §8.2):
 *   save incoerente é rejeitado (`null`), sem reparo nem defaults injetados.
 * - Migração mínima v2→v3 (§8.4): SOMENTE sem perda — scaffold v2 com
 *   `season.round == 0 && season.points == 0` vira `SeasonState` novo em
 *   `not-started` (agenda nasce no `createSeasonState`, nunca retroativa),
 *   com os demais campos copiados intactos. Qualquer outra forma v2 é
 *   rejeitada (`champ-save-migration-lossy`); versão/ano divergentes são
 *   `champ-save-version-unsupported`. v1 continua rejeitado (chave versionada).
 */

import { SCHEMA_VERSION, type GameState } from './state';
import {
  createEmptySeasonState,
  validateSeasonState,
  type ChampionshipIssue,
  type LegacyV2SaveProjection,
  type SaveMigrationResult,
  type SeasonState,
} from '../sim/season/index';
const LEGACY_V2_SCHEMA_VERSION = 2;
const ERA_YEAR_1985 = 1985;

export const SAVE_KEY = `racing-forge:save:v${SCHEMA_VERSION}`;
/** Chave legada lida explicitamente só durante a migração v2→v3 (§8.4). */
export const LEGACY_V2_SAVE_KEY = 'racing-forge:save:v2';

export interface SaveEnvelope {
  schemaVersion: number;
  /** Metadado de exibição; não participa da simulação. */
  savedAt: string;
  state: GameState;
}

export interface LegacyV2SaveEnvelope {
  schemaVersion: number;
  savedAt?: string;
  state: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSaveEnvelope(value: unknown): value is SaveEnvelope {
  if (!isObject(value)) return false;
  if (value.schemaVersion !== SCHEMA_VERSION) return false;
  return isObject(value.state);
}

/** Coerência mínima do GameState v3 além do envelope + SeasonState (§8.2). */
function isCoherentV3State(state: GameState): boolean {
  if (state.schemaVersion !== SCHEMA_VERSION) return false;
  if (!isObject(state.economy) || !isObject(state.season)) return false;
  return validateSeasonState(state.season).ok;
}

export type MigrateLegacyV2Result =
  | (Extract<SaveMigrationResult, { ok: true }> & { state: GameState })
  | Extract<SaveMigrationResult, { ok: false }>;

function migrationFail(code: 'champ-save-migration-lossy' | 'champ-save-version-unsupported', params: ChampionshipIssue['messageParams']): MigrateLegacyV2Result {
  return { ok: false, issue: { code, messageParams: params } };
}

/**
 * Migração pura e mínima v2→v3 (§8.4) sobre o envelope legado (unknown).
 * Sucesso: demais campos de v2 copiados intactos (clonados) e `season`
 * substituído por `SeasonState` novo em `not-started`.
 */
export function migrateLegacyV2Save(envelope: unknown): MigrateLegacyV2Result {
  if (!isObject(envelope)) {
    return migrationFail('champ-save-version-unsupported', { field: 'envelope' });
  }
  if (envelope.schemaVersion !== LEGACY_V2_SCHEMA_VERSION) {
    return migrationFail('champ-save-version-unsupported', {
      field: 'schemaVersion',
      value: String(envelope.schemaVersion),
    });
  }
  if (!isObject(envelope.state)) {
    return migrationFail('champ-save-migration-lossy', { field: 'state' });
  }
  const legacyState = envelope.state as unknown as LegacyV2SaveProjection['state'] & Record<string, unknown>;
  const legacySeason = legacyState.season as { year?: unknown; round?: unknown; points?: unknown } | undefined;
  if (!legacySeason || legacySeason.year !== ERA_YEAR_1985) {
    return migrationFail('champ-save-version-unsupported', {
      field: 'season.year',
      value: String(legacySeason?.year),
    });
  }
  if (legacySeason.round !== 0 || legacySeason.points !== 0) {
    return migrationFail('champ-save-migration-lossy', {
      field: 'season',
      round: String(legacySeason.round),
      points: String(legacySeason.points),
    });
  }
  // Sem perda exige os demais campos presentes para copiar intactos.
  if (
    !isObject(legacyState.economy) ||
    !isObject(legacyState.team) ||
    !('engine' in legacyState) ||
    typeof legacyState.ticks !== 'number' ||
    legacyState.eraYear !== ERA_YEAR_1985
  ) {
    return migrationFail('champ-save-migration-lossy', { field: 'state.shape' });
  }

  const season: SeasonState = createEmptySeasonState(ERA_YEAR_1985);
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const state: GameState = {
    schemaVersion: SCHEMA_VERSION,
    eraYear: legacyState.eraYear as number,
    team: clone(legacyState.team) as unknown as GameState['team'],
    engine: clone(legacyState.engine) as GameState['engine'],
    season,
    ticks: legacyState.ticks as number,
    economy: clone(legacyState.economy) as unknown as GameState['economy'],
    engineAssembly: null,
    raceSession: null,
  };
  return { ok: true, migratedFromSchemaVersion: 2, season, state };
}

/** Salva o estado atual. Retorna false se o localStorage não estiver disponível. */
export function saveGame(state: GameState): boolean {
  try {
    const envelope: SaveEnvelope = {
      schemaVersion: SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      state,
    };
    localStorage.setItem(SAVE_KEY, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

function loadMigratedLegacy(): GameState | null {
  try {
    const raw = localStorage.getItem(LEGACY_V2_SAVE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const migrated = migrateLegacyV2Save(parsed);
    if (!migrated.ok) return null;
    // Grava o v3 e pode apagar o v2; falha de escrita não invalida a
    // migração em memória (§8.4).
    try {
      saveGame(migrated.state);
      localStorage.removeItem(LEGACY_V2_SAVE_KEY);
    } catch {
      // Migração em memória permanece válida.
    }
    return migrated.state;
  } catch {
    return null;
  }
}

/**
 * Carrega um save válido ou retorna null: save v3 coerente, ou legado v2
 * migrável sem perda (§8.4). Save incoerente é rejeitado sem reparo.
 */
export function loadGame(): GameState | null {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return loadMigratedLegacy();
    const parsed: unknown = JSON.parse(raw);
    if (!isSaveEnvelope(parsed)) return null;
    if (!isCoherentV3State(parsed.state)) return null;
    return parsed.state;
  } catch {
    return null;
  }
}

export function hasSave(): boolean {
  try {
    if (localStorage.getItem(SAVE_KEY) !== null) return true;
    const legacy = localStorage.getItem(LEGACY_V2_SAVE_KEY);
    if (legacy === null) return false;
    return migrateLegacyV2Save(JSON.parse(legacy)).ok;
  } catch {
    return false;
  }
}

export function clearSave(): void {
  try {
    localStorage.removeItem(SAVE_KEY);
  } catch {
    // Sem ação: ambiente sem localStorage.
  }
  try {
    localStorage.removeItem(LEGACY_V2_SAVE_KEY);
  } catch {
    // Sem ação: ambiente sem localStorage.
  }
}
