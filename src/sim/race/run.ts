/**
 * Racing Forge — F4 Corrida: validação, sessão, pipeline P1–P9, finalize (spec §3–§10).
 * Determinístico: tick fixo 60 Hz, contadores inteiros (M1), zero RNG/relógio.
 * A sessão é mutada tick a tick pelo step (molde dyno); inputs externos nunca são mutados.
 * Regras F1/F2 de montagem sem dado no RaceEngineSnapshot (8/9/10/12) ficam inativas (TODO).
 */
import {
  ENGINE_PART_CATALOGUE_BY_ID, validateEngineSpec,
  type CausingReading, type PartInstance, type PartSlotId,
} from '../engine/index';
import { comparePartInstances } from '../engine/derived';
import {
  DYNO_BASE_WEAR_PERCENT_PER_HOUR, DYNO_PART_TEMP_EGT_WEIGHT,
} from '../dyno/contracts';
import { DYNO_CRITICAL_SLOTS, partCategory } from '../dyno/model';
import { clamp, isFiniteNumber, lagStep, maxZero } from '../dyno/math';
import { CHASSIS_REPLACEMENT_COST_USD, type DamageAssessmentInput, type DamageCostLineItem, type RaceCarEconomyInput } from '../economy/contracts';
import { getManufacturingOffer } from '../economy/fabrication';
import {
  RACE_AI_ENGINE_BASE_WEAR_PERCENT_PER_HOUR, RACE_BLOWN_TYRE_CRAWL_MPS,
  RACE_BRAKE_MODEL, RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR, RACE_CRASH_DAMAGE_PERCENT,
  RACE_CRASH_SEVERITY_BANDS, RACE_EVENT_RULE_ORDER, RACE_FAILURE_DURATIONS_TICKS,
  RACE_FUEL_COST_USD_PER_L, RACE_GRID_SIZE, RACE_GRID_SLOT_SPACING_M, RACE_MAX_TOTAL_TICKS,
  RACE_PACE_FACTORS, RACE_PIT_BASE_TICKS, RACE_PIT_CREW_BONUS_MAX_FRACTION01, RACE_PIT_LIGHT_REPAIR_TICKS,
  RACE_PIT_MIN_TICKS, RACE_POINTS_TOP6, RACE_RISK, RACE_SPEED, RACE_STEP_SECONDS, RACE_THRESHOLDS,
  RACE_TRAFFIC, RACE_TYRE_AXLE_WEAR_FACTOR, RACE_TYRE_COMPOUNDS,
  RACE_LIGHT_REPAIR_RESTORE_PERCENT, RACE_ENGINE_MODE_FACTORS, RACE_ENGINE_WEAR, RACE_AI_CAR_COUNT, RACE_PLAYER_CAR_COUNT,
} from './contracts';
import type {
  RaceCarState, RaceCarEntryInput, RaceCauseEvent, RaceCommand,
  RaceCommandInput, RaceCommandRejection, RaceConfig, RaceConfigValidation, RaceCrashSeverity,
  RaceDamageDraft, RaceDamageDraftLine, RaceEffectCode, RaceFailureRuleId, RaceOutcome, RacePitRequest,
  RaceResult, RaceResultEntry, RaceSample, RaceSessionState, RaceValidationIssue,
  RaceWarningCode, RaceComponentId, RaceCarExtState,
} from './contracts';
import {
  computeRaceEngineTick, decideAiModes, decideAiPitRequest, driverPaceFactor, engineHealthPercentOf,
  firstPartIdOfSlot, fuelLapsRemainingEst, healthFactorFromMin, healthFactorOfCar, lightRepairApplicable,
  minCriticalHealth, minHealthInSlot, sectorAtProgress, snapshotFuelPerLapL, tyreHealthMin, tyreWearFactorOf,
} from './model';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const reading = (metric: string, value: number, unit: string, threshold: number, comparator: CausingReading['comparator']): CausingReading =>
  ({ metric, value, unit, threshold, comparator });
const COMPONENT_ORDER: RaceComponentId[] = ['engine', 'gearbox', 'suspension', 'chassis', 'brakes-front', 'brakes-rear'];
const isTerminalStatus = (s: RaceCarState['status']): boolean => s === 'finished' || s === 'retired' || s === 'crashed';
const clampHealth = (v: number): number => clamp(v, 0, 100);

// ---------------------------------------------------------------------------
// Validação (gates G1–G7, §3.5)
// ---------------------------------------------------------------------------

const SEV = { error: 0, warning: 1 } as const;
function sortIssues(issues: RaceValidationIssue[]): RaceValidationIssue[] {
  return [...issues].sort((a, b) => {
    const s = SEV[a.severity] - SEV[b.severity]; if (s) return s;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const ca = a.carIndex ?? -1, cb = b.carIndex ?? -1; if (ca !== cb) return ca - cb;
    const pa = a.fieldPath ?? '', pb = b.fieldPath ?? '';
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
}

export function validateRaceConfig(config: RaceConfig): RaceConfigValidation {
  const issues: RaceValidationIssue[] = [];
  const push = (code: RaceValidationIssue['code'], carIndex: number | null, fieldPath: string | null,
    value: number | string | null, unit: string | null, params: Record<string, number | string>): void => {
    issues.push({ code, severity: 'error', carIndex, fieldPath, value, unit, messageParams: params });
  };
  const cfg = config as RaceConfig;
  // schema / stride (G7 parcial)
  if (!cfg || cfg.schemaVersion !== 1) push('RACE_CONFIG_OUT_OF_RANGE', null, 'schemaVersion', String(cfg?.schemaVersion), null, { expected: 1 });
  if (!cfg || !isFiniteNumber(cfg.sampleStrideTicks) || !Number.isInteger(cfg.sampleStrideTicks) || cfg.sampleStrideTicks < 1 || cfg.sampleStrideTicks > 600) {
    push('RACE_SAMPLE_STRIDE_INVALID', null, 'sampleStrideTicks', isFiniteNumber(cfg?.sampleStrideTicks) ? cfg.sampleStrideTicks : String(cfg?.sampleStrideTicks), 'ticks', { min: 1, max: 600 });
  }
  if (cfg && (!Number.isInteger(cfg.startTickGlobal) || cfg.startTickGlobal < 0 || !Number.isInteger(cfg.round) || cfg.round < 0 || !Number.isInteger(cfg.weekIndex) || cfg.weekIndex < 0)) {
    push('RACE_CONFIG_OUT_OF_RANGE', null, 'startTickGlobal', cfg.startTickGlobal, 'ticks', { fieldPath: 'start/round/week' });
  }

  // G4 — pista
  const track = cfg?.track;
  let sectorsSumOk = false;
  if (!track || !isFiniteNumber(track.lapLengthM) || track.lapLengthM <= 0 ||
    !Number.isInteger(track.laps) || track.laps < 1 || track.laps > 200 ||
    !isFiniteNumber(track.surfaceFactor01) || track.surfaceFactor01 < 0 || !Array.isArray(track.sectors) || track.sectors.length === 0) {
    push('RACE_TRACK_INVALID', null, 'track', null, null, { fieldPath: 'track' });
  } else {
    const sorted = [...track.sectors].sort((a, b) => a.index - b.index);
    let bad = false;
    sorted.forEach((s, i) => {
      if (s.index !== i || !(s.lengthM > 0) || !(s.referenceSpeedMps > 0) ||
        s.engineLoad01 < 0 || s.engineLoad01 > 1 || s.gripDemand01 < 0 || s.gripDemand01 > 1.35 ||
        s.brakeStress01 < 0 || s.brakeStress01 > 1 || s.tyreWearFactor01 < 0 || s.bumpFactor01 < 0 ||
        ![s.lengthM, s.referenceSpeedMps, s.engineLoad01, s.gripDemand01, s.brakeStress01, s.tyreWearFactor01, s.bumpFactor01].every(isFiniteNumber)) bad = true;
    });
    if (bad) push('RACE_TRACK_INVALID', null, 'track.sectors', null, null, { fieldPath: 'track.sectors' });
    if (track.weather?.id !== 'dry-fixed' || track.weather?.gripFactor01 !== 1 || track.weather?.rainIntensity01 !== 0) {
      push('RACE_TRACK_INVALID', null, 'track.weather', String(track.weather?.id), null, { fieldPath: 'track.weather' });
    }
    let sum = 0; for (const s of sorted) sum += s.lengthM;
    if (!bad && sum !== track.lapLengthM) {
      push('RACE_TRACK_SECTORS_SUM_MISMATCH', null, 'track.sectors', sum, 'm', { sumM: sum, lapLengthM: track.lapLengthM });
    } else if (!bad) sectorsSumOk = true;
    void sectorsSumOk;
  }

  // G1 — grid
  const entries: RaceCarEntryInput[] = Array.isArray(cfg?.entries) ? cfg.entries : [];
  if (entries.length !== RACE_GRID_SIZE) push('RACE_GRID_SIZE_INVALID', null, 'entries', entries.length, null, { expected: RACE_GRID_SIZE });
  const seenCar = new Set<number>(); const seenGrid = new Set<number>();
  for (const e of entries) {
    if (!Number.isInteger(e.carIndex) || e.carIndex < 0 || e.carIndex >= RACE_GRID_SIZE) {
      push('RACE_CONFIG_OUT_OF_RANGE', isFiniteNumber(e.carIndex) ? e.carIndex : null, 'carIndex', String(e.carIndex), null, { fieldPath: 'carIndex' });
    } else if (seenCar.has(e.carIndex)) push('RACE_DUPLICATE_CAR_INDEX', e.carIndex, 'carIndex', e.carIndex, null, { carIndex: e.carIndex });
    else seenCar.add(e.carIndex);
    if (!Number.isInteger(e.gridPosition) || e.gridPosition < 1 || e.gridPosition > RACE_GRID_SIZE) {
      push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex ?? null, 'gridPosition', String(e.gridPosition), null, { fieldPath: 'gridPosition' });
    } else if (seenGrid.has(e.gridPosition)) push('RACE_DUPLICATE_GRID_POSITION', e.carIndex ?? null, 'gridPosition', e.gridPosition, null, { gridPosition: e.gridPosition });
    else seenGrid.add(e.gridPosition);
  }

  // G2 — jogadores/AI
  const players = entries.filter((e) => e.controller === 'player');
  const ais = entries.filter((e) => e.controller === 'ai');
  const teamIdx = players.map((p) => p.teamCarIndex).sort();
  if (players.length !== RACE_PLAYER_CAR_COUNT || ais.length !== RACE_AI_CAR_COUNT ||
    players.length !== 2 || teamIdx[0] !== 0 || teamIdx[1] !== 1) {
    push('RACE_PLAYER_CAR_COUNT_INVALID', null, 'entries.controller', players.length, null, { players: players.length, ai: ais.length });
  }
  for (const e of entries) {
    if (e.controller === 'ai') {
      if (!e.aiProfile) push('RACE_AI_PROFILE_MISSING', e.carIndex, 'aiProfile', null, null, { carIndex: e.carIndex });
      if (e.engineAssembly != null) push('RACE_AI_ASSEMBLY_FORBIDDEN', e.carIndex, 'engineAssembly', null, null, { carIndex: e.carIndex });
      if (e.teamCarIndex !== null) push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex, 'teamCarIndex', String(e.teamCarIndex), null, { fieldPath: 'teamCarIndex' });
    } else if (e.controller === 'player') {
      if (!e.engineAssembly) push('RACE_PLAYER_ASSEMBLY_MISSING', e.carIndex, 'engineAssembly', null, null, { carIndex: e.carIndex });
      if (e.aiProfile != null) push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex, 'aiProfile', null, null, { fieldPath: 'aiProfile' });
    } else {
      push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex ?? null, 'controller', String(e.controller), null, { fieldPath: 'controller' });
    }
    // G3 — pilotos
    const attrs = e.driverAttributes as RaceCarEntryInput['driverAttributes'] | undefined;
    const attrVals = attrs ? [attrs.pace, attrs.consistency, attrs.tyreManagement, attrs.aggression, attrs.technicalFeedback] : [];
    if (e.controller === 'player' && (e.driverId == null || !attrs || attrVals.some((v) => !isFiniteNumber(v)))) {
      push('RACE_DRIVER_VACANCY', e.carIndex, 'driverId', e.driverId, null, { carIndex: e.carIndex });
    } else if (!attrs || attrVals.some((v) => !Number.isInteger(v) || v < 0 || v > 100)) {
      push('RACE_DRIVER_ATTRIBUTES_INVALID', e.carIndex, 'driverAttributes', null, null, { carIndex: e.carIndex });
    }
    // G7 — combustível
    if (!isFiniteNumber(e.tankCapacityL) || !(e.tankCapacityL > 0) || !isFiniteNumber(e.startFuelL) || !(e.startFuelL > 0) || e.startFuelL > e.tankCapacityL) {
      push('RACE_START_FUEL_INVALID', e.carIndex, 'startFuelL', e.startFuelL, 'L', { carIndex: e.carIndex, tankCapacityL: e.tankCapacityL });
    }
    // G6 — snapshots
    const su = e.setup; const en = e.engine;
    const setupBad = !su || ![su.massKg, su.paceFactor01, su.gripFactor01, su.coolingFactor01, su.brakeCoolingFactor01, su.pitCrewSkill01].every(isFiniteNumber) ||
      su.massKg <= 0 || su.paceFactor01 < 0.5 || su.paceFactor01 > 1.5 || su.gripFactor01 < 0.5 || su.gripFactor01 > 1.5 ||
      su.coolingFactor01 <= 0 || su.coolingFactor01 > 3 || su.brakeCoolingFactor01 <= 0 || su.brakeCoolingFactor01 > 3 || su.pitCrewSkill01 < 0 || su.pitCrewSkill01 > 1;
    if (setupBad) push('RACE_ENGINE_SNAPSHOT_INVALID', e.carIndex, 'setup', null, null, { carIndex: e.carIndex, fieldPath: 'setup' });
    const engNums = en ? [en.displacementL, en.peakPowerKw, en.idleRpm, en.rpmLimitRpm, en.springLimitRpm, en.criticalCoolantC, en.criticalOilTempC, en.criticalEgtC, en.oilPressureTargetAt8000Bar, en.radiatorCapacityKw, en.coolantCapacityL, en.thermostatOpeningC, en.afrTarget, en.advanceDegBtdcAt8000, en.compressionRatioUsed] : [];
    if (!en || !engNums.every(isFiniteNumber) || en.displacementL <= 0 || en.peakPowerKw <= 0 || en.idleRpm <= 0 || en.rpmLimitRpm <= en.idleRpm ||
      en.springLimitRpm <= 0 || en.radiatorCapacityKw <= 0 || en.coolantCapacityL <= 0 || en.compressionRatioUsed <= 1 || en.afrTarget <= 0 ||
      (en.minCriticalMaxRpm != null && !(en.minCriticalMaxRpm > 0))) {
      push('RACE_ENGINE_SNAPSHOT_INVALID', e.carIndex, 'engine', null, null, { carIndex: e.carIndex, fieldPath: 'engine' });
    } else if (en.layout === 'turbo-1.5') {
      const tf = [en.boostTargetBarAbs, en.wastegateCrackingBarAbs, en.criticalBoostBarAbs, en.maxTurboSpeedRpm];
      if (tf.some((v) => v == null || !isFiniteNumber(v) || !(v > 0))) push('RACE_TURBO_SNAPSHOT_MISMATCH', e.carIndex, 'engine.turbo', null, 'bar', { carIndex: e.carIndex });
    } else if (en.layout === 'na-3.0') {
      if (en.boostTargetBarAbs !== null || en.wastegateCrackingBarAbs !== null || en.criticalBoostBarAbs !== null || en.maxTurboSpeedRpm !== null) {
        push('RACE_TURBO_SNAPSHOT_MISMATCH', e.carIndex, 'engine.turbo', null, 'bar', { carIndex: e.carIndex });
      }
    } else {
      push('RACE_ENGINE_SNAPSHOT_INVALID', e.carIndex, 'engine.layout', String(en.layout), null, { carIndex: e.carIndex });
    }
    // saúde inicial dos agregados
    if (e.initialComponentHealthPercent) {
      for (const k of Object.keys(e.initialComponentHealthPercent) as RaceComponentId[]) {
        const v = e.initialComponentHealthPercent[k];
        if (v !== undefined && (!isFiniteNumber(v) || v < 0 || v > 100)) push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex, `initialComponentHealthPercent.${k}`, v, '%', { fieldPath: `initialComponentHealthPercent.${k}` });
      }
    }
    if (e.aiProfile) {
      const p = e.aiProfile;
      if (!isFiniteNumber(p.pitTyreHealthThresholdPercent) || p.pitTyreHealthThresholdPercent < 0 || p.pitTyreHealthThresholdPercent > 100 ||
        !isFiniteNumber(p.fuelSaveMarginLaps) || p.fuelSaveMarginLaps < 0 || !(p.overtakeGapM > 0) || !Number.isInteger(p.attackRushLastLaps) || p.attackRushLastLaps < 0) {
        push('RACE_CONFIG_OUT_OF_RANGE', e.carIndex, 'aiProfile', null, null, { fieldPath: 'aiProfile' });
      }
    }
  }

  // G5 — motores dos jogadores (molde dyno G1/G2, sem exigir canStartDyno fresco)
  const criticalSet = new Set<string>(DYNO_CRITICAL_SLOTS as readonly string[]);
  for (const e of players) {
    const asm = e.engineAssembly; if (!asm) continue;
    if (en0LayoutMismatch(e)) push('RACE_ENGINE_SNAPSHOT_INVALID', e.carIndex, 'engine.layout', String(e.engine.layout), null, { carIndex: e.carIndex });
    let valid = true;
    try {
      const val = validateEngineSpec(asm.engine, {
        catalogue: [...ENGINE_PART_CATALOGUE_BY_ID.values()], assemblyState: asm, installedParts: asm.parts, tick: asm.tick,
      });
      valid = val.valid;
    } catch { valid = false; }
    if (!valid) push('RACE_PLAYER_ENGINE_NOT_RUNNABLE', e.carIndex, 'engineAssembly', asm.specId, null, { carIndex: e.carIndex });
    for (const part of asm.parts) {
      if (criticalSet.has(part.slot) && (part.healthPercent <= 0 || part.condition === 'failed')) {
        push('RACE_PLAYER_ENGINE_FAILED_PART', e.carIndex, 'engineAssembly.parts', part.id, '%', { carIndex: e.carIndex, partId: part.id, slot: part.slot });
      }
    }
  }

  const sorted = sortIssues(issues);
  return { ok: !sorted.some((i) => i.severity === 'error'), configId: String(cfg?.id ?? ''), validatedAtStartTick: cfg?.startTickGlobal ?? 0, issues: sorted };
}
function en0LayoutMismatch(e: RaceCarEntryInput): boolean {
  return !!e.engineAssembly && !!e.engine && e.engine.layout !== e.engineAssembly.engine.layout;
}

// ---------------------------------------------------------------------------
// Criação da sessão (§3.3/§3.6)
// ---------------------------------------------------------------------------

export type CreateRaceSessionResult = { ok: true; session: RaceSessionState } | { ok: false; validation: RaceConfigValidation };

function cloneParts(parts: readonly PartInstance[]): PartInstance[] {
  return [...parts].sort(comparePartInstances).map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } }));
}

export function createRaceSession(config: RaceConfig): CreateRaceSessionResult {
  const validation = validateRaceConfig(config);
  if (!validation.ok) return { ok: false, validation };
  const cfg = clone(config);
  const entriesSorted = [...cfg.entries].sort((a, b) => a.carIndex - b.carIndex);
  const cars: RaceCarState[] = [];
  const extByCarIndex: Record<string, RaceCarExtState> = {};
  for (const e of entriesSorted) {
    const partsWorking = e.controller === 'player' && e.engineAssembly ? cloneParts(e.engineAssembly.parts) : null;
    const comp: Record<RaceComponentId, number> = {
      engine: 100, gearbox: 100, suspension: 100, chassis: 100, 'brakes-front': 100, 'brakes-rear': 100,
    };
    for (const k of COMPONENT_ORDER) {
      const v = e.initialComponentHealthPercent?.[k];
      if (v !== undefined) comp[k] = clampHealth(v);
    }
    if (partsWorking) comp.engine = minCriticalHealth(partsWorking);
    const initialFuel = e.startFuelL;
    const weatherAmb = cfg.track.weather.ambientTemperatureC;
    cars.push({
      carIndex: e.carIndex, controller: e.controller, gridPosition: e.gridPosition, status: 'running',
      progressM: -(e.gridPosition - 1) * RACE_GRID_SLOT_SPACING_M, speedMps: 0, targetSpeedMps: 0,
      sectorIndex: sectorAtProgress(cfg.track, -(e.gridPosition - 1) * RACE_GRID_SLOT_SPACING_M).index,
      lapsCompleted: 0, lapStartElapsedTicks: 0, lapTimesSec: [], bestLapTimeSec: null, bestLapNumber: null,
      paceMode: e.initialPaceMode, engineMode: e.initialEngineMode,
      pitPending: null, pitTicksRemaining: 0, pitActiveTyreCompound: null, pitActiveLightRepair: false, pitStops: 0,
      tyreCompound: e.initialTyreCompound, tyreSetsUsed: 1, tyreHealthFrontPercent: 100, tyreHealthRearPercent: 100,
      brakeTempFrontC: weatherAmb, brakeTempRearC: weatherAmb,
      componentHealthPercent: comp, initialFuelL: initialFuel, fuelRemainingL: initialFuel, fuelUsedL: 0,
      rpm: e.engine.idleRpm, powerKw: 0, boostBarAbs: e.engine.layout === 'turbo-1.5' ? 1.0 : null, chargeTempC: weatherAmb,
      coolantTemperatureC: weatherAmb, oilTemperatureC: weatherAmb, exhaustGasTemperatureC: weatherAmb,
      oilPressureBar: 0, knockIndicator01: 0, vibrationMmS: 0, engineLoad01: 0,
      healthFactor01: healthFactorFromMin(engineHealthPercentOf({
        controller: e.controller, componentHealthPercent: comp, enginePartsWorking: partsWorking,
      } as RaceCarState)),
      demandedGrip01: 0, availableGrip01: RACE_TYRE_COMPOUNDS[e.initialTyreCompound].grip01 * e.setup.gripFactor01 * cfg.track.weather.gripFactor01,
      controlMargin01: RACE_TYRE_COMPOUNDS[e.initialTyreCompound].grip01 * e.setup.gripFactor01 * cfg.track.weather.gripFactor01,
      riskIntegral01: 0, lossOfControlStreakTicks: 0, conditionActiveTicks: {},
      primaryCauseEventId: null, retirementRuleId: null, finishElapsedTicks: null, finishGlobalTick: null, retiredElapsedTicks: null,
      enginePartsWorking: partsWorking,
    });
    const initialPartHealth: Record<string, number> = {};
    if (partsWorking) for (const p of partsWorking) initialPartHealth[p.id] = p.healthPercent;
    extByCarIndex[String(e.carIndex)] = {
      snapshotFuelPerLapL: snapshotFuelPerLapL(cfg.track, e.engine),
      initialComponentHealthPercent: { ...comp },
      initialPartHealthByPartId: initialPartHealth,
      tyreCompoundHistory: [e.initialTyreCompound],
      tyreDepletedEmitted: false, coldThermalCycleCounted: false,
      peaks: { maxBrakeTempFrontC: weatherAmb, maxCoolantC: weatherAmb, maxOilTempC: weatherAmb, maxKnock01: 0, maxRiskIntegral01: 0, minTyreHealthPercent: 100 },
    };
  }
  const lastOrder = [...cars].sort((a, b) => b.progressM - a.progressM || a.gridPosition - b.gridPosition).map((c) => c.carIndex);
  const session: RaceSessionState = {
    contractVersion: 1, config: cfg, startTickGlobal: cfg.startTickGlobal, nextElapsedTicks: 0,
    abortRequested: false, done: false, outcome: null, cars, pendingCommands: [], commandSeqCounter: 0,
    appliedCommandLog: [], rejectedCommands: [], events: [], samples: [], warnings: [],
    lastClassificationOrder: lastOrder, eventSeqCounter: 0, lastTickSamplesByCarIndex: {}, extByCarIndex,
  };
  return { ok: true, session };
}

// ---------------------------------------------------------------------------
// Comandos entre ticks (§7 do contrato / P1)
// ---------------------------------------------------------------------------

export type EnqueueRaceCommandResult =
  | { session: RaceSessionState; seq: number }
  | { session: RaceSessionState; seq: null; rejection: RaceCommandRejection };

export function enqueueRaceCommand(session: RaceSessionState, input: RaceCommandInput): EnqueueRaceCommandResult {
  if (session.done) {
    return {
      session, seq: null,
      rejection: { seq: -1, carIndex: input.carIndex, code: 'RACE_CMD_CAR_NOT_RUNNING', tick: session.startTickGlobal + session.nextElapsedTicks },
    };
  }
  const seq = session.commandSeqCounter++;
  session.pendingCommands.push({ ...input, seq } as RaceCommand);
  return { session, seq };
}

// ---------------------------------------------------------------------------
// Step P1–P9 (§4.1)
// ---------------------------------------------------------------------------

export interface StepRaceResult {
  session: RaceSessionState; samples: RaceSample[]; events: RaceCauseEvent[]; done: boolean; outcome: RaceOutcome | null;
}

const RULE_INDEX = new Map<string, number>(RACE_EVENT_RULE_ORDER.map((r, i) => [r, i]));

export function stepRaceSession(session: RaceSessionState, options: { abortRequested?: boolean } = {}): StepRaceResult {
  if (session.done) return { session, samples: [], events: [], done: true, outcome: session.outcome };
  if (options.abortRequested || session.abortRequested) {
    session.abortRequested = false; session.done = true; session.outcome = 'aborted-operator';
    return { session, samples: [], events: [], done: true, outcome: 'aborted-operator' };
  }
  const elapsed = session.nextElapsedTicks;
  const globalTick = session.startTickGlobal + elapsed;
  const dt = RACE_STEP_SECONDS;
  const track = session.config.track;
  const entryByCar = new Map<number, RaceCarEntryInput>(session.config.entries.map((e) => [e.carIndex, e]));
  const carByIndex = new Map<number, RaceCarState>(session.cars.map((c) => [c.carIndex, c]));
  const statusAtStart = new Map<number, RaceCarState['status']>(session.cars.map((c) => [c.carIndex, c.status]));
  const extOf = (car: RaceCarState): RaceCarExtState => session.extByCarIndex[String(car.carIndex)];

  // Snapshot de tráfego/classificação do início do tick (P3 lê antes de mover; AI P1 também)
  const orderAtStart = [...session.cars].sort((a, b) => b.progressM - a.progressM || a.carIndex - b.carIndex);
  const gapAheadAtStart = new Map<number, number | null>();
  const aheadCarAtStart = new Map<number, RaceCarState | null>();
  orderAtStart.forEach((car, i) => {
    const ahead = i > 0 ? orderAtStart[i - 1] : null;
    aheadCarAtStart.set(car.carIndex, ahead);
    gapAheadAtStart.set(car.carIndex, ahead ? ahead.progressM - car.progressM : null);
  });

  // ----- P1: comandos (seq asc) + decisões AI -----
  const pending = [...session.pendingCommands].sort((a, b) => a.seq - b.seq);
  session.pendingCommands = [];
  for (const cmd of pending) {
    const car = carByIndex.get(cmd.carIndex);
    const reject = (code: RaceCommandRejection['code']): void => {
      session.rejectedCommands.push({ seq: cmd.seq, carIndex: cmd.carIndex, code, tick: globalTick });
    };
    if (!car || car.controller !== 'player') { reject('RACE_CMD_NOT_PLAYER_CAR'); continue; }
    if (car.status === 'in-pit') { reject('RACE_CMD_CAR_IN_PIT'); continue; }
    if (car.status !== 'running') { reject('RACE_CMD_CAR_NOT_RUNNING'); continue; }
    if (cmd.type === 'set-pace') { car.paceMode = cmd.paceMode; session.appliedCommandLog.push(cmd); }
    else if (cmd.type === 'set-engine-mode') { car.engineMode = cmd.engineMode; session.appliedCommandLog.push(cmd); }
    else {
      if (car.pitPending) { reject('RACE_CMD_PIT_ALREADY_PENDING'); continue; }
      if (car.lapsCompleted >= track.laps - 1) { reject('RACE_CMD_TOO_LATE_TO_PIT'); continue; }
      car.pitPending = { tyreCompound: cmd.tyreCompound, lightRepair: cmd.lightRepair, requestedAtElapsedTicks: elapsed };
      session.appliedCommandLog.push(cmd);
    }
  }
  for (const car of session.cars) {
    if (car.controller !== 'ai' || car.status !== 'running') continue;
    const entry = entryByCar.get(car.carIndex)!; const profile = entry.aiProfile!;
    const ext = extOf(car);
    const fuelEst = fuelLapsRemainingEst(car, ext.snapshotFuelPerLapL);
    const lapsRemaining = track.laps - car.lapsCompleted;
    const dec = decideAiModes(profile, car, gapAheadAtStart.get(car.carIndex) ?? null, fuelEst, lapsRemaining);
    car.paceMode = dec.paceMode; car.engineMode = dec.engineMode;
  }

  // ----- P2: pit em curso -----
  const exitedPit = new Set<number>();
  for (const car of session.cars) {
    if (car.status !== 'in-pit') continue;
    car.pitTicksRemaining -= 1;
    if (car.pitTicksRemaining <= 0) {
      car.pitTicksRemaining = 0;
      const ext = extOf(car);
      // (1) pneu novo
      if (car.pitActiveTyreCompound) {
        car.tyreCompound = car.pitActiveTyreCompound;
        car.tyreHealthFrontPercent = 100; car.tyreHealthRearPercent = 100;
        car.tyreSetsUsed += 1; ext.tyreCompoundHistory.push(car.pitActiveTyreCompound);
        ext.tyreDepletedEmitted = false;
      }
      // (2) reparo leve (nunca motor)
      if (car.pitActiveLightRepair) {
        const c = car.componentHealthPercent; const R = RACE_LIGHT_REPAIR_RESTORE_PERCENT;
        c['brakes-front'] = clampHealth(c['brakes-front'] + R.brakesPercent);
        c['brakes-rear'] = clampHealth(c['brakes-rear'] + R.brakesPercent);
        c.suspension = clampHealth(c.suspension + R.suspensionPercent);
        c.chassis = clampHealth(c.chassis + R.chassisPercent);
      }
      // (3) status='running' só no fim do tick (este tick não se move)
      car.pitActiveTyreCompound = null; car.pitActiveLightRepair = false;
      exitedPit.add(car.carIndex);
    }
  }

  // ----- P3: tráfego + movimento -----
  const moved = new Set<number>();
  const crossedLine = new Set<number>();
  const finishedTick = new Set<number>();
  const healthStart = new Map<number, number>();
  for (const car of session.cars) {
    if (car.status !== 'running' || exitedPit.has(car.carIndex)) continue;
    const entry = entryByCar.get(car.carIndex)!;
    const sector = sectorAtProgress(track, car.progressM);
    const paceF = RACE_PACE_FACTORS[car.paceMode];
    const hf = healthFactorOfCar(car);
    healthStart.set(car.carIndex, hf); car.healthFactor01 = hf;
    const tyreMin = tyreHealthMin(car);
    const tyreSpeedFactor = RACE_SPEED.wornTyreSpeedFloor + (1 - RACE_SPEED.wornTyreSpeedFloor) * (tyreMin / 100);
    const fuelFactor = car.initialFuelL > 0 ? 1 + RACE_SPEED.fuelWeightBonusMaxFraction * (car.fuelUsedL / car.initialFuelL) : 1;
    const damageMin = Math.min(car.componentHealthPercent.chassis, car.componentHealthPercent.suspension);
    const damageFactor = RACE_SPEED.damageSpeedFloor + (1 - RACE_SPEED.damageSpeedFloor) * (damageMin / 100);
    let trafficFactor = 1;
    const ahead = aheadCarAtStart.get(car.carIndex) ?? null;
    const gapAhead = gapAheadAtStart.get(car.carIndex) ?? null;
    if (ahead && gapAhead != null && gapAhead < RACE_TRAFFIC.gapM &&
      (statusAtStart.get(ahead.carIndex) === 'running' || statusAtStart.get(ahead.carIndex) === 'in-pit')) {
      let penalty = RACE_TRAFFIC.speedPenaltyFraction;
      if (car.paceMode === 'attack' && car.controlMargin01 > RACE_TRAFFIC.attackMarginMin01) penalty *= RACE_TRAFFIC.attackPenaltyFractionOfBase;
      trafficFactor = 1 - penalty;
    }
    let target = sector.referenceSpeedMps * entry.setup.paceFactor01 * driverPaceFactor(entry) * paceF.speedFactor *
      tyreSpeedFactor * fuelFactor * trafficFactor * damageFactor * hf;
    if (tyreMin <= 0) target = Math.min(target, RACE_BLOWN_TYRE_CRAWL_MPS);
    car.targetSpeedMps = target;
    const tau = target > car.speedMps ? RACE_SPEED.accelTauSec : RACE_SPEED.decelTauSec;
    car.speedMps += (target - car.speedMps) * Math.min(1, dt / tau);
    const prevProgress = car.progressM;
    car.progressM += car.speedMps * dt;
    moved.add(car.carIndex);
    const len = track.lapLengthM;
    const floorPrev = Math.floor(prevProgress / len); const floorNew = Math.floor(car.progressM / len);
    if (floorNew > floorPrev) crossedLine.add(car.carIndex);
    // voltas completas: múltiplos >= 1×len cruzados (a linha de largada em 0 não é volta)
    // conta múltiplos m*len com prev < m*len <= new, m>=1
    let m = Math.floor(prevProgress / len) + 1; if (m < 1) m = 1;
    while (m * len <= car.progressM && prevProgress < m * len) {
      if (car.lapsCompleted < track.laps) {
        car.lapsCompleted += 1;
        const lapTime = (elapsed - car.lapStartElapsedTicks) * dt;
        car.lapTimesSec.push(lapTime);
        if (car.bestLapTimeSec == null || lapTime < car.bestLapTimeSec) {
          car.bestLapTimeSec = lapTime; car.bestLapNumber = car.lapsCompleted;
        }
        car.lapStartElapsedTicks = elapsed;
        if (car.lapsCompleted >= track.laps) {
          car.finishElapsedTicks = elapsed; car.finishGlobalTick = globalTick;
          car.status = 'finished'; finishedTick.add(car.carIndex);
        }
      }
      m += 1;
    }
    car.sectorIndex = sectorAtProgress(track, car.progressM).index;
  }

  // ----- P4: consumo e desgaste -----
  const fatigueByCar = new Map<number, Array<{ part: PartInstance; before: number }>>();
  const aiFatigueCar = new Set<number>();
  const turboSpeedByCar = new Map<number, number | null>();
  const oilMinByCar = new Map<number, number>();
  const brakeSevereByCar = new Map<number, { required: number; active: boolean }>();
  for (const car of session.cars) {
    if (!moved.has(car.carIndex)) continue;
    const entry = entryByCar.get(car.carIndex)!; const ext = extOf(car);
    const sector = sectorAtProgress(track, car.progressM); car.sectorIndex = sector.index;
    const paceF = RACE_PACE_FACTORS[car.paceMode]; const modeF = RACE_ENGINE_MODE_FACTORS[car.engineMode];
    const hf = healthStart.get(car.carIndex) ?? car.healthFactor01;
    let oilHealthFactor = 1; let oilCooler01 = 1;
    if (car.enginePartsWorking) {
      const parts = car.enginePartsWorking;
      oilHealthFactor = clamp((minHealthInSlot(parts, 'oil-pump') + (minHealthInSlot(parts, 'main-bearings') + minHealthInSlot(parts, 'rod-bearings')) / 2) / 200, 0.3, 1);
      oilCooler01 = minHealthInSlot(parts, 'oil-cooler') / 100;
    } else {
      oilHealthFactor = clamp(car.componentHealthPercent.engine / 100, 0.3, 1);
      oilCooler01 = car.componentHealthPercent.engine / 100;
    }
    const out = computeRaceEngineTick({
      eng: entry.engine, sector, speedMps: car.speedMps, paceLoadFactor: paceF.engineLoadFactor,
      powerFactor01: modeF.powerFactor01, fuelFactor01: modeF.fuelFactor01, heatFactor01: modeF.heatFactor01,
      boostOffsetBarAbs: modeF.boostOffsetBarAbs, afrOffset: modeF.afrOffset, knockAdd01: modeF.knockAdd01,
      healthFactor01: hf, coolingFactor01: entry.setup.coolingFactor01,
      oilHealthFactor, oilCoolerHealth01: oilCooler01,
      prev: { rpm: car.rpm, boostBarAbs: car.boostBarAbs, knock01: car.knockIndicator01, coolantC: car.coolantTemperatureC, oilTempC: car.oilTemperatureC, egtC: car.exhaustGasTemperatureC },
      dt,
    });
    car.rpm = out.rpm; car.powerKw = out.powerKw; car.boostBarAbs = out.boostBarAbs; car.chargeTempC = out.chargeTempC;
    car.coolantTemperatureC = out.coolantC; car.oilTemperatureC = out.oilTempC; car.exhaustGasTemperatureC = out.egtC;
    car.oilPressureBar = out.oilPressureBar; car.knockIndicator01 = out.knock01; car.vibrationMmS = out.vibrationMmS;
    car.engineLoad01 = out.engineLoad01;
    turboSpeedByCar.set(car.carIndex, out.turboSpeedRpm); oilMinByCar.set(car.carIndex, out.oilMinBar);

    // combustível (único lugar onde fuelRemainingL muda; monotônico)
    const fuelRate = out.fuelRateLPerHour * paceF.fuelFactor * modeF.fuelFactor01;
    car.fuelUsedL += fuelRate * dt / 3600;
    car.fuelRemainingL = car.initialFuelL - car.fuelUsedL;

    // pneus
    const comp = RACE_TYRE_COMPOUNDS[car.tyreCompound];
    const wearF = tyreWearFactorOf(entry);
    const baseTyre = comp.wearPercentPerHour * sector.tyreWearFactor01 * track.surfaceFactor01 * paceF.tyreWearFactor * wearF;
    car.tyreHealthFrontPercent = clampHealth(car.tyreHealthFrontPercent - baseTyre * RACE_TYRE_AXLE_WEAR_FACTOR.front / 3600 * dt);
    car.tyreHealthRearPercent = clampHealth(car.tyreHealthRearPercent - baseTyre * RACE_TYRE_AXLE_WEAR_FACTOR.rear / 3600 * dt);

    // freios: temperatura
    const speedRatio = clamp(car.speedMps / Math.max(sector.referenceSpeedMps, 1e-9), 0, 1.2);
    const amb = track.weather.ambientTemperatureC;
    const targetF = amb + sector.brakeStress01 * paceF.brakeStressFactor * speedRatio * RACE_BRAKE_MODEL.tempSpanC / entry.setup.brakeCoolingFactor01;
    const targetR = amb + sector.brakeStress01 * 0.8 * paceF.brakeStressFactor * speedRatio * RACE_BRAKE_MODEL.tempSpanC / entry.setup.brakeCoolingFactor01;
    car.brakeTempFrontC = lagStep(car.brakeTempFrontC, targetF, dt, targetF > car.brakeTempFrontC ? RACE_BRAKE_MODEL.heatingTauSec : RACE_BRAKE_MODEL.coolingTauSec);
    car.brakeTempRearC = lagStep(car.brakeTempRearC, targetR, dt, targetR > car.brakeTempRearC ? RACE_BRAKE_MODEL.heatingTauSec : RACE_BRAKE_MODEL.coolingTauSec);
    // freios: saúde
    const brakeWear = (base: number, stress: number, temp: number): number => {
      const excess = Math.max(0, (temp - RACE_THRESHOLDS.brakeTempWarningC) / (RACE_THRESHOLDS.brakeTempCriticalC - RACE_THRESHOLDS.brakeTempWarningC));
      return base * (0.4 + stress) * paceF.brakeStressFactor * (1 + excess * RACE_BRAKE_MODEL.tempWearCoeff);
    };
    car.componentHealthPercent['brakes-front'] = clampHealth(car.componentHealthPercent['brakes-front'] -
      brakeWear(RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR['brakes-front'], sector.brakeStress01, car.brakeTempFrontC) / 3600 * dt);
    car.componentHealthPercent['brakes-rear'] = clampHealth(car.componentHealthPercent['brakes-rear'] -
      brakeWear(RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR['brakes-rear'], sector.brakeStress01 * 0.8, car.brakeTempRearC) / 3600 * dt);

    // motor: desgaste
    const eng = entry.engine;
    const oilDeficit = out.oilMinBar > 0 ? clamp((out.oilMinBar - out.oilPressureBar) / out.oilMinBar, 0, 1) : 0;
    const knockF = 1 + maxZero(out.knock01 - RACE_ENGINE_WEAR.knockThreshold01) * RACE_ENGINE_WEAR.knockCoeff;
    const vibF = 1 + maxZero(out.vibrationMmS - RACE_ENGINE_WEAR.vibrationThresholdMmS) * RACE_ENGINE_WEAR.vibrationCoeff;
    const overspeedRef = Math.min(eng.rpmLimitRpm, eng.minCriticalMaxRpm ?? eng.rpmLimitRpm);
    const overspeedF = 1 + maxZero(out.rpm / overspeedRef - 1) * RACE_ENGINE_WEAR.overspeedCoeff;
    const boostExcessF = eng.layout === 'turbo-1.5' && eng.criticalBoostBarAbs != null && out.boostBarAbs != null
      ? 1 + maxZero(out.boostBarAbs / eng.criticalBoostBarAbs - RACE_ENGINE_WEAR.boostExcessThresholdRatio) * RACE_ENGINE_WEAR.boostExcessCoeff : 1;
    const egtF = 1 + maxZero(out.egtC / eng.criticalEgtC - 0.85) * 3;
    const turboOverF = out.turboSpeedRpm != null && eng.maxTurboSpeedRpm != null
      ? 1 + maxZero(out.turboSpeedRpm / eng.maxTurboSpeedRpm - 0.85) * 3 : 1;
    if (car.enginePartsWorking) {
      const criticalSet = new Set<string>(DYNO_CRITICAL_SLOTS as readonly string[]);
      const crossed: Array<{ part: PartInstance; before: number }> = [];
      const revThisTick = out.rpm / 60 * dt;
      for (const part of car.enginePartsWorking) {
        const cat = partCategory(part.slot);
        const wEgt = DYNO_PART_TEMP_EGT_WEIGHT[part.slot] ?? 0;
        const partTemp = out.coolantC * (1 - wEgt) + out.egtC * wEgt;
        const softRef = (part.slot === 'exhaust-system' || part.slot === 'turbocharger') ? eng.criticalEgtC : eng.criticalCoolantC;
        const tempExcessF = 1 + maxZero(partTemp - 0.7 * softRef) * 0.03;
        const load01 = clamp(out.engineLoad01, 0, 1);
        let stress: number;
        if (cat === 'rotativo') {
          const k = part.slot === 'pistons' || part.slot === 'piston-rings' ? knockF : 1;
          stress = load01 * load01 * (1 + oilDeficit * 3) * vibF * overspeedF * k;
        } else if (cat === 'combustao') {
          const e = part.slot === 'exhaust-valves' || part.slot === 'cylinder-head' || part.slot === 'head-gasket' ? egtF : 1;
          stress = load01 * knockF * tempExcessF * e;
        } else if (cat === 'turbo') {
          const t = part.slot === 'turbocharger' || part.slot === 'wastegate' ? turboOverF : 1;
          stress = load01 * boostExcessF * egtF * t;
        } else {
          stress = (0.5 + 0.5 * load01) * (1 + (tempExcessF - 1) * 0.3) * (part.slot === 'camshaft' ? overspeedF : 1);
        }
        const wearRate = DYNO_BASE_WEAR_PERCENT_PER_HOUR[part.slot] * stress;
        const before = part.healthPercent;
        part.healthPercent = Math.max(0, before - wearRate / 3600 * dt);
        part.operatingHours += dt / 3600;
        part.mechanicalCycles += revThisTick;
        if (criticalSet.has(part.slot) && before > 0 && part.healthPercent <= 0) crossed.push({ part, before });
      }
      if (!ext.coldThermalCycleCounted && (out.coolantC > amb || out.oilTempC > amb || out.egtC > amb)) {
        for (const p of car.enginePartsWorking) p.thermalCycles += 1;
        ext.coldThermalCycleCounted = true;
      }
      if (crossed.length) fatigueByCar.set(car.carIndex, crossed);
      car.componentHealthPercent.engine = minCriticalHealth(car.enginePartsWorking);
    } else {
      const before = car.componentHealthPercent.engine;
      const tempAggF = 1 + maxZero(out.coolantC - 0.7 * eng.criticalCoolantC) * 0.03;
      const rate = RACE_AI_ENGINE_BASE_WEAR_PERCENT_PER_HOUR * out.engineLoad01 * out.engineLoad01 * knockF * tempAggF;
      car.componentHealthPercent.engine = clampHealth(before - rate / 3600 * dt);
      if (before > 0 && car.componentHealthPercent.engine <= 0) aiFatigueCar.add(car.carIndex);
    }

    // agregados: caixa / suspensão (chassi: sem desgaste ambiente)
    const c = car.componentHealthPercent;
    c.gearbox = clampHealth(c.gearbox - RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR.gearbox * (0.5 + sector.gripDemand01) * paceF.engineLoadFactor / 3600 * dt);
    c.suspension = clampHealth(c.suspension - RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR.suspension * (0.4 + sector.bumpFactor01) * (tyreHealthMin(car) <= 0 ? 3 : 1) / 3600 * dt);
    car.componentHealthPercent.engine = car.controller === 'player' ? engineHealthPercentOf(car) : c.engine;

    // picos (todos os ticks movidos)
    ext.peaks.maxBrakeTempFrontC = Math.max(ext.peaks.maxBrakeTempFrontC, car.brakeTempFrontC);
    ext.peaks.maxCoolantC = Math.max(ext.peaks.maxCoolantC, car.coolantTemperatureC);
    ext.peaks.maxOilTempC = Math.max(ext.peaks.maxOilTempC, car.oilTemperatureC);
    ext.peaks.maxKnock01 = Math.max(ext.peaks.maxKnock01, car.knockIndicator01);
    ext.peaks.minTyreHealthPercent = Math.min(ext.peaks.minTyreHealthPercent, tyreHealthMin(car));

    const brakeMin = Math.min(c['brakes-front'], c['brakes-rear']);
    brakeSevereByCar.set(car.carIndex, {
      active: Math.max(car.brakeTempFrontC, car.brakeTempRearC) >= RACE_THRESHOLDS.brakeTempCriticalC || brakeMin <= 0,
      required: brakeMin <= 0 ? 0 : 300,
    });
  }

  // ----- P5/P6: eventos (coleta; ordenação/ids após P6) -----
  const tickEvents: RaceCauseEvent[] = [];
  let seqTmp = 0;
  const lapNumberOf = (car: RaceCarState): number => Math.min(car.lapsCompleted + 1, track.laps);
  const mkEvent = (
    car: RaceCarState, ruleId: RaceFailureRuleId, opts: {
      partId: string | null; slot: PartSlotId | null; componentId: RaceComponentId | null; whatBroke: string;
      causing: CausingReading; secondary?: CausingReading[]; activeTicks: number; effects: RaceEffectCode[];
      healthAfter: number | null; crashSeverity?: RaceCrashSeverity | null;
    },
  ): void => {
    tickEvents.push({
      id: '', seq: -1, ruleId, why: ruleId, context: 'corrida', stepId: null, carIndex: car.carIndex,
      tick: globalTick, raceElapsedTicks: elapsed, lapNumber: lapNumberOf(car), sectorIndex: car.sectorIndex,
      partId: opts.partId, slot: opts.slot, componentId: opts.componentId, whatBroke: opts.whatBroke,
      causingReading: opts.causing, secondaryReadings: opts.secondary ?? [], conditionActiveTicks: opts.activeTicks,
      conditionDurationSec: opts.activeTicks * dt, effects: opts.effects, healthAfterPercent: opts.healthAfter,
      crashSeverity: opts.crashSeverity ?? null,
    });
    seqTmp++;
  };
  const advance = (car: RaceCarState, ruleId: RaceFailureRuleId, active: boolean, required: number): { activeTicks: number; crossed: boolean } => {
    const prev = car.conditionActiveTicks[ruleId] ?? 0;
    if (!active) { car.conditionActiveTicks[ruleId] = 0; return { activeTicks: 0, crossed: false }; }
    const now = prev + 1; car.conditionActiveTicks[ruleId] = now;
    const crossed = required === 0 ? prev === 0 : prev < required && now >= required;
    return { activeTicks: now, crossed };
  };
  const crashSeverityOf = (energy: number): RaceCrashSeverity =>
    energy < RACE_CRASH_SEVERITY_BANDS.lightBelow01 ? 'light' : energy < RACE_CRASH_SEVERITY_BANDS.mediumBelow01 ? 'medium' : 'heavy';
  const applyCrashDamage = (car: RaceCarState, energy: number): void => {
    const e = clamp(energy, 0, 1.5); const c = car.componentHealthPercent; const D = RACE_CRASH_DAMAGE_PERCENT;
    c.chassis = clampHealth(c.chassis - e * D.chassisPerEnergy01);
    c.suspension = clampHealth(c.suspension - e * D.suspensionPerEnergy01);
    c.gearbox = clampHealth(c.gearbox - e * D.gearboxPerEnergy01);
    if (car.brakeTempFrontC >= car.brakeTempRearC) c['brakes-front'] = clampHealth(c['brakes-front'] - e * D.brakesPerEnergy01);
    else c['brakes-rear'] = clampHealth(c['brakes-rear'] - e * D.brakesPerEnergy01);
    car.tyreHealthFrontPercent = clampHealth(car.tyreHealthFrontPercent - e * D.tyresPerEnergy01);
  };

  const brakeCrashCars = new Set<number>();
  // P5 por carro movido (exceto quem acabou de terminar)
  const p5Info = new Map<number, { excess: number }>();
  for (const car of session.cars) {
    if (!moved.has(car.carIndex) || finishedTick.has(car.carIndex)) continue;
    const entry = entryByCar.get(car.carIndex)!;
    const sector = sectorAtProgress(track, car.progressM);
    const paceF = RACE_PACE_FACTORS[car.paceMode];
    const tyreMin = tyreHealthMin(car);
    const brakeTempMax = Math.max(car.brakeTempFrontC, car.brakeTempRearC);
    const brakeFade = 1 + RACE_RISK.brakeFadeDemandCoeff *
      clamp((brakeTempMax - RACE_THRESHOLDS.brakeTempWarningC) / (RACE_THRESHOLDS.brakeTempCriticalC - RACE_THRESHOLDS.brakeTempWarningC), 0, 1);
    const tyreGripFactor = clamp(0.45 + 0.55 * (tyreMin / 100), 0.45, 1) * RACE_TYRE_COMPOUNDS[car.tyreCompound].grip01;
    const available = tyreGripFactor * entry.setup.gripFactor01 * track.weather.gripFactor01;
    const demanded = sector.gripDemand01 * paceF.gripDemandFactor *
      (0.85 + RACE_RISK.aggressionDemandCoeff * (entry.driverAttributes.aggression / 100)) * brakeFade;
    const margin = available - demanded;
    const excess = Math.max(0, -margin);
    const effectiveExcess = Math.max(0, excess - (entry.driverAttributes.consistency / 100) * RACE_RISK.consistencyAllowanceMax01);
    if (margin < 0) car.lossOfControlStreakTicks += 1; else car.lossOfControlStreakTicks = 0;
    if (effectiveExcess > 0) car.riskIntegral01 += effectiveExcess * dt * RACE_RISK.accumulationRatePerSec;
    else if (margin >= 0) car.riskIntegral01 = Math.max(0, car.riskIntegral01 - RACE_RISK.recoveryPerSec * dt);
    car.riskIntegral01 = clamp(car.riskIntegral01, 0, 2 * RACE_THRESHOLDS.riskThreshold01);
    car.demandedGrip01 = demanded; car.availableGrip01 = available; car.controlMargin01 = margin;
    p5Info.set(car.carIndex, { excess });
    const ext = extOf(car);
    ext.peaks.maxRiskIntegral01 = Math.max(ext.peaks.maxRiskIntegral01, car.riskIntegral01);

    // CRASH_BRAKE_DEMAND (§6.3): cruzamento do freio neste tick sob demanda alta
    const bs = brakeSevereByCar.get(car.carIndex);
    const brakePrev = car.conditionActiveTicks['RACE_BRAKE_SYSTEM_FAILURE'] ?? 0;
    const brakeCrossNow = !!bs && bs.active && (bs.required === 0 ? brakePrev === 0 : brakePrev < bs.required && brakePrev + 1 >= bs.required);
    const demandHigh = sector.brakeStress01 >= 0.6 && car.speedMps >= 0.6 * sector.referenceSpeedMps;
    if (brakeCrossNow && demandHigh) {
      brakeCrashCars.add(car.carIndex);
      const energy = clamp(car.speedMps / Math.max(sector.referenceSpeedMps * 1.2, 1e-9), 0, 1) * (1 + Math.min(sector.brakeStress01, 1));
      const clampedE = clamp(energy, 0, 1.5);
      applyCrashDamage(car, clampedE);
      const hottestFront = car.brakeTempFrontC >= car.brakeTempRearC;
      const sec: CausingReading[] = [
        reading('speedMps', car.speedMps, 'm/s', 0.6 * sector.referenceSpeedMps, '>='),
        reading('brakeStress01', sector.brakeStress01, '01', 0.6, '>='),
        reading('crashEnergy01', clampedE, '01', clampedE, '=='),
      ];
      mkEvent(car, 'CRASH_BRAKE_DEMAND', {
        partId: null, slot: null, componentId: hottestFront ? 'brakes-front' : 'brakes-rear', whatBroke: 'sistema-de-freios',
        causing: reading(hottestFront ? 'brakeTempFrontC' : 'brakeTempRearC', hottestFront ? car.brakeTempFrontC : car.brakeTempRearC, '°C', RACE_THRESHOLDS.brakeTempCriticalC, '>='),
        secondary: sec, activeTicks: bs!.required === 0 ? brakePrev + 1 : bs!.required,
        effects: ['brake-failure', 'crash', 'chassis-damage', 'race-retirement'],
        healthAfter: car.componentHealthPercent.chassis, crashSeverity: crashSeverityOf(clampedE),
      });
      continue; // batida de freio precede as demais deste carro no tick
    }

    const criticalState = tyreMin <= RACE_THRESHOLDS.tyreCriticalHealthPercent ||
      brakeTempMax >= RACE_THRESHOLDS.brakeTempCriticalC ||
      Math.min(car.componentHealthPercent['brakes-front'], car.componentHealthPercent['brakes-rear']) <= 0 ||
      demanded >= RACE_THRESHOLDS.criticalDemand01;
    if (car.riskIntegral01 >= RACE_THRESHOLDS.riskThreshold01 && criticalState) {
      const energy = clamp(car.speedMps / Math.max(sector.referenceSpeedMps * 1.2, 1e-9), 0, 1) * (1 + Math.min(excess, 1));
      const clampedE = clamp(energy, 0, 1.5);
      applyCrashDamage(car, clampedE);
      mkEvent(car, 'CRASH_LOSS_OF_CONTROL', {
        partId: null, slot: null, componentId: 'chassis', whatBroke: 'perda-de-controle',
        causing: reading('controlMargin01', margin, '01', 0, '<'),
        secondary: [
          reading('demandedGrip01', demanded, '01', demanded, '=='),
          reading('availableGrip01', available, '01', available, '=='),
          reading('riskIntegral01', car.riskIntegral01, '01', RACE_THRESHOLDS.riskThreshold01, '>='),
          reading('tyreHealthPercent', tyreMin, '%', RACE_THRESHOLDS.tyreCriticalHealthPercent, '<='),
          reading('brakeTempMaxC', brakeTempMax, '°C', RACE_THRESHOLDS.brakeTempWarningC, '=='),
          reading('crashEnergy01', clampedE, '01', clampedE, '=='),
        ],
        activeTicks: car.lossOfControlStreakTicks,
        effects: ['loss-of-control', 'crash', 'chassis-damage', 'race-retirement'],
        healthAfter: car.componentHealthPercent.chassis, crashSeverity: crashSeverityOf(clampedE),
      });
    }
  }

  // P6: falhas por limite na ordem RACE_EVENT_RULE_ORDER (crash já tratado em P5)
  for (const car of session.cars) {
    if (!moved.has(car.carIndex) || finishedTick.has(car.carIndex)) continue;
    const entry = entryByCar.get(car.carIndex)!; const eng = entry.engine; const ext = extOf(car);
    const isPlayer = car.controller === 'player';
    const partOf = (slot: PartSlotId): string | null => isPlayer ? firstPartIdOfSlot(car.enginePartsWorking, slot) : null;
    const slotOf = (slot: PartSlotId): PartSlotId | null => isPlayer ? slot : null;
    const compEngine: RaceComponentId = 'engine';
    const dur = (r: RaceFailureRuleId): number => RACE_FAILURE_DURATIONS_TICKS[r] ?? 0;
    const retiredFx = (fx: RaceEffectCode[]): RaceEffectCode[] => [...fx, 'race-retirement'];

    // 1 TURBO
    {
      const boost = car.boostBarAbs; const tspd = turboSpeedByCar.get(car.carIndex) ?? null;
      const critB = eng.criticalBoostBarAbs; const critT = eng.maxTurboSpeedRpm;
      const overB = boost != null && critB != null && boost > critB;
      const overT = tspd != null && critT != null && tspd > critT;
      const adv = advance(car, 'TURBO_OVERBOOST_OR_OVERSPEED', overB || overT, dur('TURBO_OVERBOOST_OR_OVERSPEED'));
      if (adv.crossed) {
        const useBoost = overB && (critT == null || tspd == null || boost! / critB! >= tspd / critT);
        mkEvent(car, 'TURBO_OVERBOOST_OR_OVERSPEED', {
          partId: partOf('turbocharger'), slot: slotOf('turbocharger'), componentId: isPlayer ? null : compEngine, whatBroke: 'turbocharger',
          causing: useBoost ? reading('boostBarAbs', boost!, 'bar abs', critB!, '>') : reading('turboSpeedRpm', tspd!, 'rpm', critT!, '>'),
          secondary: [reading('engineLoad01', car.engineLoad01, '01', car.engineLoad01, '==')],
          activeTicks: adv.activeTicks, effects: retiredFx(['turbo-damage', 'power-loss', 'engine-stopped']), healthAfter: null,
        });
      }
    }
    // 2 OVERSPEED
    {
      const thr = Math.min(eng.rpmLimitRpm, eng.minCriticalMaxRpm ?? eng.rpmLimitRpm);
      const adv = advance(car, 'OVERSPEED_VALVE_AND_ROD_DAMAGE', car.rpm > thr, dur('OVERSPEED_VALVE_AND_ROD_DAMAGE'));
      if (adv.crossed) mkEvent(car, 'OVERSPEED_VALVE_AND_ROD_DAMAGE', {
        partId: null, slot: null, componentId: isPlayer ? null : compEngine, whatBroke: 'valvulas-e-bielas',
        causing: reading('rpm', car.rpm, 'rpm', thr, '>'),
        secondary: [reading('rpmLimitRpm', eng.rpmLimitRpm, 'rpm', eng.rpmLimitRpm, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['valve-damage', 'bearing-damage']), healthAfter: null,
      });
    }
    // 3 DETONATION
    {
      const adv = advance(car, 'DETONATION_PISTON_RING_DAMAGE', car.knockIndicator01 >= RACE_THRESHOLDS.knockFailure01, dur('DETONATION_PISTON_RING_DAMAGE'));
      if (adv.crossed) mkEvent(car, 'DETONATION_PISTON_RING_DAMAGE', {
        partId: partOf('pistons'), slot: slotOf('pistons'), componentId: isPlayer ? null : compEngine, whatBroke: 'pistoes',
        causing: reading('knockIndicator01', car.knockIndicator01, '01', RACE_THRESHOLDS.knockFailure01, '>='),
        secondary: [reading('coolantTemperatureC', car.coolantTemperatureC, '°C', car.coolantTemperatureC, '=='),
          ...(car.boostBarAbs != null ? [reading('boostBarAbs', car.boostBarAbs, 'bar abs', car.boostBarAbs, '==')] : [])],
        activeTicks: adv.activeTicks, effects: retiredFx(['piston-damage', 'power-loss', 'overheating']), healthAfter: null,
      });
    }
    // 4 OIL PRESSURE
    {
      const oilMin = oilMinByCar.get(car.carIndex) ?? 0;
      const adv = advance(car, 'OIL_PRESSURE_LOW_BEARING_STARVATION', car.oilPressureBar < oilMin, dur('OIL_PRESSURE_LOW_BEARING_STARVATION'));
      if (adv.crossed) mkEvent(car, 'OIL_PRESSURE_LOW_BEARING_STARVATION', {
        partId: partOf('rod-bearings'), slot: slotOf('rod-bearings'), componentId: isPlayer ? null : compEngine, whatBroke: 'bronzinas',
        causing: reading('oilPressureBar', car.oilPressureBar, 'bar', oilMin, '<'),
        secondary: [reading('rpm', car.rpm, 'rpm', car.rpm, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['bearing-damage', 'engine-seizure']), healthAfter: null,
      });
    }
    // 5 OVERHEAT
    {
      const active = car.coolantTemperatureC >= eng.criticalCoolantC || car.oilTemperatureC >= eng.criticalOilTempC;
      const adv = advance(car, 'OVERHEAT_HEAD_GASKET_FAILURE', active, dur('OVERHEAT_HEAD_GASKET_FAILURE'));
      if (adv.crossed) {
        const useCool = car.coolantTemperatureC / eng.criticalCoolantC >= car.oilTemperatureC / eng.criticalOilTempC;
        mkEvent(car, 'OVERHEAT_HEAD_GASKET_FAILURE', {
          partId: partOf('head-gasket'), slot: slotOf('head-gasket'), componentId: isPlayer ? null : compEngine, whatBroke: 'junta-do-cabecote',
          causing: useCool ? reading('coolantTemperatureC', car.coolantTemperatureC, '°C', eng.criticalCoolantC, '>=')
            : reading('oilTemperatureC', car.oilTemperatureC, '°C', eng.criticalOilTempC, '>='),
          secondary: [reading('coolantTemperatureC', car.coolantTemperatureC, '°C', eng.criticalCoolantC, '>='),
            reading('oilTemperatureC', car.oilTemperatureC, '°C', eng.criticalOilTempC, '>=')],
          activeTicks: adv.activeTicks, effects: retiredFx(['head-gasket-blowout', 'overheating', 'engine-stopped']), healthAfter: null,
        });
      }
    }
    // 6 EGT
    {
      const adv = advance(car, 'EXHAUST_OVERTEMPERATURE_DAMAGE', car.exhaustGasTemperatureC >= eng.criticalEgtC, dur('EXHAUST_OVERTEMPERATURE_DAMAGE'));
      if (adv.crossed) mkEvent(car, 'EXHAUST_OVERTEMPERATURE_DAMAGE', {
        partId: partOf('exhaust-system'), slot: slotOf('exhaust-system'), componentId: isPlayer ? null : compEngine, whatBroke: 'sistema-de-escape',
        causing: reading('exhaustGasTemperatureC', car.exhaustGasTemperatureC, '°C', eng.criticalEgtC, '>='),
        secondary: [reading('rpm', car.rpm, 'rpm', car.rpm, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['turbo-damage', 'power-loss', 'engine-stopped']), healthAfter: null,
      });
    }
    // 7 VALVE FLOAT
    {
      const adv = advance(car, 'VALVE_FLOAT_SPRING_INSUFFICIENT', car.rpm > eng.springLimitRpm, dur('VALVE_FLOAT_SPRING_INSUFFICIENT'));
      if (adv.crossed) mkEvent(car, 'VALVE_FLOAT_SPRING_INSUFFICIENT', {
        partId: partOf('valve-springs'), slot: slotOf('valve-springs'), componentId: isPlayer ? null : compEngine, whatBroke: 'molas-de-valvula',
        causing: reading('rpm', car.rpm, 'rpm', eng.springLimitRpm, '>'),
        secondary: [reading('springLimitRpm', eng.springLimitRpm, 'rpm', eng.springLimitRpm, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['valve-damage', 'power-loss']), healthAfter: null,
      });
    }
    // 8/9/10/12 inativas: RaceEngineSnapshot não declara anel/pistão/biela/contato (TODO §4.4 spec)
    for (const r of ['RING_BUTT_SEIZURE', 'PISTON_BORE_SCORING', 'ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE', 'PISTON_VALVE_CONTACT'] as RaceFailureRuleId[]) {
      car.conditionActiveTicks[r] = 0;
    }
    // 11 VIBRATION
    {
      const adv = advance(car, 'VIBRATION_EXCESS_DAMAGE', car.vibrationMmS >= RACE_THRESHOLDS.vibrationCriticalMmS, dur('VIBRATION_EXCESS_DAMAGE'));
      if (adv.crossed) mkEvent(car, 'VIBRATION_EXCESS_DAMAGE', {
        partId: partOf('main-bearings'), slot: slotOf('main-bearings'), componentId: isPlayer ? null : compEngine, whatBroke: 'bronzinas',
        causing: reading('vibrationMmS', car.vibrationMmS, 'mm/s', RACE_THRESHOLDS.vibrationCriticalMmS, '>='),
        secondary: [reading('rpm', car.rpm, 'rpm', car.rpm, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['bearing-damage', 'vibration-increase', 'power-loss']), healthAfter: null,
      });
    }
    // 13 FATIGUE
    if (isPlayer) {
      const crossed = fatigueByCar.get(car.carIndex) ?? [];
      if (crossed.length) car.conditionActiveTicks['FATIGUE_HEALTH_EXHAUSTED'] = 1;
      for (const { part, before } of crossed) {
        const cat = partCategory(part.slot);
        const fx: RaceEffectCode[] = cat === 'rotativo' ? ['bearing-damage', 'engine-seizure']
          : cat === 'turbo' ? ['turbo-damage', 'engine-stopped']
          : part.slot === 'head-gasket' ? ['head-gasket-blowout', 'overheating', 'engine-stopped']
          : part.slot === 'cylinder-head' ? ['power-loss', 'overheating']
          : (part.slot === 'intake-valves' || part.slot === 'exhaust-valves' || part.slot === 'valve-springs') ? ['valve-damage', 'power-loss']
          : ['power-loss'];
        mkEvent(car, 'FATIGUE_HEALTH_EXHAUSTED', {
          partId: part.id, slot: part.slot, componentId: null,
          whatBroke: part.cylinderIndex != null ? `${part.slot}-cil-${part.cylinderIndex + 1}` : part.slot,
          causing: reading('healthPercent', part.healthPercent, '%', 0, '<='),
          secondary: [reading('healthPercentBeforeTick', before, '%', before, '==')],
          activeTicks: 1, effects: retiredFx(fx), healthAfter: part.healthPercent,
        });
      }
    } else if (aiFatigueCar.has(car.carIndex)) {
      car.conditionActiveTicks['FATIGUE_HEALTH_EXHAUSTED'] = 1;
      mkEvent(car, 'FATIGUE_HEALTH_EXHAUSTED', {
        partId: null, slot: null, componentId: 'engine', whatBroke: 'motor-agregado-ai',
        causing: reading('engineHealthPercent', car.componentHealthPercent.engine, '%', 0, '<='),
        secondary: [reading('healthPercentBeforeTick', ext.initialComponentHealthPercent.engine, '%', ext.initialComponentHealthPercent.engine, '==')],
        activeTicks: 1, effects: retiredFx(['power-loss', 'engine-stopped']), healthAfter: car.componentHealthPercent.engine,
      });
    }
    // RACE_BRAKE_SYSTEM_FAILURE (suprimido se CRASH_BRAKE_DEMAND já tratou o cruzamento)
    {
      const bs = brakeSevereByCar.get(car.carIndex)!;
      const adv = advance(car, 'RACE_BRAKE_SYSTEM_FAILURE', bs.active, bs.required);
      if (adv.crossed && !brakeCrashCars.has(car.carIndex)) {
        const frontHot = car.brakeTempFrontC >= car.brakeTempRearC;
        const brakeMin = Math.min(car.componentHealthPercent['brakes-front'], car.componentHealthPercent['brakes-rear']);
        mkEvent(car, 'RACE_BRAKE_SYSTEM_FAILURE', {
          partId: null, slot: null, componentId: frontHot ? 'brakes-front' : 'brakes-rear', whatBroke: 'sistema-de-freios',
          causing: brakeMin <= 0 ? reading('brakeHealthPercent', brakeMin, '%', 0, '<=')
            : reading(frontHot ? 'brakeTempFrontC' : 'brakeTempRearC', frontHot ? car.brakeTempFrontC : car.brakeTempRearC, '°C', RACE_THRESHOLDS.brakeTempCriticalC, '>='),
          secondary: [reading('brakeTempMaxC', Math.max(car.brakeTempFrontC, car.brakeTempRearC), '°C', RACE_THRESHOLDS.brakeTempCriticalC, '>=')],
          activeTicks: adv.activeTicks, effects: retiredFx(['brake-failure', 'power-loss']), healthAfter: brakeMin,
        });
      }
    }
    // RACE_COMPONENT_FATIGUE
    for (const compId of ['gearbox', 'suspension', 'chassis'] as RaceComponentId[]) {
      if (car.componentHealthPercent[compId] <= 0) {
        car.conditionActiveTicks['RACE_COMPONENT_FATIGUE'] = 1;
        mkEvent(car, 'RACE_COMPONENT_FATIGUE', {
          partId: null, slot: null, componentId: compId, whatBroke: compId,
          causing: reading('componentHealthPercent', 0, '%', 0, '<='),
          secondary: [reading('componentHealthPercentBeforeRace', ext.initialComponentHealthPercent[compId], '%', ext.initialComponentHealthPercent[compId], '==')],
          activeTicks: 1, effects: retiredFx(['power-loss']), healthAfter: 0,
        });
      }
    }
    // RACE_FUEL_DEPLETED
    {
      const adv = advance(car, 'RACE_FUEL_DEPLETED', car.fuelRemainingL <= 0, 0);
      if (adv.crossed) mkEvent(car, 'RACE_FUEL_DEPLETED', {
        partId: null, slot: null, componentId: null, whatBroke: 'combustivel',
        causing: reading('fuelRemainingL', car.fuelRemainingL, 'L', 0, '<='),
        secondary: [reading('fuelUsedL', car.fuelUsedL, 'L', car.fuelUsedL, '==')],
        activeTicks: adv.activeTicks, effects: retiredFx(['fuel-starvation', 'engine-stopped']), healthAfter: null,
      });
    }
    // RACE_TYRE_DEPLETED (único por conjunto; não aposenta)
    {
      const tyreMin = tyreHealthMin(car);
      if (tyreMin <= 0 && !ext.tyreDepletedEmitted) {
        ext.tyreDepletedEmitted = true;
        mkEvent(car, 'RACE_TYRE_DEPLETED', {
          partId: null, slot: null, componentId: null, whatBroke: 'pneus',
          causing: reading('tyreHealthPercent', tyreMin, '%', 0, '<='),
          secondary: [reading('tyreCompound', 0, 'id', 0, '==')],
          activeTicks: 0, effects: ['tyre-depleted'], healthAfter: tyreMin,
        });
      }
    }
  }
  void seqTmp;

  // Ordena eventos do tick (regra §6.4, carIndex), atribui seq/id e aplica o primário
  tickEvents.sort((a, b) =>
    (RULE_INDEX.get(a.ruleId) ?? 99) - (RULE_INDEX.get(b.ruleId) ?? 99) || a.carIndex - b.carIndex);
  let seqInTick = 0;
  for (const ev of tickEvents) {
    ev.seq = session.eventSeqCounter++;
    ev.id = `${ev.tick}-${ev.carIndex}-${ev.ruleId}-${seqInTick++}`;
    session.events.push(ev);
  }
  const primaryByCar = new Map<number, RaceCauseEvent>();
  for (const ev of tickEvents) {
    if (ev.ruleId === 'RACE_TYRE_DEPLETED') continue;
    if (!primaryByCar.has(ev.carIndex)) primaryByCar.set(ev.carIndex, ev);
  }
  for (const [carIndex, ev] of primaryByCar) {
    const car = carByIndex.get(carIndex)!;
    car.primaryCauseEventId = ev.id; car.retirementRuleId = ev.ruleId; car.retiredElapsedTicks = elapsed;
    car.status = ev.ruleId.startsWith('CRASH_') ? 'crashed' : 'retired';
    car.pitPending = null;
  }

  // ----- P7: entrada de pit (próximo tick) -----
  for (const car of session.cars) {
    if (!moved.has(car.carIndex) || !crossedLine.has(car.carIndex)) continue;
    if (finishedTick.has(car.carIndex) || primaryByCar.has(car.carIndex)) continue;
    if (car.lapsCompleted >= track.laps) continue; // chegada não é entrada
    let req: RacePitRequest | null = null;
    if (car.controller === 'player') req = car.pitPending;
    else {
      const entry = entryByCar.get(car.carIndex)!;
      const r = decideAiPitRequest(entry.aiProfile!, car, track.laps, car.lapsCompleted);
      if (r) req = { ...r, requestedAtElapsedTicks: elapsed };
    }
    if (!req) continue;
    const duration = Math.max(RACE_PIT_MIN_TICKS, Math.round(
      (RACE_PIT_BASE_TICKS + RACE_TYRE_COMPOUNDS[req.tyreCompound].pitChangeTicks +
        (req.lightRepair && lightRepairApplicable(car) ? RACE_PIT_LIGHT_REPAIR_TICKS : 0)) *
      (1 - RACE_PIT_CREW_BONUS_MAX_FRACTION01 * entryByCar.get(car.carIndex)!.setup.pitCrewSkill01)));
    car.status = 'in-pit'; car.pitTicksRemaining = duration;
    car.pitActiveTyreCompound = req.tyreCompound; car.pitActiveLightRepair = req.lightRepair;
    car.pitStops += 1; car.pitPending = null;
  }

  // ----- P8: samples + warnings -----
  const allTerminalAfter = session.cars.every((c) => isTerminalStatus(c.status));
  const willBeLast = allTerminalAfter || elapsed + 1 >= RACE_MAX_TOTAL_TICKS;
  const orderNow = [...session.cars].sort((a, b) => b.progressM - a.progressM || a.carIndex - b.carIndex);
  session.lastClassificationOrder = orderNow.map((c) => c.carIndex);
  const posByCar = new Map<number, number>(orderNow.map((c, i) => [c.carIndex, i + 1]));
  const leaderProgress = orderNow.length ? orderNow[0].progressM : 0;
  const emitted: RaceSample[] = [];
  const stride = session.config.sampleStrideTicks;
  const upsertWarning = (car: RaceCarState, code: RaceWarningCode, metric: string, value: number, unit: string, threshold: number): void => {
    const ex = session.warnings.find((w) => w.code === code && w.carIndex === car.carIndex);
    if (!ex) session.warnings.push({
      code, carIndex: car.carIndex, metric, firstElapsedTicks: elapsed, firstGlobalTick: globalTick,
      maxValue: value, unit, threshold,
    });
    else if (value > ex.maxValue) ex.maxValue = value;
  };
  orderNow.forEach((car, idx) => {
    const ahead = idx > 0 ? orderNow[idx - 1] : null;
    const ext = extOf(car);
    const sample: RaceSample = {
      globalTick, elapsedTicks: elapsed, carIndex: car.carIndex,
      classificationPosition: posByCar.get(car.carIndex)!,
      progressM: car.progressM,
      lapNumber: Math.min(car.lapsCompleted + 1, track.laps),
      sectorIndex: car.sectorIndex, speedMps: car.speedMps, targetSpeedMps: car.targetSpeedMps,
      gapToLeaderM: leaderProgress - car.progressM,
      gapToAheadM: ahead ? ahead.progressM - car.progressM : null,
      paceMode: car.paceMode, engineMode: car.engineMode,
      inPit: car.status === 'in-pit', pitTicksRemaining: car.pitTicksRemaining, pitPending: car.pitPending != null,
      tyreCompound: car.tyreCompound, tyreHealthPercent: tyreHealthMin(car),
      brakeTempFrontC: car.brakeTempFrontC, brakeTempRearC: car.brakeTempRearC,
      brakeHealthPercent: Math.min(car.componentHealthPercent['brakes-front'], car.componentHealthPercent['brakes-rear']),
      fuelRemainingL: Math.max(0, car.fuelRemainingL),
      coolantTemperatureC: car.coolantTemperatureC, oilTemperatureC: car.oilTemperatureC,
      exhaustGasTemperatureC: car.exhaustGasTemperatureC, boostBarAbs: car.boostBarAbs,
      knockIndicator01: car.knockIndicator01, rpm: car.rpm,
      controlMargin01: car.controlMargin01, riskIntegral01: car.riskIntegral01,
      engineHealthPercent: engineHealthPercentOf(car), status: car.status,
    };
    session.lastTickSamplesByCarIndex[String(car.carIndex)] = sample;
    const forced = primaryByCar.has(car.carIndex);
    if (elapsed % stride === 0 || willBeLast || forced) {
      session.samples.push(sample); emitted.push(sample);
    }
    // warnings (só carros que se moveram; pitPending vale p/ running)
    if (moved.has(car.carIndex)) {
      const tyreMin = tyreHealthMin(car);
      if (tyreMin <= RACE_THRESHOLDS.tyreWarningHealthPercent) upsertWarning(car, 'RACE_WARN_TYRE_LOW', 'tyreHealthPercent', tyreMin, '%', RACE_THRESHOLDS.tyreWarningHealthPercent);
      const btMax = Math.max(car.brakeTempFrontC, car.brakeTempRearC);
      if (btMax >= RACE_THRESHOLDS.brakeTempWarningC) upsertWarning(car, 'RACE_WARN_BRAKE_TEMP_HIGH', 'brakeTempMaxC', btMax, '°C', RACE_THRESHOLDS.brakeTempWarningC);
      const fuelEst = fuelLapsRemainingEst(car, ext.snapshotFuelPerLapL);
      if (fuelEst < RACE_THRESHOLDS.fuelWarningLapsRemaining) upsertWarning(car, 'RACE_WARN_FUEL_LOW', 'fuelLapsRemainingEst', fuelEst, 'voltas', RACE_THRESHOLDS.fuelWarningLapsRemaining);
      if (car.coolantTemperatureC >= 115) upsertWarning(car, 'RACE_WARN_COOLANT_HIGH', 'coolantTemperatureC', car.coolantTemperatureC, '°C', 115);
      if (car.oilTemperatureC >= 130) upsertWarning(car, 'RACE_WARN_OIL_TEMP_HIGH', 'oilTemperatureC', car.oilTemperatureC, '°C', 130);
      if (car.knockIndicator01 >= 0.7) upsertWarning(car, 'RACE_WARN_KNOCK_HIGH', 'knockIndicator01', car.knockIndicator01, '01', 0.7);
      const eng = entryByCar.get(car.carIndex)!.engine;
      if (car.boostBarAbs != null && eng.criticalBoostBarAbs != null && car.boostBarAbs >= 0.9 * eng.criticalBoostBarAbs) {
        upsertWarning(car, 'RACE_WARN_BOOST_NEAR_LIMIT', 'boostBarAbs', car.boostBarAbs, 'bar abs', 0.9 * eng.criticalBoostBarAbs);
      }
      if (car.riskIntegral01 >= RACE_THRESHOLDS.riskWarning01) upsertWarning(car, 'RACE_WARN_RISK_RISING', 'riskIntegral01', car.riskIntegral01, '01', RACE_THRESHOLDS.riskWarning01);
    }
    if (car.pitPending && car.status === 'running') upsertWarning(car, 'RACE_WARN_PIT_PENDING', 'pitPending', 1, '01', 1);
  });

  // ----- P9: fim do tick / fim da corrida -----
  for (const car of session.cars) {
    if (isTerminalStatus(car.status)) { car.speedMps = 0; car.targetSpeedMps = 0; }
    if (exitedPit.has(car.carIndex)) car.status = 'running';
  }
  session.nextElapsedTicks = elapsed + 1;
  if (allTerminalAfter) { session.done = true; session.outcome = 'completed'; }
  else if (session.nextElapsedTicks >= RACE_MAX_TOTAL_TICKS) { session.done = true; session.outcome = 'timeout'; }
  return { session, samples: emitted, events: tickEvents, done: session.done, outcome: session.outcome };
}

// ---------------------------------------------------------------------------
// Finalize (§8/§9.2)
// ---------------------------------------------------------------------------

export type FinalizeRaceResult = { result: RaceResult } | { aborted: true };

function updatedPartsOf(car: RaceCarState): PartInstance[] | null {
  if (!car.enginePartsWorking) return null;
  return car.enginePartsWorking.map((p) => {
    let condition = p.condition;
    if (p.healthPercent <= 0) condition = 'failed';
    else if (p.healthPercent < 50) condition = 'damaged';
    else condition = 'used';
    return { ...p, condition, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } };
  });
}

function damageDraftFor(car: RaceCarState, session: RaceSessionState, primary: RaceCauseEvent): RaceDamageDraft | null {
  if (car.controller !== 'player') return null;
  if (primary.ruleId === 'RACE_FUEL_DEPLETED' || primary.ruleId === 'RACE_TYRE_DEPLETED') return null;
  const ext = session.extByCarIndex[String(car.carIndex)];
  const lines: RaceDamageDraftLine[] = [];
  const compLine = (id: RaceComponentId, after: number): void => {
    lines.push({
      componentId: id, partId: null, slot: null,
      healthBeforePercent: ext.initialComponentHealthPercent[id], healthAfterPercent: clampHealth(after),
      isTotalLossLine: false,
    });
  };
  const isCrash = primary.ruleId.startsWith('CRASH_');
  if (isCrash) {
    const c = car.componentHealthPercent;
    compLine('gearbox', c.gearbox); compLine('suspension', c.suspension); compLine('chassis', c.chassis);
    compLine(car.brakeTempFrontC >= car.brakeTempRearC ? 'brakes-front' : 'brakes-rear',
      car.brakeTempFrontC >= car.brakeTempRearC ? c['brakes-front'] : c['brakes-rear']);
    lines.push({
      componentId: null, partId: null, slot: null, healthBeforePercent: 100,
      healthAfterPercent: clampHealth(car.tyreHealthFrontPercent), isTotalLossLine: false,
    });
  } else if (primary.ruleId === 'FATIGUE_HEALTH_EXHAUSTED' && primary.partId) {
    const part = (car.enginePartsWorking ?? []).find((p) => p.id === primary.partId);
    if (part) lines.push({
      componentId: null, partId: part.id, slot: part.slot,
      healthBeforePercent: ext.initialPartHealthByPartId[part.id] ?? part.healthPercent,
      healthAfterPercent: part.healthPercent, isTotalLossLine: false,
    });
  } else if (primary.componentId === 'brakes-front' || primary.componentId === 'brakes-rear' || primary.ruleId === 'RACE_BRAKE_SYSTEM_FAILURE') {
    const id = (primary.componentId === 'brakes-front' || primary.componentId === 'brakes-rear')
      ? primary.componentId : (car.brakeTempFrontC >= car.brakeTempRearC ? 'brakes-front' : 'brakes-rear');
    compLine(id as RaceComponentId, car.componentHealthPercent[id as RaceComponentId]);
  } else if (primary.componentId) {
    compLine(primary.componentId, car.componentHealthPercent[primary.componentId]);
  } else if (primary.partId && primary.slot) {
    const part = (car.enginePartsWorking ?? []).find((p) => p.id === primary.partId);
    if (part) lines.push({
      componentId: null, partId: part.id, slot: part.slot,
      healthBeforePercent: ext.initialPartHealthByPartId[part.id] ?? part.healthPercent,
      healthAfterPercent: part.healthPercent, isTotalLossLine: false,
    });
  }
  if (!lines.length) compLine('engine', engineHealthPercentOf(car));
  const totalLoss = isCrash && car.componentHealthPercent.chassis <= 0;
  if (totalLoss) for (const l of lines) if (l.componentId === 'chassis') l.isTotalLossLine = true;
  const severity: RaceDamageDraft['severity'] = totalLoss ? 'total-loss'
    : lines.some((l) => l.healthAfterPercent <= 0) ? 'replacement-required' : 'repairable';
  return {
    carIndex: car.carIndex, sourceEventId: primary.id, ruleId: primary.ruleId,
    causingReading: { ...primary.causingReading }, severity, lines,
  };
}

function damageInputFromDraft(draft: RaceDamageDraft, car: RaceCarState): DamageAssessmentInput {
  const partById = new Map<string, PartInstance>((car.enginePartsWorking ?? []).map((p) => [p.id, p]));
  const lineItems: DamageCostLineItem[] = draft.lines.map((l) => {
    const part = l.partId ? partById.get(l.partId) : undefined;
    const defId = part?.definitionId ?? null;
    const offerCost = defId ? getManufacturingOffer(defId)?.manufactureCostUsd : undefined;
    let replacementCostUsd = offerCost ?? 0;
    if (l.isTotalLossLine) replacementCostUsd = CHASSIS_REPLACEMENT_COST_USD;
    return {
      partId: l.partId, slot: l.slot, partDefinitionId: defId, carModuleDefinitionId: null,
      kind: l.healthAfterPercent <= 0 ? 'replacement' : 'repair',
      healthBeforePercent: l.healthBeforePercent, healthAfterPercent: l.healthAfterPercent,
      replacementCostUsd, fractionBp: 0, amountUsd: 0,
    };
  });
  return {
    sourceContext: 'corrida', sourceEventId: draft.sourceEventId, ruleId: draft.ruleId,
    causingReading: { ...draft.causingReading }, severity: draft.severity, lineItems,
  };
}

export function finalizeRaceSession(session: RaceSessionState): FinalizeRaceResult {
  if (session.outcome === 'aborted-operator' || session.abortRequested) return { aborted: true };
  if (!session.done) { session.done = true; session.outcome = 'timeout'; }
  const outcome: 'completed' | 'timeout' = session.outcome === 'completed' ? 'completed' : 'timeout';
  const total = session.nextElapsedTicks;
  const entryByCar = new Map(session.config.entries.map((e) => [e.carIndex, e]));

  type Scored = { car: RaceCarState; finished: boolean };
  const scored: Scored[] = session.cars.map((car) => ({ car, finished: car.status === 'finished' && car.finishElapsedTicks != null }));
  const finishers = scored.filter((s) => s.finished).sort((a, b) =>
    (a.car.finishElapsedTicks! - b.car.finishElapsedTicks!) || a.car.carIndex - b.car.carIndex);
  const dnfSorted = scored.filter((s) => !s.finished).sort((a, b) => {
    if (b.car.progressM !== a.car.progressM) return b.car.progressM - a.car.progressM;
    const ra = a.car.retiredElapsedTicks ?? Number.POSITIVE_INFINITY;
    const rb = b.car.retiredElapsedTicks ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra - rb;
    return a.car.gridPosition - b.car.gridPosition;
  });
  const ordered = [...finishers, ...dnfSorted];
  const finishPosByCar = new Map<number, number>();
  finishers.forEach((s, i) => finishPosByCar.set(s.car.carIndex, i + 1));

  const updatedByCar: Record<string, PartInstance[]> = {};
  const classification: RaceResultEntry[] = ordered.map((s, idx) => {
    const car = s.car; const ext = session.extByCarIndex[String(car.carIndex)];
    const fpos = finishPosByCar.get(car.carIndex) ?? null;
    const points = fpos != null && fpos >= 1 && fpos <= 6 ? RACE_POINTS_TOP6[fpos - 1] : 0;
    const primary = car.primaryCauseEventId ? session.events.find((e) => e.id === car.primaryCauseEventId) ?? null : null;
    const draft = primary ? damageDraftFor(car, session, primary) : null;
    const updated = updatedPartsOf(car);
    if (car.controller === 'player' && updated) updatedByCar[String(car.carIndex)] = updated;
    const compAfter: Record<RaceComponentId, number> = { ...car.componentHealthPercent };
    compAfter.engine = engineHealthPercentOf(car);
    for (const k of COMPONENT_ORDER) compAfter[k] = clampHealth(compAfter[k]);
    return {
      carIndex: car.carIndex, teamCarIndex: entryByCar.get(car.carIndex)!.teamCarIndex, controller: car.controller,
      classificationPosition: idx + 1, finishPosition: fpos, finished: fpos != null, status: car.status,
      retirementRuleId: car.retirementRuleId, primaryCauseEventId: car.primaryCauseEventId,
      totalProgressM: car.progressM, lapsCompleted: car.lapsCompleted,
      finishElapsedTicks: car.finishElapsedTicks, finishGlobalTick: car.finishGlobalTick,
      raceTimeSec: car.finishElapsedTicks != null ? car.finishElapsedTicks * RACE_STEP_SECONDS : null,
      bestLapTimeSec: car.bestLapTimeSec, bestLapNumber: car.bestLapNumber,
      lapTimesSec: [...car.lapTimesSec], pitStops: car.pitStops, tyreSetsUsed: car.tyreSetsUsed,
      fuelUsedL: car.fuelUsedL, fuelRemainingL: Math.max(0, car.fuelRemainingL),
      pointsEarned: points, componentHealthAfterPercent: compAfter,
      tyreHealthAfterPercent: tyreHealthMin(car), peaks: { ...ext.peaks },
      causeEventIds: session.events.filter((e) => e.carIndex === car.carIndex).map((e) => e.id),
      damageDraft: draft, updatedEngineParts: updated,
    };
  });

  const playerEntries = classification.filter((c) => c.controller === 'player')
    .sort((a, b) => (a.teamCarIndex ?? 9) - (b.teamCarIndex ?? 9));
  const econCars: RaceCarEconomyInput[] = playerEntries.map((c) => {
    const car = session.cars.find((x) => x.carIndex === c.carIndex)!;
    const ext = session.extByCarIndex[String(c.carIndex)];
    const tyreCost = ext.tyreCompoundHistory.reduce((acc, cp) => acc + RACE_TYRE_COMPOUNDS[cp].setCostUsd, 0);
    const consumables = tyreCost + Math.round(car.fuelUsedL * RACE_FUEL_COST_USD_PER_L);
    return {
      carIndex: (c.teamCarIndex ?? 0) as 0 | 1,
      driverId: entryByCar.get(c.carIndex)!.driverId,
      finishPosition: c.finishPosition, finished: c.finished, pointsEarned: c.pointsEarned,
      consumablesUsd: consumables, entered: true,
    };
  });
  const damageInputs: DamageAssessmentInput[] = [];
  for (const c of playerEntries) {
    if (c.damageDraft) {
      const car = session.cars.find((x) => x.carIndex === c.carIndex)!;
      damageInputs.push(damageInputFromDraft(c.damageDraft, car));
    }
  }

  const result: RaceResult = {
    id: session.config.id, trackId: session.config.track.id, round: session.config.round,
    seasonYear: session.config.seasonYear, startTickGlobal: session.startTickGlobal,
    endTickExclusive: session.startTickGlobal + total, totalTicksExecuted: total, outcome,
    winnerCarIndex: finishers.length ? finishers[0].car.carIndex : null,
    classification,
    events: session.events.map((e) => ({ ...e, causingReading: { ...e.causingReading }, secondaryReadings: e.secondaryReadings.map((r) => ({ ...r })), effects: [...e.effects] })),
    samples: session.samples.map((s) => ({ ...s })),
    warnings: session.warnings.map((w) => ({ ...w })),
    updatedPlayerEnginePartsByCarIndex: updatedByCar,
    economyBookingDraft: {
      round: session.config.round, seasonYear: session.config.seasonYear, weekIndex: session.config.weekIndex,
      cars: econCars, damageAssessmentInputs: damageInputs,
    },
    configSnapshot: clone(session.config),
    commandLog: session.appliedCommandLog.map((c) => ({ ...c })),
    rejectedCommands: session.rejectedCommands.map((r) => ({ ...r })),
  };
  return { result };
}

// ---------------------------------------------------------------------------
// Run síncrono (§9.3)
// ---------------------------------------------------------------------------

export type RunRaceSessionResult =
  | { session: RaceSessionState; result: RaceResult }
  | { validation: RaceConfigValidation };

export function runRaceSession(
  config: RaceConfig,
  commandsByElapsedTick?: Record<number, readonly RaceCommandInput[]>,
): RunRaceSessionResult {
  const created = createRaceSession(config);
  if (!created.ok) return { validation: created.validation };
  let session = created.session;
  const cmds = commandsByElapsedTick ?? {};
  while (!session.done) {
    const at = cmds[session.nextElapsedTicks];
    if (at) for (const c of at) enqueueRaceCommand(session, c);
    session = stepRaceSession(session).session;
  }
  const fin = finalizeRaceSession(session);
  if ('aborted' in fin) throw new Error('runRaceSession: sessão abortada sem resultado');
  return { session, result: fin.result };
}
