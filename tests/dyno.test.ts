/**
 * Racing Forge — testes determinísticos do Dinamômetro 1985 (F2).
 * Alvo: `src/sim/dyno/*` (spec `docs/f2-dyno-spec.md`, §13).
 *
 * Regra de ouro testada aqui: ZERO RNG e ZERO relógio de parede; mesmas entradas
 * (assembly + DynoTestConfig + startTick) = mesmo `DynoResult` campo a campo /
 * byte a byte, incluindo samples, peaks, eventos e status final.
 * Falha só por LIMITE/CONDIÇÃO atingida, com log de causa completo
 * ("o que quebrou / por quê / leitura / limiar / tick").
 *
 * Asserções por CÓDIGO de regra e por VALORES (nunca por texto PT-BR). Valores
 * absolutos de calibração (`TODO_BALANCEAMENTO`) NÃO são travados aqui: o teste
 * exige repetibilidade, coerência de limiar e causa — recalibrar constantes exige
 * atualizar os goldens no mesmo PR (spec §13), mas não este arquivo, exceto os
 * limiares herdados do contrato (`DYNO_FAILURE_DURATIONS_TICKS` etc.).
 *
 * COMO RODAR (Node v24 + tsx para imports extensionless):
 *   npx -y tsx --test tests/dyno.test.ts
 *   npx -y tsx --test tests/engine.test.ts tests/dyno.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEngineAssembly,
  createDefaultEngineSpec,
  type EngineAssemblyState,
  type EngineLayout,
} from '../src/sim/engine/index';
import {
  DYNO_CRITICAL_SLOTS,
  DYNO_FAILURE_DURATIONS_TICKS,
  DYNO_STEP_SECONDS,
  runDynoTest,
  validateDynoConfig,
  type DynoCommonConfig,
  type DynoFailureEvent,
  type DynoPullConfig,
  type DynoReliabilityConfig,
  type DynoResult,
  type DynoSustainedConfig,
  type DynoTestConfig,
} from '../src/sim/dyno/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** startTick fixo e "interessante" (≠ 0) p/ conferir globalTick = start + elapsed. */
const START_TICK = 1000;

/** Monta o assembly default do layout pelo builder F1 e garante os gates de início. */
function assemblyOf(layout: EngineLayout, id: string): EngineAssemblyState {
  const spec = createDefaultEngineSpec(layout, id);
  const built = buildEngineAssembly(spec, { startTick: START_TICK });
  const state = built.state;
  assert.equal(state.lastValidation?.valid, true, `${layout}: montagem default deveria ser válida`);
  assert.equal(state.lastValidation?.canStartDyno, true, `${layout}: montagem default deveria liberar o dyno`);
  return state;
}

/** Campos comuns explícitos (não dependem de DYNO_DEFAULT_COMMON p/ não virar golden frágil). */
function commonConfig(overrides: Partial<DynoCommonConfig> & { id: string }): DynoCommonConfig {
  return {
    schemaVersion: 1,
    startCondition: 'cold',
    warmupTicks: 1800,
    warmupRpm: 3000,
    cooldownTicks: 900,
    idleRpm: 2000,
    engineLoad01: 1,
    dynoFan01: 1,
    sampleStrideTicks: 1,
    mapOverrides: {},
    ...overrides,
  };
}

interface RunOk {
  assemblyAfter: EngineAssemblyState;
  result: DynoResult;
}

/**
 * Roda o dyno exigindo que a config PASSE nos gates (G1–G7): falha de runtime
 * não pode ser confundida com rejeição de config (§3.2).
 */
function runConfig(assembly: EngineAssemblyState, config: DynoTestConfig): RunOk {
  const validation = validateDynoConfig(assembly, config);
  assert.equal(
    validation.ok,
    true,
    `config ${config.id} rejeitada nos gates: ${JSON.stringify(validation.issues)}`,
  );
  assert.notEqual(validation.totalPlannedTicks, null, `${config.id}: total planejado deve ser calculável`);
  const out = runDynoTest(assembly, config);
  if (!('result' in out)) {
    assert.fail(`runDynoTest não retornou resultado para ${config.id}`);
  }
  return out;
}

/** Executa com Math.random/Date.now "envenenados": o dyno não pode usar RNG/relógio (DYN-D1). */
function runWithPoisonedGlobals(assembly: EngineAssemblyState, config: DynoTestConfig): RunOk {
  const originalRandom = Math.random;
  const originalNow = Date.now;
  const poison = (): never => {
    throw new Error('RNG/relógio de parede proibido no dyno (spec F2 §11 DYN-D1)');
  };
  try {
    Math.random = poison as typeof Math.random;
    Date.now = poison as typeof Date.now;
    return runConfig(assembly, config);
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }
}

/** Log de causa completo (spec §8 / DYN-D8): o quê / por quê / leitura / limiar / tick. */
function assertCompleteCauseLog(event: DynoFailureEvent): void {
  assert.equal(event.why, event.ruleId, 'why deve repetir a regra');
  assert.equal(event.context, 'dyno');
  assert.equal(event.stepId, null, 'evento de dyno não tem etapa de montagem');
  assert.ok(event.ruleId.length > 0);
  assert.ok(event.whatBroke.length > 0, 'evento deve dizer o que quebrou');
  assert.ok(Number.isInteger(event.tick) && event.tick >= 0, 'tick global inteiro obrigatório');
  assert.ok(Number.isInteger(event.dynoElapsedTicks) && event.dynoElapsedTicks >= 0, 'tick do teste inteiro');
  assert.ok(Number.isInteger(event.conditionActiveTicks) && event.conditionActiveTicks >= 0, 'contador inteiro (M1)');
  assert.ok(event.causingReading.metric.length > 0, 'leitura causadora sem métrica');
  assert.ok(Number.isFinite(event.causingReading.value), 'leitura causadora sem valor');
  assert.ok(Number.isFinite(event.causingReading.threshold), 'leitura causadora sem limiar');
  assert.ok(event.causingReading.unit.length > 0, 'leitura causadora sem unidade');
  assert.ok(
    ['>', '>=', '<', '<=', '==', 'range-exit'].includes(event.causingReading.comparator),
    'comparador inválido',
  );
  assert.ok(Array.isArray(event.secondaryReadings));
  assert.ok(Array.isArray(event.effects) && event.effects.length > 0, 'evento sem efeitos');
  assert.ok(
    event.id.startsWith(`${event.tick}-${event.ruleId}-`),
    'id do evento deve ser determinístico pelo tick+regra+sequência',
  );
}

/** Snapshot serializável (JSON) — comparação byte a byte entre repetições. */
function serialize(value: unknown): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// DYNO-T01 — Repetibilidade do pull (turbo e NA): mesmo input = mesmo resultado
// Inclui DYN-D1 (sem RNG/relógio) e DYN-D7 (input não é mutado).
// ---------------------------------------------------------------------------

test('DYNO-T01: pull default (turbo e NA) rodado 2× produz DynoResult e assembly final idênticos', () => {
  const cases: Array<{ assembly: EngineAssemblyState; config: DynoPullConfig }> = [
    {
      assembly: assemblyOf('turbo-1.5', 'dyno-t01-turbo'),
      config: {
        ...commonConfig({ id: 'dyno-t01-pull-turbo' }),
        mode: 'pull',
        pullStartRpm: 3000,
        pullEndRpm: 11500,
        sweepRateRpmPerSec: 300,
      },
    },
    {
      assembly: assemblyOf('na-3.0', 'dyno-t01-na'),
      config: {
        ...commonConfig({ id: 'dyno-t01-pull-na' }),
        mode: 'pull',
        pullStartRpm: 3000,
        pullEndRpm: 10800,
        sweepRateRpmPerSec: 300,
      },
    },
  ];

  for (const { assembly, config } of cases) {
    const assemblyBefore = serialize(assembly);

    // 1ª execução com RNG/relógio proibidos; 2ª normal. Resultados têm de bater.
    const a = runWithPoisonedGlobals(assembly, config);
    const b = runConfig(assembly, config);

    // Input intocado (step/finalize só tocam a cópia pura — DYN-D7).
    assert.equal(serialize(assembly), assemblyBefore, `${config.id}: input do dyno foi mutado`);

    // Repetibilidade profunda: samples/peaks/events/status, campo a campo e byte a byte.
    assert.deepEqual(b.result.samples, a.result.samples, `${config.id}: samples divergiram`);
    assert.deepEqual(b.result.peaks, a.result.peaks, `${config.id}: peaks divergiram`);
    assert.deepEqual(b.result.events, a.result.events, `${config.id}: eventos divergiram`);
    assert.equal(b.result.outcome, a.result.outcome);
    assert.equal(b.result.totalTicksExecuted, a.result.totalTicksExecuted);
    assert.equal(b.result.fuelUsedL, a.result.fuelUsedL);
    assert.equal(b.result.totalRevolutions, a.result.totalRevolutions);
    assert.deepEqual(b.result.healthChanges, a.result.healthChanges);
    assert.equal(serialize(b.result), serialize(a.result), `${config.id}: DynoResult divergiu`);
    assert.equal(serialize(b.assemblyAfter), serialize(a.assemblyAfter), `${config.id}: assembly final divergiu`);

    // Default seguro: pull completo, sem aborto.
    assert.equal(a.result.outcome, 'completed', `${config.id}: default deveria completar`);
    assert.equal(a.result.totalTicksExecuted, a.result.totalPlannedTicks);
    assert.ok(a.result.samples.length > 0);
    assert.ok(a.result.peaks.peakPower.powerKw > 0, 'pico de potência deve ser > 0');

    // startTick coerente com a sessão congelada no início.
    assert.equal(a.result.startTick, assembly.tick);
    assert.equal(a.result.endTickExclusive, assembly.tick + a.result.totalTicksExecuted);
  }
});

// ---------------------------------------------------------------------------
// DYNO-T05 — Overboost determinístico: falha por condição sustentada + causa
// ---------------------------------------------------------------------------

test('DYNO-T05: overboost falha por limite com CauseLog completo e tick reproduzível', () => {
  const assembly = assemblyOf('turbo-1.5', 'dyno-t05');

  // Proteção (2,6 bar abs) abaixo do regime alcançável pelo mapa agressivo
  // (alvo 4,0 / wastegate 3,6 → teto 3,8 bar abs). G6 valida os overrides.
  const config: DynoSustainedConfig = {
    ...commonConfig({
      id: 'dyno-t05-overboost',
      startCondition: 'warm',
      warmupTicks: 0,
      cooldownTicks: 0,
      idleRpm: 3000,
      dynoFan01: 1,
      sampleStrideTicks: 30,
    }),
    mode: 'sustained',
    holdRpm: 3000,
    rampTicks: 0,
    holdDurationTicks: 900,
    mapOverrides: {
      boostTargetBarAbs: 4.0,
      wastegateCrackingPressureBarGauge: 3.6,
      maxBoostProtectionBarAbs: 2.6,
    },
  };

  // Fronteira: a config é aceita pelos gates — o overboost é condição de RUNTIME.
  assert.equal(validateDynoConfig(assembly, config).ok, true);

  const a = runConfig(assembly, config);
  const b = runConfig(assembly, config);

  const requiredTicks = DYNO_FAILURE_DURATIONS_TICKS.TURBO_OVERBOOST_OR_OVERSPEED;
  assert.equal(requiredTicks, 60, 'duração de 1,0 s herdada do F1 em ticks inteiros');

  for (const { result } of [a, b]) {
    assert.equal(result.outcome, 'failed');
    assert.equal(result.events.length, 1, 'deve haver exatamente o evento de overboost');
    const event = result.events[0];

    assert.equal(event.ruleId, 'TURBO_OVERBOOST_OR_OVERSPEED');
    assert.equal(event.slot, 'turbocharger');
    assert.equal(event.conditionActiveTicks, requiredTicks, 'dispara ao completar 60 ticks ativos');
    assert.ok(
      Math.abs(event.conditionDurationSec - requiredTicks * DYNO_STEP_SECONDS) < 1e-12,
      'conditionDurationSec = ticks * passo (derivação, §0.5)',
    );

    // Tick coerente: global = start + elapsed; falha no último tick executado.
    assert.equal(event.tick, result.startTick + event.dynoElapsedTicks);
    assert.equal(event.dynoElapsedTicks, result.totalTicksExecuted - 1);
    assert.equal(event.tick, result.endTickExclusive - 1);

    // Leitura causadora: boost acima do limiar de proteção.
    assert.equal(event.causingReading.metric, 'boostBarAbs');
    assert.equal(event.causingReading.comparator, '>');
    assert.ok(event.causingReading.value > event.causingReading.threshold);
    assert.ok(event.causingReading.value > 2.6);
    assert.equal(event.causingReading.unit, 'bar abs');
    assert.ok(
      event.secondaryReadings.some((r) => r.metric === 'criticalBoostBarAbs'),
      'log deve expor o limiar de boost crítico usado',
    );
    assert.ok(event.effects.includes('turbo-damage'));
    assertCompleteCauseLog(event);

    assert.equal(result.primaryFailureEventId, event.id);
    assert.ok(result.totalTicksExecuted < result.totalPlannedTicks, 'aborta antes do fim planejado');
    assert.ok((result.peaks.maxBoostBarAbs?.value ?? 0) > event.causingReading.threshold);
  }

  // Determinismo: mesmo tick, mesmos valores, mesmo log.
  assert.equal(serialize(b.result), serialize(a.result));
  assert.deepEqual(b.result.events, a.result.events);
  assert.equal(b.result.events[0].tick, a.result.events[0].tick);
});

// ---------------------------------------------------------------------------
// DYNO-T08 — Sustentado sem ventilador: temperatura sobe e falha por limiar
// ---------------------------------------------------------------------------

test('DYNO-T08: sustained com fan 0 cruza o limiar térmico e falha com 600 ticks de condição', () => {
  const assembly = assemblyOf('turbo-1.5', 'dyno-t08');

  const config: DynoSustainedConfig = {
    ...commonConfig({
      id: 'dyno-t08-overheat',
      startCondition: 'warm',
      warmupTicks: 0,
      cooldownTicks: 0,
      idleRpm: 2000,
      dynoFan01: 0,
      sampleStrideTicks: 60,
    }),
    mode: 'sustained',
    holdRpm: 9000,
    rampTicks: 0,
    holdDurationTicks: 6000,
    mapOverrides: {},
  };

  assert.equal(validateDynoConfig(assembly, config).ok, true);

  const a = runConfig(assembly, config);
  const b = runConfig(assembly, config);

  const requiredTicks = DYNO_FAILURE_DURATIONS_TICKS.OVERHEAT_HEAD_GASKET_FAILURE;
  assert.equal(requiredTicks, 600, 'duração de 10,0 s herdada do F1 em ticks inteiros');

  for (const { result } of [a, b]) {
    assert.equal(result.outcome, 'failed');
    assert.equal(result.events.length, 1, 'nenhum evento abortivo antes do overheat');
    const event = result.events[0];

    assert.equal(event.ruleId, 'OVERHEAT_HEAD_GASKET_FAILURE');
    assert.equal(event.conditionActiveTicks, requiredTicks, 'dispara ao completar 600 ticks ativos');
    assert.ok(event.causingReading.value >= event.causingReading.threshold);
    assert.ok(
      event.causingReading.metric === 'coolantTemperatureC' || event.causingReading.metric === 'oilTemperatureC',
      'causadora deve ser a temperatura que cruzou o limiar',
    );
    assert.ok(event.causingReading.value >= 130, 'leitura no/disparo deve estar no limiar térmico');
    assert.equal(event.tick, result.startTick + event.dynoElapsedTicks);
    assert.equal(event.dynoElapsedTicks, result.totalTicksExecuted - 1);
    assert.ok(event.effects.includes('head-gasket-blowout') || event.effects.includes('engine-stopped'));
    assertCompleteCauseLog(event);
    assert.equal(result.primaryFailureEventId, event.id);
    assert.ok(result.totalTicksExecuted < result.totalPlannedTicks);

    // A temperatura sobe de fato ao longo do teste (não é falha "do nada").
    assert.ok(result.samples.length >= 3);
    const first = result.samples[0];
    const middle = result.samples[Math.floor(result.samples.length / 2)];
    const last = result.samples[result.samples.length - 1];
    assert.ok(middle.coolantTemperatureC > first.coolantTemperatureC, 'coolant deve subir antes da metade');
    assert.ok(last.coolantTemperatureC > first.coolantTemperatureC, 'coolant final deve ser maior que o inicial');
    assert.ok(result.peaks.maxCoolantC.value >= event.causingReading.threshold, 'pico térmico cruzou o limiar');
  }

  assert.equal(serialize(b.result), serialize(a.result), 'overheat deve ser determinístico');
  assert.equal(b.result.events[0].tick, a.result.events[0].tick);
});

// ---------------------------------------------------------------------------
// DYNO-T12 — Confiabilidade: acumula horas/ciclos/dano de forma determinística
// ---------------------------------------------------------------------------

test('DYNO-T12: modo reliability desgasta toda peça crítica e é repetível', () => {
  const assembly = assemblyOf('turbo-1.5', 'dyno-t12');

  const config: DynoReliabilityConfig = {
    ...commonConfig({
      id: 'dyno-t12-reliability',
      startCondition: 'cold',
      warmupTicks: 0,
      cooldownTicks: 0,
      idleRpm: 2000,
      dynoFan01: 1,
      sampleStrideTicks: 60,
    }),
    mode: 'reliability',
    cycles: 2,
    cyclePullStartRpm: 3500,
    cyclePullEndRpm: 9000,
    sweepRateRpmPerSec: 500,
    holdRpm: 9000,
    holdTicksPerCycle: 300,
    idleTicksPerCycle: 300,
    mapOverrides: {},
  };

  assert.equal(validateDynoConfig(assembly, config).ok, true);

  const a = runConfig(assembly, config);
  const b = runConfig(assembly, config);

  for (const { result } of [a, b]) {
    assert.equal(result.outcome, 'completed', 'ciclos default seguros devem completar');
    assert.ok(result.events.length === 0, 'sem eventos de falha no modo seguro');
    assert.equal(result.totalTicksExecuted, result.totalPlannedTicks);
    assert.ok(result.totalTicksExecuted > 0);

    // Contadores globais do teste (DYN-D6: só acumulam).
    assert.ok(result.operatingHoursDelta > 0, 'horas de operação devem acumular');
    assert.ok(result.totalRevolutions > 0, 'revoluções devem acumular');

    // Toda peça crítica: saúde caiu, horas/revoluções subiram e houve ciclo térmico.
    for (const slot of DYNO_CRITICAL_SLOTS) {
      const rows = result.healthChanges.filter((h) => h.slot === slot);
      assert.ok(rows.length > 0, `sem healthChange para o slot crítico ${slot}`);
      for (const h of rows) {
        assert.ok(
          h.healthAfterPercent < h.healthBeforePercent,
          `${slot}/${h.partId}: saúde não caiu (${h.healthBeforePercent} → ${h.healthAfterPercent})`,
        );
        assert.ok(h.wearPercent > 0, `${slot}/${h.partId}: desgaste deveria ser > 0`);
        assert.ok(h.operatingHoursDelta > 0, `${slot}/${h.partId}: horas deveriam acumular`);
        assert.ok(h.mechanicalCyclesDelta > 0, `${slot}/${h.partId}: ciclos mecânicos deveriam acumular`);
        assert.ok(h.thermalCyclesDelta >= 1, `${slot}/${h.partId}: partida a frio conta 1 ciclo térmico`);
      }
    }

    // Saúde monotônica: nenhuma peça final acima de 100% nem "regenerada".
    for (const part of result.updatedParts) {
      assert.ok(part.healthPercent >= 0 && part.healthPercent <= 100);
      assert.notEqual(part.condition, 'failed');
    }

    // HealthChanges cobrem todas as peças instaladas, sem duplicatas.
    const ids = result.healthChanges.map((h) => h.partId);
    assert.equal(new Set(ids).size, ids.length, 'healthChanges não pode duplicar peça');
    assert.equal(ids.length, result.updatedParts.length);
  }

  // Repetibilidade profunda das métricas de desgaste.
  assert.equal(serialize(b.result), serialize(a.result), 'reliability deve ser determinístico');
  assert.deepEqual(b.result.healthChanges, a.result.healthChanges);
  assert.equal(b.result.totalRevolutions, a.result.totalRevolutions);
  assert.equal(b.result.operatingHoursDelta, a.result.operatingHoursDelta);
});

// ---------------------------------------------------------------------------
// DYNO-T04 — NA nunca produz boost (amostras, peaks e mapa efetivo)
// ---------------------------------------------------------------------------

test('DYNO-T04: aspirado nunca produz boost em amostra, pico ou mapa', () => {
  const assembly = assemblyOf('na-3.0', 'dyno-t04');

  const config: DynoPullConfig = {
    ...commonConfig({ id: 'dyno-t04-pull-na' }),
    mode: 'pull',
    pullStartRpm: 3000,
    pullEndRpm: 10800,
    sweepRateRpmPerSec: 300,
  };

  const { result } = runConfig(assembly, config);
  assert.equal(result.outcome, 'completed');
  assert.ok(result.samples.length > 0);

  for (const sample of result.samples) {
    assert.equal(sample.boostBarAbs, null, `NA: boostBarAbs deveria ser null (tick ${sample.globalTick})`);
    assert.equal(sample.turboSpeedRpm, null, `NA: turboSpeedRpm deveria ser null (tick ${sample.globalTick})`);
    assert.ok(Number.isFinite(sample.intakePressureBarAbs), 'NA: pressão de admissão é leitura finita');
    assert.ok(sample.intakePressureBarAbs >= 0, 'NA: pressão de admissão não pode ser negativa');
    assert.ok(sample.intakePressureBarAbs <= 1 + 1e-9, 'NA: sem boost, admissão ≤ atmosférica');
  }

  // Nenhum "boost positivo" escondido nos picos/estado efetivo.
  assert.equal(result.peaks.maxBoostBarAbs, null);
  assert.equal(result.peaks.maxTurboSpeedRpm, null);
  assert.equal(result.effectiveMap.boostTargetBarAbs, null);
  assert.equal(result.effectiveMap.wastegateCrackingPressureBarGauge, null);
  assert.equal(result.effectiveMap.wastegateCrackingBarAbs, null);
  assert.equal(result.effectiveMap.maxBoostProtectionBarAbs, null);
  assert.equal(result.events.length, 0, 'NA default não deve falhar');

  // Contraprova do gate: overrides de turbo no NA são rejeitados sem rodar tick.
  const rejected = validateDynoConfig(assembly, {
    ...config,
    id: 'dyno-t04-na-with-turbo-override',
    mapOverrides: { boostTargetBarAbs: 3.2 },
  });
  assert.equal(rejected.ok, false);
  const codes = rejected.issues.map((i) => i.code);
  assert.ok(codes.includes('DYNO_TURBO_OVERRIDE_ON_NA'));
  const runRejected = runDynoTest(assembly, {
    ...config,
    id: 'dyno-t04-na-with-turbo-override',
    mapOverrides: { boostTargetBarAbs: 3.2 },
  });
  assert.ok('validation' in runRejected, 'config rejeitada não gera sessão/amostras');
});
