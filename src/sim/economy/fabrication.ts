/**
 * Racing Forge — F3 economia: fabricação vinculada ao catálogo F1.
 * Ofertas: sementes do contrato (MANUFACTURING_OFFERS_SEED) + defaults por
 * slot para as demais definições de parts.json, geradas deterministicamente
 * da ordem do catálogo F1. Peças novas de P&D exigem projeto concluído.
 * Sem RNG. Estoque = conjuntos (uniformidade F1 §4.3).
 */
import { ENGINE_PART_CATALOGUE, ENGINE_PART_CATALOGUE_BY_ID } from '../engine/catalogue';
import type { PartDefinition, PartSlotId } from '../engine/contracts';
import {
  MANUFACTURING_OFFERS_SEED,
  MAX_ACTIVE_MANUFACTURING_ORDERS,
  type EconomyState,
  type ManufacturingOrder,
  type PartManufacturingOffer,
} from './contracts';
import { hasCompletedProject } from './rd';
import { manufacturingTimeBonusBpForState } from './staff';
import {
  appendLedgerEntry,
  cloneEconomyState,
  fail,
  isPositiveInteger,
  isValidTick,
  type EconomyResult,
} from './ledger';

/** Peças desbloqueáveis por P&D (definidas em parts.json na integração F3). */
export const RND_UNLOCKABLE_PART_IDS: readonly string[] = [
  'connecting-rods-titanium',
  'pistons-forged-light',
  'turbocharger-efficient',
  'intercooler-large',
] as const;

/** Defaults TODO_BALANCEAMENTO por slot para definições sem oferta-semente. */
const SLOT_OFFER_DEFAULTS: Readonly<Record<PartSlotId, { manufactureCostUsd: number; baseBuildWeeks: number }>> = {
  block: { manufactureCostUsd: 60000, baseBuildWeeks: 3 },
  crankshaft: { manufactureCostUsd: 28000, baseBuildWeeks: 2 },
  'main-bearings': { manufactureCostUsd: 8000, baseBuildWeeks: 1 },
  'rod-bearings': { manufactureCostUsd: 6000, baseBuildWeeks: 1 },
  'connecting-rods': { manufactureCostUsd: 14000, baseBuildWeeks: 1 },
  pistons: { manufactureCostUsd: 11000, baseBuildWeeks: 1 },
  'piston-rings': { manufactureCostUsd: 5000, baseBuildWeeks: 1 },
  'wrist-pins': { manufactureCostUsd: 5000, baseBuildWeeks: 1 },
  'cylinder-head': { manufactureCostUsd: 35000, baseBuildWeeks: 2 },
  'head-gasket': { manufactureCostUsd: 4000, baseBuildWeeks: 1 },
  'intake-valves': { manufactureCostUsd: 6000, baseBuildWeeks: 1 },
  'exhaust-valves': { manufactureCostUsd: 6000, baseBuildWeeks: 1 },
  'valve-springs': { manufactureCostUsd: 5000, baseBuildWeeks: 1 },
  'valve-retainers-seals': { manufactureCostUsd: 4000, baseBuildWeeks: 1 },
  camshaft: { manufactureCostUsd: 20000, baseBuildWeeks: 2 },
  'cam-drive': { manufactureCostUsd: 12000, baseBuildWeeks: 1 },
  'intake-system': { manufactureCostUsd: 15000, baseBuildWeeks: 1 },
  'fuel-system': { manufactureCostUsd: 12000, baseBuildWeeks: 1 },
  'exhaust-system': { manufactureCostUsd: 18000, baseBuildWeeks: 2 },
  turbocharger: { manufactureCostUsd: 45000, baseBuildWeeks: 2 },
  intercooler: { manufactureCostUsd: 9000, baseBuildWeeks: 1 },
  wastegate: { manufactureCostUsd: 8000, baseBuildWeeks: 1 },
  'oil-pump': { manufactureCostUsd: 9000, baseBuildWeeks: 1 },
  'oil-pan': { manufactureCostUsd: 7000, baseBuildWeeks: 1 },
  'oil-cooler': { manufactureCostUsd: 6000, baseBuildWeeks: 1 },
  'cooling-system': { manufactureCostUsd: 14000, baseBuildWeeks: 1 },
  'ignition-system': { manufactureCostUsd: 10000, baseBuildWeeks: 1 },
  sensors: { manufactureCostUsd: 6000, baseBuildWeeks: 1 },
};

/** Ofertas extras das peças de P&D (pré-requisito = projeto que desbloqueia). */
const RND_PART_OFFERS: readonly PartManufacturingOffer[] = [
  { partDefinitionId: 'connecting-rods-titanium', slot: 'connecting-rods', manufactureCostUsd: 26000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: ['biela-titanio'] },
  { partDefinitionId: 'pistons-forged-light', slot: 'pistons', manufactureCostUsd: 20000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: ['pistao-forjado-leve'] },
  { partDefinitionId: 'turbocharger-efficient', slot: 'turbocharger', manufactureCostUsd: 75000, baseBuildWeeks: 3, requiredCapabilityIds: [], requiredProjectIds: ['turbo-eficiente'] },
  { partDefinitionId: 'intercooler-large', slot: 'intercooler', manufactureCostUsd: 16000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: ['intercooler-maior'] },
] as const;

function buildManufacturingOffers(catalogue: readonly PartDefinition[]): PartManufacturingOffer[] {
  const byId = new Map<string, PartManufacturingOffer>();
  for (const seed of MANUFACTURING_OFFERS_SEED) byId.set(seed.partDefinitionId, seed);
  for (const extra of RND_PART_OFFERS) byId.set(extra.partDefinitionId, extra);
  const offers: PartManufacturingOffer[] = [];
  for (const def of catalogue) {
    const seed = byId.get(def.id);
    if (seed) {
      offers.push(seed);
    } else {
      const d = SLOT_OFFER_DEFAULTS[def.slot];
      offers.push({
        partDefinitionId: def.id,
        slot: def.slot,
        manufactureCostUsd: d.manufactureCostUsd,
        baseBuildWeeks: d.baseBuildWeeks,
        requiredCapabilityIds: [],
        requiredProjectIds: [],
      });
    }
  }
  return offers;
}

/** Catálogo completo de ofertas (ordem = ordem de parts.json). */
export const MANUFACTURING_OFFERS: readonly PartManufacturingOffer[] = buildManufacturingOffers(ENGINE_PART_CATALOGUE);

export function getManufacturingOffer(partDefinitionId: string, offers: readonly PartManufacturingOffer[] = MANUFACTURING_OFFERS): PartManufacturingOffer | null {
  return offers.find((o) => o.partDefinitionId === partDefinitionId) ?? null;
}

export function getPartDefinition(partDefinitionId: string): PartDefinition | null {
  return ENGINE_PART_CATALOGUE_BY_ID.get(partDefinitionId) ?? null;
}

/** Duração efetiva congelada com mecânicos atuais (spec §8.2). */
export function effectiveManufacturingDurationWeeks(state: EconomyState, offer: PartManufacturingOffer): number {
  const bonusBp = manufacturingTimeBonusBpForState(state);
  return Math.max(1, Math.round((offer.baseBuildWeeks * (10000 - bonusBp)) / 10000));
}

/** IDs desbloqueados no nascimento da economia: todo o catálogo base F1. */
export function initialUnlockedPartDefinitionIds(catalogue: readonly PartDefinition[] = ENGINE_PART_CATALOGUE): string[] {
  return catalogue
    .map((d) => d.id)
    .filter((id) => !(RND_UNLOCKABLE_PART_IDS as readonly string[]).includes(id))
    .sort();
}

export interface PlaceManufacturingOrderOptions {
  origin?: 'manufactured' | 'purchased';
  offers?: readonly PartManufacturingOffer[];
}

export type PlaceManufacturingOrderResult = EconomyResult<{ orderId: string; partDefinitionId: string; durationWeeks: number }>;

/**
 * Pede fabricação (ou compra, mesmo custo/tempo — spec §8). Gates: definição
 * e oferta existem → desbloqueada → capacidades/pré-requisitos → slot → caixa.
 */
export function placeManufacturingOrder(
  state: EconomyState,
  partDefinitionId: string,
  tick: number,
  options: PlaceManufacturingOrderOptions = {},
): PlaceManufacturingOrderResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  const offers = options.offers ?? MANUFACTURING_OFFERS;
  const def = getPartDefinition(partDefinitionId);
  const offer = getManufacturingOffer(partDefinitionId, offers);
  if (!def || !offer) {
    return fail(state, 'economy-part-definition-not-found', { partDefinitionId });
  }
  if (!state.unlockedPartDefinitionIds.includes(partDefinitionId)) {
    return fail(state, 'economy-part-not-unlocked', { partDefinitionId });
  }
  const missingCaps = offer.requiredCapabilityIds.filter((c) => !state.unlockedCapabilityIds.includes(c));
  if (missingCaps.length > 0) {
    return fail(state, 'economy-project-prerequisite-not-met', { partDefinitionId, missingCapabilityIds: missingCaps.join(',') });
  }
  const missingProjects = offer.requiredProjectIds.filter((id) => !hasCompletedProject(state, id));
  if (missingProjects.length > 0) {
    return fail(state, 'economy-project-prerequisite-not-met', { partDefinitionId, missingProjectIds: missingProjects.join(',') });
  }
  if (!isPositiveInteger(offer.manufactureCostUsd) || !isPositiveInteger(offer.baseBuildWeeks)) {
    return fail(state, 'economy-invalid-amount', { partDefinitionId });
  }
  const activeCount = state.manufacturingOrders.filter((o) => o.status === 'in-progress').length;
  if (activeCount >= MAX_ACTIVE_MANUFACTURING_ORDERS) {
    return fail(state, 'economy-manufacturing-slot-unavailable', { partDefinitionId, maxActiveManufacturingOrders: MAX_ACTIVE_MANUFACTURING_ORDERS });
  }
  if (state.cashBalanceUsd < offer.manufactureCostUsd) {
    return fail(state, 'economy-insufficient-funds', { partDefinitionId, requiredUsd: offer.manufactureCostUsd, cashBalanceUsd: state.cashBalanceUsd });
  }

  const draft = cloneEconomyState(state);
  const seq = draft.nextManufacturingOrderSeq;
  draft.nextManufacturingOrderSeq = seq + 1;
  const orderId = `order-${seq}`;
  const durationWeeks = effectiveManufacturingDurationWeeks(state, offer);
  const order: ManufacturingOrder = {
    id: orderId,
    partDefinitionId,
    slot: offer.slot,
    origin: options.origin ?? 'manufactured',
    status: 'in-progress',
    costUsd: offer.manufactureCostUsd,
    durationWeeks,
    weeksRemaining: durationWeeks,
    placedSeq: seq,
    placedWeekIndex: draft.weekIndex,
    completedWeekIndex: null,
  };
  draft.manufacturingOrders.push(order);
  appendLedgerEntry(draft, {
    amountUsd: -offer.manufactureCostUsd,
    weekIndex: draft.weekIndex,
    tick,
    causeCode: 'manufacturing-order',
    refId: orderId,
    causeParams: { partDefinitionId, slot: offer.slot, durationWeeks, origin: order.origin },
  });
  return { ok: true, state: draft, orderId, partDefinitionId, durationWeeks };
}

export type CancelManufacturingOrderResult = EconomyResult<{ orderId: string }>;

/** Cancela sem reembolso e sem estoque (spec §8.2). */
export function cancelManufacturingOrder(state: EconomyState, orderId: string, _tick: number): CancelManufacturingOrderResult {
  const order = state.manufacturingOrders.find((o) => o.id === orderId);
  if (!order || order.status !== 'in-progress') {
    return fail(state, 'economy-order-not-found', { orderId, status: order ? order.status : 'missing' });
  }
  const draft = cloneEconomyState(state);
  const target = draft.manufacturingOrders.find((o) => o.id === orderId) as ManufacturingOrder;
  target.status = 'cancelled';
  return { ok: true, state: draft, orderId };
}

export type ConsumeInventoryResult = EconomyResult<{ partDefinitionId: string; remaining: number }>;

/**
 * Baixa 1 conjunto do estoque (integração F1 instalar peça, spec §8.3).
 * Sem estoque => rejeição atômica (economy-invalid-amount, field=inventory).
 */
export function consumeInventoryPart(state: EconomyState, partDefinitionId: string): ConsumeInventoryResult {
  const count = state.inventoryPartDefinitionIds[partDefinitionId] ?? 0;
  if (count <= 0) {
    return fail(state, 'economy-invalid-amount', { field: 'inventory', partDefinitionId });
  }
  const draft = cloneEconomyState(state);
  const remaining = count - 1;
  if (remaining === 0) delete draft.inventoryPartDefinitionIds[partDefinitionId];
  else draft.inventoryPartDefinitionIds[partDefinitionId] = remaining;
  return { ok: true, state: draft, partDefinitionId, remaining };
}
