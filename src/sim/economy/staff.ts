/**
 * Racing Forge — F3 economia: staff, pilotos e contratos.
 * Gates atômicos (M4): validação completa antes de clonar/mutar; rejeição
 * devolve o estado original intacto (sem ledger, sem consumir contadores).
 * Sem RNG/relógio. Duração de P&D/fabricação NÃO é recalculada aqui (M5).
 */
import {
  DRIVER_OFFER_CATALOGUE,
  DRIVER_WEEKLY_SALARY_RANGE_USD,
  MANUFACTURING_BONUS_PER_BEST_LEVEL_ABOVE_1_BP,
  MANUFACTURING_BONUS_PER_MECHANIC_BP,
  MAX_ACTIVE_MECHANICS,
  MAX_DRIVERS,
  MAX_MANUFACTURING_BONUS_BP,
  MAX_RND_TIME_BONUS_BP,
  PERSON_OFFER_CATALOGUE,
  RND_AERO_BONUS_BP,
  RND_AERO_MIN_SKILL_LEVEL,
  RND_TIME_BONUS_BP_BY_CHIEF_LEVEL,
  STAFF_OFFER_CATALOGUE,
  STAFF_SKILL_LEVEL_MAX,
  STAFF_SKILL_LEVEL_MIN,
  STAFF_WEEKLY_SALARY_RANGES_USD,
  UNIQUE_STAFF_ROLES,
  type Contract,
  type Driver,
  type DriverAttributes,
  type DriverOffer,
  type EconomyState,
  type PersonOffer,
  type RnDCategory,
  type StaffMember,
  type StaffOffer,
  type StaffRole,
} from './contracts';
import {
  appendLedgerEntry,
  cloneEconomyState,
  fail,
  isNonNegativeInteger,
  isPositiveInteger,
  isValidTick,
  type EconomyResult,
} from './ledger';

export function getStaffOfferById(id: string): StaffOffer | null {
  return STAFF_OFFER_CATALOGUE.find((o) => o.personOfferId === id) ?? null;
}
export function getDriverOfferById(id: string): DriverOffer | null {
  return DRIVER_OFFER_CATALOGUE.find((o) => o.personOfferId === id) ?? null;
}
export function getPersonOfferById(id: string): PersonOffer | null {
  return PERSON_OFFER_CATALOGUE.find((o) => o.personOfferId === id) ?? null;
}

/** Contrato ativo durante a semana `weekIndex` (spec ECO-D7). */
export function isContractActiveInWeek(c: Contract, weekIndex: number): boolean {
  return c.status === 'active' && c.startWeekIndex <= weekIndex && weekIndex < c.endWeekIndexExclusive;
}

export function getActiveContract(state: EconomyState, contractId: string): Contract | null {
  const c = state.contracts.find((x) => x.id === contractId);
  return c && c.status === 'active' ? c : null;
}

export function getActiveStaffContracts(state: EconomyState): Contract[] {
  return state.contracts.filter((c) => c.kind === 'staff' && isContractActiveInWeek(c, state.weekIndex));
}
export function getActiveDriverContracts(state: EconomyState): Contract[] {
  return state.contracts.filter((c) => c.kind === 'driver' && isContractActiveInWeek(c, state.weekIndex));
}

function personByContractId<T extends { contractId: string | null }>(people: readonly T[], contractId: string): T | null {
  return people.find((p) => p.contractId === contractId) ?? null;
}

/** Bônus de tempo de P&D do chefe (bp), sem aero (aero é por categoria, em rd.ts). */
export function chiefRnDBonusBp(chiefSkillLevel: number | null): number {
  if (chiefSkillLevel === null) return 0;
  const idx = Math.min(Math.max(chiefSkillLevel, STAFF_SKILL_LEVEL_MIN), STAFF_SKILL_LEVEL_MAX) - 1;
  return RND_TIME_BONUS_BP_BY_CHIEF_LEVEL[idx] ?? 0;
}

/** Bônus de tempo de P&D para uma categoria, com o elenco atual (spec §7.4). */
export function rndTimeBonusBpForCategory(state: EconomyState, category: RnDCategory): number {
  const snap = getStaffEffectSnapshot(state);
  let bonus = chiefRnDBonusBp(snap.chiefSkillLevel);
  if (
    category === 'chassis-aero' &&
    snap.aeroSkillLevel !== null &&
    snap.aeroSkillLevel >= RND_AERO_MIN_SKILL_LEVEL
  ) {
    bonus += RND_AERO_BONUS_BP;
  }
  return Math.min(bonus, MAX_RND_TIME_BONUS_BP);
}

/** Bônus de tempo de fabricação com o elenco atual (spec §8.2). */
export function manufacturingTimeBonusBpForState(state: EconomyState): number {
  const snap = getStaffEffectSnapshot(state);
  if (snap.mechanicCount === 0 || snap.bestMechanicSkillLevel === null) return 0;
  const bonus =
    snap.mechanicCount * MANUFACTURING_BONUS_PER_MECHANIC_BP +
    Math.max(0, snap.bestMechanicSkillLevel - 1) * MANUFACTURING_BONUS_PER_BEST_LEVEL_ABOVE_1_BP;
  return Math.min(bonus, MAX_MANUFACTURING_BONUS_BP);
}

export function getStaffEffectSnapshot(state: EconomyState): import('./contracts').StaffEffectSnapshot {
  let chiefSkillLevel: number | null = null;
  let strategistSkillLevel: number | null = null;
  let aeroSkillLevel: number | null = null;
  const mechanicLevels: number[] = [];

  for (const contract of getActiveStaffContracts(state)) {
    const person = personByContractId(state.staff, contract.id);
    if (!person) continue;
    if (person.role === 'engineering-chief') chiefSkillLevel = person.skillLevel;
    else if (person.role === 'strategist') strategistSkillLevel = person.skillLevel;
    else if (person.role === 'aerodynamicist') aeroSkillLevel = person.skillLevel;
    else if (person.role === 'mechanic') mechanicLevels.push(person.skillLevel);
  }

  const mechanicCount = mechanicLevels.length;
  const bestMechanicSkillLevel = mechanicCount > 0 ? Math.max(...mechanicLevels) : null;
  const averageMechanicSkillLevel01 =
    mechanicCount > 0
      ? mechanicLevels.reduce((acc, lvl) => acc + lvl, 0) / mechanicCount / STAFF_SKILL_LEVEL_MAX
      : 0;

  const manufacturingBonus =
    mechanicCount === 0 || bestMechanicSkillLevel === null
      ? 0
      : Math.min(
          mechanicCount * MANUFACTURING_BONUS_PER_MECHANIC_BP +
            Math.max(0, bestMechanicSkillLevel - 1) * MANUFACTURING_BONUS_PER_BEST_LEVEL_ABOVE_1_BP,
          MAX_MANUFACTURING_BONUS_BP,
        );

  return {
    chiefSkillLevel,
    mechanicCount,
    bestMechanicSkillLevel,
    averageMechanicSkillLevel01,
    strategistSkillLevel,
    aeroSkillLevel,
    // Projeção sem categoria (UI): só o bônus do chefe; o bônus de aero entra
    // apenas em projetos chassis-aero, congelado em rd.ts no ato do início.
    rndTimeBonusBp: Math.min(chiefRnDBonusBp(chiefSkillLevel), MAX_RND_TIME_BONUS_BP),
    manufacturingTimeBonusBp: manufacturingBonus,
  };
}

/** Pilotos com contrato ativo, por contrato (vaga vazia não aparece). */
export function getActiveDrivers(state: EconomyState): Driver[] {
  const out: Driver[] = [];
  for (const c of getActiveDriverContracts(state)) {
    const d = personByContractId(state.drivers, c.id);
    if (d) out.push(d);
  }
  return out;
}

export interface HirePersonInput {
  /** Oferta do catálogo (staff ou piloto). */
  personOfferId?: string;
  /** Alias de personOfferId. */
  offerId?: string;
  /** Pessoa já existente sem contrato ativo (renovação); exige termos abaixo. */
  personId?: string;
  durationWeeks: number;
  /** Só pilotos: vaga 0|1. Omitido = menor vaga livre. */
  driverIndex?: 0 | 1;
  /** Overrides opcionais (devem respeitar as faixas de sanidade do catálogo). */
  weeklySalaryUsd?: number;
  signingFeeUsd?: number;
  severanceWeeks?: number;
}

export type HirePersonResult = EconomyResult<{ contractId: string; personId: string }>;

function validDriverAttributes(attrs: DriverAttributes): boolean {
  return [attrs.pace, attrs.consistency, attrs.tyreManagement, attrs.aggression, attrs.technicalFeedback].every(
    (v) => Number.isInteger(v) && v >= 0 && v <= 100,
  );
}

function staffAlreadyActiveFromOffer(state: EconomyState, offer: StaffOffer): boolean {
  // A oferta é a identidade do candidato no MVP: mesmo nome+papel já ativo = duplicado.
  return getActiveStaffContracts(state).some((c) => {
    const p = personByContractId(state.staff, c.id);
    return p !== null && p.role === offer.role && p.namePtBr === offer.namePtBr;
  });
}

function driverAlreadyActiveFromOffer(state: EconomyState, offer: DriverOffer): boolean {
  return getActiveDriverContracts(state).some((c) => {
    const d = personByContractId(state.drivers, c.id);
    return d !== null && d.namePtBr === offer.namePtBr;
  });
}

/**
 * Contrata staff ou piloto a partir de oferta de catálogo (ou renova pessoa
 * existente via personId). Ordem de gates: existe/duplicado → capacidade →
 * valores válidos → caixa ≥ assinatura (spec §3.4). Rejeição = zero mudança.
 */
export function hirePerson(state: EconomyState, input: HirePersonInput, tick: number): HirePersonResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }

  const offerId = input.personOfferId ?? input.offerId;
  let offer: PersonOffer | null = null;
  let existingStaff: StaffMember | null = null;
  let existingDriver: Driver | null = null;

  if (offerId !== undefined) {
    offer = getPersonOfferById(offerId);
    if (!offer) {
      return fail(state, 'economy-person-not-found', { personOfferId: offerId });
    }
  } else if (input.personId !== undefined) {
    existingStaff = state.staff.find((p) => p.id === input.personId) ?? null;
    existingDriver = state.drivers.find((p) => p.id === input.personId) ?? null;
    if (!existingStaff && !existingDriver) {
      return fail(state, 'economy-person-not-found', { personId: input.personId });
    }
  } else {
    return fail(state, 'economy-person-not-found', { field: 'personOfferIdOrPersonId' });
  }

  if (existingStaff && existingStaff.contractId !== null && getActiveContract(state, existingStaff.contractId)) {
    return fail(state, 'economy-duplicate-active-contract', { personId: existingStaff.id });
  }
  if (existingDriver && existingDriver.contractId !== null && getActiveContract(state, existingDriver.contractId)) {
    return fail(state, 'economy-duplicate-active-contract', { personId: existingDriver.id });
  }
  if (offer?.kind === 'staff' && staffAlreadyActiveFromOffer(state, offer)) {
    return fail(state, 'economy-duplicate-active-contract', { personOfferId: offer.personOfferId });
  }
  if (offer?.kind === 'driver' && driverAlreadyActiveFromOffer(state, offer)) {
    return fail(state, 'economy-duplicate-active-contract', { personOfferId: offer.personOfferId });
  }

  const isDriver = existingDriver !== null || offer?.kind === 'driver';
  const role: StaffRole | null = existingStaff ? existingStaff.role : offer?.kind === 'staff' ? offer.role : null;

  // Capacidade (antes de validar valores — spec §3.4).
  let chosenDriverIndex: 0 | 1 | null = null;
  if (isDriver) {
    const active = getActiveDriverContracts(state);
    if (input.driverIndex !== undefined && input.driverIndex !== 0 && input.driverIndex !== 1) {
      return fail(state, 'economy-invalid-attribute', { field: 'driverIndex', value: String(input.driverIndex) });
    }
    if (active.length >= MAX_DRIVERS) {
      return fail(state, 'economy-driver-capacity-exceeded', { maxDrivers: MAX_DRIVERS });
    }
    if (input.driverIndex !== undefined) {
      if (active.some((c) => c.driverIndex === input.driverIndex)) {
        return fail(state, 'economy-driver-capacity-exceeded', { driverIndex: input.driverIndex });
      }
      chosenDriverIndex = input.driverIndex;
    } else {
      const used = new Set(active.map((c) => c.driverIndex));
      chosenDriverIndex = used.has(0) ? 1 : 0;
    }
    if (existingDriver && existingDriver.contractId === null) {
      // Renovação mantém a vaga registrada se livre; senão usa a escolhida acima.
      const kept = existingDriver.driverIndex;
      if (!active.some((c) => c.driverIndex === kept)) {
        chosenDriverIndex = input.driverIndex ?? kept;
      }
    }
  } else if (role !== null) {
    const activeStaff = getActiveStaffContracts(state);
    if ((UNIQUE_STAFF_ROLES as readonly StaffRole[]).includes(role)) {
      const occupied = activeStaff.some((c) => {
        const p = personByContractId(state.staff, c.id);
        return p?.role === role;
      });
      if (occupied) {
        return fail(state, 'economy-role-capacity-exceeded', { role });
      }
    } else if (role === 'mechanic') {
      const count = activeStaff.filter((c) => personByContractId(state.staff, c.id)?.role === 'mechanic').length;
      if (count >= MAX_ACTIVE_MECHANICS) {
        return fail(state, 'economy-role-capacity-exceeded', { role, maxActiveMechanics: MAX_ACTIVE_MECHANICS });
      }
    }
  }

  // Valores.
  if (!isPositiveInteger(input.durationWeeks)) {
    return fail(state, 'economy-invalid-week', { field: 'durationWeeks', value: String(input.durationWeeks) });
  }
  const baseWeekly = offer ? offer.weeklySalaryUsd : input.weeklySalaryUsd;
  const baseSigning = offer ? offer.signingFeeUsd : input.signingFeeUsd;
  const baseSeverance = offer
    ? offer.severanceWeeks
    : input.severanceWeeks;
  if (!isNonNegativeInteger(baseWeekly)) {
    return fail(state, 'economy-invalid-amount', { field: 'weeklySalaryUsd', value: String(baseWeekly) });
  }
  if (!isNonNegativeInteger(baseSigning)) {
    return fail(state, 'economy-invalid-amount', { field: 'signingFeeUsd', value: String(baseSigning) });
  }
  if (!isNonNegativeInteger(baseSeverance)) {
    return fail(state, 'economy-invalid-amount', { field: 'severanceWeeks', value: String(baseSeverance) });
  }
  const weeklySalaryUsd = baseWeekly;
  const signingFeeUsd = baseSigning;
  const severanceWeeks = baseSeverance;

  if (offer?.kind === 'staff') {
    if (!Number.isInteger(offer.skillLevel) || offer.skillLevel < STAFF_SKILL_LEVEL_MIN || offer.skillLevel > STAFF_SKILL_LEVEL_MAX) {
      return fail(state, 'economy-invalid-attribute', { field: 'skillLevel', value: String(offer.skillLevel) });
    }
    const range = STAFF_WEEKLY_SALARY_RANGES_USD[offer.role];
    if (weeklySalaryUsd < range.min || weeklySalaryUsd > range.max) {
      return fail(state, 'economy-invalid-amount', { field: 'weeklySalaryUsd', value: String(weeklySalaryUsd) });
    }
  }
  if (offer?.kind === 'driver' && !validDriverAttributes(offer.attributes)) {
    return fail(state, 'economy-invalid-attribute', { field: 'attributes' });
  }
  if (existingDriver && !validDriverAttributes(existingDriver.attributes)) {
    return fail(state, 'economy-invalid-attribute', { field: 'attributes' });
  }
  if (!isDriver && !offer && !existingDriver) {
    const range = STAFF_WEEKLY_SALARY_RANGES_USD[role as StaffRole];
    if (weeklySalaryUsd < range.min || weeklySalaryUsd > range.max) {
      return fail(state, 'economy-invalid-amount', { field: 'weeklySalaryUsd', value: String(weeklySalaryUsd) });
    }
  }
  if (isDriver && !offer) {
    if (weeklySalaryUsd < DRIVER_WEEKLY_SALARY_RANGE_USD.min || weeklySalaryUsd > DRIVER_WEEKLY_SALARY_RANGE_USD.max) {
      return fail(state, 'economy-invalid-amount', { field: 'weeklySalaryUsd', value: String(weeklySalaryUsd) });
    }
  }

  if (state.cashBalanceUsd < signingFeeUsd) {
    return fail(state, 'economy-insufficient-funds', { requiredUsd: signingFeeUsd, cashBalanceUsd: state.cashBalanceUsd });
  }

  // Efeito (sucesso): clona, cria pessoa/contrato, debita assinatura.
  const draft = cloneEconomyState(state);
  const contractSeq = draft.nextContractSeq;
  const contractId = `contract-${contractSeq}`;
  draft.nextContractSeq = contractSeq + 1;

  let personId: string;
  if (existingStaff) {
    personId = existingStaff.id;
    const person = draft.staff.find((p) => p.id === personId) as StaffMember;
    person.contractId = contractId;
    person.hiredWeekIndex = draft.weekIndex;
  } else if (existingDriver) {
    personId = existingDriver.id;
    const person = draft.drivers.find((p) => p.id === personId) as Driver;
    person.contractId = contractId;
    person.hiredWeekIndex = draft.weekIndex;
    if (chosenDriverIndex !== null) person.driverIndex = chosenDriverIndex;
  } else if (offer?.kind === 'staff') {
    const seq = draft.nextPersonSeq;
    draft.nextPersonSeq = seq + 1;
    personId = `person-${seq}`;
    draft.staff.push({
      id: personId,
      namePtBr: offer.namePtBr,
      role: offer.role,
      skillLevel: offer.skillLevel,
      contractId,
      hiredWeekIndex: draft.weekIndex,
    });
  } else if (offer?.kind === 'driver') {
    const seq = draft.nextPersonSeq;
    draft.nextPersonSeq = seq + 1;
    personId = `person-${seq}`;
    draft.drivers.push({
      id: personId,
      namePtBr: offer.namePtBr,
      driverIndex: chosenDriverIndex as 0 | 1,
      attributes: { ...offer.attributes },
      contractId,
      hiredWeekIndex: draft.weekIndex,
    });
  } else {
    throw new Error('economy: hirePerson sem pessoa resolvida');
  }

  const contract: Contract = {
    id: contractId,
    personId,
    kind: isDriver ? 'driver' : 'staff',
    role: isDriver ? null : role,
    driverIndex: isDriver ? chosenDriverIndex : null,
    weeklySalaryUsd,
    signingFeeUsd,
    severanceWeeks,
    startWeekIndex: draft.weekIndex,
    endWeekIndexExclusive: draft.weekIndex + input.durationWeeks,
    status: 'active',
    endedWeekIndex: null,
  };
  draft.contracts.push(contract);

  if (signingFeeUsd > 0) {
    appendLedgerEntry(draft, {
      amountUsd: -signingFeeUsd,
      weekIndex: draft.weekIndex,
      tick,
      causeCode: 'signing-fee',
      refId: contractId,
      causeParams: { personId, kind: contract.kind, weeklySalaryUsd, durationWeeks: input.durationWeeks },
    });
  }

  return { ok: true, state: draft, contractId, personId };
}

/** Atalho p/ pilotos: mesmo gate de hirePerson, ofertado por driverOfferId. */
export function hireDriver(
  state: EconomyState,
  input: { driverOfferId?: string; personOfferId?: string; personId?: string; durationWeeks: number; driverIndex?: 0 | 1; weeklySalaryUsd?: number; signingFeeUsd?: number; severanceWeeks?: number },
  tick: number,
): HirePersonResult {
  return hirePerson(
    state,
    {
      personOfferId: input.driverOfferId ?? input.personOfferId,
      personId: input.personId,
      durationWeeks: input.durationWeeks,
      driverIndex: input.driverIndex,
      weeklySalaryUsd: input.weeklySalaryUsd,
      signingFeeUsd: input.signingFeeUsd,
      severanceWeeks: input.severanceWeeks,
    },
    tick,
  );
}

export type TerminateContractResult = EconomyResult<{ contractId: string; severanceUsd: number }>;

/**
 * Termina contrato ativo (staff/piloto) antes do fechamento: debita rescisão
 * se houver caixa; suprime o salário da semana corrente (C2 só paga ativos
 * no fechamento). Rejeição sem caixa = zero mudança.
 */
export function terminateContract(state: EconomyState, contractId: string, tick: number): TerminateContractResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  const contract = state.contracts.find((c) => c.id === contractId);
  if (!contract || contract.status !== 'active') {
    return fail(state, 'economy-contract-not-found', { contractId, status: contract ? contract.status : 'missing' });
  }
  if (!isNonNegativeInteger(contract.weeklySalaryUsd) || !isNonNegativeInteger(contract.severanceWeeks)) {
    return fail(state, 'economy-invalid-amount', { contractId });
  }
  const severanceUsd = contract.severanceWeeks * contract.weeklySalaryUsd;
  if (state.cashBalanceUsd < severanceUsd) {
    return fail(state, 'economy-insufficient-funds', { requiredUsd: severanceUsd, cashBalanceUsd: state.cashBalanceUsd });
  }

  const draft = cloneEconomyState(state);
  const target = draft.contracts.find((c) => c.id === contractId) as Contract;
  if (severanceUsd > 0) {
    appendLedgerEntry(draft, {
      amountUsd: -severanceUsd,
      weekIndex: draft.weekIndex,
      tick,
      causeCode: 'severance',
      refId: contractId,
      causeParams: {
        personId: target.personId,
        severanceWeeks: target.severanceWeeks,
        weeklySalaryUsd: target.weeklySalaryUsd,
      },
    });
  }
  target.status = 'terminated';
  target.endedWeekIndex = draft.weekIndex;
  if (target.kind === 'staff') {
    const person = draft.staff.find((p) => p.contractId === contractId);
    if (person) person.contractId = null;
  } else {
    const person = draft.drivers.find((p) => p.contractId === contractId);
    if (person) person.contractId = null;
  }
  return { ok: true, state: draft, contractId, severanceUsd };
}
