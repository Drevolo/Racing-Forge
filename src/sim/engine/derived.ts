/**
 * Racing Forge — F1 Oficina/Motor: métricas derivadas puras (spec §7).
 *
 * SOMENTE geometria/passivas. Nenhuma potência/torque é calculada aqui (dyno = F2).
 * Funções puras, sem mutação do input, sem RNG e sem relógio de parede.
 */
import type {
  EngineDerivedMetrics,
  EngineSpec,
  PartAttributes,
  PartDefinition,
  PartInstance,
  PartSlotId,
} from './contracts';

/** Pressão atmosférica de referência p/ conversão bar abs <-> bar gauge (spec §2). */
export const ATMOSPHERIC_PRESSURE_BAR = 1.0;

/** Tolerância admissível entre compressão alvo e estimada (TODO_BALANCEAMENTO). */
export const COMPRESSION_ESTIMATION_TOLERANCE = 0.5;

/**
 * Ordem canônica fixa de slots (spec §4.1 / §7.4).
 * É ESTA ordem — e nunca a ordem de inserção de um objeto — que governa
 * soma de massa, ordenação de instâncias e ordenação de issues.
 */
export const PART_SLOT_ORDER: readonly PartSlotId[] = [
  'block',
  'crankshaft',
  'main-bearings',
  'rod-bearings',
  'connecting-rods',
  'pistons',
  'piston-rings',
  'wrist-pins',
  'cylinder-head',
  'head-gasket',
  'intake-valves',
  'exhaust-valves',
  'valve-springs',
  'valve-retainers-seals',
  'camshaft',
  'cam-drive',
  'intake-system',
  'fuel-system',
  'exhaust-system',
  'turbocharger',
  'intercooler',
  'wastegate',
  'oil-pump',
  'oil-pan',
  'oil-cooler',
  'cooling-system',
  'ignition-system',
  'sensors',
] as const;

export function partSlotOrderIndex(slot: PartSlotId): number {
  const i = PART_SLOT_ORDER.indexOf(slot);
  return i < 0 ? PART_SLOT_ORDER.length : i;
}

/** Comparador determinístico de instâncias: slot → banco → cilindro → id (spec §7.4/D5). */
export function comparePartInstances(a: PartInstance, b: PartInstance): number {
  const s = partSlotOrderIndex(a.slot) - partSlotOrderIndex(b.slot);
  if (s !== 0) return s;
  const bank = (a.bankIndex ?? -1) - (b.bankIndex ?? -1);
  if (bank !== 0) return bank;
  const cyl = (a.cylinderIndex ?? -1) - (b.cylinderIndex ?? -1);
  if (cyl !== 0) return cyl;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Volume varrido de UM cilindro (cc): pi/4 * bore^2 * stroke / 1000 (spec §7.1). */
export function displacementPerCylinderCc(boreMm: number, strokeMm: number): number {
  return (Math.PI / 4) * boreMm * boreMm * strokeMm / 1000;
}

/** Cilindrada total derivada (cc) — nunca digitada pelo jogador (spec §3.4). */
export function displacementCc(boreMm: number, strokeMm: number, cylinders: number): number {
  return displacementPerCylinderCc(boreMm, strokeMm) * cylinders;
}

/** Velocidade média do pistão (m/s) a uma dada rotação (spec §7.2). */
export function meanPistonSpeedMPerS(strokeMm: number, rpm: number): number {
  return 2 * (strokeMm / 1000) * rpm / 60;
}

/**
 * Volume de junta + volume de deck (cc) para bore/espessura dados (spec §7.3).
 * deckClearanceMm > 0 = pistão abaixo do topo (soma volume); < 0 = acima (subtrai).
 */
export function gasketPlusDeckVolumeCc(
  boreMm: number,
  gasketThicknessMm: number,
  deckClearanceMm: number,
): number {
  const areaMm2 = (Math.PI / 4) * boreMm * boreMm;
  return areaMm2 * gasketThicknessMm / 1000 + areaMm2 * deckClearanceMm / 1000;
}

/**
 * Taxa de compressão geométrica estimada (spec §7.3), ou null se qualquer
 * volume necessário faltar. Convenção do contrato: pistonCrownVolumeCc
 * entra SUBTRAÍDO ( > 0 cova/dished; < 0 domo/domed ) — fórmula literal da spec.
 */
export function estimateCompressionRatio(input: {
  boreMm: number;
  strokeMm: number;
  cylinders: number;
  headChamberVolumeCcPerCylinder: number | null | undefined;
  gasketThicknessMm: number | null | undefined;
  deckClearanceMm: number | null | undefined;
  pistonCrownVolumeCc: number | null | undefined;
}): number | null {
  const { headChamberVolumeCcPerCylinder, gasketThicknessMm, deckClearanceMm, pistonCrownVolumeCc } = input;
  if (
    headChamberVolumeCcPerCylinder == null ||
    gasketThicknessMm == null ||
    deckClearanceMm == null ||
    pistonCrownVolumeCc == null
  ) {
    return null;
  }
  const vsCc = displacementPerCylinderCc(input.boreMm, input.strokeMm);
  const vcCc =
    headChamberVolumeCcPerCylinder +
    gasketPlusDeckVolumeCc(input.boreMm, gasketThicknessMm, deckClearanceMm) -
    pistonCrownVolumeCc;
  if (!(vcCc > 0) || !Number.isFinite(vcCc)) return null;
  return (vsCc + vcCc) / vcCc;
}

/** Massa total somando na ordem canônica (slot → banco → cilindro → id). */
export function totalMassKgOfParts(parts: readonly PartInstance[]): number {
  const sorted = [...parts].sort(comparePartInstances);
  let total = 0;
  for (const p of sorted) total += p.massKg;
  return total;
}

/** Massa total das definições selecionadas, replicada por cilindro/banco (ordem canônica). */
export function totalMassKgOfDefinitions(
  spec: EngineSpec,
  catalogueById: ReadonlyMap<string, PartDefinition>,
): number | null {
  // Só é calculada quando TODOS os slots selecionados têm definição conhecida;
  // caso contrário devolvemos null em vez de uma soma parcial enganosa.
  const banks = spec.configuration === 'v' ? 2 : 1;
  let total = 0;
  let any = false;
  for (const slot of PART_SLOT_ORDER) {
    const defId = spec.selectedPartDefinitionIds[slot];
    if (defId === undefined) continue;
    const def = catalogueById.get(defId);
    if (!def) return null;
    any = true;
    const perCylinder = PER_CYLINDER_SLOTS.has(slot);
    const perBank = PER_BANK_SLOTS.has(slot);
    const replication = perCylinder ? spec.cylinders : perBank ? banks : 1;
    // instância (por cilindro/banco/global) tem quantity = qtyPer * replication-unitaria
    // e massKg da instância = massa unitária * quantity. Total = unit * qtyPer * replication.
    total += def.massKg * def.quantityPerCylinderOrBank * replication;
  }
  return any ? total : null;
}

/** Slots replicados por cilindro (spec §4.1). */
export const PER_CYLINDER_SLOTS: ReadonlySet<PartSlotId> = new Set<PartSlotId>([
  'rod-bearings',
  'connecting-rods',
  'pistons',
  'piston-rings',
  'wrist-pins',
  'intake-valves',
  'exhaust-valves',
  'valve-springs',
  'valve-retainers-seals',
]);

/** Slots replicados por banco (spec §4.1). */
export const PER_BANK_SLOTS: ReadonlySet<PartSlotId> = new Set<PartSlotId>([
  'cylinder-head',
  'camshaft',
]);

export interface DeriveMetricsOptions {
  /** Instâncias já montadas (fonte preferencial de atributos e de massa). */
  installedParts?: readonly PartInstance[] | null;
  /** Catálogo resolvido por id (fonte dos volumes quando não há instâncias). */
  catalogueById?: ReadonlyMap<string, PartDefinition> | null;
}

/**
 * Métricas derivadas completas do motor (spec §7) — função pura.
 * - compressionRatioEstimated: null se faltar qualquer volume do catálogo.
 * - totalEngineMassKg: soma das massas INSTALADAS se fornecidas; senão, soma das
 *   definições selecionadas replicadas; null se não houver base para somar.
 * - camOverlapDegCrank: sempre null no MVP (spec §6.4/§7.4 — modelo é de F2).
 */
export function deriveEngineMetrics(spec: EngineSpec, options: DeriveMetricsOptions = {}): EngineDerivedMetrics {
  const perCylinder = displacementPerCylinderCc(spec.boreMm, spec.strokeMm);
  const banks = spec.configuration === 'v' ? 2 : 1;

  const attrsOfSlot = (slot: PartSlotId): PartAttributes | null => {
    const installed = options.installedParts ?? null;
    if (installed) {
      const hit = installed.find((p) => p.slot === slot);
      if (hit) return hit.attributes;
    }
    const defId = spec.selectedPartDefinitionIds[slot];
    if (defId !== undefined && options.catalogueById) {
      const def = options.catalogueById.get(defId);
      if (def) return def.attributes;
    }
    return null;
  };

  const num = (
    slot: PartSlotId,
    field: 'headChamberVolumeCcPerCylinder' | 'deckClearanceMm' | 'pistonCrownVolumeCc',
  ): number | null => {
    const attrs = attrsOfSlot(slot);
    const v = attrs?.[field];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  // deckClearance pode vir do pistão ou, na falta, do bloco (ordem fixa).
  const deckClearanceMm = num('pistons', 'deckClearanceMm') ?? num('block', 'deckClearanceMm');

  const compressionRatioEstimated = estimateCompressionRatio({
    boreMm: spec.boreMm,
    strokeMm: spec.strokeMm,
    cylinders: spec.cylinders,
    headChamberVolumeCcPerCylinder: num('cylinder-head', 'headChamberVolumeCcPerCylinder'),
    gasketThicknessMm: spec.adjustments.compression.headGasketThicknessMm,
    deckClearanceMm,
    pistonCrownVolumeCc: num('pistons', 'pistonCrownVolumeCc'),
  });

  let totalEngineMassKg: number | null = null;
  if (options.installedParts != null) {
    totalEngineMassKg = totalMassKgOfParts(options.installedParts);
  } else if (options.catalogueById) {
    totalEngineMassKg = totalMassKgOfDefinitions(spec, options.catalogueById);
  }

  const rpmLimit = spec.adjustments.rpmLimitRpm;
  const meanPistonSpeedAtRpmLimitMPerS =
    Number.isFinite(rpmLimit) && Number.isFinite(spec.strokeMm)
      ? meanPistonSpeedMPerS(spec.strokeMm, rpmLimit)
      : null;

  return {
    cylinders: spec.cylinders,
    displacementPerCylinderCc: perCylinder,
    displacementCc: perCylinder * spec.cylinders,
    boreStrokeRatio: spec.strokeMm !== 0 ? spec.boreMm / spec.strokeMm : 0,
    meanPistonSpeedAtRpmLimitMPerS,
    compressionRatioEstimated,
    totalEngineMassKg,
    banks,
    headsPerBank: 1,
    camOverlapDegCrank: null,
  };
}
