/**
 * Racing Forge — testes determinísticos de Economia / Staff / P&D 1985 (F3).
 * Alvo: `src/sim/economy/*` (spec `docs/f3-economy-spec.md`, §11/§12).
 *
 * Regra de ouro testada aqui: ZERO RNG e ZERO relógio de parede; dinheiro inteiro;
 * semana discreta. Mesma sequência de atos + fechamentos = mesmo estado/ledger/IDs
 * campo a campo. Gates de caixa são ATÔMICOS (rejeição = estado byte-idêntico).
 *
 * Asserções por CÓDIGO de issue, por VALOR e por ORDEM de `causeCode` — nunca por
 * texto PT-BR. Constantes `TODO_BALANCEAMENTO` são referenciadas pelos símbolos do
 * contrato (não por literais soltos) para não travar calibração: recalibrar exige
 * atualizar goldens no mesmo PR (spec §12), mas este arquivo continua válido exceto
 * onde a tabela é o próprio contrato (bands de dano, tetos de bônus, prêmios).
 *
 * COMO RODAR (Node v24 + tsx para imports extensionless):
 *   npx -y tsx --test tests/economy.test.ts
 *   npx -y tsx --test tests/engine.test.ts tests/dyno.test.ts tests/economy.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHAMPIONSHIP_PRIZE_USD_BY_POSITION,
  CHASSIS_REPLACEMENT_COST_USD,
  DYNO_COST_PER_HOUR_USD,
  ECONOMY_POINTS_TOP6,
  INITIAL_BALANCE_USD,
  MAX_ACTIVE_MANUFACTURING_ORDERS,
  MAX_ACTIVE_RND_PROJECTS,
  MAX_MANUFACTURING_BONUS_BP,
  RACE_ENTRY_FEE_USD_PER_CAR,
  RACE_PRIZE_USD_BY_POSITION,
  RND_TIME_BONUS_BP_BY_CHIEF_LEVEL,
  WEEKLY_FIXED_COSTS_USD,
  bookChampionshipEconomy,
  bookDynoTestCost,
  bookRaceEconomy,
  cancelManufacturingOrder,
  cancelRnDProject,
  closeWeek,
  consumeInventoryPart,
  convertDamageLines,
  createDamageAssessment,
  createEconomyState,
  getManufacturingOffer,
  getRnDProjectAvailability,
  getRnDProjectDefinition,
  getStaffEffectSnapshot,
  hirePerson,
  isContractActiveInWeek,
  isInsolvent,
  isSponsorActiveInWeek,
  ledgerSumUsd,
  markDamageWrittenOff,
  payDamageAssessment,
  placeManufacturingOrder,
  signSponsorDeal,
  startRnDProject,
  terminateContract,
  verifyLedger,
  type DamageAssessmentInput,
  type DamageCostLineItem,
  type EconomyState,
  type RaceCarEconomyInput,
  type RaceEconomyBookingInput,
} from '../src/sim/economy/index';
import { POINTS_TOP6 } from '../src/core/state';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Snapshot serializável (JSON) de um estado — comparação byte a byte. */
function serialize(value: unknown): string {
  return JSON.stringify(value);
}

/** Forma mínima para asserção de rejeição (compatível com `EconomyResult<T>`). */
interface RejectableResult {
  ok: boolean;
  state: EconomyState;
  issue?: { code: string; messageParams: Record<string, unknown> };
}

/**
 * ECO-D3/ECO-D4: integridade do ledger + reconciliação M3.
 *
 * ACHADO (reportado): o funding inicial É lançado como `seq=1` (`initial-funding`),
 * então a fórmula literal da spec M3/ECO-T03 (`cash == initial + Σ amountUsd`)
 * contaria a fundação 2×. A invariante realmente implementada e verificada por
 * `verifyLedger` é `cash == initial + Σ(lançamentos que não são o funding)` — que é
 * o mesmo que `cash == Σ ledger` (pois o funding já está na soma).
 * `balanceAfter` é encadeado a partir de 0, seq 1..n sem buracos, causa sempre presente.
 */
function assertLedgerIntegrity(state: EconomyState): void {
  assert.equal(verifyLedger(state), true, 'verifyLedger deveria aceitar o estado');

  const fundingUsd = state.ledger
    .filter((e) => e.causeCode === 'initial-funding')
    .reduce((acc, e) => acc + e.amountUsd, 0);
  assert.equal(fundingUsd, state.initialBalanceUsd, 'funding lançado deve espelhar initialBalanceUsd');
  assert.equal(
    state.cashBalanceUsd,
    state.initialBalanceUsd + (ledgerSumUsd(state) - fundingUsd),
    'saldo ≠ inicial + Σ lançamentos de operação',
  );
  assert.equal(state.nextLedgerSeq, state.ledger.length + 1, 'contador de seq inconsistente');

  let balance = 0;
  for (let i = 0; i < state.ledger.length; i += 1) {
    const entry = state.ledger[i];
    assert.equal(entry.seq, i + 1, `seq fora de ordem no índice ${i}`);
    assert.equal(entry.id, `ledger-${entry.seq}`, `id fora do padrão no índice ${i}`);
    assert.ok(Number.isInteger(entry.amountUsd), `valor não inteiro no seq ${entry.seq}`);
    assert.notEqual(entry.amountUsd, 0, `lançamento com valor zero no seq ${entry.seq}`);
    assert.ok(entry.causeCode.length > 0 && entry.refId.length > 0, `lançamento sem causa no seq ${entry.seq}`);
    assert.ok(Number.isInteger(entry.tick) && entry.tick >= 0, `tick inválido no seq ${entry.seq}`);
    assert.ok(Number.isInteger(entry.weekIndex) && entry.weekIndex >= 0, `weekIndex inválido no seq ${entry.seq}`);
    balance += entry.amountUsd;
    assert.equal(entry.balanceAfterUsd, balance, `balanceAfter não encadeado no seq ${entry.seq}`);
  }
}

/** Gate atômico (ECO-T06/ECO-D4): rejeita com `code` e NÃO toca o estado. */
function assertRejectedAtomic(before: EconomyState, result: RejectableResult, code: string): { code: string; messageParams: Record<string, unknown> } {
  assert.equal(result.ok, false, `esperava rejeição ${code}, mas a operação passou`);
  assert.ok(result.issue !== undefined, `rejeição sem issue (${code})`);
  assert.equal(result.issue!.code, code);
  assert.equal(serialize(result.state), serialize(before), `gate ${code} não é atômico: estado divergiu`);
  return result.issue!;
}

/** Carro de booking com `pointsEarned` coerente com a tabela 9-6-4-3-2-1. */
function carInput(carIndex: 0 | 1, finishPosition: number | null, consumablesUsd = 0, entered = true): RaceCarEconomyInput {
  const pointsEarned =
    entered && finishPosition !== null && finishPosition >= 1 && finishPosition <= 6
      ? (ECONOMY_POINTS_TOP6[finishPosition - 1] as number)
      : 0;
  return {
    carIndex,
    driverId: `driver-${carIndex}`,
    finishPosition,
    finished: finishPosition !== null,
    pointsEarned,
    consumablesUsd,
    entered,
  };
}

function raceInput(
  round: number,
  weekIndex: number,
  cars: RaceCarEconomyInput[],
  damageAssessmentInputs: DamageAssessmentInput[] = [],
  seasonYear = 1985,
): RaceEconomyBookingInput {
  return { round, seasonYear, weekIndex, cars, damageAssessmentInputs };
}

/** Linha de dano com `replacementCostUsd` conhecido (fração/valor ignorados na conversão). */
function damageLine(
  slot: DamageCostLineItem['slot'],
  healthAfterPercent: number,
  replacementCostUsd: number,
  partDefinitionId: string | null = null,
): DamageCostLineItem {
  return {
    partId: 'part-1',
    slot,
    partDefinitionId,
    carModuleDefinitionId: null,
    kind: 'repair',
    healthBeforePercent: 100,
    healthAfterPercent,
    replacementCostUsd,
    fractionBp: 0,
    amountUsd: 0,
  };
}

/** Avaliação de dano no molde de F1/F2/F4 (causa copiada, sem débito). */
function damageInput(lines: DamageCostLineItem[], severity: DamageAssessmentInput['severity'] = 'repairable'): DamageAssessmentInput {
  return {
    sourceContext: 'corrida',
    sourceEventId: 'failure-evt-1',
    ruleId: 'PISTON_VALVE_CONTACT',
    causingReading: {
      metric: 'pistonToValveClearanceMm',
      value: 0.6,
      unit: 'mm',
      threshold: 1.0,
      comparator: '<',
    },
    severity,
    lineItems: lines,
  };
}

/** Fixture determinística: equipe vazia com caixa fixo (sem elenco/patrocínio fundador). */
function emptyTeam(initialBalanceUsd = 1_000_000): EconomyState {
  return createEconomyState({ includeDefaultTeam: false, initialBalanceUsd });
}

/** Contrata uma oferta e devolve o estado novo, falhando o teste se o gate rejeitar. */
function hire(state: EconomyState, personOfferId: string, durationWeeks: number, tick: number): { state: EconomyState; contractId: string } {
  const result = hirePerson(state, { personOfferId, durationWeeks }, tick);
  if (!result.ok) assert.fail(`contratação de ${personOfferId} rejeitada: ${result.issue.code}`);
  return { state: result.state, contractId: result.contractId };
}

// ---------------------------------------------------------------------------
// ECO-T01 / ECO-T02 — repetibilidade de uma sequência longa de atos + semanas
// ---------------------------------------------------------------------------

/**
 * Sequência mista executada do zero: contratação, patrocínio, P&D, fabricação,
 * booking de corrida com dano, 4 fechamentos (conclusão de P&D/pedido),
 * 2º booking, demissão e mais 2 fechamentos.
 */
function runEconomySequence(options: { reloadAtWeek?: number } = {}): { state: EconomyState; hiredContractId: string } {
  let state = createEconomyState();

  const hired = hire(state, 'staff-mecanico-nivel-5', 20, 100);
  state = hired.state;
  const hiredContractId = hired.contractId;

  const sponsor = signSponsorDeal(state, { sponsorOfferId: 'patrocinio-nicho', durationWeeks: 8 }, 110);
  if (!sponsor.ok) assert.fail(`sequência: assinatura de patrocínio rejeitada (${sponsor.issue.code})`);
  state = sponsor.state;

  const rnd = startRnDProject(state, 'biela-titanio', 120);
  if (!rnd.ok) assert.fail(`sequência: início de P&D rejeitado (${rnd.issue.code})`);
  state = rnd.state;

  const order = placeManufacturingOrder(state, 'block-na-92', 130);
  if (!order.ok) assert.fail(`sequência: pedido de fabricação rejeitado (${order.issue.code})`);
  state = order.state;

  const race1 = bookRaceEconomy(
    state,
    raceInput(1, state.weekIndex, [carInput(0, 2, 3000), carInput(1, 5, 2500)], [
      damageInput([damageLine('pistons', 85, 11000, 'pistons-na-92'), damageLine('block', 20, 60000, 'block-na-92')]),
    ]),
    140,
  );
  if (!race1.ok) assert.fail(`sequência: booking da rodada 1 rejeitado (${race1.issue.code})`);
  state = race1.state;

  for (let week = 0; week < 4; week += 1) {
    const closed = closeWeek(state, 1000 + week * 1000);
    if (!closed.ok) assert.fail(`sequência: closeWeek ${week} rejeitado (${closed.issue.code})`);
    state = closed.state;
  }

  // ECO-T02: save/load no meio (sem projeto+pedido acabados de concluir/em andamento).
  if (options.reloadAtWeek !== undefined && state.weekIndex === options.reloadAtWeek) {
    state = JSON.parse(serialize(state)) as EconomyState;
  }

  const race2 = bookRaceEconomy(
    state,
    raceInput(2, state.weekIndex, [carInput(0, 1, 4000), carInput(1, null, 1000)]),
    2200,
  );
  if (!race2.ok) assert.fail(`sequência: booking da rodada 2 rejeitado (${race2.issue.code})`);
  state = race2.state;

  const termination = terminateContract(state, hiredContractId, 2300);
  if (!termination.ok) assert.fail(`sequência: rescisão rejeitada (${termination.issue.code})`);
  state = termination.state;

  for (let week = 0; week < 2; week += 1) {
    const closed = closeWeek(state, 3000 + week * 1000);
    if (!closed.ok) assert.fail(`sequência: closeWeek final ${week} rejeitado (${closed.issue.code})`);
    state = closed.state;
  }

  return { state, hiredContractId };
}

test('ECO-T01: mesma sequência de atos e fechamentos 2× do zero = estado/ledger/IDs idênticos', () => {
  const first = runEconomySequence();
  const second = runEconomySequence();

  assert.equal(serialize(second.state), serialize(first.state), 'sequência divergiu entre execuções');
  assert.equal(second.hiredContractId, first.hiredContractId, 'IDs determinísticos divergiram');

  // Invariantes observáveis do roteiro (não dependem de calibração):
  const state = first.state;
  assert.equal(state.weekIndex, 6, '6 semanas fechadas');
  assert.equal(state.weekCloseHistory.length, 6, 'um resumo por semana fechada');
  assert.deepEqual(state.weekCloseHistory.map((w) => w.closedWeekIndex), [0, 1, 2, 3, 4, 5]);
  assert.equal(state.rndInstances.length, 1);
  assert.equal(state.rndInstances[0].status, 'completed', 'P&D deveria concluir em 4 fechamentos');
  assert.equal(state.manufacturingOrders.length, 1);
  assert.equal(state.manufacturingOrders[0].status, 'completed');
  assert.equal(state.inventoryPartDefinitionIds['block-na-92'], 1, 'C5 deveria somar 1 conjunto');
  assert.equal(state.raceBookings.length, 2, 'dois bookings de rodadas distintas');
  assert.equal(state.damageAssessments.length, 1, 'avaliação de dano criada pelo booking');
  assert.equal(state.damageAssessments[0].status, 'pending', 'booking cria assessment pending, sem débito');
  assert.equal(state.contracts.find((c) => c.id === first.hiredContractId)?.status, 'terminated');

  // ECO-T03 aplicado à sequência inteira.
  assertLedgerIntegrity(state);
});

test('ECO-T02: save/load no meio (JSON) continua idêntico ao fluxo contínuo (ECO-D9)', () => {
  const continuous = runEconomySequence();
  const reloaded = runEconomySequence({ reloadAtWeek: 4 });

  assert.equal(serialize(reloaded.state), serialize(continuous.state), 'save/load no meio divergiu do contínuo');
  assertLedgerIntegrity(reloaded.state);
});

test('ECO-D1: economia não usa Math.random nem relógio de parede', () => {
  const originalRandom = Math.random;
  const originalNow = Date.now;
  const poison = (): never => {
    throw new Error('RNG/relógio proibido no caminho de economia (ECO-D1)');
  };
  let state: EconomyState | null = null;
  try {
    Math.random = poison;
    Date.now = poison;
    state = runEconomySequence().state;
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }
  assert.ok(state !== null, 'sequência não produziu estado');
  assertLedgerIntegrity(state!);
  assert.equal(state!.weekIndex, 6);
});

// ---------------------------------------------------------------------------
// ECO-T03 / ECO-T04 — fechamento C1–C7, ordem canônica e funding inicial
// ---------------------------------------------------------------------------

test('ECO-T03: closeWeek aplica C1–C7 na ordem canônica e o saldo fecha com o ledger', () => {
  const state = createEconomyState();
  const tick = 1234;
  const closed = closeWeek(state, tick);
  if (!closed.ok) assert.fail(`closeWeek rejeitado (${closed.issue.code})`);
  const after = closed.state;

  const W = 0;
  assert.equal(after.weekIndex, W + 1, 'C7: semana avança em 1');
  assert.equal(after.ledger.length > state.ledger.length, true, 'fechamento deveria lançar');

  // Ordem canônica C1→C2→C3 derivada do estado (não de literais).
  const activeSponsors = state.sponsorDeals.filter((d) => isSponsorActiveInWeek(d, W));
  const activeContracts = state.contracts.filter((c) => isContractActiveInWeek(c, W));
  const staffContracts = activeContracts.filter((c) => c.kind === 'staff');
  const driverContracts = activeContracts.filter((c) => c.kind === 'driver');

  const expectedOrder = [
    ...activeSponsors.map((d) => `sponsor-base-weekly:${d.id}`),
    ...staffContracts.map((c) => `salary-staff-weekly:${c.id}`),
    ...driverContracts.map((c) => `salary-driver-weekly:${c.id}`),
    'facility-weekly:base-facility',
    'logistics-weekly:base-logistics',
    'admin-weekly:base-admin',
  ];

  const closeEntries = after.ledger.slice(state.ledger.length);
  assert.deepEqual(
    closeEntries.map((e) => `${e.causeCode}:${e.refId}`),
    expectedOrder,
    'ordem C1 (patrocínio) → C2 (staff → pilotos) → C3 (fixos) violada',
  );
  assert.ok(closeEntries.every((e) => e.weekIndex === W), 'lançamentos de fechamento carimbam a semana fechada');
  assert.ok(closeEntries.every((e) => e.tick === tick), 'tick é apenas carimbo (mesmo valor no fechamento)');

  // Totais por causa no resumo = soma dos lançamentos da semana.
  const expectedTotals = {
    'sponsor-base-weekly': activeSponsors.reduce((acc, d) => acc + d.weeklyBaseUsd, 0),
    'salary-staff-weekly': -staffContracts.reduce((acc, c) => acc + c.weeklySalaryUsd, 0),
    'salary-driver-weekly': -driverContracts.reduce((acc, c) => acc + c.weeklySalaryUsd, 0),
    'facility-weekly': -WEEKLY_FIXED_COSTS_USD.facilityUsdPerWeek,
    'logistics-weekly': -WEEKLY_FIXED_COSTS_USD.logisticsUsdPerWeek,
    'admin-weekly': -WEEKLY_FIXED_COSTS_USD.adminUsdPerWeek,
  };
  assert.deepEqual(closed.summary, {
    closedWeekIndex: W,
    firstLedgerSeq: closeEntries[0].seq,
    lastLedgerSeq: closeEntries[closeEntries.length - 1].seq,
    totalByCauseUsd: expectedTotals,
  });

  const expectedWeekTotal = Object.values(expectedTotals).reduce((acc, v) => acc + v, 0);
  assert.equal(after.cashBalanceUsd, INITIAL_BALANCE_USD + expectedWeekTotal, 'saldo após 1 semana');
  assertLedgerIntegrity(after);
  assert.equal(after.weekCloseHistory.length, 1);
  assert.equal(after.weekCloseHistory[0].closedWeekIndex, W);

  // Repetibilidade do fechamento a partir do mesmo estado.
  const again = closeWeek(state, tick);
  assert.ok(again.ok);
  assert.equal(serialize(again.state), serialize(after), 'closeWeek não é repetível');

  // Fechar a semana seguinte mantém a cadeia e a reconciliação.
  const next = closeWeek(after, tick + 1);
  if (!next.ok) assert.fail(`2º closeWeek rejeitado (${next.issue.code})`);
  assert.equal(next.state.weekIndex, 2);
  assert.equal(next.summary.closedWeekIndex, 1);
  assert.equal(next.summary.firstLedgerSeq, closeEntries[closeEntries.length - 1].seq + 1, 'seq continua sem buracos');
  assertLedgerIntegrity(next.state);
});

test('ECO-T04: funding inicial é seq=1 e saldo negativo posterior não gera "resgate"', () => {
  const funded = createEconomyState();
  assert.equal(funded.ledger.length, 1);
  assert.equal(funded.ledger[0].seq, 1);
  assert.equal(funded.ledger[0].causeCode, 'initial-funding');
  assert.equal(funded.ledger[0].amountUsd, INITIAL_BALANCE_USD);
  assert.equal(funded.ledger[0].balanceAfterUsd, INITIAL_BALANCE_USD);
  assert.equal(funded.cashBalanceUsd, INITIAL_BALANCE_USD);
  assertLedgerIntegrity(funded);

  const zero = createEconomyState({ initialBalanceUsd: 0, includeDefaultTeam: false });
  assert.deepEqual(zero.ledger, [], 'saldo inicial 0 não cria lançamento de funding');
  assert.equal(zero.cashBalanceUsd, 0);
  assert.equal(zero.nextLedgerSeq, 1);
  assert.equal(isInsolvent(zero), false);
  assertLedgerIntegrity(zero);

  // Débito obrigatório (dyno) pode negativar; nenhum lançamento de "resgate" aparece.
  const debit = bookDynoTestCost(zero, { dynoResultId: 'dyno-1h', totalTicksExecuted: 216000 }, 10);
  if (!debit.ok) assert.fail(`custo de dyno rejeitado (${debit.issue.code})`);
  assert.equal(debit.state.cashBalanceUsd, -DYNO_COST_PER_HOUR_USD);
  assert.equal(isInsolvent(debit.state), true);
  assert.equal(debit.state.ledger.length, 1);
  assert.equal(debit.state.ledger.some((e) => e.causeCode === 'initial-funding'), false);
  assertLedgerIntegrity(debit.state);
});

test('ECO-T05: contrato terminado em W não paga salário da semana; expirado em C6 não paga depois', () => {
  const base = createEconomyState();

  // Contratado e NÃO terminado: salário de W entra em C2 na semana corrente.
  const hired = hire(base, 'staff-mecanico-nivel-5', 4, 100);
  const contract = hired.state.contracts.find((c) => c.id === hired.contractId);
  assert.ok(contract !== undefined);
  const closed = closeWeek(hired.state, 200);
  if (!closed.ok) assert.fail(`closeWeek rejeitado (${closed.issue.code})`);
  const paidEntry = closed.state.ledger.find(
    (e) => e.causeCode === 'salary-staff-weekly' && e.refId === contract!.id,
  );
  assert.ok(paidEntry !== undefined, 'contrato ativo no fechamento deve pagar salário');
  assert.equal(paidEntry!.amountUsd, -contract!.weeklySalaryUsd);

  // Terminado ANTES do fechamento: rescisão = severanceWeeks × salário e ZERO salário em W.
  const hired2 = hire(base, 'staff-mecanico-nivel-5', 4, 110);
  const contract2 = hired2.state.contracts.find((c) => c.id === hired2.contractId);
  assert.ok(contract2 !== undefined);
  const terminated = terminateContract(hired2.state, hired2.contractId, 111);
  if (!terminated.ok) assert.fail(`rescisão rejeitada (${terminated.issue.code})`);
  assert.equal(terminated.severanceUsd, contract2!.severanceWeeks * contract2!.weeklySalaryUsd);
  const severanceEntry = terminated.state.ledger[terminated.state.ledger.length - 1];
  assert.equal(severanceEntry.causeCode, 'severance');
  assert.equal(severanceEntry.refId, contract2!.id);
  assert.equal(severanceEntry.amountUsd, -terminated.severanceUsd);
  assert.equal(terminated.state.contracts.find((c) => c.id === contract2!.id)?.status, 'terminated');

  const closed2 = closeWeek(terminated.state, 210);
  if (!closed2.ok) assert.fail(`closeWeek pós-rescisão rejeitado (${closed2.issue.code})`);
  const entries210 = closed2.state.ledger.slice(terminated.state.ledger.length);
  assert.equal(
    entries210.some((e) => e.causeCode === 'salary-staff-weekly' && e.refId === contract2!.id),
    false,
    'salário da semana deve ser suprimido pelo término antes do fechamento',
  );
  assertLedgerIntegrity(closed2.state);

  // Expiração em C6 (endWeekIndexExclusive == W+1): paga W, encerra e não paga W+1.
  const shortHire = hire(base, 'staff-mecanico-nivel-5', 1, 120);
  const closed3 = closeWeek(shortHire.state, 220);
  if (!closed3.ok) assert.fail(`closeWeek da expiração rejeitado (${closed3.issue.code})`);
  const expired = closed3.state.contracts.find((c) => c.id === shortHire.contractId);
  assert.ok(expired !== undefined);
  assert.equal(expired!.status, 'expired');
  assert.equal(expired!.endedWeekIndex, 1);
  assert.ok(
    closed3.state.ledger.some((e) => e.causeCode === 'salary-staff-weekly' && e.refId === shortHire.contractId),
    'a semana de vigência deve ser paga',
  );
  const staffMember = closed3.state.staff.find((p) => p.id === expired!.personId);
  assert.equal(staffMember?.contractId, null, 'pessoa sai do elenco ativo ao expirar');

  const closed4 = closeWeek(closed3.state, 230);
  if (!closed4.ok) assert.fail(`closeWeek após expiração rejeitado (${closed4.issue.code})`);
  const entries230 = closed4.state.ledger.slice(closed3.state.ledger.length);
  assert.equal(
    entries230.some((e) => e.causeCode === 'salary-staff-weekly' && e.refId === shortHire.contractId),
    false,
    'contrato expirado não paga salário nas semanas seguintes',
  );
  assertLedgerIntegrity(closed4.state);
});

// ---------------------------------------------------------------------------
// ECO-T06 — gates de caixa atômicos (zero mudança em rejeição)
// ---------------------------------------------------------------------------

test('ECO-T06: contratação/P&D/fabricação/reparo sem caixa rejeitam sem tocar estado/contadores/slots', () => {
  const poor = emptyTeam(1000);

  // (1) Contratação: assinatura > caixa.
  const hireState = serialize(poor);
  const hireRejected = hirePerson(poor, { personOfferId: 'staff-chefe-nivel-5', durationWeeks: 10 }, 1);
  const hireIssue = assertRejectedAtomic(poor, hireRejected, 'economy-insufficient-funds');
  assert.equal(hireIssue.messageParams.requiredUsd, 12000);
  assert.equal(serialize(poor), hireState, 'rejeição de contratação mutou o estado recebido');
  assert.equal(poor.nextContractSeq, 1);
  assert.equal(poor.nextPersonSeq, 1);
  assert.equal(poor.ledger.length, 1);

  // (2) P&D: custo upfront > caixa.
  const rndRejected = startRnDProject(poor, 'usinagem-precisao', 2);
  const rndIssue = assertRejectedAtomic(poor, rndRejected, 'economy-insufficient-funds');
  assert.equal(rndIssue.messageParams.requiredUsd, 70000);
  assert.deepEqual(poor.rndInstances, []);
  assert.equal(poor.nextRnDInstanceSeq, 1);

  // (3) Fabricação: custo do pedido > caixa.
  const orderRejected = placeManufacturingOrder(poor, 'block-na-92', 3);
  const orderIssue = assertRejectedAtomic(poor, orderRejected, 'economy-insufficient-funds');
  const blockOffer = getManufacturingOffer('block-na-92');
  assert.ok(blockOffer !== null);
  assert.equal(orderIssue.messageParams.requiredUsd, blockOffer!.manufactureCostUsd);
  assert.deepEqual(poor.manufacturingOrders, []);
  assert.equal(poor.nextManufacturingOrderSeq, 1);

  // (4) Reparo: pagamento > caixa (avaliação pending criada sem débito).
  const created = createDamageAssessment(poor, damageInput([damageLine('block', 20, 60000, 'block-na-92')]));
  if (!created.ok) assert.fail(`criação de avaliação rejeitada (${created.issue.code})`);
  assert.equal(created.state.cashBalanceUsd, poor.cashBalanceUsd, 'criar avaliação não debita');
  const pendingState = created.state;
  const payRejected = payDamageAssessment(pendingState, created.assessmentId, 4);
  assertRejectedAtomic(pendingState, payRejected, 'economy-insufficient-funds');
  const assessment = pendingState.damageAssessments.find((a) => a.id === created.assessmentId);
  assert.equal(assessment?.status, 'pending', 'pagamento rejeitado deve manter pending');
  assert.equal(pendingState.damageAssessments.length, 1);

  // Repetir a mesma rejeição é idempotente e não acumula efeito.
  const hireAgain = hirePerson(poor, { personOfferId: 'staff-chefe-nivel-5', durationWeeks: 10 }, 1);
  assertRejectedAtomic(poor, hireAgain, 'economy-insufficient-funds');
  assert.equal(serialize(poor), hireState);

  assertLedgerIntegrity(poor);
  assertLedgerIntegrity(pendingState);
});

// ---------------------------------------------------------------------------
// ECO-T13 / ECO-T14 — P&D: pré-requisito, duração congelada, slots,
// conclusão/desbloqueio (fabricação) e cancelamento sem reembolso
// ---------------------------------------------------------------------------

test('ECO-T13: P&D exige pré-requisito, congela duração (bônus do chefe) e cobra upfront', () => {
  const state = emptyTeam();
  assert.equal(getRnDProjectAvailability(state, 'usinagem-precisao'), 'available');
  assert.equal(getRnDProjectAvailability(state, 'turbo-eficiente'), 'locked');

  // Sem pré-requisito: rejeição atômica com a lista faltante na causa.
  const rejected = startRnDProject(state, 'turbo-eficiente', 10);
  const issue = assertRejectedAtomic(state, rejected, 'economy-project-prerequisite-not-met');
  assert.equal(issue.messageParams.missingProjectIds, 'biela-titanio');

  // Chefe nível 5 => bônus de 2000 bp => 4 semanas base viram 3 (fórmula §7.4).
  const chiefHired = hire(state, 'staff-chefe-nivel-5', 52, 11);
  assert.equal(getStaffEffectSnapshot(chiefHired.state).chiefSkillLevel, 5);

  const started = startRnDProject(chiefHired.state, 'biela-titanio', 12);
  if (!started.ok) assert.fail(`início com pré-requisito ok rejeitado (${started.issue.code})`);

  const def = getRnDProjectDefinition('biela-titanio');
  assert.ok(def !== null);
  const chiefBonusBp = RND_TIME_BONUS_BP_BY_CHIEF_LEVEL[4] as number;
  const expectedDuration = Math.max(1, Math.round((def!.baseDurationWeeks * (10000 - chiefBonusBp)) / 10000));
  assert.equal(started.durationWeeks, 3, 'duração efetiva do chefe nível 5');
  assert.equal(started.durationWeeks, expectedDuration);

  const instance = started.state.rndInstances[0];
  assert.equal(instance.id, started.instanceId);
  assert.equal(instance.status, 'in-progress');
  assert.equal(instance.costUsd, def!.costUsd);
  assert.equal(instance.weeksRemaining, expectedDuration);
  assert.equal(instance.startedWeekIndex, 0);

  // Custo upfront único, com causa/refId da instância.
  assert.equal(started.state.cashBalanceUsd, chiefHired.state.cashBalanceUsd - def!.costUsd);
  const lastEntry = started.state.ledger[started.state.ledger.length - 1];
  assert.equal(lastEntry.causeCode, 'rnd-project-start');
  assert.equal(lastEntry.refId, started.instanceId);
  assert.equal(lastEntry.amountUsd, -def!.costUsd);
  assertLedgerIntegrity(started.state);

  // Slot: 2º projeto ok, 3º rejeitado por slot (não por caixa) e estado intacto.
  const secondProject = startRnDProject(started.state, 'intercooler-maior', 13);
  if (!secondProject.ok) assert.fail(`2º projeto deveria iniciar (${secondProject.issue.code})`);
  assert.equal(
    secondProject.state.rndInstances.filter((i) => i.status === 'in-progress').length,
    MAX_ACTIVE_RND_PROJECTS,
  );
  const thirdProject = startRnDProject(secondProject.state, 'usinagem-precisao', 14);
  assertRejectedAtomic(secondProject.state, thirdProject, 'economy-rnd-slot-unavailable');

  // Re-iniciar projeto já em andamento é rejeitado sem tocar o estado.
  const dup = startRnDProject(started.state, 'biela-titanio', 15);
  assertRejectedAtomic(started.state, dup, 'economy-project-already-in-progress');
});

test('ECO-T13: conclusão em C4 desbloqueia peça/material e libera a fabricação (só a partir de W+1)', () => {
  let state = emptyTeam();
  const chiefHired = hire(state, 'staff-chefe-nivel-5', 52, 20);
  state = chiefHired.state;

  const started = startRnDProject(state, 'biela-titanio', 21);
  if (!started.ok) assert.fail(`início rejeitado (${started.issue.code})`);
  state = started.state;

  // Antes da conclusão: peça de P&D continua bloqueada na fabricação.
  assert.equal(state.unlockedPartDefinitionIds.includes('connecting-rods-titanium'), false);
  const blocked = placeManufacturingOrder(state, 'connecting-rods-titanium', 22);
  assertRejectedAtomic(state, blocked, 'economy-part-not-unlocked');

  // C4: decrementa por semana; conclui ao zerar (duração 3 ⇒ completedWeekIndex = 2).
  const firstClose = closeWeek(state, 2000);
  if (!firstClose.ok) assert.fail(`close 1 rejeitado (${firstClose.issue.code})`);
  state = firstClose.state;
  assert.equal(state.rndInstances[0].status, 'in-progress');
  assert.equal(state.rndInstances[0].weeksRemaining, 2);
  assert.equal(getRnDProjectAvailability(state, 'biela-titanio'), 'in-progress');

  const secondClose = closeWeek(state, 2001);
  if (!secondClose.ok) assert.fail(`close 2 rejeitado (${secondClose.issue.code})`);
  state = secondClose.state;
  assert.equal(state.rndInstances[0].weeksRemaining, 1);
  assert.equal(state.unlockedPartDefinitionIds.includes('connecting-rods-titanium'), false, 'desbloqueio cedo demais');

  const thirdClose = closeWeek(state, 2002);
  if (!thirdClose.ok) assert.fail(`close 3 rejeitado (${thirdClose.issue.code})`);
  state = thirdClose.state;
  assert.equal(state.weekIndex, 3);
  assert.equal(state.rndInstances[0].status, 'completed');
  assert.equal(state.rndInstances[0].weeksRemaining, 0);
  assert.equal(state.rndInstances[0].completedWeekIndex, 2);
  assert.equal(getRnDProjectAvailability(state, 'biela-titanio'), 'completed');
  assert.equal(state.unlockedPartDefinitionIds.includes('connecting-rods-titanium'), true);
  assert.equal(state.unlockedMaterialIds.includes('titanium'), true);
  assert.deepEqual(state.unlockedPartDefinitionIds, [...state.unlockedPartDefinitionIds].sort(), 'desbloqueios ordenados');
  assert.equal(new Set(state.unlockedPartDefinitionIds).size, state.unlockedPartDefinitionIds.length, 'desbloqueios sem duplicados');
  assert.equal(state.ledger.filter((e) => e.causeCode === 'rnd-project-start').length, 1, 'conclusão não lança no ledger');
  assertLedgerIntegrity(state);

  // Concluído não reinicia.
  const reStart = startRnDProject(state, 'biela-titanio', 23);
  assertRejectedAtomic(state, reStart, 'economy-project-already-completed');

  // Fabricação agora passa o gate e conclui em C5 somando estoque.
  const offer = getManufacturingOffer('connecting-rods-titanium');
  assert.ok(offer !== null, 'peça de P&D deveria ter oferta de fabricação');
  const order = placeManufacturingOrder(state, 'connecting-rods-titanium', 24);
  if (!order.ok) assert.fail(`fabricação após desbloqueio rejeitada (${order.issue.code})`);
  assert.equal(order.durationWeeks, offer!.baseBuildWeeks, 'equipe sem mecânicos: bônus 0');
  state = order.state;

  for (let week = 0; week < offer!.baseBuildWeeks; week += 1) {
    const closed = closeWeek(state, 3000 + week);
    if (!closed.ok) assert.fail(`close de fabricação rejeitado (${closed.issue.code})`);
    state = closed.state;
  }
  const manufactured = state.manufacturingOrders.find((o) => o.id === order.orderId);
  assert.equal(manufactured?.status, 'completed');
  assert.equal(state.inventoryPartDefinitionIds['connecting-rods-titanium'], 1);

  const consumed = consumeInventoryPart(state, 'connecting-rods-titanium');
  if (!consumed.ok) assert.fail(`baixa de estoque rejeitada (${consumed.issue.code})`);
  assert.equal(consumed.remaining, 0);
  assert.equal('connecting-rods-titanium' in consumed.state.inventoryPartDefinitionIds, false, 'zera removendo a chave');
  assertRejectedAtomic(consumed.state, consumeInventoryPart(consumed.state, 'connecting-rods-titanium'), 'economy-invalid-amount');
  assertLedgerIntegrity(state);
});

test('ECO-T14: cancelar P&D não reembolsa, libera o slot e não vaza progresso; duração fica congelada', () => {
  const state = emptyTeam();
  const def = getRnDProjectDefinition('biela-titanio');
  assert.ok(def !== null);

  const started = startRnDProject(state, 'biela-titanio', 30);
  if (!started.ok) assert.fail(`início rejeitado (${started.issue.code})`);
  const ledgerAfterStart = started.state.ledger.length;

  const cancelled = cancelRnDProject(started.state, started.instanceId, 31);
  if (!cancelled.ok) assert.fail(`cancelamento rejeitado (${cancelled.issue.code})`);
  assert.equal(cancelled.state.ledger.length, ledgerAfterStart, 'cancelar não reembolsa (sem lançamento)');
  assert.equal(cancelled.state.rndInstances.find((i) => i.id === started.instanceId)?.status, 'cancelled');
  assert.equal(getRnDProjectAvailability(cancelled.state, 'biela-titanio'), 'available', 'slot liberado');
  assert.equal(cancelled.state.rndInstances.filter((i) => i.status === 'in-progress').length, 0);

  // Reiniciar paga integralmente de novo e cria NOVO registro.
  const restarted = startRnDProject(cancelled.state, 'biela-titanio', 32);
  if (!restarted.ok) assert.fail(`reinício rejeitado (${restarted.issue.code})`);
  assert.notEqual(restarted.instanceId, started.instanceId);
  const rndDebits = restarted.state.ledger.filter((e) => e.causeCode === 'rnd-project-start');
  assert.equal(rndDebits.length, 2, 'dois débitos upfront (sem reembolso do cancelado)');
  assert.deepEqual(rndDebits.map((e) => e.amountUsd), [-def!.costUsd, -def!.costUsd]);
  assert.equal(restarted.state.rndInstances.length, 2, 'cancelado fica no histórico');
  assert.equal(restarted.state.rndInstances[1].weeksRemaining, restarted.durationWeeks, 'progresso do cancelado não vaza');

  // Demitir o chefe no meio NÃO recalcula a duração congelada (M5).
  const chiefHired = hire(state, 'staff-chefe-nivel-5', 52, 40);
  const frozenStart = startRnDProject(chiefHired.state, 'biela-titanio', 41);
  if (!frozenStart.ok) assert.fail(`início congelado rejeitado (${frozenStart.issue.code})`);
  assert.equal(frozenStart.durationWeeks, 3);
  const fired = terminateContract(frozenStart.state, chiefHired.contractId, 42);
  if (!fired.ok) assert.fail(`rescisão rejeitada (${fired.issue.code})`);
  assert.equal(getStaffEffectSnapshot(fired.state).chiefSkillLevel, null);

  const closed = closeWeek(fired.state, 4000);
  if (!closed.ok) assert.fail(`close após demissão rejeitado (${closed.issue.code})`);
  const instance = closed.state.rndInstances[0];
  assert.equal(instance.durationWeeks, 3, 'duração congelada no início');
  assert.equal(instance.weeksRemaining, 2, 'apenas o decremento semanal normal');
  assert.equal(instance.costUsd, def!.costUsd, 'custo nunca muda com staff');
  assertLedgerIntegrity(closed.state);
});

// ---------------------------------------------------------------------------
// ECO-T15 — fabricação: bônus de mecânicos (teto), estoque e cancelamento
// ---------------------------------------------------------------------------

test('ECO-T15: bônus de fabricação satura no teto, conclusão soma estoque e cancelar não reembolsa', () => {
  const blockOffer = getManufacturingOffer('block-na-92');
  assert.ok(blockOffer !== null);

  // Sem mecânicos: bônus 0 e duração = base.
  const bare = emptyTeam();
  assert.equal(getStaffEffectSnapshot(bare).manufacturingTimeBonusBp, 0);
  const bareOrder = placeManufacturingOrder(bare, 'block-na-92', 50);
  if (!bareOrder.ok) assert.fail(`pedido sem equipe rejeitado (${bareOrder.issue.code})`);
  assert.equal(bareOrder.durationWeeks, blockOffer!.baseBuildWeeks);

  // Mecânicos do catálogo (níveis 5/3/2): bônus bruto = 3×400 + (5−1)×400 = 2800 bp,
  // que satura em MAX_MANUFACTURING_BONUS_BP.
  let staffed = emptyTeam();
  for (const [i, offerId] of ['staff-mecanico-nivel-5', 'staff-mecanico-nivel-3', 'staff-mecanico-nivel-2'].entries()) {
    staffed = hire(staffed, offerId, 20, 60 + i).state;
  }
  const snapshot = getStaffEffectSnapshot(staffed);
  assert.equal(snapshot.mechanicCount, 3);
  assert.equal(snapshot.bestMechanicSkillLevel, 5);
  const cappedBonus = snapshot.manufacturingTimeBonusBp;
  assert.equal(cappedBonus, MAX_MANUFACTURING_BONUS_BP, 'bônus de fabricação deveria saturar no teto do contrato');

  const staffedOrder = placeManufacturingOrder(staffed, 'block-na-92', 70);
  if (!staffedOrder.ok) assert.fail(`pedido com equipe rejeitado (${staffedOrder.issue.code})`);
  const expectedDuration = Math.max(1, Math.round((blockOffer!.baseBuildWeeks * (10000 - cappedBonus)) / 10000));
  assert.equal(staffedOrder.durationWeeks, expectedDuration);
  assert.ok(staffedOrder.durationWeeks < blockOffer!.baseBuildWeeks, 'bônus deveria encurtar a fabricação');

  // C5: só na conclusão entra 1 conjunto; antes disso o estoque fica vazio.
  let state = staffedOrder.state;
  let closedCount = 0;
  while (closedCount < staffedOrder.durationWeeks) {
    const closed = closeWeek(state, 7000 + closedCount);
    if (!closed.ok) assert.fail(`close de fabricação rejeitado (${closed.issue.code})`);
    state = closed.state;
    closedCount += 1;
    const order = state.manufacturingOrders.find((o) => o.id === staffedOrder.orderId);
    if (closedCount < staffedOrder.durationWeeks) {
      assert.equal(order?.status, 'in-progress');
      assert.equal(state.inventoryPartDefinitionIds['block-na-92'], undefined, 'estoque só na conclusão');
    } else {
      assert.equal(order?.status, 'completed');
      assert.equal(order?.completedWeekIndex, state.weekIndex - 1);
    }
  }
  assert.equal(state.inventoryPartDefinitionIds['block-na-92'], 1);

  // Cancelar: sem estoque, sem reembolso e sem novo lançamento.
  const cancelBase = emptyTeam();
  const toCancel = placeManufacturingOrder(cancelBase, 'crankshaft-na-69', 80);
  if (!toCancel.ok) assert.fail(`pedido para cancelar rejeitado (${toCancel.issue.code})`);
  const ledgerBeforeCancel = toCancel.state.ledger.length;
  const cancelled = cancelManufacturingOrder(toCancel.state, toCancel.orderId, 81);
  if (!cancelled.ok) assert.fail(`cancelamento de pedido rejeitado (${cancelled.issue.code})`);
  assert.equal(cancelled.state.ledger.length, ledgerBeforeCancel, 'cancelar não reembolsa');
  assert.equal(cancelled.state.manufacturingOrders[0].status, 'cancelled');
  const afterCancelClose = closeWeek(cancelled.state, 8000);
  if (!afterCancelClose.ok) assert.fail(`close pós-cancelamento rejeitado (${afterCancelClose.issue.code})`);
  assert.equal(afterCancelClose.state.inventoryPartDefinitionIds['crankshaft-na-69'], undefined);
  assert.equal(afterCancelClose.state.ledger.filter((e) => e.causeCode === 'manufacturing-order').length, 1);

  // Slot de fabricação: 3 em andamento ok, o 4º rejeitado sem débito.
  let slots = emptyTeam();
  const ids = ['block-na-92', 'block-turbo-90', 'crankshaft-na-69'];
  for (const id of ids) {
    const placed = placeManufacturingOrder(slots, id, 90);
    if (!placed.ok) assert.fail(`pedido ${id} rejeitado (${placed.issue.code})`);
    slots = placed.state;
  }
  assert.equal(
    slots.manufacturingOrders.filter((o) => o.status === 'in-progress').length,
    MAX_ACTIVE_MANUFACTURING_ORDERS,
  );
  const fourth = placeManufacturingOrder(slots, 'crankshaft-turbo-58', 91);
  assertRejectedAtomic(slots, fourth, 'economy-manufacturing-slot-unavailable');

  assertLedgerIntegrity(state);
  assertLedgerIntegrity(afterCancelClose.state);
});

// ---------------------------------------------------------------------------
// ECO-T08 / ECO-T09 — booking de corrida: prêmios 9-6-4-3-2-1, ordem (1)–(6),
// idempotência por rodada e rejeições atômicas
// ---------------------------------------------------------------------------

test('ECO-T08: tabela de prêmios por posição (1–7 e sem inscrição) e pontos 9-6-4-3-2-1', () => {
  // A tabela de pontos da economia DEVE ser a mesma do core (9-6-4-3-2-1).
  assert.deepEqual(ECONOMY_POINTS_TOP6, POINTS_TOP6);
  assert.deepEqual([...ECONOMY_POINTS_TOP6], [9, 6, 4, 3, 2, 1]);
  assert.deepEqual([...RACE_PRIZE_USD_BY_POSITION], [150000, 90000, 60000, 40000, 25000, 15000]);

  let state = emptyTeam();
  for (let position = 1; position <= 7; position += 1) {
    const booked = bookRaceEconomy(state, raceInput(position, state.weekIndex, [carInput(0, position)]), 600 + position);
    if (!booked.ok) assert.fail(`booking da posição ${position} rejeitado (${booked.issue.code})`);
    state = booked.state;

    const entries = booked.ledgerSeqs.map((seq) => booked.state.ledger[seq - 1]);
    const expectedAmounts = [-RACE_ENTRY_FEE_USD_PER_CAR];
    if (position <= 6) expectedAmounts.push(RACE_PRIZE_USD_BY_POSITION[position - 1] as number);
    assert.deepEqual(entries.map((e) => e.amountUsd), expectedAmounts, `posição ${position}: valores`);
    assert.deepEqual(
      entries.map((e) => e.causeCode),
      position <= 6 ? ['race-entry-fee', 'race-prize'] : ['race-entry-fee'],
      `posição ${position}: causas`,
    );
    if (position <= 6) {
      assert.equal(entries[1].causeParams.finishPosition, position);
      assert.equal(entries[1].refId, `race-1985-r${position}-car-0`);
    }
  }

  // Carro não inscrito: sem taxa, sem prêmio, sem consumíveis e sem lançamento.
  const noEntry = bookRaceEconomy(state, raceInput(8, state.weekIndex, [carInput(0, null, 0, false)]), 700);
  if (!noEntry.ok) assert.fail(`booking sem carro inscrito rejeitado (${noEntry.issue.code})`);
  assert.deepEqual(noEntry.ledgerSeqs, []);
  assert.equal(noEntry.state.ledger.length, state.ledger.length);
  assert.equal(noEntry.state.cashBalanceUsd, state.cashBalanceUsd);
  assert.deepEqual(noEntry.state.raceBookings[noEntry.state.raceBookings.length - 1], {
    round: 8,
    seasonYear: 1985,
    weekIndex: state.weekIndex,
    firstLedgerSeq: null,
    lastLedgerSeq: null,
    damageAssessmentIds: [],
  });

  assertLedgerIntegrity(state);
});

test('ECO-T08: booking 1º + DNF lança taxa ×2, prêmio só do pontuado, patrocínio e objetivos na ordem', () => {
  const state = createEconomyState();
  const deal = state.sponsorDeals[0];
  assert.ok(deal !== undefined, 'equipe fundadora deveria ter patrocinador');
  const finishObjective = deal.objectives.find((o) => o.kind === 'finish-position-at-or-better');
  assert.ok(finishObjective !== undefined && finishObjective.kind === 'finish-position-at-or-better');
  const perRace = deal.perRaceUsd;
  const objectiveBonus = finishObjective!.bonusUsd;

  const booked = bookRaceEconomy(state, raceInput(1, 0, [carInput(0, 1), carInput(1, null)]), 700);
  if (!booked.ok) assert.fail(`booking rejeitado (${booked.issue.code})`);

  assert.deepEqual(booked.ledgerSeqs, [2, 3, 4, 5, 6], 'ordem (1)–(6) dos seqs');
  const entries = booked.state.ledger.slice(state.ledger.length);
  assert.deepEqual(entries.map((e) => e.causeCode), [
    'race-entry-fee', // (1) carro 0
    'race-entry-fee', // (1) carro 1
    'race-prize', // (3) carro 0 (1º)
    'sponsor-per-race', // (4)
    'sponsor-objective', // (5) finish-position-at-or-better 6 (cumprido pelo 1º)
  ]);
  assert.deepEqual(entries.map((e) => e.amountUsd), [
    -RACE_ENTRY_FEE_USD_PER_CAR,
    -RACE_ENTRY_FEE_USD_PER_CAR,
    RACE_PRIZE_USD_BY_POSITION[0] as number,
    perRace,
    objectiveBonus,
  ]);

  // DNF (finishPosition null): nenhum lançamento de prêmio para o carro 1.
  assert.equal(entries.some((e) => e.causeCode === 'race-prize' && e.refId.endsWith('car-1')), false);
  // Objetivo "all-cars-finish" não vale com DNF: nenhum lançamento com esse kind.
  assert.equal(
    entries.some((e) => e.causeCode === 'sponsor-objective' && e.causeParams.objectiveKind === 'all-cars-finish'),
    false,
  );

  const expectedBalance = state.cashBalanceUsd + entries.reduce((acc, e) => acc + e.amountUsd, 0);
  assert.equal(booked.state.cashBalanceUsd, expectedBalance);
  assert.deepEqual(booked.state.raceBookings, [
    { round: 1, seasonYear: 1985, weekIndex: 0, firstLedgerSeq: 2, lastLedgerSeq: 6, damageAssessmentIds: [] },
  ]);
  assertLedgerIntegrity(booked.state);
});

test('ECO-T09: booking repetido/inválido rejeita atômico (rodada, semana, pontos)', () => {
  const state = createEconomyState();
  const firstBooking = bookRaceEconomy(state, raceInput(1, 0, [carInput(0, 1), carInput(1, null)]), 800);
  if (!firstBooking.ok) assert.fail(`1º booking rejeitado (${firstBooking.issue.code})`);
  const booked = firstBooking.state;

  // Mesma rodada/temporada 2× ⇒ RACE_ALREADY_BOOKED e zero mudança (idempotência).
  const repeated = bookRaceEconomy(booked, raceInput(1, 0, [carInput(0, 1), carInput(1, null)]), 801);
  assertRejectedAtomic(booked, repeated, 'economy-race-already-booked');

  // weekIndex velho ⇒ WEEK_MISMATCH.
  const moved = closeWeek(booked, 900);
  if (!moved.ok) assert.fail(`closeWeek rejeitado (${moved.issue.code})`);
  const stale = bookRaceEconomy(moved.state, raceInput(2, 0, [carInput(0, 2)]), 901);
  assertRejectedAtomic(moved.state, stale, 'economy-week-mismatch');

  // pointsEarned inconsistente com 9-6-4-3-2-1 ⇒ POINTS_MISMATCH (estado intacto).
  const wrongPoints: RaceCarEconomyInput = {
    carIndex: 0,
    driverId: 'driver-0',
    finishPosition: 1,
    finished: true,
    pointsEarned: 6, // 1º lugar vale 6 pontos só se fosse 2º
    consumablesUsd: 0,
    entered: true,
  };
  const mismatch = bookRaceEconomy(moved.state, raceInput(3, moved.state.weekIndex, [wrongPoints]), 902);
  const mismatchIssue = assertRejectedAtomic(moved.state, mismatch, 'economy-points-mismatch');
  assert.equal(mismatchIssue.messageParams.expectedPoints, 9);
  assert.equal(mismatchIssue.messageParams.pointsEarned, 6);

  // Dano inválido rejeita o booking INTEIRO antes de qualquer mutação.
  const badDamage = damageInput([damageLine('block', 120, 60000, 'block-na-92')]);
  const badBooking = bookRaceEconomy(moved.state, raceInput(4, moved.state.weekIndex, [carInput(0, 3)], [badDamage]), 903);
  assertRejectedAtomic(moved.state, badBooking, 'economy-invalid-amount');
  assert.equal(moved.state.damageAssessments.length, 0);
  assertLedgerIntegrity(booked);
});

test('ECO-T09/T10: booking com dano cria avaliação pending sem débito e sem lançamento repair-damage', () => {
  const state = emptyTeam(500_000);
  const input = damageInput([
    damageLine('pistons', 85, 11000, 'pistons-na-92'),
    damageLine('block', 20, 60000, 'block-na-92'),
  ]);
  const expected = convertDamageLines(input);
  assert.equal(expected.ok, true);

  const booked = bookRaceEconomy(state, raceInput(1, 0, [carInput(0, 3), carInput(1, 6)], [input]), 950);
  if (!booked.ok) assert.fail(`booking com dano rejeitado (${booked.issue.code})`);

  assert.equal(booked.damageAssessmentIds.length, 1);
  const assessment = booked.state.damageAssessments.find((a) => a.id === booked.damageAssessmentIds[0]);
  assert.ok(assessment !== undefined);
  assert.equal(assessment!.status, 'pending');
  assert.equal(assessment!.totalUsd, expected.totalUsd);
  assert.equal(assessment!.createdWeekIndex, 0);
  assert.equal(assessment!.settledLedgerSeq, null);
  assert.equal(assessment!.ruleId, 'PISTON_VALVE_CONTACT');
  assert.deepEqual(assessment!.causingReading, input.causingReading);
  assert.equal(booked.state.ledger.some((e) => e.causeCode === 'repair-damage'), false, 'booking não paga dano');
  assert.deepEqual(
    booked.state.raceBookings[0].damageAssessmentIds,
    [booked.damageAssessmentIds[0]],
    'booking grava os ids das avaliações',
  );
  assertLedgerIntegrity(booked.state);
});

// ---------------------------------------------------------------------------
// ECO-T10 / ECO-T11 — dano por banda de saúde e pagamento (uma vez, com caixa)
// ---------------------------------------------------------------------------

test('ECO-T10: banda de saúde converte custo por LINHA (arredondamento por linha) e perda total usa chassi', () => {
  const bands: Array<{ healthAfter: number; fractionBp: number; kind: 'repair' | 'replacement' }> = [
    { healthAfter: 99, fractionBp: 1500, kind: 'repair' },
    { healthAfter: 70, fractionBp: 1500, kind: 'repair' },
    { healthAfter: 69, fractionBp: 3500, kind: 'repair' },
    { healthAfter: 40, fractionBp: 3500, kind: 'repair' },
    { healthAfter: 39, fractionBp: 6000, kind: 'repair' },
    { healthAfter: 1, fractionBp: 6000, kind: 'repair' },
    { healthAfter: 0, fractionBp: 10000, kind: 'replacement' },
  ];

  for (const band of bands) {
    const converted = convertDamageLines(damageInput([damageLine('block', band.healthAfter, 10000, 'block-na-92')]));
    assert.equal(converted.ok, true);
    assert.equal(converted.lineItems.length, 1);
    assert.equal(converted.lineItems[0].fractionBp, band.fractionBp, `fração para health ${band.healthAfter}`);
    assert.equal(converted.lineItems[0].kind, band.kind, `tipo para health ${band.healthAfter}`);
    assert.equal(converted.lineItems[0].amountUsd, band.fractionBp, 'custo = reposição × fração (10%)');
    assert.equal(converted.totalUsd, band.fractionBp);
  }

  // 100% de saúde = custo zero (sem banda; não gera custo).
  const intact = convertDamageLines(damageInput([damageLine('block', 100, 10000, 'block-na-92')]));
  assert.equal(intact.ok, true);
  assert.equal(intact.lineItems[0].amountUsd, 0);
  assert.equal(intact.totalUsd, 0);

  // Arredondamento POR LINHA: 2 × round(11111×15%) = 3334 (≠ round(22222×15%) = 3333).
  const rounding = convertDamageLines(
    damageInput([
      damageLine('pistons', 85, 11111, 'pistons-na-92'),
      damageLine('crankshaft', 85, 11111, 'crankshaft-na-69'),
    ]),
  );
  assert.equal(rounding.ok, true);
  assert.deepEqual(rounding.lineItems.map((l) => l.amountUsd), [1667, 1667]);
  assert.equal(rounding.totalUsd, 3334);
  assert.notEqual(rounding.totalUsd, Math.round((11111 * 2 * 1500) / 10000));

  // Ordem canônica por slot (crankshaft antes de pistons) e repetibilidade byte a byte.
  assert.deepEqual(rounding.lineItems.map((l) => l.slot), ['crankshaft', 'pistons']);
  const again = convertDamageLines(
    damageInput([
      damageLine('pistons', 85, 11111, 'pistons-na-92'),
      damageLine('crankshaft', 85, 11111, 'crankshaft-na-69'),
    ]),
  );
  assert.equal(serialize(again), serialize(rounding));

  // Reposição desconhecida (replacementCostUsd inválido e sem oferta) = conversão inválida.
  const noCost = convertDamageLines(damageInput([damageLine('block', 50, -1, null)]));
  assert.equal(noCost.ok, false);
  const badHealth = convertDamageLines(damageInput([damageLine('block', 120, 10000, 'block-na-92')]));
  assert.equal(badHealth.ok, false);
  const badBefore = convertDamageLines(damageInput([{ ...damageLine('block', 50, 10000, 'block-na-92'), healthBeforePercent: -1 }]));
  assert.equal(badBefore.ok, false);

  // Perda total: 1 linha de reposição do conjunto pelo custo do chassi.
  const totalLoss = convertDamageLines({ ...damageInput([damageLine('block', 10, 60000, 'block-na-92')]), severity: 'total-loss' });
  assert.equal(totalLoss.ok, true);
  assert.equal(totalLoss.lineItems.length, 1);
  assert.equal(totalLoss.lineItems[0].kind, 'replacement');
  assert.equal(totalLoss.lineItems[0].replacementCostUsd, CHASSIS_REPLACEMENT_COST_USD);
  assert.equal(totalLoss.lineItems[0].fractionBp, 10000);
  assert.equal(totalLoss.lineItems[0].amountUsd, CHASSIS_REPLACEMENT_COST_USD);
  assert.equal(totalLoss.lineItems[0].partDefinitionId, 'block-na-92');
  assert.equal(totalLoss.totalUsd, CHASSIS_REPLACEMENT_COST_USD);
});

test('ECO-T11: pagamento de dano debita uma vez com causa e exige pending + caixa', () => {
  const state = emptyTeam(500_000);
  const input = damageInput([
    damageLine('pistons', 85, 11000, 'pistons-na-92'),
    damageLine('block', 20, 60000, 'block-na-92'),
  ]);
  const converted = convertDamageLines(input);

  const created = createDamageAssessment(state, input);
  if (!created.ok) assert.fail(`criação rejeitada (${created.issue.code})`);
  assert.equal(created.state.cashBalanceUsd, state.cashBalanceUsd, 'criar avaliação não debita');
  const assessment = created.state.damageAssessments[0];
  assert.equal(assessment.totalUsd, converted.totalUsd);
  assert.equal(assessment.status, 'pending');
  assert.equal(created.state.nextDamageAssessmentSeq, 2);

  const paid = payDamageAssessment(created.state, created.assessmentId, 970);
  if (!paid.ok) assert.fail(`pagamento rejeitado (${paid.issue.code})`);
  assert.equal(paid.paidUsd, assessment.totalUsd);
  assert.equal(paid.state.cashBalanceUsd, created.state.cashBalanceUsd - assessment.totalUsd);

  const settled = paid.state.damageAssessments.find((a) => a.id === created.assessmentId);
  assert.equal(settled?.status, 'settled');
  assert.equal(settled?.settledWeekIndex, 0);
  assert.ok(typeof settled?.settledLedgerSeq === 'number');

  const entry = paid.state.ledger[settled!.settledLedgerSeq! - 1];
  assert.equal(entry.causeCode, 'repair-damage');
  assert.equal(entry.refId, created.assessmentId);
  assert.equal(entry.amountUsd, -assessment.totalUsd);
  assert.equal(entry.causeParams.ruleId, input.ruleId);
  assert.equal(entry.causeParams.causingMetric, 'pistonToValveClearanceMm');
  assert.equal(entry.causeParams.causingValue, 0.6);
  assert.equal(entry.causeParams.causingThreshold, 1.0);
  assert.equal(entry.causeParams.lineCount, assessment.lineItems.length);
  assertLedgerIntegrity(paid.state);

  // 2º pagamento: já não está pending ⇒ rejeição atômica.
  const secondPay = payDamageAssessment(paid.state, created.assessmentId, 971);
  assertRejectedAtomic(paid.state, secondPay, 'economy-damage-assessment-not-pending');

  // written-off encerra sem lançamento; pagar depois é rejeitado.
  const writtenOff = markDamageWrittenOff(created.state, created.assessmentId);
  if (!writtenOff.ok) assert.fail(`written-off rejeitado (${writtenOff.issue.code})`);
  assert.equal(writtenOff.state.ledger.length, created.state.ledger.length);
  assert.equal(writtenOff.state.damageAssessments[0].status, 'written-off');
  assertRejectedAtomic(writtenOff.state, payDamageAssessment(writtenOff.state, created.assessmentId, 972), 'economy-damage-assessment-not-pending');

  // Sem caixa: segue pending e nada muda.
  const poor = emptyTeam(1000);
  const poorAssessment = createDamageAssessment(poor, input);
  if (!poorAssessment.ok) assert.fail(`criação no pobre rejeitada (${poorAssessment.issue.code})`);
  const poorPay = payDamageAssessment(poorAssessment.state, poorAssessment.assessmentId, 973);
  assertRejectedAtomic(poorAssessment.state, poorPay, 'economy-insufficient-funds');
  assert.equal(poorAssessment.state.damageAssessments[0].status, 'pending');
});

// ---------------------------------------------------------------------------
// ECO-T16 / ECO-T17 — custo de dyno (teto da divisão) e booking de campeonato
// ---------------------------------------------------------------------------

test('ECO-T16: custo de dyno com ticks conhecidos (0 / 1 / 1h / 1h+1) e débito obrigatório', () => {
  const state = emptyTeam(10000);
  const cases: Array<{ ticks: number; cost: number }> = [
    { ticks: 0, cost: 0 },
    { ticks: 1, cost: 1 },
    { ticks: 216000, cost: DYNO_COST_PER_HOUR_USD },
    { ticks: 216001, cost: DYNO_COST_PER_HOUR_USD + 1 },
  ];

  for (const testCase of cases) {
    const result = bookDynoTestCost(state, { dynoResultId: `dyno-${testCase.ticks}`, totalTicksExecuted: testCase.ticks }, 980);
    if (!result.ok) assert.fail(`custo de dyno ${testCase.ticks} rejeitado (${result.issue.code})`);
    assert.equal(result.costUsd, testCase.cost, `custo para ${testCase.ticks} ticks`);
    if (testCase.cost === 0) {
      assert.equal(result.ledgerSeq, null, '0 ticks não lança');
      assert.equal(serialize(result.state), serialize(state), '0 ticks não altera nada');
      assert.equal(result.state.nextLedgerSeq, state.nextLedgerSeq);
    } else {
      assert.ok(result.ledgerSeq !== null);
      assert.equal(result.state.cashBalanceUsd, state.cashBalanceUsd - testCase.cost);
      const entry = result.state.ledger[result.ledgerSeq! - 1];
      assert.equal(entry.causeCode, 'dyno-test');
      assert.equal(entry.refId, `dyno-${testCase.ticks}`);
      assert.equal(entry.amountUsd, -testCase.cost);
      assertLedgerIntegrity(result.state);
    }
  }

  // Entrada inválida (negativa) rejeita atômico.
  assertRejectedAtomic(state, bookDynoTestCost(state, { dynoResultId: 'bad', totalTicksExecuted: -1 }, 981), 'economy-invalid-amount');

  // Débito obrigatório pode negativar (não existe gate de caixa pré-teste).
  const broke = emptyTeam(1000);
  const forced = bookDynoTestCost(broke, { dynoResultId: 'dyno-forced', totalTicksExecuted: 216000 }, 982);
  if (!forced.ok) assert.fail(`dyno obrigatório rejeitado (${forced.issue.code})`);
  assert.equal(forced.state.cashBalanceUsd, 1000 - DYNO_COST_PER_HOUR_USD);
  assert.equal(isInsolvent(forced.state), true);
});

test('ECO-T17: booking de campeonato paga prêmio + objetivo uma vez por temporada', () => {
  const state = createEconomyState();
  const extraSponsor = signSponsorDeal(
    state,
    {
      namePtBr: 'Marca de Teste',
      weeklyBaseUsd: 0,
      perRaceUsd: 0,
      objectives: [{ kind: 'championship-position-at-or-better', targetPosition: 3, bonusUsd: 50000 }],
      durationWeeks: 10,
    },
    990,
  );
  if (!extraSponsor.ok) assert.fail(`patrocínio de campeonato rejeitado (${extraSponsor.issue.code})`);

  const booked = bookChampionshipEconomy(extraSponsor.state, { seasonYear: 1985, finalPosition: 2, totalPoints: 90 }, 991);
  if (!booked.ok) assert.fail(`booking de campeonato rejeitado (${booked.issue.code})`);

  const entries = booked.ledgerSeqs.map((seq) => booked.state.ledger[seq - 1]);
  assert.deepEqual(entries.map((e) => e.causeCode), ['championship-prize', 'sponsor-objective']);
  assert.deepEqual(entries.map((e) => e.amountUsd), [
    CHAMPIONSHIP_PRIZE_USD_BY_POSITION[1] as number,
    50000,
  ]);
  assert.equal(entries[0].refId, 'championship-1985');
  assert.equal(booked.state.championshipBookings.length, 1);
  assertLedgerIntegrity(booked.state);

  // 2º booking da temporada é rejeitado sem mudança.
  const again = bookChampionshipEconomy(booked.state, { seasonYear: 1985, finalPosition: 1, totalPoints: 120 }, 992);
  assertRejectedAtomic(booked.state, again, 'economy-championship-already-booked');

  // Posição inválida rejeita atômico.
  const invalid = bookChampionshipEconomy(booked.state, { seasonYear: 1986, finalPosition: 0, totalPoints: 0 }, 993);
  assertRejectedAtomic(booked.state, invalid, 'economy-invalid-position');
});
