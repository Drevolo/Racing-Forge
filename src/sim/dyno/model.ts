/**
 * Racing Forge — F2 Dyno: modelo físico MVP determinístico (spec §3–§7).
 *
 * Pipeline por tick (§6, ordem fixa): rotação (lag) → boost/carga → avanço/AFR →
 * BMEP/torque/potência → consumo → knock → térmica → pressão de óleo → vibração.
 * Somente + - * / min/max/clamp e tabelas lineares (§2/DYN-D4). Sem RNG/relógio.
 * Coeficientes: constantes TODO_BALANCEAMENTO do contrato (`./contracts`).
 */
import {
  ADJUSTMENT_RANGES,
  FAILURE_CONDITION_THRESHOLDS,
  MINIMUM_LIMITS,
  type EngineAssemblyState,
  type EngineDerivedMetrics,
  type EngineSpec,
  type PartDefinition,
  type PartInstance,
  type PartSlotId,
} from '../engine/contracts';
import { comparePartInstances } from '../engine/derived';
import { resolvePistonValveClearanceMm, resolveSpringBind } from '../engine/failures';
import {
  DYNO_AFR_POWER_FACTOR_TABLE,
  DYNO_ATMOSPHERIC_BAR,
  DYNO_BASE_BSFC_G_PER_KWH,
  DYNO_BASE_GROSS_BMEP_BAR,
  DYNO_BOOST_LAG_TAU_SEC,
  DYNO_BENCH_RADIATOR_MULTIPLIER,
  DYNO_BOOST_LIMIT_SLOTS,
  DYNO_COMPRESSION_FACTOR_TABLE,
  DYNO_COOLANT_HEAT_FRACTION,
  DYNO_CRITICAL_RPM_SLOTS,
  DYNO_FALLBACK_ATTRIBUTES,
  DYNO_FUEL_DENSITY_G_PER_L,
  DYNO_HP_PER_KW,
  DYNO_IGNITION_FACTOR_TABLE,
  DYNO_KNOCK,
  DYNO_MBT_BASE_DEG,
  DYNO_OIL_LAG_TAU_SEC,
  DYNO_EGT_LAG_TAU_SEC,
  DYNO_KNOCK_LAG_TAU_SEC,
  DYNO_OIL_PRESSURE_MIN_TABLE,
  DYNO_REFERENCE_BOOST_BAR_ABS,
  DYNO_RPM_LAG_TAU_SEC,
  DYNO_STEP_SECONDS,
  DYNO_THRESHOLDS,
  DYNO_TORQUE_NM_PER_BMEP_BAR_LITER,
  type DynoCommonConfig,
  type DynoEffectiveMap,
  type DynoMapOverrides,
  type DynoPhase,
  type DynoPhysicsSnapshot,
  type DynoTestConfig,
  type DynoWarning,
} from './contracts';
import { clamp, interpLinearTable, isFiniteNumber, lagStep, maxZero } from './math';

// ---------------------------------------------------------------------------
// Mapa efetivo (§5) e limites/snapshot (§3.1)
// ---------------------------------------------------------------------------

export function buildEffectiveMap(spec: EngineSpec, overrides: DynoMapOverrides): DynoEffectiveMap {
  const turbo = spec.layout === 'turbo-1.5';
  const ign = spec.adjustments.ignitionAndFuel;
  const boostTarget = turbo ? (overrides.boostTargetBarAbs ?? spec.adjustments.turbo.boostTargetBarAbs) : null;
  const wastegateGauge = turbo
    ? (overrides.wastegateCrackingPressureBarGauge ?? spec.adjustments.turbo.wastegateCrackingPressureBarGauge)
    : null;
  return {
    peakPowerAfrTarget: overrides.peakPowerAfrTarget ?? ign.peakPowerAfrTarget,
    advanceDegBtdcAt3000Rpm: ign.advanceDegBtdcAt3000Rpm + (overrides.advanceOffsetDegBtdc ?? 0),
    advanceSlopeDegPer1000Rpm: ign.advanceSlopeDegPer1000Rpm,
    maxAdvanceDegBtdc: overrides.maxAdvanceDegBtdc ?? ign.maxAdvanceDegBtdc,
    retardPerBarAboveReferenceBoost: overrides.retardPerBarAboveReferenceBoost ?? ign.retardPerBarAboveReferenceBoost,
    boostTargetBarAbs: boostTarget,
    wastegateCrackingPressureBarGauge: wastegateGauge,
    wastegateCrackingBarAbs: wastegateGauge != null && isFiniteNumber(wastegateGauge) ? wastegateGauge + DYNO_ATMOSPHERIC_BAR : null,
    maxBoostProtectionBarAbs: turbo
      ? (overrides.maxBoostProtectionBarAbs ?? spec.adjustments.turbo.maxBoostProtectionBarAbs)
      : null,
    rpmLimitRpm: overrides.rpmLimitRpm ?? spec.adjustments.rpmLimitRpm,
  };
}

export interface PhysicsSnapshotResult {
  snapshot: DynoPhysicsSnapshot;
  fallbackWarnings: DynoWarning[];
}

export function buildPhysicsSnapshot(
  assembly: EngineAssemblyState,
  catalogueById: ReadonlyMap<string, PartDefinition>,
  effectiveMap: DynoEffectiveMap,
  derived: EngineDerivedMetrics,
  startTick: number,
): PhysicsSnapshotResult {
  const spec = assembly.engine;
  const turbo = spec.layout === 'turbo-1.5';
  const parts = [...assembly.parts].sort(comparePartInstances);
  const warnings: DynoWarning[] = [];
  const warnFallback = (slot: PartSlotId, field: string, value: number, unit: string): void => {
    warnings.push({
      code: 'DYNO_ATTR_FALLBACK_USED',
      slot,
      metric: `attributes.${field}`,
      firstElapsedTicks: 0,
      firstGlobalTick: startTick,
      maxValue: value,
      unit,
      threshold: 0,
    });
  };

  const firstPart = (slot: PartSlotId): PartInstance | null => parts.find((p) => p.slot === slot) ?? null;
  const defOfPart = (p: PartInstance | null): PartDefinition | null =>
    p ? (catalogueById.get(p.definitionId) ?? null) : null;
  const defForSlot = (slot: PartSlotId): PartDefinition | null => {
    const fromPart = defOfPart(firstPart(slot));
    if (fromPart) return fromPart;
    const defId = spec.selectedPartDefinitionIds[slot];
    return defId !== undefined ? (catalogueById.get(defId) ?? null) : null;
  };
  const instAttr = (slot: PartSlotId, field: string): number | null => {
    const v = (firstPart(slot)?.attributes as Record<string, unknown> | undefined)?.[field];
    return isFiniteNumber(v) ? v : null;
  };
  const defAttr = (slot: PartSlotId, field: string): number | null => {
    const v = (defForSlot(slot)?.attributes as Record<string, unknown> | undefined)?.[field];
    return isFiniteNumber(v) ? v : null;
  };
  const resolveAttr = (
    slot: PartSlotId,
    field: string,
    fallback: number,
    unit: string,
  ): number => {
    const v = instAttr(slot, field) ?? defAttr(slot, field);
    if (v != null) return v;
    warnFallback(slot, field, fallback, unit);
    return fallback;
  };
  const defLimit = (
    slot: PartSlotId,
    field: 'maxRpm' | 'maxPressureBarAbs' | 'maxTemperatureC',
  ): number | null => {
    const v = defForSlot(slot)?.[field];
    return isFiniteNumber(v) ? v : null;
  };

  // Limites efetivos (§3.1) — ordem canônica de slots, desempate pela 1ª ocorrência.
  let minCriticalMaxRpm: number | null = null;
  let weakestRpmSlot: PartSlotId | null = null;
  for (const slot of DYNO_CRITICAL_RPM_SLOTS) {
    const v = defLimit(slot, 'maxRpm');
    if (v != null && (minCriticalMaxRpm == null || v < minCriticalMaxRpm)) {
      minCriticalMaxRpm = v;
      weakestRpmSlot = slot;
    }
  }
  if (minCriticalMaxRpm == null) minCriticalMaxRpm = effectiveMap.rpmLimitRpm;

  // Atributos resolvidos na ordem fixa abaixo (fallback sempre registrado).
  const intakeValveDiameterMm = resolveAttr('intake-valves', 'valveHeadDiameterMm', DYNO_FALLBACK_ATTRIBUTES.intakeValveHeadDiameterMm, 'mm');
  const compressorEfficiency01 = turbo
    ? resolveAttr('turbocharger', 'compressorEfficiency01', DYNO_FALLBACK_ATTRIBUTES.compressorEfficiency01, '01')
    : DYNO_FALLBACK_ATTRIBUTES.compressorEfficiency01;
  const intercoolerEffectiveness01 = turbo
    ? resolveAttr('intercooler', 'intercoolerEffectiveness01', DYNO_FALLBACK_ATTRIBUTES.intercoolerEffectiveness01, '01')
    : DYNO_FALLBACK_ATTRIBUTES.intercoolerEffectiveness01;
  const maxTurboSpeedRpm = turbo
    ? resolveAttr('turbocharger', 'turboMaxSpeedRpm', DYNO_FALLBACK_ATTRIBUTES.turboMaxSpeedRpm, 'rpm')
    : null;
  // criticalEgt: atributo do escape > maxTemperatureC da definição > fallback por layout.
  let criticalEgtC: number;
  const egtAttr = instAttr('exhaust-system', 'exhaustMaxTemperatureC') ?? defAttr('exhaust-system', 'exhaustMaxTemperatureC');
  if (egtAttr != null) {
    criticalEgtC = egtAttr;
  } else {
    const defTemp = defLimit('exhaust-system', 'maxTemperatureC');
    if (defTemp != null) {
      criticalEgtC = defTemp;
    } else {
      criticalEgtC = turbo ? DYNO_FALLBACK_ATTRIBUTES.exhaustMaxTemperatureTurboC : DYNO_FALLBACK_ATTRIBUTES.exhaustMaxTemperatureNaC;
      warnFallback('exhaust-system', 'exhaustMaxTemperatureC', criticalEgtC, '°C');
    }
  }
  const oilPumpFlow = resolveAttr('oil-pump', 'oilPumpFlowLPerMinAt8000Rpm', DYNO_FALLBACK_ATTRIBUTES.oilPumpFlowLPerMinAt8000Rpm, 'L/min');
  const radiatorCapacityKw = resolveAttr('cooling-system', 'radiatorCapacityKw', DYNO_FALLBACK_ATTRIBUTES.radiatorCapacityKw, 'kW');
  const coolantCapacityL = resolveAttr('cooling-system', 'coolantCapacityL', DYNO_FALLBACK_ATTRIBUTES.coolantCapacityL, 'L');

  // Boost (§3.1/§6.1): teto de regime NÃO inclui a proteção; proteção é limiar de falha.
  let minBoostPressure: number | null = null;
  for (const slot of DYNO_BOOST_LIMIT_SLOTS) {
    const v = defLimit(slot, 'maxPressureBarAbs');
    if (v != null && (minBoostPressure == null || v < minBoostPressure)) minBoostPressure = v;
  }
  let boostCeilingAbs: number | null = null;
  let criticalBoostBarAbs: number | null = null;
  if (turbo) {
    const candidates: number[] = [];
    if (effectiveMap.boostTargetBarAbs != null && isFiniteNumber(effectiveMap.boostTargetBarAbs)) candidates.push(effectiveMap.boostTargetBarAbs);
    if (effectiveMap.wastegateCrackingBarAbs != null) candidates.push(effectiveMap.wastegateCrackingBarAbs + DYNO_THRESHOLDS.wastegateCreepBar);
    if (minBoostPressure != null) candidates.push(minBoostPressure);
    boostCeilingAbs = candidates.length > 0 ? Math.min(...candidates) : DYNO_ATMOSPHERIC_BAR;
    const critCandidates: number[] = [];
    if (effectiveMap.maxBoostProtectionBarAbs != null && isFiniteNumber(effectiveMap.maxBoostProtectionBarAbs)) {
      critCandidates.push(effectiveMap.maxBoostProtectionBarAbs);
    }
    if (minBoostPressure != null) critCandidates.push(minBoostPressure);
    criticalBoostBarAbs = critCandidates.length > 0 ? Math.min(...critCandidates) : null;
  }

  const coolingMaxTemp = defLimit('cooling-system', 'maxTemperatureC');
  const criticalCoolantC = coolingMaxTemp != null
    ? Math.min(FAILURE_CONDITION_THRESHOLDS.overheatCoolantCriticalC, coolingMaxTemp)
    : FAILURE_CONDITION_THRESHOLDS.overheatCoolantCriticalC;

  const cam = spec.adjustments.camAndValvetrain;
  const springLimitRpm = clamp(
    DYNO_THRESHOLDS.springLimitBaseRpm +
      cam.springSeatPressureN * DYNO_THRESHOLDS.springLimitPerN -
      maxZero(cam.liftIntakeMm + cam.liftExhaustMm - 23) * DYNO_THRESHOLDS.springLimitLiftPenaltyPerMm,
    DYNO_THRESHOLDS.springLimitMinRpm,
    DYNO_THRESHOLDS.springLimitMaxRpm,
  );
  const bind = resolveSpringBind(spec, catalogueById, parts);
  const pistonValveStatic = resolvePistonValveClearanceMm(spec, catalogueById, parts);
  let pistonValveClearanceMm: number | null = null;
  if (pistonValveStatic != null) {
    const camLiftCatalog = instAttr('camshaft', 'camLiftIntakeMm') ?? defAttr('camshaft', 'camLiftIntakeMm') ?? cam.liftIntakeMm;
    pistonValveClearanceMm =
      pistonValveStatic -
      maxZero(cam.liftIntakeMm - camLiftCatalog) * 0.5 -
      maxZero(cam.camAdvanceDegCrank) * 0.05;
  } else {
    warnFallback('cylinder-head', 'minPistonValveClearanceMm', 0, 'mm');
  }

  const crEstimated = derived.compressionRatioEstimated;
  const compressionRatioUsed = crEstimated != null && isFiniteNumber(crEstimated)
    ? crEstimated
    : spec.adjustments.compression.targetCompressionRatio;
  const compressionRatioSource: 'estimated' | 'target' = crEstimated != null && isFiniteNumber(crEstimated) ? 'estimated' : 'target';

  // Limite térmico por slot (p/ softTemp do desgaste §7.1).
  const thermalLimitBySlot: Partial<Record<PartSlotId, number>> = {};
  for (const p of parts) {
    if (thermalLimitBySlot[p.slot] !== undefined) continue;
    const defTemp = defLimit(p.slot, 'maxTemperatureC');
    thermalLimitBySlot[p.slot] = defTemp ?? (p.slot === 'exhaust-system' || p.slot === 'turbocharger' ? criticalEgtC : FAILURE_CONDITION_THRESHOLDS.overheatCoolantCriticalC);
  }

  const rodRange = turbo ? ADJUSTMENT_RANGES.rodCapsTurboNm : ADJUSTMENT_RANGES.rodCapsNaNm;
  const headRange = turbo ? ADJUSTMENT_RANGES.headBoltsTurboNm : ADJUSTMENT_RANGES.headBoltsNaNm;
  const pistonRange = turbo ? ADJUSTMENT_RANGES.pistonToBoreTurboMm : ADJUSTMENT_RANGES.pistonToBoreNaMm;

  const snapshot: DynoPhysicsSnapshot = {
    layout: spec.layout,
    isTurbo: turbo,
    displacementCc: derived.displacementCc,
    displacementL: derived.displacementCc / 1000,
    compressionRatioUsed,
    compressionRatioSource,
    boreMm: spec.boreMm,
    strokeMm: spec.strokeMm,
    cylinders: spec.cylinders,
    minCriticalMaxRpm,
    weakestRpmSlot,
    criticalBoostBarAbs,
    boostCeilingAbs,
    criticalCoolantC,
    criticalOilTempC: FAILURE_CONDITION_THRESHOLDS.oilTemperatureCriticalC,
    criticalEgtC,
    maxTurboSpeedRpm,
    springLimitRpm,
    springBindTravelMm: bind ? bind.availableTravelMm : null,
    springMaxLiftMm: Math.max(cam.liftIntakeMm, cam.liftExhaustMm),
    pistonValveClearanceMm,
    thermostatOpeningC: spec.adjustments.lubricationAndCooling.thermostatOpeningC,
    oilPressureTargetAt8000Bar: spec.adjustments.lubricationAndCooling.oilPressureTargetAt8000RpmBar,
    rodCapsNm: spec.adjustments.fasteners.rodCapsNm,
    rodSafeMinNm: rodRange.safeMin,
    headBoltsNm: spec.adjustments.fasteners.headBoltsNm,
    headSafeMinNm: headRange.safeMin,
    pistonToBoreMm: spec.adjustments.clearances.pistonToBoreMm,
    pistonToBoreSafeMinMm: pistonRange.safeMin,
    topRingEndGapMm: spec.adjustments.clearances.topRingEndGapMm,
    topRingHardMinMm: ADJUSTMENT_RANGES.topRingEndGapPerBoreMm.hardMin * spec.boreMm,
    mainBearingMm: spec.adjustments.clearances.mainBearingMm,
    rodBearingMm: spec.adjustments.clearances.rodBearingMm,
    camLiftIntakeMm: cam.liftIntakeMm,
    camLiftExhaustMm: cam.liftExhaustMm,
    camDurationIntakeDegCrank: cam.durationIntakeDegCrankAt1Mm,
    camAdvanceDegCrank: cam.camAdvanceDegCrank,
    lashIntakeMm: cam.lashIntakeColdMm,
    lashExhaustMm: cam.lashExhaustColdMm,
    intakeValveDiameterMm,
    compressorEfficiency01,
    intercoolerEffectiveness01,
    oilPumpFlowLPerMinAt8000: oilPumpFlow,
    radiatorCapacityKw,
    coolantCapacityL,
    thermalLimitBySlot,
  };
  return { snapshot, fallbackWarnings: warnings };
}

// ---------------------------------------------------------------------------
// Durações e fases por ticks inteiros (§4) — rpmCmd calculado do índice (§4.1)
// ---------------------------------------------------------------------------

export function pullTicksFor(startRpm: number, endRpm: number, sweepRateRpmPerSec: number): number {
  return Math.ceil((endRpm - startRpm) / (sweepRateRpmPerSec * DYNO_STEP_SECONDS));
}

/** Total planejado; null quando a config não permite calcular (§3.2 G7 / §4.3). */
export function computeTotalPlannedTicks(config: DynoTestConfig): number | null {
  const c = config as DynoCommonConfig;
  if (!isFiniteNumber(c.warmupTicks) || !isFiniteNumber(c.cooldownTicks)) return null;
  if (!Number.isInteger(c.warmupTicks) || !Number.isInteger(c.cooldownTicks)) return null;
  if (c.warmupTicks < 0 || c.cooldownTicks < 0) return null;
  let content: number;
  if (config.mode === 'pull') {
    if (!isFiniteNumber(config.pullStartRpm) || !isFiniteNumber(config.pullEndRpm) || !isFiniteNumber(config.sweepRateRpmPerSec)) return null;
    if (!(config.pullEndRpm > config.pullStartRpm) || !(config.sweepRateRpmPerSec > 0)) return null;
    content = pullTicksFor(config.pullStartRpm, config.pullEndRpm, config.sweepRateRpmPerSec);
  } else if (config.mode === 'sustained') {
    if (!Number.isInteger(config.rampTicks) || !Number.isInteger(config.holdDurationTicks)) return null;
    if (config.rampTicks < 0 || config.holdDurationTicks < 0) return null;
    content = config.rampTicks + config.holdDurationTicks;
  } else if (config.mode === 'reliability') {
    if (!Number.isInteger(config.cycles) || config.cycles < 1) return null;
    if (!Number.isInteger(config.holdTicksPerCycle) || !Number.isInteger(config.idleTicksPerCycle)) return null;
    if (config.holdTicksPerCycle < 0 || config.idleTicksPerCycle < 0) return null;
    if (!isFiniteNumber(config.cyclePullStartRpm) || !isFiniteNumber(config.cyclePullEndRpm) || !isFiniteNumber(config.sweepRateRpmPerSec)) return null;
    if (!(config.cyclePullEndRpm > config.cyclePullStartRpm) || !(config.sweepRateRpmPerSec > 0)) return null;
    const sweep = pullTicksFor(config.cyclePullStartRpm, config.cyclePullEndRpm, config.sweepRateRpmPerSec);
    content = config.cycles * (sweep + config.holdTicksPerCycle + config.idleTicksPerCycle);
  } else {
    return null;
  }
  return c.warmupTicks + content + c.cooldownTicks;
}

export interface PhaseAtResult {
  phase: DynoPhase;
  rpmCmdRpm: number;
  cycleIndex: number;
}

/** Fase e comando de rotação como função pura de elapsedTicks (§4.2). Null além do fim. */
export function phaseAt(config: DynoTestConfig, elapsedTicks: number): PhaseAtResult | null {
  const total = computeTotalPlannedTicks(config);
  if (total == null || elapsedTicks < 0 || elapsedTicks >= total) return null;
  if (elapsedTicks < config.warmupTicks) return { phase: 'warmup', rpmCmdRpm: config.warmupRpm, cycleIndex: 0 };
  const e = elapsedTicks - config.warmupTicks;
  if (config.mode === 'pull') {
    const sweep = pullTicksFor(config.pullStartRpm, config.pullEndRpm, config.sweepRateRpmPerSec);
    if (e < sweep) {
      const cmd = config.pullStartRpm + config.sweepRateRpmPerSec * e * DYNO_STEP_SECONDS;
      return { phase: 'pull', rpmCmdRpm: Math.min(config.pullEndRpm, cmd), cycleIndex: 0 };
    }
    return { phase: 'cooldown', rpmCmdRpm: config.idleRpm, cycleIndex: 0 };
  }
  if (config.mode === 'sustained') {
    if (config.rampTicks > 0 && e < config.rampTicks) {
      const cmd = config.idleRpm + (config.holdRpm - config.idleRpm) * (e + 1) / config.rampTicks;
      return { phase: 'ramp', rpmCmdRpm: cmd, cycleIndex: 0 };
    }
    const eHold = e - config.rampTicks;
    if (eHold < config.holdDurationTicks) return { phase: 'hold', rpmCmdRpm: config.holdRpm, cycleIndex: 0 };
    return { phase: 'cooldown', rpmCmdRpm: config.idleRpm, cycleIndex: 0 };
  }
  // reliability
  const sweep = pullTicksFor(config.cyclePullStartRpm, config.cyclePullEndRpm, config.sweepRateRpmPerSec);
  const cycleLen = sweep + config.holdTicksPerCycle + config.idleTicksPerCycle;
  const content = config.cycles * cycleLen;
  if (e < content) {
    const segInCycle = e % cycleLen;
    const cycleIndex = (e - segInCycle) / cycleLen;
    if (segInCycle < sweep) {
      const cmd = config.cyclePullStartRpm + config.sweepRateRpmPerSec * segInCycle * DYNO_STEP_SECONDS;
      return { phase: 'cycle-pull', rpmCmdRpm: Math.min(config.cyclePullEndRpm, cmd), cycleIndex };
    }
    if (segInCycle < sweep + config.holdTicksPerCycle) return { phase: 'cycle-hold', rpmCmdRpm: config.holdRpm, cycleIndex };
    return { phase: 'cycle-idle', rpmCmdRpm: config.idleRpm, cycleIndex };
  }
  return { phase: 'cooldown', rpmCmdRpm: config.idleRpm, cycleIndex: config.cycles > 0 ? config.cycles - 1 : 0 };
}

// ---------------------------------------------------------------------------
// Categorias de desgaste (§7.1) e slots críticos (gates/fadiga)
// ---------------------------------------------------------------------------

export type DynoPartCategory = 'rotativo' | 'combustao' | 'turbo' | 'ancilar';

const CATEGORY_BY_SLOT: Readonly<Partial<Record<PartSlotId, DynoPartCategory>>> = {
  crankshaft: 'rotativo',
  'main-bearings': 'rotativo',
  'rod-bearings': 'rotativo',
  'connecting-rods': 'rotativo',
  pistons: 'rotativo',
  'piston-rings': 'rotativo',
  'wrist-pins': 'rotativo',
  'oil-pump': 'rotativo',
  'cylinder-head': 'combustao',
  'head-gasket': 'combustao',
  'intake-valves': 'combustao',
  'exhaust-valves': 'combustao',
  'valve-springs': 'combustao',
  'valve-retainers-seals': 'combustao',
  turbocharger: 'turbo',
  intercooler: 'turbo',
  wastegate: 'turbo',
  'exhaust-system': 'turbo',
  'intake-system': 'turbo',
};

export function partCategory(slot: PartSlotId): DynoPartCategory {
  return CATEGORY_BY_SLOT[slot] ?? 'ancilar';
}

/** Peças cujas health ≤ 0 bloqueiam o início (G2) e geram fadiga (regra 13). */
export const DYNO_CRITICAL_SLOTS: readonly PartSlotId[] = [
  'crankshaft', 'main-bearings', 'rod-bearings', 'connecting-rods', 'pistons', 'piston-rings',
  'wrist-pins', 'cylinder-head', 'head-gasket', 'intake-valves', 'exhaust-valves', 'valve-springs',
  'valve-retainers-seals', 'camshaft', 'oil-pump', 'turbocharger',
] as const;

/** Pressão mínima de óleo (bar) em função da rotação — tabela linear (§6.7). */
export function oilMinimumBarAtRpm(rpm: number): number {
  return interpLinearTable(rpm, DYNO_OIL_PRESSURE_MIN_TABLE);
}

// ---------------------------------------------------------------------------
// Física de UM tick (§6) — função pura dos estados anteriores + snapshot/mapa
// ---------------------------------------------------------------------------

export interface PhysicsTickInput {
  snapshot: DynoPhysicsSnapshot;
  effectiveMap: DynoEffectiveMap;
  engineLoad01: number;
  dynoFan01: number;
  rpmCmdRpm: number;
  rpmActualPrev: number;
  boostPrev: number; // turbo: boost; NA: espelho de intake
  knockPrev: number;
  coolantPrevC: number;
  oilPrevC: number;
  egtPrevC: number;
  healthFactor01: number;
  /** (óleo-bomba + main/rod) de saúde p/ pressão (§6.7) já calculado pelo run. */
  oilHealthFactor: number;
  /** Saúde 0..1 do cooler de óleo (mínima entre instâncias). */
  oilCoolerHealth01: number;
}

export interface PhysicsTickOutput {
  rpm: number;
  intakeAbs: number;
  boostAbs: number | null;
  turboSpeedRpm: number | null;
  chargeTempC: number;
  densityFactor: number;
  advanceDegBtdc: number;
  afr: number;
  mbtDeg: number;
  effectiveCr: number;
  veFactor: number;
  loadFactor01: number;
  meanPistonSpeedMPerS: number;
  grossBmepBar: number;
  frictionBmepBar: number;
  netBmepBar: number;
  torqueNm: number;
  powerKw: number;
  powerHp: number;
  fuelRateLPerHour: number;
  knockRaw01: number;
  knock01: number;
  coolantC: number;
  oilTempC: number;
  egtC: number;
  oilPressureBar: number;
  oilMinBar: number;
  vibrationMmS: number;
}

export function computePhysicsTick(input: PhysicsTickInput): PhysicsTickOutput {
  const snap = input.snapshot;
  const map = input.effectiveMap;
  const dt = DYNO_STEP_SECONDS;

  // 1) Rotação comandada → atual (lag de inércia) — §4.2.
  const rpm = lagStep(input.rpmActualPrev, input.rpmCmdRpm, dt, DYNO_RPM_LAG_TAU_SEC);
  const meanPistonSpeed = 2 * (snap.strokeMm / 1000) * rpm / 60;

  // 2) Boost/carga (§6.1). NA nunca produz boost.
  let intakeAbs: number;
  let boostAbs: number | null;
  let turboSpeedRpm: number | null;
  if (snap.isTurbo) {
    const ceiling = snap.boostCeilingAbs ?? DYNO_ATMOSPHERIC_BAR;
    const boostCmd = DYNO_ATMOSPHERIC_BAR + (ceiling - DYNO_ATMOSPHERIC_BAR) * input.engineLoad01;
    const boost = lagStep(input.boostPrev, boostCmd, dt, DYNO_BOOST_LAG_TAU_SEC);
    intakeAbs = boost;
    boostAbs = boost;
    turboSpeedRpm = (boost - DYNO_ATMOSPHERIC_BAR) * DYNO_THRESHOLDS.turboSpeedPerBarRpm + rpm * DYNO_THRESHOLDS.turboSpeedPerEngineRpm;
  } else {
    intakeAbs = DYNO_ATMOSPHERIC_BAR * (0.25 + 0.75 * input.engineLoad01);
    boostAbs = null;
    turboSpeedRpm = null;
  }
  const boostForTerms = snap.isTurbo ? intakeAbs : DYNO_ATMOSPHERIC_BAR;

  // Temperatura de carga + fator de densidade (linear por partes, sem lei de gás).
  let chargeTempC: number;
  if (snap.isTurbo) {
    const rise = (intakeAbs - DYNO_ATMOSPHERIC_BAR) * 75 * (0.72 / Math.max(snap.compressorEfficiency01, 0.4));
    chargeTempC = 20 + rise * (1 - snap.intercoolerEffectiveness01) + 0.10 * maxZero(input.coolantPrevC - 20);
  } else {
    chargeTempC = 20 + 0.15 * maxZero(input.coolantPrevC - 20);
  }
  const densityFactor = clamp(1 / (1 + 0.0032 * (chargeTempC - 20)), 0.75, 1.05);

  // 3) Compressão efetiva, avanço, AFR, MBT (§6.2/§6.3).
  const effectiveCr = snap.isTurbo
    ? snap.compressionRatioUsed * (0.78 + 0.22 * intakeAbs)
    : snap.compressionRatioUsed;
  const advanceDeg = Math.min(
    map.maxAdvanceDegBtdc,
    map.advanceDegBtdcAt3000Rpm +
      map.advanceSlopeDegPer1000Rpm * ((rpm - 3000) / 1000) -
      map.retardPerBarAboveReferenceBoost * maxZero((snap.isTurbo ? intakeAbs : DYNO_ATMOSPHERIC_BAR) - DYNO_REFERENCE_BOOST_BAR_ABS),
  );
  const afr = map.peakPowerAfrTarget;
  const mbtDeg = clamp(
    DYNO_MBT_BASE_DEG[snap.layout] - (effectiveCr - 9) * 1.2 - maxZero(boostForTerms - 1) * 3.5,
    8,
    40,
  );

  // 4) VE (§6.3): um único perfil de comando (sem VTEC).
  const rpmPeakTorque = clamp(
    6200 + (snap.camDurationIntakeDegCrank - 240) * 18 + (snap.camLiftIntakeMm - 9) * 240 + snap.camAdvanceDegCrank * 35,
    4500,
    10500,
  );
  const u = (rpm - rpmPeakTorque) / rpmPeakTorque;
  const shapeFactor = clamp(1 / (1 + 1.25 * u * u + (u > 0 ? 1.6 * u * u * u : 0)), 0.35, 1.08);
  const lowRpmFactor = clamp(rpm / 3000, 0.55, 1);
  const valveRatio = snap.intakeValveDiameterMm / snap.boreMm;
  const valveFactor = clamp(0.85 + 0.6 * (2 * valveRatio * valveRatio - 0.24), 0.8, 1.12);
  const lashFactor = clamp(
    1 - 0.35 * maxZero(snap.lashIntakeMm - 0.16) - 0.25 * maxZero(snap.lashExhaustMm - 0.24) + 0.1 * maxZero(0.16 - snap.lashIntakeMm),
    0.82,
    1.04,
  );
  const veFactor = lowRpmFactor * shapeFactor * valveFactor * lashFactor;

  const crFactor = interpLinearTable(effectiveCr, DYNO_COMPRESSION_FACTOR_TABLE);
  const afrFactor = interpLinearTable(afr, DYNO_AFR_POWER_FACTOR_TABLE);
  const ignFactor = interpLinearTable(advanceDeg - mbtDeg, DYNO_IGNITION_FACTOR_TABLE);

  // 5) BMEP → torque/potência (§6.3).
  const grossBmepBar = DYNO_BASE_GROSS_BMEP_BAR[snap.layout] * (intakeAbs / DYNO_ATMOSPHERIC_BAR) * densityFactor * veFactor * crFactor * afrFactor * ignFactor;
  const rpmK = rpm / 1000;
  const frictionBmepBar = 0.35 + 0.1 * rpmK + 0.006 * rpmK * rpmK + meanPistonSpeed * 0.012;
  const netBmepBar = maxZero(grossBmepBar - frictionBmepBar) * input.healthFactor01;
  const torqueNm = netBmepBar * snap.displacementL * DYNO_TORQUE_NM_PER_BMEP_BAR_LITER;
  const powerKw = torqueNm * rpm * 2 * Math.PI / 60 / 1000;
  const powerHp = powerKw * DYNO_HP_PER_KW;

  // 6) Consumo (§6.4) — taxa de bancada, sem tanque.
  const bsfc = DYNO_BASE_BSFC_G_PER_KWH[snap.layout] * ((2 - afrFactor) / 1) * (1 / clamp(ignFactor, 0.9, 1.1)) * (1 + 0.02 * ((rpm - 8000) / 1000) * ((rpm - 8000) / 1000));
  const fuelRateLPerHour = powerKw > 0 ? powerKw * bsfc / DYNO_FUEL_DENSITY_G_PER_L : 0;

  // 7) Knock (§6.5): índice instantâneo, depois lag τ=0,5 s.
  const leanAfr = snap.isTurbo ? DYNO_KNOCK.leanAfrTurbo : DYNO_KNOCK.leanAfrNa;
  const knockRaw =
    maxZero(effectiveCr - 9) * DYNO_KNOCK.perEffectiveCrAbove9 +
    maxZero(intakeAbs - 2.2) * DYNO_KNOCK.perBarBoostAbove22 +
    maxZero(advanceDeg - mbtDeg) * DYNO_KNOCK.perDegreeAdvanceAboveMbt +
    maxZero(afr - leanAfr) * DYNO_KNOCK.perAfrAboveLean -
    maxZero(DYNO_KNOCK.richCoolingAfr - afr) * DYNO_KNOCK.perAfrBelowRichCooling +
    maxZero(input.coolantPrevC - 95) * DYNO_KNOCK.perCoolantCAbove95 +
    maxZero(chargeTempC - 50) * DYNO_KNOCK.perChargeCAbove50 +
    maxZero(rpm - 9000) * DYNO_KNOCK.perRpmAbove9000 -
    DYNO_KNOCK.fuelAllowance;
  const knock01 = clamp(lagStep(input.knockPrev, knockRaw, dt, DYNO_KNOCK_LAG_TAU_SEC), 0, 2);

  // 8) Térmica (§6.6): água por balanço; óleo/EGT por alvo+lag.
  const heatToCoolantKw = powerKw * DYNO_COOLANT_HEAT_FRACTION;
  const thermostatBypass = clamp((input.coolantPrevC - (snap.thermostatOpeningC - 10)) / 15, 0.25, 1);
  const dissipKw = snap.radiatorCapacityKw * DYNO_BENCH_RADIATOR_MULTIPLIER * input.dynoFan01 * ((input.coolantPrevC - 20) / 55) * thermostatBypass;
  const coolantC = input.coolantPrevC + (heatToCoolantKw - dissipKw) * dt / (snap.coolantCapacityL * 4.186 * 2.5);
  const oilTarget = coolantC + (10 + powerKw * 0.055) * (1 + (1 - input.oilCoolerHealth01));
  const oilTempC = lagStep(input.oilPrevC, oilTarget, dt, DYNO_OIL_LAG_TAU_SEC);
  const egtTarget = clamp(
    600 + (powerKw / snap.displacementL) * 0.55 + maxZero(mbtDeg - advanceDeg) * 6 + maxZero(afr - 13) * 25 - maxZero(12 - afr) * 18,
    350,
    1150,
  );
  const egtC = lagStep(input.egtPrevC, egtTarget, dt, DYNO_EGT_LAG_TAU_SEC);

  // 9) Pressão de óleo (§6.7).
  const pumpFactor = snap.oilPumpFlowLPerMinAt8000 / 85;
  const reliefCurve = rpm < 8000 ? rpm / 8000 : 1 + 0.15 * ((rpm - 8000) / 8000);
  const viscosityF = clamp(1 / (1 + 0.006 * maxZero(oilTempC - 90)), 0.7, 1.15);
  const clearanceF = clamp(
    1 - 2.2 * maxZero(snap.mainBearingMm - 0.05) - 1.8 * maxZero(snap.rodBearingMm - 0.048) + 1.2 * maxZero(0.05 - snap.mainBearingMm),
    0.55,
    1.1,
  );
  const oilPressureBar = Math.min(
    snap.oilPressureTargetAt8000Bar * reliefCurve * pumpFactor * viscosityF * clearanceF * input.oilHealthFactor,
    DYNO_THRESHOLDS.oilReliefMaxBar,
  );
  const oilMinBar = oilMinimumBarAtRpm(rpm);

  // 10) Vibração (§6.8).
  const rodDeficit = maxZero(snap.rodSafeMinNm - snap.rodCapsNm);
  const vibrationMmS =
    1.2 + rpmK * 0.55 + maxZero(meanPistonSpeed - 20) * 0.35 +
    knock01 * 1.5 + (1 - input.healthFactor01) * 12 +
    rodDeficit * 0.18 +
    (snap.isTurbo && turboSpeedRpm != null ? maxZero(turboSpeedRpm - 150000) / 10000 : 0);

  const maxIntake = snap.isTurbo ? (snap.boostCeilingAbs ?? DYNO_ATMOSPHERIC_BAR) : DYNO_ATMOSPHERIC_BAR;
  const loadFactor01 = clamp(intakeAbs / maxIntake, 0, 1) * (0.4 + 0.6 * veFactor);

  return {
    rpm,
    intakeAbs,
    boostAbs,
    turboSpeedRpm,
    chargeTempC,
    densityFactor,
    advanceDegBtdc: advanceDeg,
    afr,
    mbtDeg,
    effectiveCr,
    veFactor,
    loadFactor01,
    meanPistonSpeedMPerS: meanPistonSpeed,
    grossBmepBar,
    frictionBmepBar,
    netBmepBar,
    torqueNm,
    powerKw,
    powerHp,
    fuelRateLPerHour,
    knockRaw01: knockRaw,
    knock01,
    coolantC,
    oilTempC,
    egtC,
    oilPressureBar,
    oilMinBar,
    vibrationMmS,
  };
}

/** Folga pistão–válvula estática de referência (contrato de contato, regra 12). */
export const PISTON_VALVE_CONTACT_MM = MINIMUM_LIMITS.pistonValveContactMm;
