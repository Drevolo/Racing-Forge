/**
 * Racing Forge — F2 Dyno: execução determinística (spec §3–§10).
 *
 * API: validateDynoConfig / createDynoSession / stepDynoSession /
 * finalizeDynoSession / runDynoTest.
 * - Mesmas entradas + decisões + ticks = mesmo resultado (zero RNG/relógio, DYN-D1/D2).
 * - Durações de falha em contadores INTEIROS de ticks (decisão M1, §0).
 * - Pull sweep calculado do índice de tick, nunca acumulado (§4.1/DYN-D5).
 * - NA nunca produz boost; sessão é o único estado lido pelo step (DYN-D7).
 * - A sessão é o estado de trabalho do teste (mutada tick a tick pelo step);
 *   o `EngineAssemblyState` de entrada nunca é mutado (finalize devolve cópia).
 */
import {
  ENGINE_PART_CATALOGUE_BY_ID,
  buildCatalogueById,
  deriveEngineMetrics,
  validateEngineSpec,
  type EngineAssemblyState,
  type FailureEvent,
  type PartDefinition,
  type PartInstance,
  type PartRuntimeState,
  type PartSlotId,
  type ValidationResult,
} from '../engine/index';
import { comparePartInstances } from '../engine/derived';
import {
  advanceFailureConditionsByTicks,
  createFailureEvent,
  type ConditionEvaluationInput,
} from '../engine/failures';
import {
  DYNO_AMBIENT_C,
  DYNO_ATMOSPHERIC_BAR,
  DYNO_BASE_WEAR_PERCENT_PER_HOUR,
  DYNO_CONFIG_RANGES,
  DYNO_CRITICAL_RPM_SLOTS,
  DYNO_DAMAGED_HEALTH_THRESHOLD_PERCENT,
  DYNO_FAILURE_DURATIONS_TICKS,
  DYNO_FAILURE_RULE_ORDER,
  DYNO_MAP_OVERRIDE_RANGES,
  DYNO_MAX_TOTAL_TICKS,
  DYNO_PART_TEMP_EGT_WEIGHT,
  DYNO_STEP_SECONDS,
  DYNO_THRESHOLDS,
  DYNO_WARNING_THRESHOLDS,
  DYNO_WARM_START_TEMPERATURES_C,
  type DynoCommonConfig,
  type DynoConfigValidation,
  type DynoFailureEvent,
  type DynoMapOverrides,
  type DynoOutcome,
  type DynoPartHealthChange,
  type DynoPeaks,
  type DynoResult,
  type DynoSample,
  type DynoSessionState,
  type DynoTestConfig,
  type DynoValidationIssue,
  type DynoWarning,
} from './contracts';
import { clamp, isFiniteNumber, maxZero } from './math';
import {
  DYNO_CRITICAL_SLOTS,
  buildEffectiveMap,
  buildPhysicsSnapshot,
  computePhysicsTick,
  computeTotalPlannedTicks,
  partCategory,
  phaseAt,
  type PhysicsTickOutput,
} from './model';

export type DynoCatalogueInput =
  | ReadonlyMap<string, PartDefinition>
  | readonly PartDefinition[]
  | null
  | undefined;

function normalizeCatalogue(input: DynoCatalogueInput): ReadonlyMap<string, PartDefinition> {
  if (input == null) return ENGINE_PART_CATALOGUE_BY_ID;
  if (Array.isArray(input)) return buildCatalogueById(input);
  return input as ReadonlyMap<string, PartDefinition>;
}

function cloneParts(parts: readonly PartInstance[]): PartInstance[] {
  return [...parts]
    .sort(comparePartInstances)
    .map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } }));
}

function firstPartId(parts: readonly PartInstance[], slot: PartSlotId): string | null {
  const hit = parts.find((p) => p.slot === slot);
  return hit ? hit.id : null;
}

// ---------------------------------------------------------------------------
// Validação / gates G1–G7 (§3.2)
// ---------------------------------------------------------------------------

function engineValidationFor(
  assembly: EngineAssemblyState,
  catalogueById: ReadonlyMap<string, PartDefinition>,
): ValidationResult {
  // Revalida sempre no ato (spec §3.2 G1 admite reexecutar): um lastValidation
  // "fresco" pode coexistir com completedSteps/rework alterados sem bump de tick.
  return validateEngineSpec(assembly.engine, {
    catalogue: [...catalogueById.values()],
    assemblyState: assembly,
    installedParts: assembly.parts,
    tick: assembly.tick,
  });
}

const SEVERITY_ORDER: Record<string, number> = { error: 0, warning: 1 };

function sortDynoIssues(issues: DynoValidationIssue[]): DynoValidationIssue[] {
  return [...issues].sort((a, b) => {
    const sev = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (sev !== 0) return sev;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const pa = a.fieldPath ?? '';
    const pb = b.fieldPath ?? '';
    if (pa !== pb) return pa < pb ? -1 : 1;
    return 0;
  });
}

export function validateDynoConfig(
  assembly: EngineAssemblyState,
  config: DynoTestConfig,
  catalogue?: DynoCatalogueInput,
): DynoConfigValidation {
  const catalogueById = normalizeCatalogue(catalogue);
  const issues: DynoValidationIssue[] = [];
  const push = (issue: DynoValidationIssue): void => { issues.push(issue); };
  const cfg = config as DynoCommonConfig;
  const modeName = (config as { mode?: DynoTestConfig['mode'] }).mode ?? null;
  const spec = assembly.engine;
  const turbo = spec.layout === 'turbo-1.5';

  // G1 — assembly válido e canStartDyno, sem validação velha.
  const engineVal = engineValidationFor(assembly, catalogueById);
  if (!engineVal.valid || !engineVal.canStartDyno) {
    push({
      code: 'DYNO_NOT_CAN_START', severity: 'error', mode: modeName, fieldPath: null, slot: null,
      value: engineVal.validatedAtTick, unit: 'tick',
      messageParams: { validatedAtTick: engineVal.validatedAtTick, valid: String(engineVal.valid), canStartDyno: String(engineVal.canStartDyno) },
    });
  }

  // G2 — nenhuma peça crítica com health ≤ 0 ou failed.
  const criticalSet = new Set<string>(DYNO_CRITICAL_SLOTS);
  for (const part of cloneParts(assembly.parts)) {
    if (!criticalSet.has(part.slot)) continue;
    if (part.healthPercent <= 0 || part.condition === 'failed') {
      push({
        code: 'DYNO_ENGINE_FAILED_PART', severity: 'error', mode: modeName, fieldPath: null, slot: part.slot,
        value: part.id, unit: null,
        messageParams: { partId: part.id, slot: part.slot, healthPercent: part.healthPercent, condition: part.condition },
      });
    }
  }

  // G3 — faixas duras da config.
  const rangeCheck = (fieldPath: string, value: unknown, min: number, max: number, unit: string): void => {
    if (!isFiniteNumber(value) || value < min || value > max) {
      push({
        code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath, slot: null,
        value: isFiniteNumber(value) ? value : String(value), unit,
        messageParams: { fieldPath, min, max },
      });
    }
  };
  const intCheck = (fieldPath: string, value: unknown, min: number, unit = 'ticks'): void => {
    if (!isFiniteNumber(value) || !Number.isInteger(value) || value < min) {
      push({
        code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath, slot: null,
        value: isFiniteNumber(value) ? value : String(value), unit,
        messageParams: { fieldPath, min },
      });
    }
  };
  const R = DYNO_CONFIG_RANGES;
  if (!cfg || cfg.schemaVersion !== 1) {
    push({
      code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath: 'schemaVersion', slot: null,
      value: String(cfg?.schemaVersion), unit: null, messageParams: { fieldPath: 'schemaVersion', expected: 1 },
    });
  }
  if (cfg && cfg.startCondition !== 'cold' && cfg.startCondition !== 'warm') {
    push({
      code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath: 'startCondition', slot: null,
      value: String(cfg.startCondition), unit: null, messageParams: { fieldPath: 'startCondition' },
    });
  }
  if (cfg) {
    intCheck('warmupTicks', cfg.warmupTicks, R.warmupTicksMin);
    intCheck('cooldownTicks', cfg.cooldownTicks, R.cooldownTicksMin);
    rangeCheck('warmupRpm', cfg.warmupRpm, R.warmupRpmMin, R.warmupRpmMax, 'rpm');
    rangeCheck('idleRpm', cfg.idleRpm, R.idleRpmMin, R.idleRpmMax, 'rpm');
    rangeCheck('engineLoad01', cfg.engineLoad01, R.engineLoad01Min, R.engineLoad01Max, '01');
    rangeCheck('dynoFan01', cfg.dynoFan01, R.dynoFan01Min, R.dynoFan01Max, '01');
    if (!isFiniteNumber(cfg.sampleStrideTicks) || !Number.isInteger(cfg.sampleStrideTicks) ||
        cfg.sampleStrideTicks < R.sampleStrideTicksMin || cfg.sampleStrideTicks > R.sampleStrideTicksMax) {
      push({
        code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath: 'sampleStrideTicks', slot: null,
        value: isFiniteNumber(cfg.sampleStrideTicks) ? cfg.sampleStrideTicks : String(cfg.sampleStrideTicks), unit: 'ticks',
        messageParams: { fieldPath: 'sampleStrideTicks', min: R.sampleStrideTicksMin, max: R.sampleStrideTicksMax },
      });
    }
    if (config.mode === 'pull') {
      rangeCheck('pullStartRpm', config.pullStartRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      rangeCheck('pullEndRpm', config.pullEndRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      rangeCheck('sweepRateRpmPerSec', config.sweepRateRpmPerSec, R.sweepRateRpmPerSecMin, R.sweepRateRpmPerSecMax, 'rpm/s');
    } else if (config.mode === 'sustained') {
      rangeCheck('holdRpm', config.holdRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      intCheck('rampTicks', config.rampTicks, R.rampTicksMin);
      intCheck('holdDurationTicks', config.holdDurationTicks, R.minHoldDurationTicks);
    } else if (config.mode === 'reliability') {
      if (!isFiniteNumber(config.cycles) || !Number.isInteger(config.cycles) || config.cycles < R.cyclesMin || config.cycles > R.cyclesMax) {
        push({
          code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: config.mode, fieldPath: 'cycles', slot: null,
          value: isFiniteNumber(config.cycles) ? config.cycles : String(config.cycles), unit: 'ciclos',
          messageParams: { fieldPath: 'cycles', min: R.cyclesMin, max: R.cyclesMax },
        });
      }
      rangeCheck('cyclePullStartRpm', config.cyclePullStartRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      rangeCheck('cyclePullEndRpm', config.cyclePullEndRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      rangeCheck('sweepRateRpmPerSec', config.sweepRateRpmPerSec, R.sweepRateRpmPerSecMin, R.sweepRateRpmPerSecMax, 'rpm/s');
      rangeCheck('holdRpm', config.holdRpm, R.testRpmMin, R.testRpmMax, 'rpm');
      intCheck('holdTicksPerCycle', config.holdTicksPerCycle, R.minCycleSegmentTicks);
      intCheck('idleTicksPerCycle', config.idleTicksPerCycle, R.minCycleSegmentTicks);
    } else {
      push({
        code: 'DYNO_CONFIG_OUT_OF_RANGE', severity: 'error', mode: null, fieldPath: 'mode', slot: null,
        value: String((config as { mode?: unknown }).mode), unit: null, messageParams: { fieldPath: 'mode' },
      });
    }
  }

  // G4 — coerência por modo.
  if (config.mode === 'pull' && isFiniteNumber(config.pullStartRpm) && isFiniteNumber(config.pullEndRpm) && !(config.pullStartRpm < config.pullEndRpm)) {
    push({
      code: 'DYNO_PULL_RANGE_INVERTED', severity: 'error', mode: 'pull', fieldPath: 'pullStartRpm', slot: null,
      value: config.pullStartRpm, unit: 'rpm', messageParams: { pullStartRpm: config.pullStartRpm, pullEndRpm: config.pullEndRpm },
    });
  }
  if (config.mode === 'reliability' && isFiniteNumber(config.cyclePullStartRpm) && isFiniteNumber(config.cyclePullEndRpm) && !(config.cyclePullStartRpm < config.cyclePullEndRpm)) {
    push({
      code: 'DYNO_PULL_RANGE_INVERTED', severity: 'error', mode: 'reliability', fieldPath: 'cyclePullStartRpm', slot: null,
      value: config.cyclePullStartRpm, unit: 'rpm', messageParams: { cyclePullStartRpm: config.cyclePullStartRpm, cyclePullEndRpm: config.cyclePullEndRpm },
    });
  }

  // G5 — turbo presente/coerente; overrides de turbo proibidos no NA.
  const overrides: DynoMapOverrides = cfg?.mapOverrides ?? {};
  if (!turbo) {
    const turboFields: Array<keyof DynoMapOverrides> = ['boostTargetBarAbs', 'wastegateCrackingPressureBarGauge', 'maxBoostProtectionBarAbs'];
    for (const f of turboFields) {
      if (overrides[f] !== undefined) {
        push({
          code: 'DYNO_TURBO_OVERRIDE_ON_NA', severity: 'error', mode: modeName, fieldPath: `mapOverrides.${f}`, slot: 'turbocharger',
          value: overrides[f] as number, unit: 'bar', messageParams: { fieldPath: `mapOverrides.${f}` },
        });
      }
    }
  } else {
    const eff = buildEffectiveMap(spec, overrides);
    if (eff.boostTargetBarAbs == null || eff.wastegateCrackingPressureBarGauge == null || eff.maxBoostProtectionBarAbs == null ||
        !isFiniteNumber(eff.boostTargetBarAbs) || !isFiniteNumber(eff.wastegateCrackingBarAbs) || !isFiniteNumber(eff.maxBoostProtectionBarAbs)) {
      push({
        code: 'DYNO_TURBO_MAP_MISSING', severity: 'error', mode: modeName, fieldPath: 'turbo', slot: 'turbocharger',
        value: null, unit: 'bar', messageParams: { layout: spec.layout },
      });
    }
  }

  // G6 — sanidade dos overrides de mapa.
  const overrideKeys: Array<keyof DynoMapOverrides> = [
    'peakPowerAfrTarget', 'advanceOffsetDegBtdc', 'maxAdvanceDegBtdc', 'retardPerBarAboveReferenceBoost',
    'boostTargetBarAbs', 'wastegateCrackingPressureBarGauge', 'maxBoostProtectionBarAbs', 'rpmLimitRpm',
  ];
  for (const key of overrideKeys) {
    const v = overrides[key];
    if (v === undefined) continue;
    const r = DYNO_MAP_OVERRIDE_RANGES[key];
    if (!isFiniteNumber(v) || v < r.min || v > r.max) {
      push({
        code: 'DYNO_MAP_OUT_OF_RANGE', severity: 'error', mode: modeName, fieldPath: `mapOverrides.${key}`, slot: null,
        value: isFiniteNumber(v) ? v : String(v), unit: null,
        messageParams: { fieldPath: `mapOverrides.${key}`, min: r.min, max: r.max },
      });
    }
  }

  // G7 — teto de ticks planejados.
  const totalPlannedTicks = cfg ? computeTotalPlannedTicks(config) : null;
  if (totalPlannedTicks != null && totalPlannedTicks > DYNO_MAX_TOTAL_TICKS) {
    push({
      code: 'DYNO_TOTAL_TICKS_EXCEEDED', severity: 'error', mode: modeName, fieldPath: null, slot: null,
      value: totalPlannedTicks, unit: 'ticks', messageParams: { totalPlannedTicks, maxTotalTicks: DYNO_MAX_TOTAL_TICKS },
    });
  }

  const sorted = sortDynoIssues(issues);
  return {
    ok: !sorted.some((i) => i.severity === 'error'),
    configId: String(cfg?.id ?? ''),
    validatedAtStartTick: assembly.tick,
    issues: sorted,
    totalPlannedTicks,
  };
}

// ---------------------------------------------------------------------------
// Criação da sessão (snapshot congelado, §3.1/§3.3)
// ---------------------------------------------------------------------------

function initialPeaks(startTick: number, idleRpm: number, temps: { coolant: number; oil: number; egt: number }): DynoPeaks {
  const pt = (value: number) => ({ value, rpm: idleRpm, elapsedTicks: 0, globalTick: startTick });
  return {
    peakPower: { ...pt(0), powerKw: 0, powerHp: 0 },
    peakTorque: { ...pt(0), torqueNm: 0 },
    maxRpm: pt(idleRpm),
    maxBoostBarAbs: null,
    maxTurboSpeedRpm: null,
    maxCoolantC: pt(temps.coolant),
    maxOilTempC: pt(temps.oil),
    maxEgtC: pt(temps.egt),
    maxKnock01: pt(0),
    maxVibrationMmS: pt(0),
    minOilPressure: pt(0),
  };
}

export type CreateDynoSessionResult =
  | { ok: true; session: DynoSessionState }
  | { ok: false; validation: DynoConfigValidation };

export function createDynoSession(
  assembly: EngineAssemblyState,
  config: DynoTestConfig,
  catalogue?: DynoCatalogueInput,
): CreateDynoSessionResult {
  const catalogueById = normalizeCatalogue(catalogue);
  const validation = validateDynoConfig(assembly, config, catalogueById);
  if (!validation.ok) return { ok: false, validation };

  const spec = assembly.engine;
  const startTick = assembly.tick;
  const totalPlannedTicks = validation.totalPlannedTicks as number;
  const effectiveMap = buildEffectiveMap(spec, config.mapOverrides ?? {});
  const derived = deriveEngineMetrics(spec, { installedParts: assembly.parts, catalogueById });
  const { snapshot, fallbackWarnings } = buildPhysicsSnapshot(assembly, catalogueById, effectiveMap, derived, startTick);

  const partsWorking = cloneParts(assembly.parts);
  const initialHealthByPartId: Record<string, number> = {};
  const initialCountersByPartId: DynoSessionState['initialCountersByPartId'] = {};
  for (const p of partsWorking) {
    initialHealthByPartId[p.id] = p.healthPercent;
    initialCountersByPartId[p.id] = {
      operatingHours: p.operatingHours,
      mechanicalCycles: p.mechanicalCycles,
      thermalCycles: p.thermalCycles,
    };
  }

  const warm = config.startCondition === 'warm';
  const temps = warm
    ? { coolant: DYNO_WARM_START_TEMPERATURES_C.coolant, oil: DYNO_WARM_START_TEMPERATURES_C.oil, egt: DYNO_WARM_START_TEMPERATURES_C.egt, charge: DYNO_WARM_START_TEMPERATURES_C.charge }
    : { coolant: DYNO_AMBIENT_C, oil: DYNO_AMBIENT_C, egt: DYNO_AMBIENT_C, charge: DYNO_AMBIENT_C };

  const session: DynoSessionState = {
    contractVersion: 1,
    config: JSON.parse(JSON.stringify(config)) as DynoTestConfig,
    effectiveMap,
    startTick,
    totalPlannedTicks,
    nextElapsedTicks: 0,
    phase: 'warmup',
    cycleIndex: 0,
    abortRequested: false,
    done: false,
    outcome: null,
    rpmActual: config.idleRpm,
    boostBarAbs: snapshot.isTurbo ? DYNO_ATMOSPHERIC_BAR : DYNO_ATMOSPHERIC_BAR * (0.25 + 0.75 * config.engineLoad01),
    chargeTempC: temps.charge,
    coolantTemperatureC: temps.coolant,
    oilTemperatureC: temps.oil,
    exhaustGasTemperatureC: temps.egt,
    knockIndicator01: 0,
    oilPressureBar: 0,
    vibrationMmS: 0,
    fuelUsedL: 0,
    totalRevolutions: 0,
    conditionActiveTicks: {},
    peaks: initialPeaks(startTick, config.idleRpm, temps),
    coolantPeakInCycleC: temps.coolant,
    samples: [],
    events: [],
    warnings: fallbackWarnings.map((w) => ({ ...w })),
    partsWorking,
    lastWearRatePercentPerHourByPartId: {},
    initialHealthByPartId,
    validationAtStart: engineValidationFor(assembly, catalogueById),
    derivedAtStart: derived,
    assemblySnapshotTick: startTick,
    physicsSnapshot: snapshot,
    initialCountersByPartId,
    lastTickSample: null,
    lastLoadFactorByPartId: {},
    coldThermalCycleCounted: false,
    assemblySnapshot: JSON.parse(JSON.stringify(assembly)) as EngineAssemblyState,
  };
  // NA: peaks de boost/turbo permanecem null (initialPeaks); turbo é preenchido no 1º tick.
  return { ok: true, session };
}

// ---------------------------------------------------------------------------
// Helpers de agregação de saúde (§7.2/§6.7) sobre as peças de trabalho
// ---------------------------------------------------------------------------

function minHealthPercent(parts: readonly PartInstance[], slots: ReadonlySet<string>): number {
  let min: number | null = null;
  for (const p of parts) {
    if (!slots.has(p.slot)) continue;
    if (min == null || p.healthPercent < min) min = p.healthPercent;
  }
  return min ?? 100;
}

const HEALTH_FACTOR_SLOTS: ReadonlySet<string> = new Set([
  'crankshaft', 'main-bearings', 'rod-bearings', 'connecting-rods', 'pistons', 'piston-rings', 'wrist-pins',
  'cylinder-head', 'head-gasket', 'intake-valves', 'exhaust-valves', 'valve-springs', 'valve-retainers-seals',
]);

function healthFactorOf(parts: readonly PartInstance[]): number {
  const min = minHealthPercent(parts, HEALTH_FACTOR_SLOTS);
  return clamp(0.85 + 0.15 * (min / 100), 0.7, 1);
}

function oilHealthFactorOf(parts: readonly PartInstance[]): number {
  const pump = minHealthPercent(parts, new Set(['oil-pump']));
  const main = minHealthPercent(parts, new Set(['main-bearings']));
  const rod = minHealthPercent(parts, new Set(['rod-bearings']));
  return clamp((pump + (main + rod) / 2) / 200, 0.3, 1);
}

function oilCoolerHealth01Of(parts: readonly PartInstance[]): number {
  return minHealthPercent(parts, new Set(['oil-cooler'])) / 100;
}

// ---------------------------------------------------------------------------
// Step de 1 tick (§4.4/§6–§8)
// ---------------------------------------------------------------------------

export interface StepDynoOptions {
  abortRequested?: boolean;
}

export interface StepDynoResult {
  session: DynoSessionState;
  sample?: DynoSample;
  events: DynoFailureEvent[];
  done: boolean;
  outcome: DynoOutcome | null;
}

function upsertWarning(
  session: DynoSessionState,
  code: DynoWarning['code'],
  slot: PartSlotId | null,
  metric: string,
  value: number,
  unit: string,
  threshold: number,
  elapsedTicks: number,
  globalTick: number,
  mode: 'max' | 'min',
): void {
  const existing = session.warnings.find((w) => w.code === code && w.slot === slot && w.metric === metric);
  if (!existing) {
    session.warnings.push({ code, slot, metric, firstElapsedTicks: elapsedTicks, firstGlobalTick: globalTick, maxValue: value, unit, threshold });
    return;
  }
  if (mode === 'max' ? value > existing.maxValue : value < existing.maxValue) existing.maxValue = value;
}

function clonePeaks(peaks: DynoPeaks): DynoPeaks {
  return JSON.parse(JSON.stringify(peaks)) as DynoPeaks;
}

type Reading = ConditionEvaluationInput['causingReading'];
const reading = (metric: string, value: number, unit: string, threshold: number, comparator: Reading['comparator']): Reading =>
  ({ metric, value, unit, threshold, comparator });

export function stepDynoSession(session: DynoSessionState, options: StepDynoOptions = {}): StepDynoResult {
  if (session.done) return { session, events: [], done: true, outcome: session.outcome };
  if (options.abortRequested || session.abortRequested) {
    session.abortRequested = false;
    session.done = true;
    session.outcome = 'aborted-operator';
    return { session, events: [], done: true, outcome: session.outcome };
  }
  const elapsed = session.nextElapsedTicks;
  if (elapsed >= session.totalPlannedTicks) {
    session.done = true;
    session.outcome = 'completed';
    return { session, events: [], done: true, outcome: session.outcome };
  }

  const snap = session.physicsSnapshot;
  const cfg = session.config;
  const globalTick = session.startTick + elapsed;
  const phaseInfo = phaseAt(cfg, elapsed);
  if (!phaseInfo) {
    session.done = true;
    session.outcome = 'completed';
    return { session, events: [], done: true, outcome: session.outcome };
  }
  const parts = session.partsWorking;
  const healthFactor = healthFactorOf(parts);

  // Física do tick (§6 em ordem fixa, via model.computePhysicsTick).
  const phys: PhysicsTickOutput = computePhysicsTick({
    snapshot: snap,
    effectiveMap: session.effectiveMap,
    engineLoad01: cfg.engineLoad01,
    dynoFan01: cfg.dynoFan01,
    rpmCmdRpm: phaseInfo.rpmCmdRpm,
    rpmActualPrev: session.rpmActual,
    boostPrev: session.boostBarAbs,
    knockPrev: session.knockIndicator01,
    coolantPrevC: session.coolantTemperatureC,
    oilPrevC: session.oilTemperatureC,
    egtPrevC: session.exhaustGasTemperatureC,
    healthFactor01: healthFactor,
    oilHealthFactor: oilHealthFactorOf(parts),
    oilCoolerHealth01: oilCoolerHealth01Of(parts),
  });

  // Acumuladores de medição (§6.4/§7.3).
  // fuelRate é L/hora; o tick dura DYNO_STEP_SECONDS segundos ⇒ /3600 (§6.4).
  session.fuelUsedL += phys.fuelRateLPerHour * DYNO_STEP_SECONDS / 3600;
  const revolutionsThisTick = phys.rpm / 60 * DYNO_STEP_SECONDS;
  session.totalRevolutions += revolutionsThisTick;

  // Desgaste + contadores por peça (§7) — ordem canônica das peças de trabalho.
  const oilDeficit = phys.oilMinBar > 0 ? clamp((phys.oilMinBar - phys.oilPressureBar) / phys.oilMinBar, 0, 1) : 0;
  const knockF = 1 + maxZero(phys.knock01 - 0.5) * 4;
  const vibF = 1 + maxZero(phys.vibrationMmS - 10) * 0.08;
  const overspeedF = 1 + maxZero(phys.rpm / snap.minCriticalMaxRpm - 1) * 20;
  const boostExcessF = snap.isTurbo && snap.criticalBoostBarAbs != null && phys.boostAbs != null
    ? 1 + maxZero(phys.boostAbs / snap.criticalBoostBarAbs - 0.85) * 3
    : 1;
  const egtF = 1 + maxZero(phys.egtC / snap.criticalEgtC - 0.85) * 3;
  const turboOverspeedF = snap.isTurbo && snap.maxTurboSpeedRpm != null && phys.turboSpeedRpm != null
    ? 1 + maxZero(phys.turboSpeedRpm / snap.maxTurboSpeedRpm - 0.85) * 3
    : 1;
  const rodDeficitNm = maxZero(snap.rodSafeMinNm - snap.rodCapsNm);
  const rodMountMult = rodDeficitNm > 0 ? 1 + rodDeficitNm * 0.05 : 1;
  const headUnderClamped = snap.headBoltsNm < snap.headSafeMinNm;
  const pistonUnderSafe = snap.pistonToBoreMm < snap.pistonToBoreSafeMinMm;
  const criticalSet = new Set<string>(DYNO_CRITICAL_SLOTS);
  let worstWearRate = 0;
  const fatigueCrossed: Array<{ part: PartInstance; healthBefore: number }> = [];

  for (const part of parts) {
    const slot = part.slot;
    const category = partCategory(slot);
    const wEgt = DYNO_PART_TEMP_EGT_WEIGHT[slot] ?? 0;
    const partTempC = phys.coolantC * (1 - wEgt) + phys.egtC * wEgt;
    const softTempC = 0.7 * (snap.thermalLimitBySlot[slot] ?? snap.criticalCoolantC);
    let tempExcessF = 1 + maxZero(partTempC - softTempC) * 0.03;
    if ((slot === 'cylinder-head' || slot === 'head-gasket') && headUnderClamped) tempExcessF *= 1.5;
    if ((slot === 'pistons' || slot === 'piston-rings') && pistonUnderSafe && phys.coolantC > 95) {
      tempExcessF *= 1 + maxZero(phys.coolantC - 95) * 0.03;
    }
    const load01 = phys.loadFactor01;
    let stress: number;
    if (category === 'rotativo') {
      const knockThis = slot === 'pistons' || slot === 'piston-rings' ? knockF : 1;
      const mount = slot === 'connecting-rods' || slot === 'rod-bearings' ? rodMountMult : 1;
      stress = load01 * load01 * (1 + oilDeficit * 3) * vibF * overspeedF * knockThis * mount;
    } else if (category === 'combustao') {
      const egtThis = slot === 'exhaust-valves' || slot === 'cylinder-head' || slot === 'head-gasket' ? egtF : 1;
      stress = load01 * knockF * tempExcessF * egtThis;
    } else if (category === 'turbo') {
      const tOver = slot === 'turbocharger' || slot === 'wastegate' ? turboOverspeedF : 1;
      stress = load01 * boostExcessF * egtF * tOver;
    } else {
      stress = (0.5 + 0.5 * load01) * (1 + (tempExcessF - 1) * 0.3) * (slot === 'camshaft' ? overspeedF : 1);
    }
    const wearRate = DYNO_BASE_WEAR_PERCENT_PER_HOUR[slot] * stress;
    const healthBefore = part.healthPercent;
    part.healthPercent = Math.max(0, healthBefore - wearRate / 3600 * DYNO_STEP_SECONDS);
    part.operatingHours += DYNO_STEP_SECONDS / 3600;
    part.mechanicalCycles += revolutionsThisTick;
    session.lastWearRatePercentPerHourByPartId[part.id] = wearRate;
    session.lastLoadFactorByPartId[part.id] = load01;
    if (wearRate > worstWearRate) worstWearRate = wearRate;
    if (criticalSet.has(slot) && healthBefore > 0 && part.healthPercent <= 0) {
      fatigueCrossed.push({ part, healthBefore });
    }
  }

  // Ciclos térmicos (§3.3 partida a frio; §4.2c ciclos do modo reliability).
  if (cfg.startCondition === 'cold' && !session.coldThermalCycleCounted &&
      (phys.coolantC > DYNO_AMBIENT_C || phys.oilTempC > DYNO_AMBIENT_C || phys.egtC > DYNO_AMBIENT_C)) {
    for (const p of parts) p.thermalCycles += 1;
    session.coldThermalCycleCounted = true;
  }
  if (cfg.mode === 'reliability') {
    if (phaseInfo.phase === 'cycle-pull' || phaseInfo.phase === 'cycle-hold') {
      if (phys.coolantC > session.coolantPeakInCycleC) session.coolantPeakInCycleC = phys.coolantC;
    }
    if (phaseInfo.phase === 'cycle-idle') {
      const next = elapsed + 1 < session.totalPlannedTicks ? phaseAt(cfg, elapsed + 1) : null;
      if (next == null || next.phase === 'cycle-pull' || next.phase === 'cooldown') {
        if (session.coolantPeakInCycleC - phys.coolantC >= 40) {
          for (const p of parts) p.thermalCycles += 1;
        }
        session.coolantPeakInCycleC = phys.coolantC;
      }
    }
  }

  // Falhas 1–12: condições deste tick, contadores inteiros (M1), ordem §8.
  const turboPartId = firstPartId(parts, 'turbocharger');
  const weakestSlot = snap.weakestRpmSlot;
  const overspeedThreshold = Math.min(session.effectiveMap.rpmLimitRpm, snap.minCriticalMaxRpm);
  const bindActive = snap.springBindTravelMm != null && snap.springBindTravelMm <= snap.springMaxLiftMm;
  const rule1Metric = phys.boostAbs != null && snap.criticalBoostBarAbs != null &&
      (snap.maxTurboSpeedRpm == null || phys.boostAbs / snap.criticalBoostBarAbs >= (phys.turboSpeedRpm ?? 0) / snap.maxTurboSpeedRpm)
    ? { metric: 'boostBarAbs', value: phys.boostAbs, unit: 'bar abs', threshold: snap.criticalBoostBarAbs, comparator: '>' as const }
    : phys.turboSpeedRpm != null && snap.maxTurboSpeedRpm != null
      ? { metric: 'turboSpeedRpm', value: phys.turboSpeedRpm, unit: 'rpm', threshold: snap.maxTurboSpeedRpm, comparator: '>' as const }
      : null;
  const overheatCoolantRatio = phys.coolantC / snap.criticalCoolantC;
  const overheatOilRatio = phys.oilTempC / snap.criticalOilTempC;
  const conditions: ConditionEvaluationInput[] = [
    {
      ruleId: 'TURBO_OVERBOOST_OR_OVERSPEED',
      active: snap.isTurbo && rule1Metric != null &&
        ((phys.boostAbs != null && snap.criticalBoostBarAbs != null && phys.boostAbs > snap.criticalBoostBarAbs) ||
         (phys.turboSpeedRpm != null && snap.maxTurboSpeedRpm != null && phys.turboSpeedRpm > snap.maxTurboSpeedRpm)),
      partId: turboPartId, slot: 'turbocharger', whatBroke: 'turbocharger',
      causingReading: rule1Metric ?? reading('boostBarAbs', phys.boostAbs ?? 0, 'bar abs', snap.criticalBoostBarAbs ?? 0, '>'),
      secondaryReadings: [
        ...(phys.boostAbs != null && snap.criticalBoostBarAbs != null ? [reading('criticalBoostBarAbs', snap.criticalBoostBarAbs, 'bar abs', snap.criticalBoostBarAbs, '==')] : []),
        ...(phys.turboSpeedRpm != null && snap.maxTurboSpeedRpm != null ? [reading('turboSpeedRpm', phys.turboSpeedRpm, 'rpm', snap.maxTurboSpeedRpm, '>')] : []),
      ],
      effects: ['turbo-damage', 'power-loss', 'engine-stopped'], healthAfterPercent: null,
    },
    {
      ruleId: 'OVERSPEED_VALVE_AND_ROD_DAMAGE',
      active: phys.rpm > overspeedThreshold,
      partId: weakestSlot ? firstPartId(parts, weakestSlot) : null, slot: weakestSlot,
      whatBroke: weakestSlot ?? 'valvulas-e-bielas',
      causingReading: reading('rpm', phys.rpm, 'rpm', overspeedThreshold, '>'),
      secondaryReadings: [
        reading('rpmLimitRpm', session.effectiveMap.rpmLimitRpm, 'rpm', session.effectiveMap.rpmLimitRpm, '=='),
        reading('minCriticalMaxRpm', snap.minCriticalMaxRpm, 'rpm', snap.minCriticalMaxRpm, '=='),
      ],
      effects: ['valve-damage', 'bearing-damage'], healthAfterPercent: null,
    },
    {
      ruleId: 'DETONATION_PISTON_RING_DAMAGE',
      active: phys.knock01 >= DYNO_THRESHOLDS.knockFailure01,
      partId: firstPartId(parts, 'pistons'), slot: 'pistons', whatBroke: 'pistoes',
      causingReading: reading('knockIndicator01', phys.knock01, '01', DYNO_THRESHOLDS.knockFailure01, '>='),
      secondaryReadings: [
        reading('ignitionAdvanceDegBtdc', phys.advanceDegBtdc, '° APMS', phys.mbtDeg, '>'),
        reading('afr', phys.afr, 'AFR', phys.afr, '=='),
        ...(phys.boostAbs != null ? [reading('boostBarAbs', phys.boostAbs, 'bar abs', phys.boostAbs, '==')] : []),
        reading('effectiveCompressionRatio', phys.effectiveCr, ':1', phys.effectiveCr, '=='),
        reading('coolantTemperatureC', phys.coolantC, '°C', phys.coolantC, '=='),
        reading('chargeTempC', phys.chargeTempC, '°C', phys.chargeTempC, '=='),
      ],
      effects: ['piston-damage', 'power-loss', 'overheating'], healthAfterPercent: null,
    },
    {
      ruleId: 'OIL_PRESSURE_LOW_BEARING_STARVATION',
      active: phys.oilPressureBar < phys.oilMinBar,
      partId: firstPartId(parts, 'rod-bearings'), slot: 'rod-bearings', whatBroke: 'bronzinas',
      causingReading: reading('oilPressureBar', phys.oilPressureBar, 'bar', phys.oilMinBar, '<'),
      secondaryReadings: [reading('rpm', phys.rpm, 'rpm', phys.rpm, '==')],
      effects: ['bearing-damage', 'engine-seizure'], healthAfterPercent: null,
    },
    {
      ruleId: 'OVERHEAT_HEAD_GASKET_FAILURE',
      active: phys.coolantC >= snap.criticalCoolantC || phys.oilTempC >= snap.criticalOilTempC,
      partId: firstPartId(parts, 'head-gasket'), slot: 'head-gasket', whatBroke: 'junta-do-cabecote',
      causingReading: overheatCoolantRatio >= overheatOilRatio
        ? reading('coolantTemperatureC', phys.coolantC, '°C', snap.criticalCoolantC, '>=')
        : reading('oilTemperatureC', phys.oilTempC, '°C', snap.criticalOilTempC, '>='),
      secondaryReadings: [
        reading('coolantTemperatureC', phys.coolantC, '°C', snap.criticalCoolantC, '>='),
        reading('oilTemperatureC', phys.oilTempC, '°C', snap.criticalOilTempC, '>='),
      ],
      effects: ['head-gasket-blowout', 'overheating', 'engine-stopped'], healthAfterPercent: null,
    },
    {
      ruleId: 'EXHAUST_OVERTEMPERATURE_DAMAGE',
      active: phys.egtC >= snap.criticalEgtC,
      partId: firstPartId(parts, 'exhaust-system'), slot: 'exhaust-system', whatBroke: 'sistema-de-escape',
      causingReading: reading('exhaustGasTemperatureC', phys.egtC, '°C', snap.criticalEgtC, '>='),
      secondaryReadings: [reading('rpm', phys.rpm, 'rpm', phys.rpm, '==')],
      effects: ['turbo-damage', 'power-loss', 'engine-stopped'], healthAfterPercent: null,
    },
    {
      ruleId: 'VALVE_FLOAT_SPRING_INSUFFICIENT',
      active: phys.rpm > snap.springLimitRpm || bindActive,
      partId: firstPartId(parts, 'valve-springs'), slot: 'valve-springs', whatBroke: 'molas-de-valvula',
      causingReading: bindActive && !(phys.rpm > snap.springLimitRpm)
        ? reading('springAvailableTravelMm', snap.springBindTravelMm ?? 0, 'mm', snap.springMaxLiftMm, '<=')
        : reading('rpm', phys.rpm, 'rpm', snap.springLimitRpm, '>'),
      secondaryReadings: [
        reading('springLimitRpm', snap.springLimitRpm, 'rpm', snap.springLimitRpm, '=='),
        ...(snap.springBindTravelMm != null ? [reading('springAvailableTravelMm', snap.springBindTravelMm, 'mm', snap.springMaxLiftMm, '<=')] : []),
      ],
      effects: ['valve-damage', 'power-loss'], healthAfterPercent: null,
    },
    {
      ruleId: 'RING_BUTT_SEIZURE',
      active: snap.topRingEndGapMm < snap.topRingHardMinMm && phys.oilTempC > DYNO_THRESHOLDS.ringButtOilTempMinC,
      partId: firstPartId(parts, 'piston-rings'), slot: 'piston-rings', whatBroke: 'aneis-do-pistao',
      causingReading: reading('topRingEndGapMm', snap.topRingEndGapMm, 'mm', snap.topRingHardMinMm, '<'),
      secondaryReadings: [reading('oilTemperatureC', phys.oilTempC, '°C', DYNO_THRESHOLDS.ringButtOilTempMinC, '>')],
      effects: ['piston-damage', 'power-loss'], healthAfterPercent: null,
    },
    {
      ruleId: 'PISTON_BORE_SCORING',
      active: snap.pistonToBoreMm < snap.pistonToBoreSafeMinMm && phys.coolantC >= DYNO_THRESHOLDS.pistonScoringCoolantMinC,
      partId: firstPartId(parts, 'pistons'), slot: 'pistons', whatBroke: 'pistoes',
      causingReading: reading('pistonToBoreMm', snap.pistonToBoreMm, 'mm', snap.pistonToBoreSafeMinMm, '<'),
      secondaryReadings: [reading('coolantTemperatureC', phys.coolantC, '°C', DYNO_THRESHOLDS.pistonScoringCoolantMinC, '>=')],
      effects: ['piston-damage', 'power-loss'], healthAfterPercent: null,
    },
    {
      ruleId: 'ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE',
      active: phys.vibrationMmS >= DYNO_THRESHOLDS.vibrationCriticalMmS && snap.rodCapsNm < snap.rodSafeMinNm,
      partId: firstPartId(parts, 'rod-bearings'), slot: 'rod-bearings', whatBroke: 'bronzinas-de-biela',
      causingReading: reading('vibrationMmS', phys.vibrationMmS, 'mm/s', DYNO_THRESHOLDS.vibrationCriticalMmS, '>='),
      secondaryReadings: [reading('rodCapsNm', snap.rodCapsNm, 'Nm', snap.rodSafeMinNm, '<')],
      effects: ['bearing-damage', 'vibration-increase', 'power-loss'], healthAfterPercent: null,
    },
    {
      ruleId: 'VIBRATION_EXCESS_DAMAGE',
      active: phys.vibrationMmS >= DYNO_THRESHOLDS.vibrationCriticalMmS,
      partId: firstPartId(parts, 'main-bearings'), slot: 'main-bearings', whatBroke: 'bronzinas',
      causingReading: reading('vibrationMmS', phys.vibrationMmS, 'mm/s', DYNO_THRESHOLDS.vibrationCriticalMmS, '>='),
      secondaryReadings: [reading('rpm', phys.rpm, 'rpm', phys.rpm, '==')],
      effects: ['bearing-damage', 'vibration-increase', 'power-loss'], healthAfterPercent: null,
    },
    {
      ruleId: 'PISTON_VALVE_CONTACT',
      active: snap.pistonValveClearanceMm != null && snap.pistonValveClearanceMm < 1.0,
      partId: firstPartId(parts, 'cylinder-head'), slot: 'cylinder-head', whatBroke: 'valvulas-cabecote',
      causingReading: reading('pistonToValveClearanceMm', snap.pistonValveClearanceMm ?? 0, 'mm', 1.0, '<'),
      secondaryReadings: [],
      effects: ['valve-damage', 'piston-damage'], healthAfterPercent: null,
    },
  ];

  const advanced = advanceFailureConditionsByTicks(session.conditionActiveTicks, conditions, {
    tick: globalTick,
    durationsTicks: DYNO_FAILURE_DURATIONS_TICKS,
    stepSeconds: DYNO_STEP_SECONDS,
    context: 'dyno',
    stepId: null,
    sequenceBase: session.events.length,
  });
  session.conditionActiveTicks = advanced.activeTicks;

  const tickEvents: DynoFailureEvent[] = advanced.events.map((e) => {
    const activeTicks = advanced.activeTicks[e.ruleId] ?? 0;
    return {
      ...e,
      ruleId: e.ruleId,
      why: e.ruleId,
      context: 'dyno' as const,
      stepId: null,
      dynoElapsedTicks: elapsed,
      conditionActiveTicks: activeTicks,
      conditionDurationSec: activeTicks * DYNO_STEP_SECONDS,
    };
  });

  // Regra 13 — fadiga: uma por peça crítica que cruzou health ≤ 0 neste tick (§8).
  if (fatigueCrossed.length > 0) session.conditionActiveTicks['FATIGUE_HEALTH_EXHAUSTED'] = 1;
  for (const { part, healthBefore } of fatigueCrossed) {
    const category = partCategory(part.slot);
    const effects: FailureEvent['effects'] =
      category === 'rotativo' ? ['bearing-damage', 'engine-seizure']
      : category === 'turbo' ? ['turbo-damage', 'engine-stopped']
      : part.slot === 'head-gasket' ? ['head-gasket-blowout', 'overheating', 'engine-stopped']
      : part.slot === 'cylinder-head' ? ['power-loss', 'overheating']
      : (part.slot === 'intake-valves' || part.slot === 'exhaust-valves' || part.slot === 'valve-springs')
        ? ['valve-damage', 'power-loss']
        : ['power-loss'];
    const base = createFailureEvent({
      ruleId: 'FATIGUE_HEALTH_EXHAUSTED',
      context: 'dyno',
      stepId: null,
      tick: globalTick,
      sequence: session.events.length + tickEvents.length,
      partId: part.id,
      slot: part.slot,
      whatBroke: part.cylinderIndex != null ? `${part.slot}-cil-${part.cylinderIndex + 1}` : part.slot,
      causingReading: reading('healthPercent', part.healthPercent, '%', 0, '<='),
      secondaryReadings: [reading('healthPercentBeforeTick', healthBefore, '%', healthBefore, '==')],
      conditionDurationSec: 0,
      effects,
      healthAfterPercent: part.healthPercent,
    });
    tickEvents.push({
      ...base,
      context: 'dyno' as const,
      stepId: null,
      dynoElapsedTicks: elapsed,
      conditionActiveTicks: 1,
      conditionDurationSec: 1 * DYNO_STEP_SECONDS,
    });
  }
  for (const ev of tickEvents) session.events.push(ev);

  // Estado físico do fim do tick.
  session.rpmActual = phys.rpm;
  session.boostBarAbs = phys.intakeAbs;
  session.chargeTempC = phys.chargeTempC;
  session.coolantTemperatureC = phys.coolantC;
  session.oilTemperatureC = phys.oilTempC;
  session.exhaustGasTemperatureC = phys.egtC;
  session.knockIndicator01 = phys.knock01;
  session.oilPressureBar = phys.oilPressureBar;
  session.vibrationMmS = phys.vibrationMmS;

  // Peaks sobre TODOS os ticks (§9.2); 1º tick força os pontos-base.
  const force = elapsed === 0;
  const peaks = session.peaks;
  const upd = (cur: DynoPeaks[keyof DynoPeaks], point: NonNullable<DynoPeaks[keyof DynoPeaks]>): NonNullable<DynoPeaks[keyof DynoPeaks]> =>
    force || cur == null || point.value > cur.value ? point : cur;
  peaks.peakPower = upd(peaks.peakPower, { value: phys.powerKw, powerKw: phys.powerKw, powerHp: phys.powerHp, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['peakPower'];
  peaks.peakTorque = upd(peaks.peakTorque, { value: phys.torqueNm, torqueNm: phys.torqueNm, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['peakTorque'];
  peaks.maxRpm = upd(peaks.maxRpm, { value: phys.rpm, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxRpm'];
  if (phys.boostAbs != null) peaks.maxBoostBarAbs = upd(peaks.maxBoostBarAbs, { value: phys.boostAbs, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxBoostBarAbs'];
  if (phys.turboSpeedRpm != null) peaks.maxTurboSpeedRpm = upd(peaks.maxTurboSpeedRpm, { value: phys.turboSpeedRpm, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxTurboSpeedRpm'];
  peaks.maxCoolantC = upd(peaks.maxCoolantC, { value: phys.coolantC, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxCoolantC'];
  peaks.maxOilTempC = upd(peaks.maxOilTempC, { value: phys.oilTempC, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxOilTempC'];
  peaks.maxEgtC = upd(peaks.maxEgtC, { value: phys.egtC, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxEgtC'];
  peaks.maxKnock01 = upd(peaks.maxKnock01, { value: phys.knock01, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxKnock01'];
  peaks.maxVibrationMmS = upd(peaks.maxVibrationMmS, { value: phys.vibrationMmS, rpm: phys.rpm, elapsedTicks: elapsed, globalTick }) as DynoPeaks['maxVibrationMmS'];
  if (force || phys.oilPressureBar < peaks.minOilPressure.value) {
    peaks.minOilPressure = { value: phys.oilPressureBar, rpm: phys.rpm, elapsedTicks: elapsed, globalTick };
  }

  // Warnings agregados (§8) — nunca abortam.
  const W = DYNO_WARNING_THRESHOLDS;
  if (phys.knock01 >= W.knockIndicator01) upsertWarning(session, 'DYNO_WARN_KNOCK_HIGH', null, 'knockIndicator01', phys.knock01, '01', W.knockIndicator01, elapsed, globalTick, 'max');
  if (phys.coolantC >= W.coolantWarningC) upsertWarning(session, 'DYNO_WARN_COOLANT_HIGH', 'cooling-system', 'coolantTemperatureC', phys.coolantC, '°C', W.coolantWarningC, elapsed, globalTick, 'max');
  if (phys.oilTempC >= W.oilTemperatureWarningC) upsertWarning(session, 'DYNO_WARN_OIL_TEMP_HIGH', 'oil-pump', 'oilTemperatureC', phys.oilTempC, '°C', W.oilTemperatureWarningC, elapsed, globalTick, 'max');
  if (snap.isTurbo && snap.criticalBoostBarAbs != null && phys.boostAbs != null && phys.boostAbs >= W.boostRatioOfCritical * snap.criticalBoostBarAbs) {
    upsertWarning(session, 'DYNO_WARN_BOOST_NEAR_LIMIT', 'turbocharger', 'boostBarAbs', phys.boostAbs, 'bar abs', W.boostRatioOfCritical * snap.criticalBoostBarAbs, elapsed, globalTick, 'max');
  }
  if (phys.vibrationMmS >= W.vibrationWarningMmS) upsertWarning(session, 'DYNO_WARN_VIBRATION_HIGH', null, 'vibrationMmS', phys.vibrationMmS, 'mm/s', W.vibrationWarningMmS, elapsed, globalTick, 'max');
  if (phys.egtC >= W.egtRatioOfCritical * snap.criticalEgtC) upsertWarning(session, 'DYNO_WARN_EGT_NEAR_LIMIT', 'exhaust-system', 'exhaustGasTemperatureC', phys.egtC, '°C', W.egtRatioOfCritical * snap.criticalEgtC, elapsed, globalTick, 'max');
  if (phys.oilPressureBar < W.oilPressureRatioOfMin * phys.oilMinBar) {
    upsertWarning(session, 'DYNO_WARN_OIL_PRESSURE_NEAR_MIN', 'oil-pump', 'oilPressureBar', phys.oilPressureBar, 'bar', W.oilPressureRatioOfMin * phys.oilMinBar, elapsed, globalTick, 'min');
  }

  // Amostra (§9.1): stride, forçada no tick de falha e no último planejado.
  let worstHealth = 100;
  for (const p of parts) if (criticalSet.has(p.slot) && p.healthPercent < worstHealth) worstHealth = p.healthPercent;
  const sample: DynoSample = {
    globalTick,
    elapsedTicks: elapsed,
    mode: cfg.mode,
    phase: phaseInfo.phase,
    rpmCmdRpm: phaseInfo.rpmCmdRpm,
    rpm: phys.rpm,
    torqueNm: phys.torqueNm,
    powerKw: phys.powerKw,
    powerHp: phys.powerHp,
    bmepNetBar: phys.netBmepBar,
    bmepFrictionBar: phys.frictionBmepBar,
    intakePressureBarAbs: phys.intakeAbs,
    boostBarAbs: phys.boostAbs,
    turboSpeedRpm: phys.turboSpeedRpm,
    chargeTempC: phys.chargeTempC,
    afr: phys.afr,
    ignitionAdvanceDegBtdc: phys.advanceDegBtdc,
    knockIndicator01: phys.knock01,
    coolantTemperatureC: phys.coolantC,
    oilTemperatureC: phys.oilTempC,
    exhaustGasTemperatureC: phys.egtC,
    oilPressureBar: phys.oilPressureBar,
    vibrationMmS: phys.vibrationMmS,
    meanPistonSpeedMPerS: phys.meanPistonSpeedMPerS,
    fuelRateLPerHour: phys.fuelRateLPerHour,
    fuelUsedL: session.fuelUsedL,
    engineLoad01: cfg.engineLoad01,
    healthFactor01: healthFactor,
    worstPartHealthPercent: worstHealth,
    worstWearRatePercentPerHour: worstWearRate,
  };
  session.lastTickSample = sample;
  const isLastPlanned = elapsed === session.totalPlannedTicks - 1;
  const storeSample = elapsed % cfg.sampleStrideTicks === 0 || tickEvents.length > 0 || isLastPlanned;
  if (storeSample) session.samples.push(sample);

  session.nextElapsedTicks = elapsed + 1;
  session.phase = phaseInfo.phase;
  session.cycleIndex = phaseInfo.cycleIndex;
  if (tickEvents.length > 0) {
    session.done = true;
    session.outcome = 'failed';
  } else if (session.nextElapsedTicks >= session.totalPlannedTicks) {
    session.done = true;
    session.outcome = 'completed';
  }
  return {
    session,
    sample: storeSample ? sample : undefined,
    events: tickEvents,
    done: session.done,
    outcome: session.outcome,
  };
}

// ---------------------------------------------------------------------------
// Finalize (§10.3/§10.4) e run síncrono
// ---------------------------------------------------------------------------

const OIL_CIRCUIT_SLOTS: ReadonlySet<string> = new Set([
  'crankshaft', 'main-bearings', 'rod-bearings', 'oil-pump', 'oil-pan', 'oil-cooler',
]);
const BOOST_CIRCUIT_SLOTS: ReadonlySet<string> = new Set([
  'turbocharger', 'intercooler', 'wastegate', 'intake-system',
]);

export interface FinalizeDynoResult {
  assemblyAfter: EngineAssemblyState;
  result: DynoResult;
}

export function finalizeDynoSession(session: DynoSessionState): FinalizeDynoResult {
  if (!session.done) {
    session.outcome = session.nextElapsedTicks >= session.totalPlannedTicks ? 'completed' : 'aborted-operator';
    session.done = true;
  }
  const outcome: DynoOutcome = session.outcome ?? 'aborted-operator';
  const totalTicksExecuted = session.nextElapsedTicks;
  const snap = session.physicsSnapshot;

  // Amostra final sempre existe na última fase executada (§9.1).
  if (totalTicksExecuted > 0 && session.lastTickSample) {
    const last = session.samples[session.samples.length - 1];
    if (!last || last.elapsedTicks !== session.lastTickSample.elapsedTicks) {
      session.samples.push({ ...session.lastTickSample });
    }
  }

  const updatedParts: PartInstance[] = session.partsWorking.map((p) => {
    const init = session.initialCountersByPartId[p.id];
    const operated = init != null && (p.operatingHours - init.operatingHours > 0 || p.mechanicalCycles - init.mechanicalCycles > 0);
    let condition = p.condition;
    if (p.condition !== 'failed') {
      if (p.healthPercent <= 0) condition = 'failed';
      else if (p.healthPercent < DYNO_DAMAGED_HEALTH_THRESHOLD_PERCENT || p.assemblyDamagePercent >= 50) condition = 'damaged';
      else if (operated) condition = 'used';
    }
    return {
      ...p,
      condition,
      attributes: { ...p.attributes },
      measuredClearancesMm: { ...p.measuredClearancesMm },
    };
  });

  const hasTicks = totalTicksExecuted > 0;
  const finalRuntimeByPartId: Record<string, PartRuntimeState> = {};
  for (const p of updatedParts) {
    const wEgt = DYNO_PART_TEMP_EGT_WEIGHT[p.slot] ?? 0;
    const temperatureC = hasTicks ? session.coolantTemperatureC * (1 - wEgt) + session.exhaustGasTemperatureC * wEgt : null;
    let pressureBarAbs: number | null = null;
    if (hasTicks) {
      if (OIL_CIRCUIT_SLOTS.has(p.slot)) pressureBarAbs = session.oilPressureBar;
      else if (BOOST_CIRCUIT_SLOTS.has(p.slot)) pressureBarAbs = session.boostBarAbs;
    }
    finalRuntimeByPartId[p.id] = {
      partId: p.id,
      temperatureC,
      pressureBarAbs,
      loadFactor01: hasTicks ? (session.lastLoadFactorByPartId[p.id] ?? null) : null,
      vibrationMmS: hasTicks ? session.vibrationMmS : null,
      wearPercentPerHourLastTick: hasTicks ? (session.lastWearRatePercentPerHourByPartId[p.id] ?? null) : null,
    };
  }

  const healthChanges: DynoPartHealthChange[] = updatedParts.map((p) => {
    const before = session.initialHealthByPartId[p.id] ?? p.healthPercent;
    const init = session.initialCountersByPartId[p.id] ?? { operatingHours: p.operatingHours, mechanicalCycles: p.mechanicalCycles, thermalCycles: p.thermalCycles };
    return {
      partId: p.id,
      slot: p.slot,
      cylinderIndex: p.cylinderIndex,
      bankIndex: p.bankIndex,
      healthBeforePercent: before,
      healthAfterPercent: p.healthPercent,
      wearPercent: Math.max(0, before - p.healthPercent),
      operatingHoursDelta: p.operatingHours - init.operatingHours,
      mechanicalCyclesDelta: p.mechanicalCycles - init.mechanicalCycles,
      thermalCyclesDelta: p.thermalCycles - init.thermalCycles,
    };
  });

  const result: DynoResult = {
    id: session.config.id,
    mode: session.config.mode,
    outcome,
    startTick: session.startTick,
    endTickExclusive: session.startTick + totalTicksExecuted,
    totalPlannedTicks: session.totalPlannedTicks,
    totalTicksExecuted,
    samples: session.samples.map((s) => ({ ...s })),
    events: session.events.map((e) => ({
      ...e,
      causingReading: { ...e.causingReading },
      secondaryReadings: e.secondaryReadings.map((r) => ({ ...r })),
      effects: [...e.effects],
    })),
    primaryFailureEventId: session.events.length > 0 ? session.events[0].id : null,
    peaks: clonePeaks(session.peaks),
    fuelUsedL: session.fuelUsedL,
    totalRevolutions: session.totalRevolutions,
    operatingHoursDelta: totalTicksExecuted / 216000,
    healthChanges,
    updatedParts: updatedParts.map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } })),
    finalRuntimeByPartId: JSON.parse(JSON.stringify(finalRuntimeByPartId)) as Record<string, PartRuntimeState>,
    warnings: session.warnings.map((w) => ({ ...w })),
    effectiveMap: { ...session.effectiveMap },
    compressionRatioUsed: snap.compressionRatioUsed,
    compressionRatioSource: snap.compressionRatioSource,
    displacementCc: snap.displacementCc,
  };

  const assemblyAfter = applyResultToAssembly(session, result);
  return { assemblyAfter, result };
}

/** Aplica o resultado à cópia pura do assembly guardada na sessão (§10.3). */
function applyResultToAssembly(session: DynoSessionState, result: DynoResult): EngineAssemblyState {
  if (!session.assemblySnapshot) {
    throw new Error('finalizeDynoSession: sessão sem assemblySnapshot; crie a sessão com createDynoSession(assembly, config, catalogue)');
  }
  return buildAssemblyAfter(session.assemblySnapshot, session, result);
}

function buildAssemblyAfter(
  original: EngineAssemblyState,
  session: DynoSessionState,
  result: DynoResult,
): EngineAssemblyState {
  const timers: Partial<Record<string, number>> = {};
  for (const ruleId of Object.keys(DYNO_FAILURE_DURATIONS_TICKS)) {
    const ticks = session.conditionActiveTicks[ruleId as keyof typeof DYNO_FAILURE_DURATIONS_TICKS] ?? 0;
    timers[ruleId] = ticks * DYNO_STEP_SECONDS;
  }
  const dynoEventsAsF1: FailureEvent[] = result.events.map((e) => ({
    id: e.id,
    ruleId: e.ruleId,
    context: 'dyno',
    stepId: null,
    tick: e.tick,
    partId: e.partId,
    slot: e.slot,
    whatBroke: e.whatBroke,
    why: e.ruleId,
    causingReading: { ...e.causingReading },
    secondaryReadings: e.secondaryReadings.map((r) => ({ ...r })),
    conditionDurationSec: e.conditionDurationSec,
    effects: [...e.effects],
    healthAfterPercent: e.healthAfterPercent,
  }));
  const hasTicks = result.totalTicksExecuted > 0;
  return {
    ...original,
    engine: JSON.parse(JSON.stringify(original.engine)) as EngineAssemblyState['engine'],
    tick: result.endTickExclusive,
    completedSteps: [...original.completedSteps],
    parts: result.updatedParts.map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } })),
    appliedTorques: original.appliedTorques.map((t) => ({ ...t })),
    reworkRequiredSteps: [...original.reworkRequiredSteps],
    runtimeByPartId: JSON.parse(JSON.stringify(result.finalRuntimeByPartId)) as Record<string, PartRuntimeState>,
    engineRuntime: {
      status: result.outcome === 'failed' ? 'failed' : 'assembled',
      rpm: null,
      oilPressureBar: hasTicks ? session.oilPressureBar : original.engineRuntime.oilPressureBar,
      oilTemperatureC: hasTicks ? session.oilTemperatureC : original.engineRuntime.oilTemperatureC,
      coolantTemperatureC: hasTicks ? session.coolantTemperatureC : original.engineRuntime.coolantTemperatureC,
      boostBarAbs: null,
      vibrationMmS: hasTicks ? session.vibrationMmS : original.engineRuntime.vibrationMmS,
      knockIndicator01: hasTicks ? session.knockIndicator01 : original.engineRuntime.knockIndicator01,
      conditionTimersSec: timers as EngineAssemblyState['engineRuntime']['conditionTimersSec'],
    },
    failureEvents: [...original.failureEvents.map((e) => ({ ...e, causingReading: { ...e.causingReading }, secondaryReadings: e.secondaryReadings.map((r) => ({ ...r })), effects: [...e.effects] })), ...dynoEventsAsF1],
    lastValidation: original.lastValidation ? JSON.parse(JSON.stringify(original.lastValidation)) as ValidationResult : null,
  };
}

export type RunDynoTestResult =
  | { assemblyAfter: EngineAssemblyState; result: DynoResult }
  | { validation: DynoConfigValidation };

export function runDynoTest(
  assembly: EngineAssemblyState,
  config: DynoTestConfig,
  catalogue?: DynoCatalogueInput,
): RunDynoTestResult {
  const created = createDynoSession(assembly, config, catalogue);
  if (!created.ok) return { validation: created.validation };
  let session = created.session;
  while (!session.done) {
    session = stepDynoSession(session).session;
  }
  const { assemblyAfter, result } = finalizeDynoSession(session);
  return { assemblyAfter, result };
}

/** Ordem de emissão das regras (reexportado do contrato p/ conveniência). */
export { DYNO_FAILURE_RULE_ORDER, DYNO_CRITICAL_RPM_SLOTS };
