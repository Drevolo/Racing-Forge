/**
 * Racing Forge — F1 Oficina/Motor: avaliação determinística de limites/falhas (spec §9).
 *
 * Regra de ouro: falha só por LIMITE/CONDIÇÃO atingida — sem probabilidade, sem RNG.
 * Todo evento carrega o log de causa obrigatório (spec §9.3/D10):
 *   o que quebrou (`whatBroke`/`partId`/`slot`) / por quê (`ruleId`) /
 *   leitura que causou (`causingReading`) / tick e etapa ou contexto.
 *
 * No F1 exercitamos apenas as condições imediatas da Oficina (montagem):
 * torque extremo, junta do cabeçote, abertura de anel pequena demais,
 * contato pistão–válvula e bind de mola esmagado. As demais regras de §9.2
 * (óleo baixo sustentado, detonação, superaquecimento, overspeed...) são
 * contrato para F2/F4: aqui ficam tipadas, com durações, e o avanço de
 * temporizadores é fornecido por `advanceFailureConditions` (puro, testável).
 */
import {
  ADJUSTMENT_RANGES,
  ASSEMBLY_STEPS,
  FAILURE_CONDITION_DURATIONS_SEC,
  MINIMUM_LIMITS,
  TURBO_ONLY_SLOTS,
  type AdjustmentRange,
  type AssemblyStepId,
  type CauseLogEntry,
  type CausingReading,
  type EngineLayout,
  type EngineSpec,
  type FailureEffectCode,
  type FailureRuleId,
  type PartDefinition,
  type PartInstance,
  type PartSlotId,
  type SimContextId,
} from './contracts';
import { comparePartInstances } from './derived';

export type { CauseLogEntry };

/** Torque de junta avaliado na Oficina (chave de `AdjustmentSettings.fasteners`). */
export type FastenerJointKey =
  | 'headBoltsNm'
  | 'mainCapsNm'
  | 'rodCapsNm'
  | 'camCapsNm'
  | 'crankPulleyNm'
  | 'sparkPlugsNm';

/** Faixa hard do torque de uma junta para o layout (spec §6.1). */
export function fastenerRangeForLayout(
  joint: FastenerJointKey,
  layout: EngineLayout,
): AdjustmentRange {
  const turbo = layout === 'turbo-1.5';
  switch (joint) {
    case 'headBoltsNm':
      return turbo ? ADJUSTMENT_RANGES.headBoltsTurboNm : ADJUSTMENT_RANGES.headBoltsNaNm;
    case 'mainCapsNm':
      return turbo ? ADJUSTMENT_RANGES.mainCapsTurboNm : ADJUSTMENT_RANGES.mainCapsNaNm;
    case 'rodCapsNm':
      return turbo ? ADJUSTMENT_RANGES.rodCapsTurboNm : ADJUSTMENT_RANGES.rodCapsNaNm;
    case 'camCapsNm':
      return ADJUSTMENT_RANGES.camCapsNm;
    case 'crankPulleyNm':
      return ADJUSTMENT_RANGES.crankPulleyNm;
    case 'sparkPlugsNm':
      return ADJUSTMENT_RANGES.sparkPlugsNm;
  }
}

/** Slots das peças de uma junta (destinatárias do dano de montagem por torque extremo). */
export const FASTENER_JOINT_SLOTS: Readonly<Record<FastenerJointKey, readonly PartSlotId[]>> = {
  headBoltsNm: ['cylinder-head', 'head-gasket'],
  mainCapsNm: ['crankshaft', 'main-bearings'],
  rodCapsNm: ['connecting-rods', 'rod-bearings'],
  camCapsNm: ['camshaft'],
  crankPulleyNm: ['crankshaft'],
  sparkPlugsNm: ['ignition-system'],
};

/** Ordem fixa das juntas ao avaliar (determinismo de emissão de eventos). */
export const FASTENER_JOINT_ORDER: readonly FastenerJointKey[] = [
  'headBoltsNm',
  'mainCapsNm',
  'rodCapsNm',
  'camCapsNm',
  'crankPulleyNm',
  'sparkPlugsNm',
] as const;

/**
 * Coeficientes do dano de montagem (TODO_BALANCEAMENTO F1→F2, spec §5.1).
 * A EXISTÊNCIA do dano e seu log são obrigatórios já no F1; os coeficientes
 * são estimativa inicial e só mudam com revisão de spec + testes golden.
 */
export const ASSEMBLY_DAMAGE_TODO = {
  basePercent: 8,
  perRangeWidthPercent: 40,
  maxPercent: 60,
} as const;

/**
 * Dano de montagem (%) p/ uma leitura fora da faixa hard.
 * Dentro de [hardMin,hardMax] (inclusive na zona de risco safe..hard): 0.
 * Fora: base + proporcional ao excesso em larguras de faixa, teto em maxPercent.
 */
export function assemblyDamagePercentForReading(
  value: number,
  range: Pick<AdjustmentRange, 'hardMin' | 'hardMax'>,
): number {
  if (!Number.isFinite(value)) return ASSEMBLY_DAMAGE_TODO.maxPercent;
  const width = range.hardMax - range.hardMin;
  let excess: number;
  if (value < range.hardMin) excess = range.hardMin - value;
  else if (value > range.hardMax) excess = value - range.hardMax;
  else return 0;
  if (!(width > 0)) return ASSEMBLY_DAMAGE_TODO.maxPercent;
  const pct = ASSEMBLY_DAMAGE_TODO.basePercent + ASSEMBLY_DAMAGE_TODO.perRangeWidthPercent * (excess / width);
  return Math.min(ASSEMBLY_DAMAGE_TODO.maxPercent, pct);
}

export interface FailureEventFactoryInput {
  ruleId: FailureRuleId;
  context: SimContextId;
  stepId: AssemblyStepId | null;
  tick: number;
  /** Sequencial determinístico dentro do save/run (ex.: nº de eventos já emitidos). */
  sequence: number;
  partId: string | null;
  slot: PartSlotId | null;
  whatBroke: string;
  causingReading: CausingReading;
  secondaryReadings?: CausingReading[];
  conditionDurationSec?: number;
  effects: FailureEffectCode[];
  healthAfterPercent: number | null;
}

/** Monta um FailureEvent completo (log de causa). Puro; nunca omite a leitura causadora. */
export function createFailureEvent(input: FailureEventFactoryInput): CauseLogEntry {
  const duration = input.conditionDurationSec ?? FAILURE_CONDITION_DURATIONS_SEC[input.ruleId];
  return {
    id: `${input.tick}-${input.ruleId}-${input.sequence}`,
    ruleId: input.ruleId,
    context: input.context,
    stepId: input.stepId,
    tick: input.tick,
    partId: input.partId,
    slot: input.slot,
    whatBroke: input.whatBroke,
    why: input.ruleId,
    causingReading: input.causingReading,
    secondaryReadings: input.secondaryReadings ? [...input.secondaryReadings] : [],
    conditionDurationSec: duration,
    effects: [...input.effects],
    healthAfterPercent: input.healthAfterPercent,
  };
}

function firstPartIdWithSlot(parts: readonly PartInstance[] | null, slot: PartSlotId): string | null {
  if (!parts) return null;
  const sorted = [...parts].sort(comparePartInstances);
  const hit = sorted.find((p) => p.slot === slot);
  return hit ? hit.id : null;
}

export interface EvaluateLimitsOptions {
  tick: number;
  stepId?: AssemblyStepId | null;
  context?: SimContextId;
  /** Instâncias montadas (p/ partId no log); opcional na Oficina sem peças instanciadas. */
  parts?: readonly PartInstance[] | null;
  /** Catálogo por id (p/ folga pistão–válvula e bind de mola das definições selecionadas). */
  catalogueById?: ReadonlyMap<string, PartDefinition> | null;
  /** Nº de eventos já emitidos (base do sequencial determinístico do id). */
  sequenceBase?: number;
}

/**
 * Avalia as condições IMEDIATAS da Oficina (dano de montagem, spec §5.1/§9) e
 * devolve os FailureEvents correspondentes — função pura, sem probabilidade.
 * Condições de operação contínua (F2/F4) NÃO são disparadas aqui; ver
 * `advanceFailureConditions`.
 *
 * Por junta, emite no máximo UM evento (primeiro slot da junta p/ fins de log),
 * com a leitura exata (valor aplicado vs. faixa hard) em `causingReading`.
 */
export function evaluateAssemblyLimits(spec: EngineSpec, options: EvaluateLimitsOptions): CauseLogEntry[] {
  const tick = options.tick;
  const context: SimContextId = options.context ?? 'oficina';
  const stepId: AssemblyStepId | null = options.stepId ?? null;
  const parts = options.parts ?? null;
  const events: CauseLogEntry[] = [];
  let seq = options.sequenceBase ?? 0;
  const nextSeq = (): number => seq++;

  // --- Torques fora da faixa hard (dano imediato no ato da montagem) ---
  for (const joint of FASTENER_JOINT_ORDER) {
    const range = fastenerRangeForLayout(joint, spec.layout);
    const value = spec.adjustments.fasteners[joint];
    if (!Number.isFinite(value) || value < range.hardMin || value > range.hardMax) {
      const slots = FASTENER_JOINT_SLOTS[joint];
      const isHead = joint === 'headBoltsNm';
      const ruleId: FailureRuleId = isHead
        ? 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP'
        : 'ASSEMBLY_TORQUE_EXTREME';
      const slot = slots[0] ?? null;
      events.push(
        createFailureEvent({
          ruleId,
          context,
          stepId,
          tick,
          sequence: nextSeq(),
          partId: slot ? firstPartIdWithSlot(parts, slot) : null,
          slot,
          whatBroke: isHead ? 'junta-do-cabecote' : `torque-${joint}`,
          causingReading: {
            metric: `fasteners.${joint}`,
            value: Number.isFinite(value) ? value : 0,
            unit: range.unit,
            threshold: value < range.hardMin ? range.hardMin : range.hardMax,
            comparator: value < range.hardMin ? '<' : '>',
          },
          secondaryReadings: [
            { metric: `fasteners.${joint}.hardMin`, value: range.hardMin, unit: range.unit, threshold: range.hardMin, comparator: '<=' },
            { metric: `fasteners.${joint}.hardMax`, value: range.hardMax, unit: range.unit, threshold: range.hardMax, comparator: '>=' },
          ],
          conditionDurationSec: 0,
          effects: isHead
            ? ['head-gasket-blowout', 'coolant-leak', 'power-loss']
            : joint === 'rodCapsNm'
              ? ['bearing-damage', 'vibration-increase', 'power-loss']
              : joint === 'mainCapsNm'
                ? ['bearing-damage', 'oil-pressure-loss']
                : ['power-loss'],
          healthAfterPercent: null,
        }),
      );
    }
  }

  // --- Abertura do anel de topo pequena demais para o bore (anel encosta ao aquecer) ---
  const perBore = ADJUSTMENT_RANGES.topRingEndGapPerBoreMm;
  const topRingMm = spec.adjustments.clearances.topRingEndGapMm;
  if (Number.isFinite(topRingMm) && Number.isFinite(spec.boreMm) && spec.boreMm > 0) {
    const minGapMm = perBore.hardMin * spec.boreMm;
    if (topRingMm < minGapMm) {
      events.push(
        createFailureEvent({
          ruleId: 'RING_BUTT_SEIZURE',
          context,
          stepId,
          tick,
          sequence: nextSeq(),
          partId: firstPartIdWithSlot(parts, 'piston-rings'),
          slot: 'piston-rings',
          whatBroke: 'aneis-do-pistao',
          causingReading: {
            metric: 'clearances.topRingEndGapMm',
            value: topRingMm,
            unit: 'mm',
            threshold: minGapMm,
            comparator: '<',
          },
          secondaryReadings: [
            { metric: 'boreMm', value: spec.boreMm, unit: 'mm', threshold: spec.boreMm, comparator: '==' },
          ],
          // Na Oficina o dano é registrado no ato (duração contratual de operação é F2).
          conditionDurationSec: 0,
          effects: ['piston-damage', 'power-loss'],
          healthAfterPercent: null,
        }),
      );
    }
  }

  // --- Contato pistão–válvula (folga estimada do catálogo abaixo do contato) ---
  const pistonValveClearanceMm = resolvePistonValveClearanceMm(spec, options.catalogueById ?? null, parts);
  if (pistonValveClearanceMm != null && pistonValveClearanceMm < MINIMUM_LIMITS.pistonValveContactMm) {
    events.push(
      createFailureEvent({
        ruleId: 'PISTON_VALVE_CONTACT',
        context,
        stepId,
        tick,
        sequence: nextSeq(),
        partId: firstPartIdWithSlot(parts, 'cylinder-head'),
        slot: 'cylinder-head',
        whatBroke: 'valvulas-cabecote',
        causingReading: {
          metric: 'pistonToValveClearanceMm',
          value: pistonValveClearanceMm,
          unit: 'mm',
          threshold: MINIMUM_LIMITS.pistonValveContactMm,
          comparator: '<',
        },
        conditionDurationSec: 0,
        effects: ['valve-damage', 'piston-damage'],
        healthAfterPercent: null,
      }),
    );
  }

  // --- Bind de mola esmagado (curso até o bind não comporta o lift) ---
  const bind = resolveSpringBind(spec, options.catalogueById ?? null, parts);
  if (bind != null) {
    const maxLiftMm = Math.max(
      spec.adjustments.camAndValvetrain.liftIntakeMm,
      spec.adjustments.camAndValvetrain.liftExhaustMm,
    );
    if (bind.availableTravelMm <= maxLiftMm) {
      events.push(
        createFailureEvent({
          ruleId: 'VALVE_FLOAT_SPRING_INSUFFICIENT',
          context,
          stepId,
          tick,
          sequence: nextSeq(),
          partId: firstPartIdWithSlot(parts, 'valve-springs'),
          slot: 'valve-springs',
          whatBroke: 'molas-de-valvula',
          causingReading: {
            metric: 'springAvailableTravelMm',
            value: bind.availableTravelMm,
            unit: 'mm',
            threshold: maxLiftMm,
            comparator: '<=',
          },
          secondaryReadings: [
            { metric: 'springInstalledLengthMm', value: bind.installedLengthMm, unit: 'mm', threshold: bind.installedLengthMm, comparator: '==' },
            { metric: 'springCoilBindLengthMm', value: bind.coilBindLengthMm, unit: 'mm', threshold: bind.coilBindLengthMm, comparator: '==' },
          ],
          conditionDurationSec: 0,
          effects: ['valve-damage', 'power-loss'],
          healthAfterPercent: null,
        }),
      );
    }
  }

  return events;
}

/** Folga pistão–válvula estimada (mm) das definições/instâncias; null se o catálogo não informar. */
export function resolvePistonValveClearanceMm(
  spec: EngineSpec,
  catalogueById: ReadonlyMap<string, PartDefinition> | null,
  parts: readonly PartInstance[] | null,
): number | null {
  const fromAttrs = (attrs: { minPistonValveClearanceMm?: number } | undefined | null): number | null => {
    const v = attrs?.minPistonValveClearanceMm;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  if (parts) {
    for (const slot of ['cylinder-head', 'camshaft'] as PartSlotId[]) {
      const hit = [...parts].sort(comparePartInstances).find((p) => p.slot === slot);
      const v = fromAttrs(hit?.attributes);
      if (v != null) return v;
    }
  }
  if (catalogueById) {
    for (const slot of ['cylinder-head', 'camshaft'] as PartSlotId[]) {
      const defId = spec.selectedPartDefinitionIds[slot];
      if (defId !== undefined) {
        const v = fromAttrs(catalogueById.get(defId)?.attributes);
        if (v != null) return v;
      }
    }
  }
  return null;
}

export interface SpringBindInfo {
  installedLengthMm: number;
  coilBindLengthMm: number;
  availableTravelMm: number;
}

/** Curso livre até o bind da mola (mm); null se o catálogo não informar os comprimentos. */
export function resolveSpringBind(
  spec: EngineSpec,
  catalogueById: ReadonlyMap<string, PartDefinition> | null,
  parts: readonly PartInstance[] | null,
): SpringBindInfo | null {
  const read = (
    attrs: { springInstalledLengthMm?: number; springCoilBindLengthMm?: number } | undefined | null,
  ): SpringBindInfo | null => {
    const inst = attrs?.springInstalledLengthMm;
    const bind = attrs?.springCoilBindLengthMm;
    if (typeof inst !== 'number' || typeof bind !== 'number') return null;
    if (!Number.isFinite(inst) || !Number.isFinite(bind)) return null;
    return { installedLengthMm: inst, coilBindLengthMm: bind, availableTravelMm: inst - bind };
  };
  if (parts) {
    const hit = [...parts].sort(comparePartInstances).find((p) => p.slot === 'valve-springs');
    const v = read(hit?.attributes);
    if (v) return v;
  }
  if (catalogueById) {
    const defId = spec.selectedPartDefinitionIds['valve-springs'];
    if (defId !== undefined) return read(catalogueById.get(defId)?.attributes);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Temporizadores de condição contínua (contrato F2/F4 — spec §9.2/D12)
// ---------------------------------------------------------------------------

/** Uma leitura de operação avaliada contra a sua regra de falha contínua. */
export interface ConditionEvaluationInput {
  ruleId: FailureRuleId;
  /** A condição está ativa NESTE tick (leitura cruzou o limiar)? */
  active: boolean;
  partId: string | null;
  slot: PartSlotId | null;
  whatBroke: string;
  causingReading: CausingReading;
  secondaryReadings?: CausingReading[];
  effects: FailureEffectCode[];
  healthAfterPercent: number | null;
}

export interface AdvanceConditionsResult {
  /** Novos temporizadores (cópia; input não é mutado). */
  timersSec: Partial<Record<FailureRuleId, number>>;
  events: CauseLogEntry[];
}

/**
 * Avança os temporizadores de regra por UM tick fixo (puro; base p/ dyno/corrida).
 * - Condição ativa: timer += dt; inativa: timer zera.
 * - Evento emitido UMA vez quando o timer atinge FAILURE_CONDITION_DURATIONS_SEC[rule]
 *   (duração 0 = imediato no primeiro tick ativo). Sem reemissão enquanto continuar
 *   ativa: o chamador deve zerar a saúde/tratar o efeito — aqui apenas sinalizamos
 *   a transição (timer que cruza o limiar neste tick).
 */
export function advanceFailureConditions(
  timersSec: Readonly<Partial<Record<FailureRuleId, number>>>,
  conditions: readonly ConditionEvaluationInput[],
  options: { tick: number; dtSec: number; context: SimContextId; stepId?: AssemblyStepId | null; sequenceBase?: number },
): AdvanceConditionsResult {
  const next: Record<string, number> = {};
  for (const k of Object.keys(timersSec)) {
    const v = timersSec[k as FailureRuleId];
    if (typeof v === 'number') next[k] = v;
  }
  const events: CauseLogEntry[] = [];
  let seq = options.sequenceBase ?? 0;
  // Ordem fixa: a ordem do array de condições fornecida pelo chamador (contrato F2).
  for (const cond of conditions) {
    const prev = next[cond.ruleId] ?? 0;
    if (!cond.active) {
      if (prev !== 0) next[cond.ruleId] = 0;
      continue;
    }
    const accumulated = prev + options.dtSec;
    next[cond.ruleId] = accumulated;
    const required = FAILURE_CONDITION_DURATIONS_SEC[cond.ruleId];
    // Duração 0 = imediato no primeiro tick ativo; inativo reseta prev para 0.
    const crossedNow =
      required === 0
        ? prev === 0
        : prev < required && accumulated >= required;
    if (crossedNow) {
      events.push(
        createFailureEvent({
          ruleId: cond.ruleId,
          context: options.context,
          stepId: options.stepId ?? null,
          tick: options.tick,
          sequence: seq++,
          partId: cond.partId,
          slot: cond.slot,
          whatBroke: cond.whatBroke,
          causingReading: cond.causingReading,
          secondaryReadings: cond.secondaryReadings,
          conditionDurationSec: accumulated >= required ? required : accumulated,
          effects: cond.effects,
          healthAfterPercent: cond.healthAfterPercent,
        }),
      );
    }
  }
  return { timersSec: next as Partial<Record<FailureRuleId, number>>, events };
}

// ---------------------------------------------------------------------------
// Variante por TICKS INTEIROS (decisão M1 da spec F2 §0) — fonte de verdade do dyno.
// Mesma semântica de `advanceFailureConditions`, mas contadores inteiros de ticks
// consecutivos ativos; nenhum limiar depende de soma float repetida de 1/60.
// A função F1 acima permanece intacta (goldens ENG-* dependem dela).
// ---------------------------------------------------------------------------

export interface AdvanceByTicksOptions {
  tick: number;
  /** Durações exigidas em ticks inteiros por regra (ex.: DYNO_FAILURE_DURATIONS_TICKS). */
  durationsTicks: Readonly<Partial<Record<FailureRuleId, number>>> & Readonly<Record<string, number>>;
  /** Passo p/ derivar conditionDurationSec dos eventos (default 1/60). */
  stepSeconds?: number;
  context: SimContextId;
  stepId?: AssemblyStepId | null;
  sequenceBase?: number;
}

export interface AdvanceByTicksResult {
  /** Novos contadores inteiros (cópia; input não é mutado). */
  activeTicks: Partial<Record<FailureRuleId, number>>;
  events: CauseLogEntry[];
}

/** Converte uma duração declarada em segundos p/ ticks inteiros (conversão única, spec §0.6). */
export function durationSecToTicks(sec: number): number {
  return Math.round(sec * 60);
}

/**
 * Avança contadores inteiros de condição por um tick (puro).
 * - Ativa: contador +1; inativa: zera.
 * - Evento no cruzamento `prev < requiredTicks <= activeTicks` (duração 0: 1º tick ativo).
 * - `conditionDurationSec` do evento = requiredTicks * stepSeconds (0 se requiredTicks = 0),
 *   conforme a semântica F1 para regras imediatas.
 */
export function advanceFailureConditionsByTicks(
  activeTicks: Readonly<Partial<Record<FailureRuleId, number>>>,
  conditions: readonly ConditionEvaluationInput[],
  options: AdvanceByTicksOptions,
): AdvanceByTicksResult {
  const next: Record<string, number> = {};
  for (const k of Object.keys(activeTicks)) {
    const v = activeTicks[k as FailureRuleId];
    if (typeof v === 'number') next[k] = v;
  }
  const stepSeconds = options.stepSeconds ?? 1 / 60;
  const events: CauseLogEntry[] = [];
  let seq = options.sequenceBase ?? 0;
  for (const cond of conditions) {
    const prev = next[cond.ruleId] ?? 0;
    if (!cond.active) {
      if (prev !== 0) next[cond.ruleId] = 0;
      continue;
    }
    const active = prev + 1;
    next[cond.ruleId] = active;
    const required = options.durationsTicks[cond.ruleId] ?? durationSecToTicks(FAILURE_CONDITION_DURATIONS_SEC[cond.ruleId]);
    const crossedNow = required === 0 ? prev === 0 : prev < required && active >= required;
    if (crossedNow) {
      events.push(
        createFailureEvent({
          ruleId: cond.ruleId,
          context: options.context,
          stepId: options.stepId ?? null,
          tick: options.tick,
          sequence: seq++,
          partId: cond.partId,
          slot: cond.slot,
          whatBroke: cond.whatBroke,
          causingReading: cond.causingReading,
          secondaryReadings: cond.secondaryReadings,
          conditionDurationSec: required === 0 ? 0 : required * stepSeconds,
          effects: cond.effects,
          healthAfterPercent: cond.healthAfterPercent,
        }),
      );
    }
  }
  return { activeTicks: next as Partial<Record<FailureRuleId, number>>, events };
}

/** Reexportado p/ conveniência: slots proibidos no NA (contrato). */
export { TURBO_ONLY_SLOTS, ASSEMBLY_STEPS };
