/**
 * Catálogo MVP de peças (F1) — ponte tipada para `src/data/parts.json`.
 * Sem lógica de simulação; apenas leitura do dado estático do repositório.
 */
import partsJson from '../../data/parts.json' with { type: 'json' };
import type { PartDefinition } from './contracts';

interface PartsJsonShape {
  schemaVersion: number;
  engineParts: PartDefinition[];
}

const parsed = partsJson as unknown as PartsJsonShape;

/** Definições do catálogo MVP, na ordem declarada no JSON (ordem estável do arquivo). */
export const ENGINE_PART_CATALOGUE: readonly PartDefinition[] = parsed.engineParts;

/** Índice id → definição, construído na ordem do array (sem dependência de ordem de objeto). */
export const ENGINE_PART_CATALOGUE_BY_ID: ReadonlyMap<string, PartDefinition> = new Map(
  ENGINE_PART_CATALOGUE.map((d) => [d.id, d]),
);

export function getPartDefinitionById(
  id: string,
  catalogueById: ReadonlyMap<string, PartDefinition> = ENGINE_PART_CATALOGUE_BY_ID,
): PartDefinition | null {
  return catalogueById.get(id) ?? null;
}

/** Constrói o índice de um catálogo arbitrário (ex.: catálogo de teste) na ordem do array. */
export function buildCatalogueById(
  catalogue: readonly PartDefinition[],
): ReadonlyMap<string, PartDefinition> {
  return new Map(catalogue.map((d) => [d.id, d]));
}
