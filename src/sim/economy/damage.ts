/**
 * Racing Forge — F3 economia: dano/falha -> custo (contabilidade, spec §9).
 * A simulação da batida/falha é F1/F2/F4: aqui só convertemos a condição
 * JÁ REGISTRADA (health/ruleId/leitura causadora) em custo por linha,
 * arredondando por linha. Sem RNG. Criar avaliação não debita nada.
 */
import type { FailureEvent, PartSlotId } from '../engine/contracts';
import {
  CHASSIS_REPLACEMENT_COST_USD,
  DAMAGE_HEALTH_BANDS,
  type DamageAssessment,
  type DamageAssessmentInput,
  type DamageCostLineItem,
  type EconomyState,
  type PartManufacturingOffer,
} from './contracts';
import { getManufacturingOffer } from './fabrication';
import {
  appendLedgerEntry,
  cloneEconomyState,
  fail,
  isNonNegativeInteger,
  isValidTick,
  type EconomyResult,
} from './ledger';

/** Ordem canônica de slots (NA obrigatórios + turbo-only ao fim, como no F1). */
const SLOT_ORDER: readonly PartSlotId[] = [
  'block', 'crankshaft', 'main-bearings', 'rod-bearings', 'connecting-rods', 'pistons',
  'piston-rings', 'wrist-pins', 'cylinder-head', 'head-gasket', 'intake-valves',
  'exhaust-valves', 'valve-springs', 'valve-retainers-seals', 'camshaft', 'cam-drive',
  'intake-system', 'fuel-system', 'exhaust-system', 'oil-pump', 'oil-pan', 'oil-cooler',
  'cooling-system', 'ignition-system', 'sensors', 'turbocharger', 'intercooler', 'wastegate',
];

function slotIndex(slot: PartSlotId | null): number {
  if (slot === null) return SLOT_ORDER.length;
  const idx = SLOT_ORDER.indexOf(slot);
  return idx >= 0 ? idx : SLOT_ORDER.length;
}

function healthBand(healthAfterPercent: number): { fractionBp: number; kind: 'repair' | 'replacement' } | null {
  if (healthAfterPercent === 100) return { fractionBp: 0, kind: 'repair' };
  for (const band of DAMAGE_HEALTH_BANDS) {
    if (healthAfterPercent >= band.minHealthPercentAfter && healthAfterPercent <= band.maxHealthPercentAfter) {
      return { fractionBp: band.fractionBp, kind: band.kind };
    }
  }
  return null;
}

export interface DamageConversionResult {
  ok: boolean;
  lineItems: DamageCostLineItem[];
  totalUsd: number;
}

/**
 * Converte linhas de entrada em linhas de custo recomputando fração/valor
 * pela banda de saúde (spec §9.1) — valores fractionBp/amountUsd vindos na
 * entrada são ignorados. Perda total vira 1 linha de chassi.
 */
export function convertDamageLines(
  input: DamageAssessmentInput,
  offersByPartId?: readonly PartManufacturingOffer[],
): DamageConversionResult {
  if (input.severity === 'total-loss') {
    const first = input.lineItems[0];
    const line: DamageCostLineItem = {
      partId: first?.partId ?? null,
      slot: first?.slot ?? null,
      partDefinitionId: first?.partDefinitionId ?? null,
      carModuleDefinitionId: first?.carModuleDefinitionId ?? null,
      kind: 'replacement',
      healthBeforePercent: first?.healthBeforePercent ?? 100,
      healthAfterPercent: first?.healthAfterPercent ?? 0,
      replacementCostUsd: CHASSIS_REPLACEMENT_COST_USD,
      fractionBp: 10000,
      amountUsd: CHASSIS_REPLACEMENT_COST_USD,
    };
    return { ok: true, lineItems: [line], totalUsd: CHASSIS_REPLACEMENT_COST_USD };
  }

  const converted: Array<{ line: DamageCostLineItem; index: number }> = [];
  let total = 0;
  for (let i = 0; i < input.lineItems.length; i += 1) {
    const raw = input.lineItems[i];
    const band = healthBand(raw.healthAfterPercent);
    if (!band) return { ok: false, lineItems: [], totalUsd: 0 };
    if (!Number.isFinite(raw.healthBeforePercent) || raw.healthBeforePercent < 0 || raw.healthBeforePercent > 100) {
      return { ok: false, lineItems: [], totalUsd: 0 };
    }
    let replacementCostUsd = raw.replacementCostUsd;
    if (replacementCostUsd === undefined || replacementCostUsd === null) {
      const offer = raw.partDefinitionId
        ? getManufacturingOffer(raw.partDefinitionId, offersByPartId)
        : null;
      if (!offer || !isNonNegativeInteger(offer.manufactureCostUsd)) {
        return { ok: false, lineItems: [], totalUsd: 0 };
      }
      replacementCostUsd = offer.manufactureCostUsd;
    } else if (!isNonNegativeInteger(replacementCostUsd) || replacementCostUsd <= 0) {
      // Valor monetário inválido fornecido: rejeitar (sem fallback silencioso).
      return { ok: false, lineItems: [], totalUsd: 0 };
    }
    const amountUsd = Math.round((replacementCostUsd * band.fractionBp) / 10000);
    total += amountUsd;
    converted.push({
      index: i,
      line: {
        partId: raw.partId,
        slot: raw.slot,
        partDefinitionId: raw.partDefinitionId,
        carModuleDefinitionId: raw.carModuleDefinitionId,
        kind: band.kind,
        healthBeforePercent: raw.healthBeforePercent,
        healthAfterPercent: raw.healthAfterPercent,
        replacementCostUsd,
        fractionBp: band.fractionBp,
        amountUsd,
      },
    });
  }
  converted.sort((a, b) => {
    const ds = slotIndex(a.line.slot) - slotIndex(b.line.slot);
    if (ds !== 0) return ds;
    const pa = a.line.partId ?? '';
    const pb = b.line.partId ?? '';
    if (pa < pb) return -1;
    if (pa > pb) return 1;
    return a.index - b.index;
  });
  return { ok: true, lineItems: converted.map((c) => c.line), totalUsd: total };
}

export type CreateDamageAssessmentResult = EconomyResult<{ assessmentId: string }>;

/** Cria avaliação pending (sem débito). Causa copiada do input (ruleId/leitura). */
export function createDamageAssessment(
  state: EconomyState,
  input: DamageAssessmentInput,
  offersByPartId?: readonly PartManufacturingOffer[],
): CreateDamageAssessmentResult {
  const converted = convertDamageLines(input, offersByPartId);
  if (!converted.ok) {
    return fail(state, 'economy-invalid-amount', { field: 'damageLineItems' });
  }
  const draft = cloneEconomyState(state);
  const seq = draft.nextDamageAssessmentSeq;
  draft.nextDamageAssessmentSeq = seq + 1;
  const assessmentId = `damage-${seq}`;
  const assessment: DamageAssessment = {
    id: assessmentId,
    sourceContext: input.sourceContext,
    sourceEventId: input.sourceEventId,
    ruleId: input.ruleId,
    causingReading: input.causingReading ? { ...input.causingReading } : null,
    severity: input.severity,
    lineItems: converted.lineItems,
    totalUsd: converted.totalUsd,
    status: 'pending',
    createdWeekIndex: draft.weekIndex,
    settledWeekIndex: null,
    settledLedgerSeq: null,
  };
  draft.damageAssessments.push(assessment);
  return { ok: true, state: draft, assessmentId };
}

/** Monta input de avaliação a partir de um FailureEvent F1/F2 (cópia da causa). */
export function damageAssessmentInputFromFailureEvent(
  event: FailureEvent,
  lineItems: DamageCostLineItem[],
  severity: DamageAssessmentInput['severity'] = 'repairable',
): DamageAssessmentInput {
  return {
    sourceContext: event.context,
    sourceEventId: event.id,
    ruleId: event.ruleId,
    causingReading: event.causingReading,
    severity,
    lineItems,
  };
}

export type PayDamageAssessmentResult = EconomyResult<{ assessmentId: string; paidUsd: number }>;

/**
 * Paga avaliação pending se houver caixa (M4). Pagar NÃO restaura saúde —
 * reparo/troca é ato F1 (estoque). Sem caixa: segue pending, zero mudança.
 */
export function payDamageAssessment(state: EconomyState, assessmentId: string, tick: number): PayDamageAssessmentResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  const assessment = state.damageAssessments.find((a) => a.id === assessmentId);
  if (!assessment) {
    return fail(state, 'economy-damage-assessment-not-found', { assessmentId });
  }
  if (assessment.status !== 'pending') {
    return fail(state, 'economy-damage-assessment-not-pending', { assessmentId, status: assessment.status });
  }
  if (state.cashBalanceUsd < assessment.totalUsd) {
    return fail(state, 'economy-insufficient-funds', { assessmentId, requiredUsd: assessment.totalUsd, cashBalanceUsd: state.cashBalanceUsd });
  }
  const draft = cloneEconomyState(state);
  const target = draft.damageAssessments.find((a) => a.id === assessmentId) as DamageAssessment;
  let settledSeq: number | null = null;
  if (assessment.totalUsd > 0) {
    const entry = appendLedgerEntry(draft, {
      amountUsd: -assessment.totalUsd,
      weekIndex: draft.weekIndex,
      tick,
      causeCode: 'repair-damage',
      refId: assessmentId,
      causeParams: {
        ruleId: assessment.ruleId ?? '',
        sourceContext: assessment.sourceContext,
        severity: assessment.severity,
        lineCount: assessment.lineItems.length,
        ...(assessment.causingReading
          ? {
              causingMetric: assessment.causingReading.metric,
              causingValue: assessment.causingReading.value,
              causingThreshold: assessment.causingReading.threshold,
              causingUnit: assessment.causingReading.unit,
            }
          : {}),
      },
    });
    settledSeq = entry ? entry.seq : null;
  }
  target.status = 'settled';
  target.settledWeekIndex = draft.weekIndex;
  target.settledLedgerSeq = settledSeq;
  return { ok: true, state: draft, assessmentId, paidUsd: assessment.totalUsd };
}

/** Marca avaliação como descartada (written-off) sem lançamento — ato F1 futuro. */
export function markDamageWrittenOff(state: EconomyState, assessmentId: string): EconomyResult<{ assessmentId: string }> {
  const assessment = state.damageAssessments.find((a) => a.id === assessmentId);
  if (!assessment) {
    return fail(state, 'economy-damage-assessment-not-found', { assessmentId });
  }
  if (assessment.status !== 'pending') {
    return fail(state, 'economy-damage-assessment-not-pending', { assessmentId, status: assessment.status });
  }
  const draft = cloneEconomyState(state);
  const target = draft.damageAssessments.find((a) => a.id === assessmentId) as DamageAssessment;
  target.status = 'written-off';
  return { ok: true, state: draft, assessmentId };
}
