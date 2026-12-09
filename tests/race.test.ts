/**
 * Racing Forge — testes determinísticos da Corrida 1985 (F4).
 * Alvo: `src/sim/race/*` (spec `docs/f4-race-spec.md`, §12 RACE-T*).
 *
 * Regra de ouro testada aqui: ZERO RNG e ZERO relógio de parede; mesmas entradas
 * (config + comandos + ticks) = mesmo `RaceResult` campo a campo / byte a byte.
 * Falha/batida só por LIMITE/CONDIÇÃO atingida, com log de causa completo
 * (o que quebrou / por quê / leitura / limiar / tick).
 *
 * Cobertura desta entrega (casos mínimos do orquestrador):
 *   1. Repetibilidade: 2 corridas idênticas produzem JSON idêntico (T01/D1).
 *   2. Sem reabastecimento: pit não adiciona combustível (T08/T09/D7).
 *   3. Batida determinística por condição: `attack` bate, `normal` não (T13/T14/D10).
 *   4. Classificação/pontos 9-6-4-3-2-1 + booking draft consistente (T20/T25 parcial).
 *   5. Abandono por combustível com causa completa (T10/D9).
 *
 * Asserções por CÓDIGO de regra e por VALORES (nunca por texto PT-BR).
 * `TODO_BALANCEAMENTO`: a fixture usa pista comprimento/velocidades de teste e
 * limiares vêm das constantes `RACE_*` do contrato; recalibrar constantes exige
 * atualizar os goldens no mesmo PR (spec §12/§13).
 *
 * COMO RODAR (Node v24 + tsx p/ imports extensionless):
 *   npx -y tsx --test tests/race.test.ts
 *   npx -y tsx --test tests/engine.test.ts tests/dyno.test.ts tests/race.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildEngineAssembly, createDefaultEngineSpec } from '../src/sim/engine/index';
import { POINTS_TOP6 } from '../src/core/state';
import {
  RACE_DRY_WEATHER,
  RACE_FUEL_COST_USD_PER_L,
  RACE_GRID_SIZE,
  RACE_POINTS_TOP6,
  RACE_STEP_SECONDS,
  RACE_THRESHOLDS,
  RACE_TYRE_COMPOUNDS,
  aiEngineSnapshot,
  aiProfileForIndex,
  runRaceSession,
  type RaceCarEntryInput,
  type RaceCauseEvent,
  type RaceCommandInput,
  type RaceConfig,
  type RaceEngineMode,
  type RaceEngineSnapshot,
  type RacePaceMode,
  type RaceResult,
  type RaceResultEntry,
  type RaceSectorDefinition,
  type RaceTrackDefinition,
  type RaceTyreCompoundId,
} from '../src/sim/race/index';

// ---------------------------------------------------------------------------
// Fixture determinística: pista de teste curta + 2 jogadores + 18 AI de catálogo
// ---------------------------------------------------------------------------

const COMPARATORS = ['>', '>=', '<', '<=', '==', 'range-exit'] as const;
type DriverAttributes = RaceCarEntryInput['driverAttributes'];

/** Setor com defaults seguros (baixo desgaste/estresse); overrides por cenário. */
function sector(index: number, lengthM: number, over: Partial<RaceSectorDefinition> = {}): RaceSectorDefinition {
  return {
    index,
    namePtBr: `Setor ${index}`,
    lengthM,
    referenceSpeedMps: 60,
    engineLoad01: 0.6,
    gripDemand01: 0.3,
    brakeStress01: 0.25,
    tyreWearFactor01: 0.8,
    bumpFactor01: 0.2,
    ...over,
  };
}

/** Pista de teste: Σ lengthM == lapLengthM (gate G4). */
function trackOf(laps: number, sectors: readonly RaceSectorDefinition[]): RaceTrackDefinition {
  const cloned = sectors.map((s) => ({ ...s }));
  const lapLengthM = cloned.reduce((acc, s) => acc + s.lengthM, 0);
  return {
    id: `test-track-${laps}`,
    namePtBr: 'Circuito de Teste',
    lapLengthM,
    laps,
    surfaceFactor01: 1,
    sectors: cloned,
    weather: RACE_DRY_WEATHER,
  };
}

/** 3 setores iguais de 500 m = 1500 m por volta. */
function safeSectors(): RaceSectorDefinition[] {
  return [sector(0, 500), sector(1, 500), sector(2, 500)];
}

/**
 * Setor 0 com `gripDemand01` calibrado para que `attack` cruze o limiar crítico
 * de demanda (estado crítico) e `normal` fique abaixo dele, mas com margem
 * negativa nos dois (risco sobe sem estado crítico => sem batida — T14).
 */
function highGripSectors(): RaceSectorDefinition[] {
  return [sector(0, 500, { gripDemand01: 1.05 }), sector(1, 500), sector(2, 500)];
}

function attrsWith(over: Partial<DriverAttributes> = {}): DriverAttributes {
  return { pace: 80, consistency: 80, tyreManagement: 80, aggression: 50, technicalFeedback: 70, ...over };
}

/** Motor do jogador: montagem default F1 (válida) + snapshot NA coerente. */
function playerAssembly(id: string): NonNullable<RaceCarEntryInput['engineAssembly']> {
  const built = buildEngineAssembly(createDefaultEngineSpec('na-3.0', id));
  assert.equal(built.state.lastValidation?.valid, true, `${id}: montagem default deveria ser válida`);
  return built.state;
}

function playerEngineSnapshot(): RaceEngineSnapshot {
  return aiEngineSnapshot('na-3.0', 0);
}

interface CarOptions {
  carIndex: number;
  gridPosition: number;
  controller: 'player' | 'ai';
  teamCarIndex: 0 | 1 | null;
  driverName: string;
  driverId: string | null;
  attributes: DriverAttributes;
  profile: RaceCarEntryInput['aiProfile'];
  engine: RaceEngineSnapshot;
  assembly: RaceCarEntryInput['engineAssembly'];
  startFuelL: number;
  compound: RaceTyreCompoundId;
  pace: RacePaceMode;
  engineMode: RaceEngineMode;
  gripFactor01?: number;
}

function entryOf(o: CarOptions): RaceCarEntryInput {
  return {
    carIndex: o.carIndex,
    gridPosition: o.gridPosition,
    controller: o.controller,
    teamCarIndex: o.teamCarIndex,
    teamNamePtBr: o.controller === 'player' ? 'Equipe do Jogador' : `Equipe ${o.carIndex}`,
    driverNamePtBr: o.driverName,
    driverId: o.driverId,
    driverAttributes: o.attributes,
    aiProfile: o.profile,
    setup: {
      massKg: 750,
      paceFactor01: 1,
      gripFactor01: o.gripFactor01 ?? 1,
      coolingFactor01: 1,
      brakeCoolingFactor01: 1,
      pitCrewSkill01: 0.5,
    },
    engine: o.engine,
    engineAssembly: o.assembly,
    initialTyreCompound: o.compound,
    startFuelL: o.startFuelL,
    tankCapacityL: 60,
    initialComponentHealthPercent: {},
    initialPaceMode: o.pace,
    initialEngineMode: o.engineMode,
  };
}

interface PlayerOptions {
  pace?: RacePaceMode;
  engineMode?: RaceEngineMode;
  attributes?: Partial<DriverAttributes>;
  gripFactor01?: number;
  startFuelL?: number;
  compound?: RaceTyreCompoundId;
}

interface FixtureOptions {
  id: string;
  laps: number;
  sectors: readonly RaceSectorDefinition[];
  player0?: PlayerOptions;
  player1?: PlayerOptions;
  sampleStrideTicks?: number;
  startTickGlobal?: number;
}

function raceConfig(o: FixtureOptions): RaceConfig {
  const p0: Required<PlayerOptions> = {
    pace: o.player0?.pace ?? 'normal',
    engineMode: o.player0?.engineMode ?? 'standard',
    attributes: o.player0?.attributes ?? {},
    gripFactor01: o.player0?.gripFactor01 ?? 1,
    startFuelL: o.player0?.startFuelL ?? 20,
    compound: o.player0?.compound ?? 'medium',
  };
  const p1: Required<PlayerOptions> = {
    pace: o.player1?.pace ?? 'normal',
    engineMode: o.player1?.engineMode ?? 'standard',
    attributes: o.player1?.attributes ?? {},
    gripFactor01: o.player1?.gripFactor01 ?? 1,
    startFuelL: o.player1?.startFuelL ?? 20,
    compound: o.player1?.compound ?? 'medium',
  };

  const entries: RaceCarEntryInput[] = [
    entryOf({
      carIndex: 0, gridPosition: 1, controller: 'player', teamCarIndex: 0,
      driverName: 'Piloto A', driverId: 'drv-a', attributes: attrsWith(p0.attributes), profile: null,
      engine: playerEngineSnapshot(), assembly: playerAssembly('spec-p0'),
      startFuelL: p0.startFuelL, compound: p0.compound, pace: p0.pace, engineMode: p0.engineMode,
      gripFactor01: p0.gripFactor01,
    }),
    entryOf({
      carIndex: 1, gridPosition: 2, controller: 'player', teamCarIndex: 1,
      driverName: 'Piloto B', driverId: 'drv-b', attributes: attrsWith(p1.attributes), profile: null,
      engine: playerEngineSnapshot(), assembly: playerAssembly('spec-p1'),
      startFuelL: p1.startFuelL, compound: p1.compound, pace: p1.pace, engineMode: p1.engineMode,
      gripFactor01: p1.gripFactor01,
    }),
  ];
  for (let i = 0; i < RACE_GRID_SIZE - 2; i++) {
    entries.push(entryOf({
      carIndex: 2 + i, gridPosition: 3 + i, controller: 'ai', teamCarIndex: null,
      driverName: `Piloto AI ${i}`, driverId: `ai-${i}`, attributes: attrsWith(),
      profile: aiProfileForIndex(i), engine: aiEngineSnapshot('na-3.0', i), assembly: null,
      startFuelL: 20, compound: 'medium', pace: 'normal', engineMode: 'standard',
    }));
  }

  return {
    schemaVersion: 1,
    id: o.id,
    round: 1,
    seasonYear: 1985,
    weekIndex: 3,
    track: trackOf(o.laps, o.sectors),
    entries,
    sampleStrideTicks: o.sampleStrideTicks ?? 60,
    startTickGlobal: o.startTickGlobal ?? 5000,
  };
}

// ---------------------------------------------------------------------------
// Helpers de execução/asserção
// ---------------------------------------------------------------------------

/** Executa exigindo que a config passe nos gates (rejeição ≠ falha de runtime). */
function runToResult(config: RaceConfig, commands: Record<number, readonly RaceCommandInput[]> = {}): RaceResult {
  const out = runRaceSession(config, commands);
  if ('validation' in out) {
    assert.fail(`corrida rejeitada nos gates: ${JSON.stringify(out.validation.issues)}`);
  }
  return out.result;
}

/** Executa com Math.random/Date.now "envenenados": a corrida não pode usar RNG/relógio (RACE-D1). */
function runWithPoisonedGlobals<T>(fn: () => T): T {
  const originalRandom = Math.random;
  const originalNow = Date.now;
  const poison = (): never => {
    throw new Error('RNG/relógio de parede proibido na corrida (spec F4 §11 RACE-D1)');
  };
  try {
    Math.random = poison as unknown as typeof Math.random;
    Date.now = poison as unknown as typeof Date.now;
    return fn();
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }
}

function entryOfResult(result: RaceResult, carIndex: number): RaceResultEntry {
  const entry = result.classification.find((c) => c.carIndex === carIndex);
  assert.ok(entry, `classificação sem carIndex ${carIndex}`);
  return entry!;
}

function readingOf(event: RaceCauseEvent, metric: string): RaceCauseEvent['causingReading'] | undefined {
  return event.secondaryReadings.find((r) => r.metric === metric);
}

/** Log de causa completo (spec §6.0/§9.3 / RACE-D9). */
function assertCauseLogComplete(event: RaceCauseEvent, totalTicksExecuted: number): void {
  assert.ok(event.id.length > 0, 'evento sem id');
  assert.ok(Number.isInteger(event.seq) && event.seq >= 0, 'evento sem seq inteiro');
  assert.equal(event.why, event.ruleId, 'why deve espelhar ruleId');
  assert.equal(event.context, 'corrida');
  assert.equal(event.stepId, null);
  assert.ok(Number.isInteger(event.tick) && event.tick >= 0, 'evento sem tick global inteiro');
  assert.ok(
    Number.isInteger(event.raceElapsedTicks) && event.raceElapsedTicks >= 0 &&
    event.raceElapsedTicks < totalTicksExecuted,
    'evento sem raceElapsedTicks válido',
  );
  assert.ok(Number.isInteger(event.lapNumber) && event.lapNumber >= 1, 'evento sem volta');
  assert.ok(Number.isInteger(event.sectorIndex) && event.sectorIndex >= 0, 'evento sem setor');
  assert.ok(event.whatBroke.length > 0, 'evento sem whatBroke');

  const cr = event.causingReading;
  assert.ok(cr.metric.length > 0, 'leitura causadora sem métrica');
  assert.ok(Number.isFinite(cr.value), 'leitura causadora sem valor finito');
  assert.ok(Number.isFinite(cr.threshold), 'leitura causadora sem limiar finito');
  assert.ok(cr.unit.length > 0, 'leitura causadora sem unidade');
  assert.ok(
    (COMPARATORS as readonly string[]).includes(cr.comparator),
    `comparador inválido: ${cr.comparator}`,
  );

  assert.ok(Array.isArray(event.secondaryReadings), 'secondaryReadings deve ser array');
  for (const r of event.secondaryReadings) {
    assert.ok(r.metric.length > 0 && r.unit.length > 0);
    assert.ok(Number.isFinite(r.value) && Number.isFinite(r.threshold));
  }
  assert.ok(Number.isInteger(event.conditionActiveTicks) && event.conditionActiveTicks >= 0);
  assert.equal(
    event.conditionDurationSec,
    event.conditionActiveTicks * RACE_STEP_SECONDS,
    'conditionDurationSec deve ser ticks * RACE_STEP_SECONDS (derivação única)',
  );
  assert.ok(event.effects.length > 0, 'evento sem efeitos');
  assert.ok(event.healthAfterPercent == null || Number.isFinite(event.healthAfterPercent));
  assert.ok(event.crashSeverity == null || ['light', 'medium', 'heavy'].includes(event.crashSeverity));
}

/** Carro terminal (retired/crashed) tem causa primária ligada a um evento real. */
function assertTerminalCauseLinked(result: RaceResult, car: RaceResultEntry): void {
  if (car.status === 'retired' || car.status === 'crashed') {
    assert.ok(car.primaryCauseEventId, `carro ${car.carIndex} terminal sem primaryCauseEventId`);
    const ev = result.events.find((e) => e.id === car.primaryCauseEventId);
    assert.ok(ev, `carro ${car.carIndex}: primaryCauseEventId não existe em events`);
    assert.equal(ev!.carIndex, car.carIndex);
    assert.equal(car.retirementRuleId, ev!.ruleId, 'retirementRuleId deve ser a regra do evento primário');
    assert.equal(car.finishPosition, null, 'abandono não tem finishPosition');
    assert.equal(car.pointsEarned, 0, 'abandono não pontua');
    assertCauseLogComplete(ev!, result.totalTicksExecuted);
  }
}

/** Nenhum campo de reabastecimento pode existir em comandos/resultado (RACE-D7). */
function assertNoRefuelFields(obj: object, label: string): void {
  const forbidden = Object.keys(obj).filter((k) => /refuel|fueladded|addfuel|reabastec/i.test(k));
  assert.deepEqual(forbidden, [], `${label}: campo de reabastecimento proibido`);
}

// ---------------------------------------------------------------------------
// RACE-T01/D1 — repetibilidade: mesma config + mesmos comandos => mesmo JSON
// ---------------------------------------------------------------------------

test('RACE-T01/D1: corrida repetida (config + comandos) produz RaceResult idêntico byte a byte', () => {
  const config = raceConfig({
    id: 't01-repeat',
    laps: 2,
    sectors: safeSectors(),
    sampleStrideTicks: 1,
    player0: { pace: 'attack' },
    player1: { pace: 'attack' },
  });

  // Exercita comando aceito (pit), ritmo, modo de motor e rejeições determinísticas.
  const commands: Record<number, readonly RaceCommandInput[]> = {
    0: [{ carIndex: 0, type: 'request-pit', tyreCompound: 'hard', lightRepair: false }],
    5: [{ carIndex: 0, type: 'set-pace', paceMode: 'save' }],
    6: [{ carIndex: 1, type: 'set-engine-mode', engineMode: 'conservative' }],
    7: [{ carIndex: 2, type: 'request-pit', tyreCompound: 'soft', lightRepair: false }], // AI: rejeitado
    8: [{ carIndex: 0, type: 'request-pit', tyreCompound: 'medium', lightRepair: true }], // já pendente
  };

  const first = runWithPoisonedGlobals(() => runToResult(config, commands));
  const second = runToResult(config, commands);

  // Resultado inteiro: classificação, eventos, samples, warnings, drafts e configSnapshot.
  assert.equal(JSON.stringify(second), JSON.stringify(first), 'duas corridas idênticas divergiram');

  assert.equal(first.outcome, 'completed');
  assert.ok(first.totalTicksExecuted > 0);
  assert.equal(first.startTickGlobal, config.startTickGlobal);
  assert.equal(first.endTickExclusive, first.startTickGlobal + first.totalTicksExecuted);
  assert.ok(first.samples.length > 0);

  // Log de comandos aceitos e rejeitados é determinístico e na ordem de aplicação.
  assert.deepEqual(first.commandLog.map((c) => c.type), ['request-pit', 'set-pace', 'set-engine-mode']);
  assert.deepEqual(
    first.rejectedCommands.map((r) => r.code),
    ['RACE_CMD_NOT_PLAYER_CAR', 'RACE_CMD_PIT_ALREADY_PENDING'],
  );
  assert.equal(first.rejectedCommands[0].tick, config.startTickGlobal + 7);
  assert.equal(first.rejectedCommands[1].tick, config.startTickGlobal + 8);

  // Regra de amostragem: stride 1 amostra todo tick, mais o último tick executado.
  assert.ok(first.samples.every((s) => Number.isInteger(s.elapsedTicks)));
  assert.ok(first.samples.some((s) => s.elapsedTicks === first.totalTicksExecuted - 1), 'falta sample do último tick');
});

// ---------------------------------------------------------------------------
// RACE-T08/T09/D7 — pit não reabastece (estrutural + comportamental)
// ---------------------------------------------------------------------------

test('RACE-T08/T09/D7: pit troca pneu mas não adiciona 1 ml de combustível (sem campo de refuel)', () => {
  const config = raceConfig({
    id: 't08-no-refuel',
    laps: 2,
    sectors: safeSectors(),
    sampleStrideTicks: 1,
    player0: { pace: 'attack', compound: 'medium' },
    player1: { pace: 'attack' },
  });

  const result = runToResult(config, {
    0: [{ carIndex: 0, type: 'request-pit', tyreCompound: 'hard', lightRepair: false }],
  });

  // Estrutural: o único comando de pit aceito não tem campo de combustível.
  assert.equal(result.commandLog.length, 1);
  const pitCmd = result.commandLog[0];
  assert.equal(pitCmd.type, 'request-pit');
  assertNoRefuelFields(pitCmd, 'comando request-pit');
  assert.deepEqual(
    Object.keys(pitCmd).sort(),
    ['carIndex', 'lightRepair', 'seq', 'type', 'tyreCompound'],
    'request-pit não pode carregar combustível (impossível por construção)',
  );

  const car0 = entryOfResult(result, 0);
  assertNoRefuelFields(car0, 'resultado do carro 0');
  assert.equal(car0.pitStops, 1, 'o pit deveria ter acontecido');
  assert.equal(car0.tyreSetsUsed, 2, 'conjunto inicial + 1 troca');
  assert.equal(car0.status, 'finished');

  // Comportamental: durante todo o pit o combustível fica congelado.
  const inPit = result.samples.filter((s) => s.carIndex === 0 && s.inPit);
  assert.ok(inPit.length > 0, 'sem samples in-pit para o carro do pit');
  const fuelAtEntry = inPit[0].fuelRemainingL;
  const fuelAtExit = inPit[inPit.length - 1].fuelRemainingL;
  assert.equal(fuelAtExit, fuelAtEntry, 'pit alterou fuelRemainingL (reabastecimento proibido)');
  for (const s of inPit) {
    assert.equal(s.fuelRemainingL, fuelAtEntry, `tick ${s.elapsedTicks}: combustível mudou parado no pit`);
  }

  // Saída do pit: composto pedido, pneus 100% e sem combustível novo.
  const lastPit = inPit[inPit.length - 1];
  assert.equal(lastPit.tyreCompound, 'hard');
  assert.equal(lastPit.tyreHealthPercent, 100);
  assert.equal(lastPit.pitTicksRemaining, 0);

  // Após sair a corrida segue e o tanque continua só caindo.
  const afterPit = result.samples.find((s) => s.carIndex === 0 && !s.inPit && s.elapsedTicks > lastPit.elapsedTicks);
  assert.ok(afterPit, 'carro não voltou a correr após o pit');
  assert.ok(afterPit!.fuelRemainingL <= fuelAtExit);

  // Varredura longa: fuelRemainingL monotônico não-crescente por carro (P4 é o único consumidor).
  const byCar = new Map<number, typeof result.samples>();
  for (const s of result.samples) {
    const list = byCar.get(s.carIndex) ?? [];
    list.push(s);
    byCar.set(s.carIndex, list);
  }
  for (const [carIndex, list] of byCar) {
    const ordered = [...list].sort((a, b) => a.elapsedTicks - b.elapsedTicks);
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(
        ordered[i].fuelRemainingL <= ordered[i - 1].fuelRemainingL,
        `carro ${carIndex}: combustível subiu entre ticks ${ordered[i - 1].elapsedTicks}->${ordered[i].elapsedTicks}`,
      );
    }
  }

  // Consumíveis do booking: 2 conjuntos (medium inicial + hard) + combustível usado.
  const initialFuel = config.entries.find((e) => e.carIndex === 0)!.startFuelL;
  assert.ok(Math.abs(car0.fuelRemainingL - Math.max(0, initialFuel - car0.fuelUsedL)) < 1e-9);
  const draft0 = result.economyBookingDraft.cars.find((c) => c.carIndex === 0)!;
  const tyreCost = RACE_TYRE_COMPOUNDS.medium.setCostUsd + RACE_TYRE_COMPOUNDS.hard.setCostUsd;
  assert.equal(draft0.consumablesUsd, tyreCost + Math.round(car0.fuelUsedL * RACE_FUEL_COST_USD_PER_L));
});

// ---------------------------------------------------------------------------
// RACE-T13/T14/D10 — batida só por condição: attack bate, normal não
// ---------------------------------------------------------------------------

test('RACE-T13/T14/D10: batida determinística por perda de controle (attack) e ausência com ritmo normal', () => {
  const attackConfig = raceConfig({
    id: 't13-crash-attack',
    laps: 1,
    sectors: highGripSectors(),
    player0: { pace: 'attack', gripFactor01: 0.8, attributes: { aggression: 100, consistency: 0 } },
    player1: { pace: 'normal', gripFactor01: 0.8 },
  });
  const attackA = runWithPoisonedGlobals(() => runToResult(attackConfig));
  const attackB = runToResult(attackConfig);
  assert.equal(JSON.stringify(attackB), JSON.stringify(attackA), 'batida não é reproduzível 2×');

  const crashes = attackA.events.filter((e) => e.ruleId.startsWith('CRASH_'));
  assert.equal(crashes.length, 1, 'deveria haver exatamente uma batida no cenário de ataque');
  const ev = crashes[0];
  assert.equal(ev.ruleId, 'CRASH_LOSS_OF_CONTROL');
  assert.equal(ev.carIndex, 0);
  assert.equal(ev.context, 'corrida');
  assert.ok(ev.tick > attackConfig.startTickGlobal);
  assert.equal(ev.raceElapsedTicks, ev.tick - attackConfig.startTickGlobal);
  assertCauseLogComplete(ev, attackA.totalTicksExecuted);

  // Leitura causadora: controlMargin01 < 0 (limiar 0 por construção).
  assert.equal(ev.causingReading.metric, 'controlMargin01');
  assert.equal(ev.causingReading.comparator, '<');
  assert.equal(ev.causingReading.threshold, 0);
  assert.ok(ev.causingReading.value < 0);
  assert.ok(ev.conditionActiveTicks >= 1, 'streak de perda de controle deveria ser >= 1');

  // Leitura secundária do acúmulo de risco no limiar contratual.
  const risk = readingOf(ev, 'riskIntegral01');
  assert.ok(risk, 'batida sem leitura secundária de riskIntegral01');
  assert.equal(risk!.threshold, RACE_THRESHOLDS.riskThreshold01);
  assert.equal(risk!.comparator, '>=');
  assert.ok(risk!.value >= RACE_THRESHOLDS.riskThreshold01);
  assert.ok(readingOf(ev, 'demandedGrip01'));
  assert.ok(readingOf(ev, 'availableGrip01'));
  assert.ok(readingOf(ev, 'tyreHealthPercent'));

  // Efeitos e severidade da batida.
  for (const fx of ['loss-of-control', 'crash', 'chassis-damage', 'race-retirement']) {
    assert.ok(ev.effects.includes(fx as (typeof ev.effects)[number]), `batida sem efeito ${fx}`);
  }
  assert.ok(ev.crashSeverity === 'light' || ev.crashSeverity === 'medium' || ev.crashSeverity === 'heavy');

  // Carro batido: terminal, causa primária ligada ao evento, draft de dano do jogador.
  const car0 = entryOfResult(attackA, 0);
  assert.equal(car0.status, 'crashed');
  assert.equal(car0.finished, false);
  assert.equal(car0.primaryCauseEventId, ev.id);
  assert.equal(car0.retirementRuleId, ev.ruleId);
  assertTerminalCauseLinked(attackA, car0);

  const draft = car0.damageDraft;
  assert.ok(draft, 'batida do jogador deveria gerar RaceDamageDraft');
  assert.equal(draft!.carIndex, 0);
  assert.equal(draft!.sourceEventId, ev.id);
  assert.equal(draft!.ruleId, ev.ruleId);
  assert.equal(draft!.causingReading.metric, ev.causingReading.metric);
  assert.ok(['repairable', 'replacement-required', 'total-loss'].includes(draft!.severity));
  assert.ok(draft!.lines.some((l) => l.componentId === 'chassis'), 'draft de batida sem linha de chassi');
  for (const line of draft!.lines) {
    assert.ok(line.healthAfterPercent >= 0 && line.healthAfterPercent <= 100);
    assert.ok(line.healthBeforePercent >= 0 && line.healthBeforePercent <= 100);
    assert.ok(line.healthAfterPercent <= line.healthBeforePercent);
  }

  // Contraste (T14): mesmo setup com ritmo normal NÃO bate, apesar do risco subir.
  const normalConfig = raceConfig({
    id: 't14-crash-normal',
    laps: 1,
    sectors: highGripSectors(),
    player0: { pace: 'normal', gripFactor01: 0.8, attributes: { aggression: 100, consistency: 0 } },
    player1: { pace: 'normal', gripFactor01: 0.8 },
  });
  const normal = runToResult(normalConfig);
  assert.equal(normal.events.filter((e) => e.ruleId.startsWith('CRASH_')).length, 0, 'ritmo normal não pode bater');
  const normal0 = entryOfResult(normal, 0);
  assert.equal(normal0.status, 'finished');
  assert.ok(normal0.finishPosition != null);
  assert.ok(
    normal0.peaks.maxRiskIntegral01 >= RACE_THRESHOLDS.riskThreshold01,
    'risco deveria acumular acima do limiar mesmo sem batida (sem estado crítico)',
  );
  assert.ok(normal0.peaks.maxRiskIntegral01 <= 2 * RACE_THRESHOLDS.riskThreshold01, 'riskIntegral acima do teto');
});

// ---------------------------------------------------------------------------
// RACE-T20/T25 (parcial) — classificação, pontos 9-6-4-3-2-1 e booking draft
// ---------------------------------------------------------------------------

test('RACE-T20: classificação coerente, pontos 9-6-4-3-2-1 só p/ terminados e booking draft consistente', () => {
  const config = raceConfig({
    id: 't20-points',
    laps: 2,
    sectors: safeSectors(),
    sampleStrideTicks: 60,
    player0: { pace: 'attack' },
    player1: { pace: 'attack' },
  });
  const result = runToResult(config);

  // Tabela da era idêntica ao core (fonte única de pontuação).
  assert.deepEqual([...RACE_POINTS_TOP6], [9, 6, 4, 3, 2, 1]);
  assert.deepEqual([...RACE_POINTS_TOP6], [...POINTS_TOP6]);

  assert.equal(result.outcome, 'completed');
  assert.equal(result.classification.length, RACE_GRID_SIZE);
  assert.deepEqual(
    result.classification.map((c) => c.classificationPosition),
    Array.from({ length: RACE_GRID_SIZE }, (_, i) => i + 1),
    'classificationPosition deve ser 1..20 na ordem do array',
  );

  const finishers = result.classification.filter((c) => c.finished);
  assert.equal(finishers.length, RACE_GRID_SIZE, 'corrida segura deveria classificar todos');
  assert.deepEqual(finishers.map((c) => c.finishPosition), Array.from({ length: RACE_GRID_SIZE }, (_, i) => i + 1));

  // Quem terminou: ordem por finishElapsedTicks asc (desempate carIndex) e pontos pela posição.
  let totalPoints = 0;
  for (let i = 0; i < finishers.length; i++) {
    const cur = finishers[i];
    assert.notEqual(cur.finishElapsedTicks, null);
    assert.equal(cur.raceTimeSec, cur.finishElapsedTicks! * RACE_STEP_SECONDS);
    if (i > 0) {
      const prev = finishers[i - 1];
      assert.ok(
        prev.finishElapsedTicks! <= cur.finishElapsedTicks!,
        'finishers fora de ordem por finishElapsedTicks',
      );
    }
    const pos = cur.finishPosition!;
    const expected = pos >= 1 && pos <= 6 ? RACE_POINTS_TOP6[pos - 1] : 0;
    assert.equal(cur.pointsEarned, expected, `pontos errados para finishPosition ${pos}`);
    totalPoints += cur.pointsEarned;
    assert.equal(cur.finished, cur.finishPosition !== null);
    assert.equal(cur.status, 'finished');
    assert.equal(cur.damageDraft, null, 'corrida sem dano não gera draft');
  }
  assert.equal(totalPoints, 9 + 6 + 4 + 3 + 2 + 1, 'soma dos pontos do top 6 deveria ser 25');

  assert.equal(result.winnerCarIndex, result.classification[0].carIndex);
  assert.equal(entryOfResult(result, result.winnerCarIndex!).finished, true);

  // Booking F3: 2 carros do jogador por teamCarIndex, coerentes com o resultado.
  assert.equal(result.economyBookingDraft.round, config.round);
  assert.equal(result.economyBookingDraft.seasonYear, config.seasonYear);
  assert.equal(result.economyBookingDraft.weekIndex, config.weekIndex);
  const draftCars = result.economyBookingDraft.cars;
  assert.deepEqual(draftCars.map((c) => c.carIndex), [0, 1]);
  assert.deepEqual(result.economyBookingDraft.damageAssessmentInputs, []);

  for (const draft of draftCars) {
    const entry = result.classification.find((c) => c.controller === 'player' && c.teamCarIndex === draft.carIndex)!;
    assert.ok(entry, `sem entrada de resultado p/ teamCarIndex ${draft.carIndex}`);
    assert.equal(draft.entered, true);
    assert.equal(draft.finished, entry.finished);
    assert.equal(draft.finishPosition, entry.finishPosition);
    assert.equal(draft.pointsEarned, entry.pointsEarned);
    assert.equal(draft.driverId, config.entries.find((e) => e.carIndex === entry.carIndex)!.driverId);

    // consumíveis = conjuntos usados (só o inicial aqui) + round(L usados * USD/L).
    const initialCompound = config.entries.find((e) => e.carIndex === entry.carIndex)!.initialTyreCompound;
    assert.equal(entry.tyreSetsUsed, 1);
    const expectedUsd = RACE_TYRE_COMPOUNDS[initialCompound].setCostUsd +
      Math.round(entry.fuelUsedL * RACE_FUEL_COST_USD_PER_L);
    assert.equal(draft.consumablesUsd, expectedUsd, `consumíveis incorretos p/ teamCarIndex ${draft.carIndex}`);
  }
});

// ---------------------------------------------------------------------------
// RACE-T10/D9 — combustível acaba: abandono com causa completa, sem draft de dano
// ---------------------------------------------------------------------------

test('RACE-T10/D9: tanque zerado gera RACE_FUEL_DEPLETED determinístico, DNF sem pontos e sem damageDraft', () => {
  const initialFuel = 0.05; // suficiente p/ poucos ticks apenas (> 0 pelo gate G7)
  const config = raceConfig({
    id: 't10-fuel-depleted',
    laps: 1,
    sectors: safeSectors(),
    sampleStrideTicks: 60,
    player0: { pace: 'normal', startFuelL: initialFuel },
    player1: { pace: 'attack' },
  });

  const first = runWithPoisonedGlobals(() => runToResult(config));
  const second = runToResult(config);
  assert.equal(JSON.stringify(second), JSON.stringify(first), 'abandono por combustível não é reproduzível 2×');

  const car0 = entryOfResult(first, 0);
  assert.equal(car0.status, 'retired');
  assert.equal(car0.finished, false);
  assert.equal(car0.finishPosition, null);
  assert.equal(car0.pointsEarned, 0);
  assert.equal(car0.retirementRuleId, 'RACE_FUEL_DEPLETED');
  assert.equal(car0.damageDraft, null, 'tanque vazio não é dano (sem draft F3)');
  assertTerminalCauseLinked(first, car0);

  // Display clampado a 0; o acumulado `fuelUsedL` permanece íntegro (pode exceder o tanque).
  assert.equal(car0.fuelRemainingL, 0);
  assert.ok(car0.fuelUsedL >= initialFuel, 'fuelUsedL deveria ter consumido ao menos o tanque inicial');

  const ev = first.events.find((e) => e.id === car0.primaryCauseEventId);
  assert.ok(ev, 'evento primário de combustível ausente');
  assert.equal(ev!.ruleId, 'RACE_FUEL_DEPLETED');
  assert.equal(ev!.carIndex, 0);
  assert.equal(ev!.causingReading.metric, 'fuelRemainingL');
  assert.equal(ev!.causingReading.comparator, '<=');
  assert.equal(ev!.causingReading.threshold, 0);
  assert.ok(ev!.causingReading.value <= 0, 'leitura causadora deveria ser <= 0 L');
  for (const fx of ['fuel-starvation', 'engine-stopped', 'race-retirement']) {
    assert.ok(ev!.effects.includes(fx as (typeof ev!.effects)[number]), `evento de combustível sem efeito ${fx}`);
  }
  assertCauseLogComplete(ev!, first.totalTicksExecuted);

  // Um único evento de tanque vazio e o resto do grid termina normalmente.
  assert.equal(first.events.filter((e) => e.ruleId === 'RACE_FUEL_DEPLETED').length, 1);
  assert.equal(first.outcome, 'completed');
  assert.ok(first.winnerCarIndex != null);
  assert.equal(first.classification.filter((c) => c.finished).length, RACE_GRID_SIZE - 1);
  for (const finisher of first.classification.filter((c) => c.finished)) {
    const pos = finisher.finishPosition!;
    assert.equal(finisher.pointsEarned, pos <= 6 ? RACE_POINTS_TOP6[pos - 1] : 0);
  }
});
