/**
 * Racing Forge — F3 economia: criação do estado, patrocinadores,
 * fechamento de semana (C1–C7, ordem fixa) e bookings F4/F5/dyno.
 * Semana é o tempo da economia (M2): ticks só carimbam lançamentos.
 * Sem RNG, sem relógio, dinheiro inteiro.
 */
import { ENGINE_PART_CATALOGUE } from '../engine/catalogue';
import {
  CHAMPIONSHIP_PRIZE_USD_BY_POSITION,
  DRIVER_OFFER_CATALOGUE,
  DYNO_COST_PER_HOUR_USD,
  DYNO_TICKS_PER_HOUR_AT_60HZ,
  ECONOMY_CONTRACT_VERSION,
  ECONOMY_POINTS_TOP6,
  FOUNDING_CONTRACT_DURATION_WEEKS,
  FOUNDING_SPONSOR_DURATION_WEEKS,
  INITIAL_BALANCE_USD,
  MAX_ACTIVE_SPONSOR_DEALS,
  RACE_ENTRY_FEE_USD_PER_CAR,
  RACE_PRIZE_USD_BY_POSITION,
  RND_PROJECT_CATALOG_MVP,
  SPONSOR_OFFER_CATALOGUE,
  STAFF_OFFER_CATALOGUE,
  WEEKLY_FIXED_COSTS_USD,
  type ChampionshipEconomyBookingInput,
  type Driver,
  type EconomyState,
  type RaceCarEconomyInput,
  type RaceEconomyBookingInput,
  type SponsorDeal,
  type SponsorObjective,
  type SponsorOffer,
  type StaffMember,
  type WeekCloseSummary,
  type DynoEconomyInput,
} from './contracts';
import { convertDamageLines } from './damage';
import { initialUnlockedPartDefinitionIds, RND_UNLOCKABLE_PART_IDS } from './fabrication';
import { isContractActiveInWeek } from './staff';
import {
  appendLedgerEntry,
  cloneEconomyState,
  fail,
  isNonNegativeInteger,
  isPositiveInteger,
  isValidTick,
  mergeSortedUnique,
  type EconomyResult,
} from './ledger';

// ---------------------------------------------------------------------------
// Criação determinística do estado
// ---------------------------------------------------------------------------

export interface CreateEconomyStateInit {
  initialBalanceUsd?: number;
  /** false = elenco vazio (fixture para testes). Default true (equipe fundadora). */
  includeDefaultTeam?: boolean;
  foundingStaffOfferIds?: readonly string[];
  foundingDriverOfferIds?: readonly string[];
  foundingSponsorOfferIds?: readonly string[];
  foundingContractDurationWeeks?: number;
  foundingSponsorDurationWeeks?: number;
  startingWeekIndex?: number;
  extraUnlockedPartDefinitionIds?: readonly string[];
  extraUnlockedCapabilityIds?: readonly string[];
}

const DEFAULT_FOUNDING_STAFF_IDS = [
  'staff-chefe-nivel-3',
  'staff-mecanico-nivel-2',
  'staff-mecanico-nivel-3',
  'staff-estrategista-nivel-2',
  'staff-aero-nivel-3',
] as const;
const DEFAULT_FOUNDING_DRIVER_IDS = ['piloto-base-a', 'piloto-base-b'] as const;
const DEFAULT_FOUNDING_SPONSOR_IDS = ['patrocinio-base-1985'] as const;

/**
 * Cria EconomyState determinístico. Ledger começa (se initialBalanceUsd > 0)
 * com o crédito initial-funding seq=1 — essa é a parcela inicial na soma do
 * ledger (ver verifyLedger). Contratos fundadores têm signingFeeUsd = 0
 * (fundação, sem lançamento extra). Lança apenas em fixture inválida do
 * chamador (init fora das faixas); atos de jogo usam EconomyResult.
 */
export function createEconomyState(init: CreateEconomyStateInit = {}): EconomyState {
  const initialBalanceUsd = init.initialBalanceUsd ?? INITIAL_BALANCE_USD;
  if (!isNonNegativeInteger(initialBalanceUsd)) {
    throw new Error(`economy-invalid-amount: initialBalanceUsd=${initialBalanceUsd}`);
  }
  const startWeek = init.startingWeekIndex ?? 0;
  if (!isNonNegativeInteger(startWeek)) {
    throw new Error(`economy-invalid-week: startingWeekIndex=${startWeek}`);
  }
  const contractDuration = init.foundingContractDurationWeeks ?? FOUNDING_CONTRACT_DURATION_WEEKS;
  const sponsorDuration = init.foundingSponsorDurationWeeks ?? FOUNDING_SPONSOR_DURATION_WEEKS;
  if (!isPositiveInteger(contractDuration) || !isPositiveInteger(sponsorDuration)) {
    throw new Error('economy-invalid-week: duração fundadora deve ser inteiro >= 1');
  }

  const baseMaterials = ENGINE_PART_CATALOGUE.filter(
    (d) => !(RND_UNLOCKABLE_PART_IDS as readonly string[]).includes(d.id),
  ).map((d) => d.material);

  const state: EconomyState = {
    schemaVersion: 1,
    contractVersion: ECONOMY_CONTRACT_VERSION,
    cashBalanceUsd: 0,
    initialBalanceUsd,
    weekIndex: startWeek,
    nextLedgerSeq: 1,
    nextPersonSeq: 1,
    nextContractSeq: 1,
    nextSponsorSeq: 1,
    nextRnDInstanceSeq: 1,
    nextManufacturingOrderSeq: 1,
    nextDamageAssessmentSeq: 1,
    staff: [],
    drivers: [],
    contracts: [],
    sponsorDeals: [],
    ledger: [],
    rndInstances: [],
    unlockedPartDefinitionIds: mergeSortedUnique(
      initialUnlockedPartDefinitionIds(),
      init.extraUnlockedPartDefinitionIds ?? [],
    ),
    unlockedMaterialIds: mergeSortedUnique([], [...new Set(baseMaterials)]),
    unlockedCapabilityIds: mergeSortedUnique([], init.extraUnlockedCapabilityIds ?? []),
    unlockedCarModuleDefinitionIds: [],
    manufacturingOrders: [],
    inventoryPartDefinitionIds: {},
    damageAssessments: [],
    raceBookings: [],
    championshipBookings: [],
    weekCloseHistory: [],
  };

  if (initialBalanceUsd > 0) {
    appendLedgerEntry(state, {
      amountUsd: initialBalanceUsd,
      weekIndex: startWeek,
      tick: 0,
      causeCode: 'initial-funding',
      refId: 'initial-funding',
      causeParams: {},
    });
  }

  if (init.includeDefaultTeam === false) return state;

  const staffIds = init.foundingStaffOfferIds ?? [...DEFAULT_FOUNDING_STAFF_IDS];
  for (const offerId of staffIds) {
    const offer = STAFF_OFFER_CATALOGUE.find((o) => o.personOfferId === offerId);
    if (!offer) throw new Error(`economy-person-not-found: ${offerId}`);
    const personSeq = state.nextPersonSeq++;
    const personId = `person-${personSeq}`;
    const contractSeq = state.nextContractSeq++;
    const contractId = `contract-${contractSeq}`;
    const person: StaffMember = {
      id: personId,
      namePtBr: offer.namePtBr,
      role: offer.role,
      skillLevel: offer.skillLevel,
      contractId,
      hiredWeekIndex: startWeek,
    };
    state.staff.push(person);
    state.contracts.push({
      id: contractId,
      personId,
      kind: 'staff',
      role: offer.role,
      driverIndex: null,
      weeklySalaryUsd: offer.weeklySalaryUsd,
      signingFeeUsd: 0,
      severanceWeeks: offer.severanceWeeks,
      startWeekIndex: startWeek,
      endWeekIndexExclusive: startWeek + contractDuration,
      status: 'active',
      endedWeekIndex: null,
    });
  }

  const driverIds = init.foundingDriverOfferIds ?? [...DEFAULT_FOUNDING_DRIVER_IDS];
  if (driverIds.length > 2) throw new Error('economy-driver-capacity-exceeded: fundadores');
  driverIds.forEach((offerId, idx) => {
    const offer = DRIVER_OFFER_CATALOGUE.find((o) => o.personOfferId === offerId);
    if (!offer) throw new Error(`economy-person-not-found: ${offerId}`);
    const personSeq = state.nextPersonSeq++;
    const personId = `person-${personSeq}`;
    const contractSeq = state.nextContractSeq++;
    const contractId = `contract-${contractSeq}`;
    const driverIndex = idx as 0 | 1;
    const driver: Driver = {
      id: personId,
      namePtBr: offer.namePtBr,
      driverIndex,
      attributes: { ...offer.attributes },
      contractId,
      hiredWeekIndex: startWeek,
    };
    state.drivers.push(driver);
    state.contracts.push({
      id: contractId,
      personId,
      kind: 'driver',
      role: null,
      driverIndex,
      weeklySalaryUsd: offer.weeklySalaryUsd,
      signingFeeUsd: 0,
      severanceWeeks: offer.severanceWeeks,
      startWeekIndex: startWeek,
      endWeekIndexExclusive: startWeek + contractDuration,
      status: 'active',
      endedWeekIndex: null,
    });
  });

  const sponsorIds = init.foundingSponsorOfferIds ?? [...DEFAULT_FOUNDING_SPONSOR_IDS];
  for (const offerId of sponsorIds) {
    const offer = SPONSOR_OFFER_CATALOGUE.find((o) => o.sponsorOfferId === offerId);
    if (!offer) throw new Error(`economy-sponsor-not-found: ${offerId}`);
    const seq = state.nextSponsorSeq++;
    state.sponsorDeals.push({
      id: `sponsor-${seq}`,
      namePtBr: offer.namePtBr,
      weeklyBaseUsd: offer.weeklyBaseUsd,
      perRaceUsd: offer.perRaceUsd,
      objectives: offer.objectives.map((o) => ({ ...o })),
      startWeekIndex: startWeek,
      endWeekIndexExclusive: startWeek + sponsorDuration,
      status: 'active',
      endedWeekIndex: null,
    });
  }

  return state;
}

// ---------------------------------------------------------------------------
// Patrocinadores: assinatura
// ---------------------------------------------------------------------------

export function getSponsorOfferById(id: string): SponsorOffer | null {
  return SPONSOR_OFFER_CATALOGUE.find((o) => o.sponsorOfferId === id) ?? null;
}

export function isSponsorActiveInWeek(deal: SponsorDeal, weekIndex: number): boolean {
  return deal.status === 'active' && deal.startWeekIndex <= weekIndex && weekIndex < deal.endWeekIndexExclusive;
}

export interface SignSponsorDealInput {
  sponsorOfferId?: string;
  offerId?: string;
  namePtBr?: string;
  weeklyBaseUsd?: number;
  perRaceUsd?: number;
  objectives?: readonly SponsorObjective[];
  durationWeeks: number;
}

export type SignSponsorDealResult = EconomyResult<{ sponsorDealId: string }>;

function validObjective(o: SponsorObjective): boolean {
  if (!isNonNegativeInteger(o.bonusUsd)) return false;
  if (o.kind === 'finish-position-at-or-better') return Number.isInteger(o.targetPosition) && o.targetPosition >= 1 && o.targetPosition <= 6;
  if (o.kind === 'points-in-round-at-least') return isNonNegativeInteger(o.targetPoints);
  if (o.kind === 'all-cars-finish') return true;
  return Number.isInteger(o.targetPosition) && o.targetPosition >= 1 && o.targetPosition <= 8;
}

export function signSponsorDeal(state: EconomyState, input: SignSponsorDealInput, _tick: number): SignSponsorDealResult {
  const offerId = input.sponsorOfferId ?? input.offerId;
  let namePtBr = input.namePtBr;
  let weeklyBaseUsd = input.weeklyBaseUsd;
  let perRaceUsd = input.perRaceUsd;
  let objectives: readonly SponsorObjective[] = input.objectives ?? [];
  if (offerId !== undefined) {
    const offer = getSponsorOfferById(offerId);
    if (!offer) {
      return fail(state, 'economy-invalid-amount', { field: 'sponsorOfferId', value: offerId });
    }
    namePtBr = namePtBr ?? offer.namePtBr;
    weeklyBaseUsd = weeklyBaseUsd ?? offer.weeklyBaseUsd;
    perRaceUsd = perRaceUsd ?? offer.perRaceUsd;
    if (input.objectives === undefined) objectives = offer.objectives;
  }
  if (!namePtBr || !isNonNegativeInteger(weeklyBaseUsd) || !isNonNegativeInteger(perRaceUsd)) {
    return fail(state, 'economy-invalid-amount', { field: 'sponsorDeal' });
  }
  if (!isPositiveInteger(input.durationWeeks)) {
    return fail(state, 'economy-invalid-week', { field: 'durationWeeks', value: String(input.durationWeeks) });
  }
  if (!objectives.every(validObjective)) {
    return fail(state, 'economy-invalid-amount', { field: 'objectives' });
  }
  const activeCount = state.sponsorDeals.filter((d) => isSponsorActiveInWeek(d, state.weekIndex)).length;
  if (activeCount >= MAX_ACTIVE_SPONSOR_DEALS) {
    return fail(state, 'economy-sponsor-capacity-exceeded', { maxActiveSponsorDeals: MAX_ACTIVE_SPONSOR_DEALS });
  }
  const draft = cloneEconomyState(state);
  const seq = draft.nextSponsorSeq;
  draft.nextSponsorSeq = seq + 1;
  const sponsorDealId = `sponsor-${seq}`;
  draft.sponsorDeals.push({
    id: sponsorDealId,
    namePtBr,
    weeklyBaseUsd: weeklyBaseUsd as number,
    perRaceUsd: perRaceUsd as number,
    objectives: objectives.map((o) => ({ ...o })),
    startWeekIndex: draft.weekIndex,
    endWeekIndexExclusive: draft.weekIndex + input.durationWeeks,
    status: 'active',
    endedWeekIndex: null,
  });
  return { ok: true, state: draft, sponsorDealId };
}

// ---------------------------------------------------------------------------
// Fechamento de semana C1–C7 (ordem canônica, spec §2.2)
// ---------------------------------------------------------------------------

export type CloseWeekResult =
  | { ok: true; state: EconomyState; summary: WeekCloseSummary }
  | { ok: false; issue: import('./contracts').EconomyIssue; state: EconomyState };

export function closeWeek(state: EconomyState, tick: number): CloseWeekResult {
  if (!isValidTick(tick)) {
    return { ok: false, issue: { code: 'economy-invalid-week', messageParams: { field: 'tick', value: String(tick) } }, state };
  }
  const draft = cloneEconomyState(state);
  const W = draft.weekIndex;
  const ledgerStartIndex = draft.ledger.length;

  // C1 — patrocínios base (ordem de assinatura = ordem do array).
  for (const deal of draft.sponsorDeals) {
    if (!isSponsorActiveInWeek(deal, W)) continue;
    if (deal.weeklyBaseUsd > 0) {
      appendLedgerEntry(draft, {
        amountUsd: deal.weeklyBaseUsd,
        weekIndex: W,
        tick,
        causeCode: 'sponsor-base-weekly',
        refId: deal.id,
        causeParams: { sponsorDealId: deal.id },
      });
    }
  }

  // C2 — salários (ordem de criação do contrato = ordem do array).
  for (const contract of draft.contracts) {
    if (!isContractActiveInWeek(contract, W)) continue;
    if (contract.weeklySalaryUsd > 0) {
      appendLedgerEntry(draft, {
        amountUsd: -contract.weeklySalaryUsd,
        weekIndex: W,
        tick,
        causeCode: contract.kind === 'driver' ? 'salary-driver-weekly' : 'salary-staff-weekly',
        refId: contract.id,
        causeParams:
          contract.kind === 'driver'
            ? { personId: contract.personId, driverIndex: contract.driverIndex ?? -1 }
            : { personId: contract.personId, role: contract.role ?? '' },
      });
    }
  }

  // C3 — base fixa, nesta ordem.
  const fixed: Array<{ amount: number; cause: 'facility-weekly' | 'logistics-weekly' | 'admin-weekly'; component: string }> = [
    { amount: WEEKLY_FIXED_COSTS_USD.facilityUsdPerWeek, cause: 'facility-weekly', component: 'facility' },
    { amount: WEEKLY_FIXED_COSTS_USD.logisticsUsdPerWeek, cause: 'logistics-weekly', component: 'logistics' },
    { amount: WEEKLY_FIXED_COSTS_USD.adminUsdPerWeek, cause: 'admin-weekly', component: 'admin' },
  ];
  for (const f of fixed) {
    if (f.amount > 0) {
      appendLedgerEntry(draft, {
        amountUsd: -f.amount,
        weekIndex: W,
        tick,
        causeCode: f.cause,
        refId: `base-${f.component}`,
        causeParams: { component: f.component },
      });
    }
  }

  // C4 — P&D: decrementa; ao zerar conclui e desbloqueia (vale em W+1).
  const rndInProgress = draft.rndInstances
    .filter((i) => i.status === 'in-progress')
    .sort((a, b) => a.startedSeq - b.startedSeq);
  for (const instance of rndInProgress) {
    instance.weeksRemaining = Math.max(0, instance.weeksRemaining - 1);
    if (instance.weeksRemaining === 0) {
      instance.status = 'completed';
      instance.completedWeekIndex = W;
      const def = RND_PROJECT_CATALOG_MVP.find((p) => p.id === instance.projectId);
      if (def) {
        draft.unlockedPartDefinitionIds = mergeSortedUnique(draft.unlockedPartDefinitionIds, def.unlockedPartDefinitionIds);
        draft.unlockedMaterialIds = mergeSortedUnique(draft.unlockedMaterialIds, def.unlockedMaterialIds);
        draft.unlockedCapabilityIds = mergeSortedUnique(draft.unlockedCapabilityIds, def.unlockedCapabilityIds);
        draft.unlockedCarModuleDefinitionIds = mergeSortedUnique(draft.unlockedCarModuleDefinitionIds, def.unlockedCarModuleDefinitionIds);
      }
    }
  }

  // C5 — fabricação: decrementa; ao zerar conclui e soma 1 conjunto ao estoque.
  const ordersInProgress = draft.manufacturingOrders
    .filter((o) => o.status === 'in-progress')
    .sort((a, b) => a.placedSeq - b.placedSeq);
  for (const order of ordersInProgress) {
    order.weeksRemaining = Math.max(0, order.weeksRemaining - 1);
    if (order.weeksRemaining === 0) {
      order.status = 'completed';
      order.completedWeekIndex = W;
      draft.inventoryPartDefinitionIds[order.partDefinitionId] =
        (draft.inventoryPartDefinitionIds[order.partDefinitionId] ?? 0) + 1;
    }
  }

  // C6 — expirações (fim exclusivo == W+1).
  for (const contract of draft.contracts) {
    if (contract.status === 'active' && contract.endWeekIndexExclusive === W + 1) {
      contract.status = 'expired';
      contract.endedWeekIndex = W + 1;
      if (contract.kind === 'staff') {
        const p = draft.staff.find((x) => x.contractId === contract.id);
        if (p) p.contractId = null;
      } else {
        const p = draft.drivers.find((x) => x.contractId === contract.id);
        if (p) p.contractId = null;
      }
    }
  }
  for (const deal of draft.sponsorDeals) {
    if (deal.status === 'active' && deal.endWeekIndexExclusive === W + 1) {
      deal.status = 'expired';
      deal.endedWeekIndex = W + 1;
    }
  }

  // C7 — avança a semana e grava o resumo derivado do ledger.
  draft.weekIndex = W + 1;
  const newEntries = draft.ledger.slice(ledgerStartIndex);
  const totalByCauseUsd: WeekCloseSummary['totalByCauseUsd'] = {};
  for (const e of newEntries) {
    totalByCauseUsd[e.causeCode] = (totalByCauseUsd[e.causeCode] ?? 0) + e.amountUsd;
  }
  const summary: WeekCloseSummary = {
    closedWeekIndex: W,
    firstLedgerSeq: newEntries.length > 0 ? newEntries[0].seq : null,
    lastLedgerSeq: newEntries.length > 0 ? newEntries[newEntries.length - 1].seq : null,
    totalByCauseUsd,
  };
  draft.weekCloseHistory.push(summary);
  return { ok: true, state: draft, summary };
}

// ---------------------------------------------------------------------------
// Bookings F4/F5 (contabilidade apenas; corrida/calendário são das fases donas)
// ---------------------------------------------------------------------------

function expectedPoints(finishPosition: number | null): number {
  if (finishPosition === null || finishPosition < 1 || finishPosition > 6) return 0;
  return ECONOMY_POINTS_TOP6[finishPosition - 1] as number;
}

function objectiveMetRace(o: SponsorObjective, cars: RaceCarEconomyInput[]): boolean {
  const entered = cars.filter((c) => c.entered);
  if (o.kind === 'finish-position-at-or-better') {
    return entered.some((c) => c.finishPosition !== null && c.finishPosition <= o.targetPosition);
  }
  if (o.kind === 'points-in-round-at-least') {
    return entered.reduce((acc, c) => acc + c.pointsEarned, 0) >= o.targetPoints;
  }
  if (o.kind === 'all-cars-finish') {
    return entered.length > 0 && entered.every((c) => c.finishPosition !== null);
  }
  return false; // championship-position-at-or-better: só booking F5
}

export type BookRaceResult = EconomyResult<{ ledgerSeqs: number[]; damageAssessmentIds: string[] }>;

export function bookRaceEconomy(state: EconomyState, input: RaceEconomyBookingInput, tick: number): BookRaceResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  if (!Number.isInteger(input.seasonYear) || input.seasonYear < 1) {
    return fail(state, 'economy-invalid-week', { field: 'seasonYear', value: String(input.seasonYear) });
  }
  if (!Number.isInteger(input.round) || input.round < 1) {
    return fail(state, 'economy-invalid-week', { field: 'round', value: String(input.round) });
  }
  if (!Number.isInteger(input.weekIndex) || input.weekIndex < 0) {
    return fail(state, 'economy-invalid-week', { field: 'weekIndex', value: String(input.weekIndex) });
  }
  const already = state.raceBookings.some((b) => b.seasonYear === input.seasonYear && b.round === input.round);
  if (already) {
    return fail(state, 'economy-race-already-booked', { seasonYear: input.seasonYear, round: input.round });
  }
  if (input.weekIndex !== state.weekIndex) {
    return fail(state, 'economy-week-mismatch', { expectedWeekIndex: state.weekIndex, bookingWeekIndex: input.weekIndex });
  }

  const cars = [...input.cars].sort((a, b) => a.carIndex - b.carIndex);
  const seenCars = new Set<number>();
  for (const car of cars) {
    if (!Number.isInteger(car.carIndex) || (car.carIndex !== 0 && car.carIndex !== 1)) {
      return fail(state, 'economy-invalid-position', { carIndex: car.carIndex, field: 'carIndex' });
    }
    if (seenCars.has(car.carIndex)) {
      return fail(state, 'economy-invalid-position', { carIndex: car.carIndex, field: 'carIndex' });
    }
    seenCars.add(car.carIndex);
    if (car.finishPosition !== null && (!Number.isInteger(car.finishPosition) || car.finishPosition < 1)) {
      return fail(state, 'economy-invalid-position', { carIndex: car.carIndex, value: String(car.finishPosition) });
    }
    if (car.finished !== (car.finishPosition !== null)) {
      return fail(state, 'economy-invalid-position', { carIndex: car.carIndex, field: 'finished' });
    }
    if (!car.entered && car.finishPosition !== null) {
      return fail(state, 'economy-invalid-position', { carIndex: car.carIndex, field: 'entered' });
    }
    if (!isNonNegativeInteger(car.consumablesUsd) || !isNonNegativeInteger(car.pointsEarned)) {
      return fail(state, 'economy-invalid-amount', { carIndex: car.carIndex });
    }
    const expected = car.entered ? expectedPoints(car.finishPosition) : 0;
    if (car.pointsEarned !== expected) {
      return fail(state, 'economy-points-mismatch', { carIndex: car.carIndex, expectedPoints: expected, pointsEarned: car.pointsEarned });
    }
  }
  // Valida dano antes de qualquer mutação (booking atômico).
  for (const dmg of input.damageAssessmentInputs ?? []) {
    if (!convertDamageLines(dmg).ok) {
      return fail(state, 'economy-invalid-amount', { field: 'damageAssessmentInputs' });
    }
  }

  const draft = cloneEconomyState(state);
  const W = draft.weekIndex;
  const ledgerSeqs: number[] = [];
  const push = (seq: number | null) => {
    if (seq !== null) ledgerSeqs.push(seq);
  };
  const bookingRef = `race-${input.seasonYear}-r${input.round}`;

  // (1) taxa de entrada por carro inscrito.
  for (const car of cars) {
    if (!car.entered) continue;
    const e = appendLedgerEntry(draft, {
      amountUsd: -RACE_ENTRY_FEE_USD_PER_CAR,
      weekIndex: W,
      tick,
      causeCode: 'race-entry-fee',
      refId: `${bookingRef}-car-${car.carIndex}`,
      causeParams: { seasonYear: input.seasonYear, round: input.round, carIndex: car.carIndex, driverId: car.driverId ?? '' },
    });
    push(e?.seq ?? null);
  }
  // (2) consumíveis por carro (quantia de F4).
  for (const car of cars) {
    if (!car.entered || car.consumablesUsd === 0) continue;
    const e = appendLedgerEntry(draft, {
      amountUsd: -car.consumablesUsd,
      weekIndex: W,
      tick,
      causeCode: 'race-consumables',
      refId: `${bookingRef}-car-${car.carIndex}`,
      causeParams: { seasonYear: input.seasonYear, round: input.round, carIndex: car.carIndex },
    });
    push(e?.seq ?? null);
  }
  // (3) prêmio por carro (posição 1–6; 7+/DNF = 0 sem lançamento).
  for (const car of cars) {
    if (!car.entered || car.finishPosition === null || car.finishPosition > 6) continue;
    const prize = RACE_PRIZE_USD_BY_POSITION[car.finishPosition - 1] as number;
    if (prize > 0) {
      const e = appendLedgerEntry(draft, {
        amountUsd: prize,
        weekIndex: W,
        tick,
        causeCode: 'race-prize',
        refId: `${bookingRef}-car-${car.carIndex}`,
        causeParams: { seasonYear: input.seasonYear, round: input.round, carIndex: car.carIndex, finishPosition: car.finishPosition },
      });
      push(e?.seq ?? null);
    }
  }
  // (4) perRace de patrocinador ativo; (5) objetivos por acordo/objetivo.
  const enteredCars = cars.filter((c) => c.entered);
  for (const deal of draft.sponsorDeals) {
    if (!isSponsorActiveInWeek(deal, W)) continue;
    if (deal.perRaceUsd > 0 && enteredCars.length > 0) {
      const e = appendLedgerEntry(draft, {
        amountUsd: deal.perRaceUsd,
        weekIndex: W,
        tick,
        causeCode: 'sponsor-per-race',
        refId: deal.id,
        causeParams: { sponsorDealId: deal.id, seasonYear: input.seasonYear, round: input.round },
      });
      push(e?.seq ?? null);
    }
    for (const objective of deal.objectives) {
      if (!objectiveMetRace(objective, cars)) continue;
      if (objective.bonusUsd > 0) {
        const e = appendLedgerEntry(draft, {
          amountUsd: objective.bonusUsd,
          weekIndex: W,
          tick,
          causeCode: 'sponsor-objective',
          refId: deal.id,
          causeParams: {
            sponsorDealId: deal.id,
            objectiveKind: objective.kind,
            seasonYear: input.seasonYear,
            round: input.round,
            ...(objective.kind === 'finish-position-at-or-better' ? { targetPosition: objective.targetPosition } : {}),
            ...(objective.kind === 'points-in-round-at-least' ? { targetPoints: objective.targetPoints } : {}),
          },
        });
        push(e?.seq ?? null);
      }
    }
  }
  // (6) avaliações de dano pending (sem débito).
  const damageAssessmentIds: string[] = [];
  for (const dmg of input.damageAssessmentInputs ?? []) {
    const converted = convertDamageLines(dmg); // já validado acima
    const seq = draft.nextDamageAssessmentSeq++;
    const assessmentId = `damage-${seq}`;
    damageAssessmentIds.push(assessmentId);
    draft.damageAssessments.push({
      id: assessmentId,
      sourceContext: dmg.sourceContext,
      sourceEventId: dmg.sourceEventId,
      ruleId: dmg.ruleId,
      causingReading: dmg.causingReading ? { ...dmg.causingReading } : null,
      severity: dmg.severity,
      lineItems: converted.lineItems,
      totalUsd: converted.totalUsd,
      status: 'pending',
      createdWeekIndex: W,
      settledWeekIndex: null,
      settledLedgerSeq: null,
    });
  }

  draft.raceBookings.push({
    round: input.round,
    seasonYear: input.seasonYear,
    weekIndex: W,
    firstLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[0] : null,
    lastLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[ledgerSeqs.length - 1] : null,
    damageAssessmentIds: [...damageAssessmentIds],
  });
  return { ok: true, state: draft, ledgerSeqs, damageAssessmentIds };
}

export type BookChampionshipResult = EconomyResult<{ ledgerSeqs: number[] }>;

/** Booking de fim de temporada (F5): prêmio 1× + objetivos de campeonato. */
export function bookChampionshipEconomy(state: EconomyState, input: ChampionshipEconomyBookingInput, tick: number): BookChampionshipResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  if (!Number.isInteger(input.seasonYear) || input.seasonYear < 1) {
    return fail(state, 'economy-invalid-week', { field: 'seasonYear', value: String(input.seasonYear) });
  }
  if (state.championshipBookings.some((b) => b.seasonYear === input.seasonYear)) {
    return fail(state, 'economy-championship-already-booked', { seasonYear: input.seasonYear });
  }
  if (!Number.isInteger(input.finalPosition) || input.finalPosition < 1) {
    return fail(state, 'economy-invalid-position', { finalPosition: String(input.finalPosition) });
  }
  if (!isNonNegativeInteger(input.totalPoints)) {
    return fail(state, 'economy-invalid-amount', { field: 'totalPoints' });
  }
  const draft = cloneEconomyState(state);
  const W = draft.weekIndex;
  const ledgerSeqs: number[] = [];
  if (input.finalPosition <= 8) {
    const prize = CHAMPIONSHIP_PRIZE_USD_BY_POSITION[input.finalPosition - 1] as number;
    if (prize > 0) {
      const e = appendLedgerEntry(draft, {
        amountUsd: prize,
        weekIndex: W,
        tick,
        causeCode: 'championship-prize',
        refId: `championship-${input.seasonYear}`,
        causeParams: { seasonYear: input.seasonYear, finalPosition: input.finalPosition, totalPoints: input.totalPoints },
      });
      if (e) ledgerSeqs.push(e.seq);
    }
  }
  for (const deal of draft.sponsorDeals) {
    if (!isSponsorActiveInWeek(deal, W)) continue;
    for (const objective of deal.objectives) {
      if (objective.kind !== 'championship-position-at-or-better') continue;
      if (input.finalPosition > objective.targetPosition) continue;
      if (objective.bonusUsd > 0) {
        const e = appendLedgerEntry(draft, {
          amountUsd: objective.bonusUsd,
          weekIndex: W,
          tick,
          causeCode: 'sponsor-objective',
          refId: deal.id,
          causeParams: { sponsorDealId: deal.id, objectiveKind: objective.kind, targetPosition: objective.targetPosition, seasonYear: input.seasonYear },
        });
        if (e) ledgerSeqs.push(e.seq);
      }
    }
  }
  draft.championshipBookings.push({
    seasonYear: input.seasonYear,
    finalPosition: input.finalPosition,
    firstLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[0] : null,
    lastLedgerSeq: ledgerSeqs.length > 0 ? ledgerSeqs[ledgerSeqs.length - 1] : null,
  });
  return { ok: true, state: draft, ledgerSeqs };
}

export type BookDynoResult = EconomyResult<{ costUsd: number; ledgerSeq: number | null }>;

/** Custo de bancada (spec §5.3): ceil exato em ticks; 0 ticks = custo 0. Débito obrigatório. */
export function bookDynoTestCost(state: EconomyState, input: DynoEconomyInput, tick: number): BookDynoResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  if (!isNonNegativeInteger(input.totalTicksExecuted)) {
    return fail(state, 'economy-invalid-amount', { field: 'totalTicksExecuted', value: String(input.totalTicksExecuted) });
  }
  const costUsd =
    input.totalTicksExecuted === 0
      ? 0
      : Math.floor((input.totalTicksExecuted * DYNO_COST_PER_HOUR_USD + (DYNO_TICKS_PER_HOUR_AT_60HZ - 1)) / DYNO_TICKS_PER_HOUR_AT_60HZ);
  const draft = cloneEconomyState(state);
  let ledgerSeq: number | null = null;
  if (costUsd > 0) {
    const e = appendLedgerEntry(draft, {
      amountUsd: -costUsd,
      weekIndex: draft.weekIndex,
      tick,
      causeCode: 'dyno-test',
      refId: input.dynoResultId,
      causeParams: { dynoResultId: input.dynoResultId, totalTicksExecuted: input.totalTicksExecuted, costPerHourUsd: DYNO_COST_PER_HOUR_USD },
    });
    ledgerSeq = e ? e.seq : null;
  }
  return { ok: true, state: draft, costUsd, ledgerSeq };
}
