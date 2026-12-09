/**
 * Racing Forge — F4 Corrida: modelo determinístico por tick (spec §4.2–§4.6, §7).
 * Somente + - * / min/max/clamp e tabelas lineares herdadas do dyno. Sem RNG/relógio.
 * sqrt aparece SÓ em derivePaceFactor01 (derivação única de snapshot, §3.4 — fora do step).
 */
import type { PartInstance, PartSlotId, EngineAssemblyState } from '../engine/contracts';
import {
  DYNO_ATMOSPHERIC_BAR, DYNO_MBT_BASE_DEG, DYNO_OIL_PRESSURE_MIN_TABLE,
  DYNO_THRESHOLDS, type DynoEffectiveMap, type DynoPhysicsSnapshot,
} from '../dyno/contracts';
import { clamp, interpLinearTable, lagStep, maxZero } from '../dyno/math';
import { comparePartInstances } from '../engine/derived';
import {
  RACE_BASE_BSFC_G_PER_KWH,
  RACE_BRAKE_MODEL, RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR, RACE_DRIVER_FACTORS,
  RACE_ENGINE_MODEL, RACE_FUEL_DENSITY_G_PER_L, RACE_KNOCK_COEFFICIENTS,
  RACE_PIT_BASE_TICKS, RACE_PIT_CREW_BONUS_MAX_FRACTION01, RACE_PIT_LIGHT_REPAIR_TICKS, RACE_PIT_MIN_TICKS,
  RACE_THRESHOLDS, RACE_TYRE_COMPOUNDS,
  type AiStrategyProfile, type RaceCarEntryInput, type RaceCarState, type RaceComponentId,
  type RaceEngineSnapshot, type RacePitRequest, type RaceSectorDefinition, type RaceTrackDefinition,
  type RaceTyreCompoundId,
} from './contracts';

export const RACE_CRITICAL_SLOTS: readonly PartSlotId[] = [
  'crankshaft', 'main-bearings', 'rod-bearings', 'connecting-rods', 'pistons', 'piston-rings',
  'wrist-pins', 'cylinder-head', 'head-gasket', 'intake-valves', 'exhaust-valves', 'valve-springs',
  'valve-retainers-seals', 'camshaft', 'oil-pump', 'turbocharger',
];
const HEALTH_FACTOR_SLOTS: ReadonlySet<string> = new Set([
  'crankshaft', 'main-bearings', 'rod-bearings', 'connecting-rods', 'pistons', 'piston-rings', 'wrist-pins',
  'cylinder-head', 'head-gasket', 'intake-valves', 'exhaust-valves', 'valve-springs', 'valve-retainers-seals',
]);

// ---------------------------------------------------------------------------
// Derivações de snapshot (§3.4) — uma vez, fora do tick
// ---------------------------------------------------------------------------

export function derivePaceFactor01(peakPowerKw: number, massKg: number, aeroSetupFactor = 1): number {
  const powerToWeight = peakPowerKw / massKg;
  const powerFactor = clamp(Math.sqrt(powerToWeight / 0.55), 0.85, 1.18); // TODO_BALANCEAMENTO §3.4
  return clamp(powerFactor * aeroSetupFactor, 0.75, 1.25);
}

/** Snapshot de corrida a partir do snapshot físico F2 + mapa efetivo (jogador). */
export function raceEngineSnapshotFromDyno(
  assembly: EngineAssemblyState, snap: DynoPhysicsSnapshot, map: DynoEffectiveMap, peakPowerKw: number,
): RaceEngineSnapshot {
  const turbo = snap.isTurbo;
  const boostRef = snap.boostCeilingAbs ?? DYNO_ATMOSPHERIC_BAR;
  const advanceAt8000 = Math.min(
    map.maxAdvanceDegBtdc,
    map.advanceDegBtdcAt3000Rpm + map.advanceSlopeDegPer1000Rpm * 5 -
      map.retardPerBarAboveReferenceBoost * maxZero(boostRef - 1),
  );
  return {
    layout: snap.layout, displacementL: snap.displacementL, peakPowerKw,
    idleRpm: 2000, rpmLimitRpm: map.rpmLimitRpm, minCriticalMaxRpm: snap.minCriticalMaxRpm,
    springLimitRpm: snap.springLimitRpm,
    boostTargetBarAbs: turbo ? map.boostTargetBarAbs : null,
    wastegateCrackingBarAbs: turbo ? map.wastegateCrackingBarAbs : null,
    criticalBoostBarAbs: turbo ? snap.criticalBoostBarAbs : null,
    maxTurboSpeedRpm: turbo ? snap.maxTurboSpeedRpm : null,
    criticalCoolantC: snap.criticalCoolantC, criticalOilTempC: snap.criticalOilTempC,
    criticalEgtC: snap.criticalEgtC, oilPressureTargetAt8000Bar: snap.oilPressureTargetAt8000Bar,
    radiatorCapacityKw: snap.radiatorCapacityKw, coolantCapacityL: snap.coolantCapacityL,
    thermostatOpeningC: snap.thermostatOpeningC, afrTarget: map.peakPowerAfrTarget,
    advanceDegBtdcAt8000: advanceAt8000, compressionRatioUsed: snap.compressionRatioUsed,
  };
  void assembly;
}

// ---------------------------------------------------------------------------
// Pista / saúde / combustível (funções puras)
// ---------------------------------------------------------------------------

const sectorCache = new WeakMap<RaceTrackDefinition, { sorted: RaceSectorDefinition[]; starts: number[] }>();
function sectorTable(track: RaceTrackDefinition): { sorted: RaceSectorDefinition[]; starts: number[] } {
  const hit = sectorCache.get(track);
  if (hit) return hit;
  const sorted = [...track.sectors].sort((a, b) => a.index - b.index);
  const starts: number[] = []; let acc = 0;
  for (const s of sorted) { starts.push(acc); acc += s.lengthM; }
  const table = { sorted, starts };
  sectorCache.set(track, table);
  return table;
}

export function sectorStartOffsets(track: RaceTrackDefinition): number[] {
  return [...sectorTable(track).starts];
}

export function sectorAtProgress(track: RaceTrackDefinition, progressM: number): RaceSectorDefinition {
  const len = track.lapLengthM;
  const inLap = ((progressM % len) + len) % len;
  const { sorted, starts } = sectorTable(track);
  for (let i = sorted.length - 1; i >= 0; i--) if (inLap >= starts[i]) return sorted[i];
  return sorted[0];
}

export function minCriticalHealth(parts: readonly PartInstance[] | null): number {
  if (!parts) return 100;
  let min = 100;
  for (const p of parts) if (HEALTH_FACTOR_SLOTS.has(p.slot) && p.healthPercent < min) min = p.healthPercent;
  return min;
}

export function healthFactorFromMin(minHealthPercent: number): number {
  return clamp(
    RACE_DRIVER_FACTORS.healthFactorBase + RACE_DRIVER_FACTORS.healthFactorSpan * (minHealthPercent / 100),
    RACE_DRIVER_FACTORS.healthFactorMin, 1,
  );
}

export function engineHealthPercentOf(car: RaceCarState): number {
  if (car.controller === 'ai') return car.componentHealthPercent.engine;
  return minCriticalHealth(car.enginePartsWorking);
}

export function healthFactorOfCar(car: RaceCarState): number {
  return healthFactorFromMin(engineHealthPercentOf(car));
}

export function tyreHealthMin(car: RaceCarState): number {
  return Math.min(car.tyreHealthFrontPercent, car.tyreHealthRearPercent);
}

export function snapshotFuelPerLapL(track: RaceTrackDefinition, eng: RaceEngineSnapshot): number {
  const bsfc = RACE_BASE_BSFC_G_PER_KWH[eng.layout];
  let sum = 0;
  for (const s of [...track.sectors].sort((a, b) => a.index - b.index)) {
    sum += (s.lengthM / s.referenceSpeedMps) * eng.peakPowerKw * s.engineLoad01 * bsfc / RACE_FUEL_DENSITY_G_PER_L;
  }
  return sum / 3600;
}

export function fuelLapsRemainingEst(car: RaceCarState, snapshotPerLapL: number): number {
  const perLap = car.lapsCompleted >= 1 && car.fuelUsedL > 0 ? car.fuelUsedL / car.lapsCompleted : snapshotPerLapL;
  if (!(perLap > 0)) return 0;
  return car.fuelRemainingL / perLap;
}

export function driverPaceFactor(carEntry: RaceCarEntryInput): number {
  return RACE_DRIVER_FACTORS.paceFactorMin + RACE_DRIVER_FACTORS.paceFactorSpan * (carEntry.driverAttributes.pace / 100);
}

export function firstPartIdOfSlot(parts: readonly PartInstance[] | null, slot: PartSlotId): string | null {
  if (!parts) return null;
  const hit = [...parts].sort(comparePartInstances).find((p) => p.slot === slot);
  return hit ? hit.id : null;
}

export function minHealthInSlot(parts: readonly PartInstance[], slot: PartSlotId): number {
  let min: number | null = null;
  for (const p of parts) if (p.slot === slot && (min == null || p.healthPercent < min)) min = p.healthPercent;
  return min ?? 100;
}

// ---------------------------------------------------------------------------
// Motor em corrida (§4.4) — formas do dyno, fluxo de ar substitui o ventilador
// ---------------------------------------------------------------------------

export interface RaceEngineTickInput {
  eng: RaceEngineSnapshot;
  sector: RaceSectorDefinition;
  speedMps: number;
  paceLoadFactor: number;
  powerFactor01: number; fuelFactor01: number; heatFactor01: number;
  boostOffsetBarAbs: number; afrOffset: number; knockAdd01: number;
  healthFactor01: number;
  coolingFactor01: number;
  oilHealthFactor: number; oilCoolerHealth01: number;
  prev: { rpm: number; boostBarAbs: number | null; knock01: number; coolantC: number; oilTempC: number; egtC: number };
  dt: number;
}

export interface RaceEngineTickOutput {
  rpm: number; powerKw: number; boostBarAbs: number | null; turboSpeedRpm: number | null;
  chargeTempC: number; coolantC: number; oilTempC: number; egtC: number;
  oilPressureBar: number; oilMinBar: number; knock01: number; vibrationMmS: number;
  engineLoad01: number; fuelRateLPerHour: number; effectiveCr: number; advanceDeg: number; afr: number; mbtDeg: number;
}

export function computeRaceEngineTick(i: RaceEngineTickInput): RaceEngineTickOutput {
  const eng = i.eng; const dt = i.dt; const isTurbo = eng.layout === 'turbo-1.5';
  const speedRatio01 = clamp(i.speedMps / Math.max(i.sector.referenceSpeedMps, 1e-9), 0, 1.2);
  const engineLoad01 = clamp(
    i.sector.engineLoad01 * i.paceLoadFactor * speedRatio01 * (0.6 + 0.4 * i.powerFactor01), 0, 1.15,
  );
  // Teto 1,0 (spec §4.4 traz 1,05 — TODO_BALANCEAMENTO): com 1,05, toda freada para
  // setor lento sustentava rpm > limit por >30 ticks e aposentava o grid na 1ª volta.
  // Overspeed segue atingível quando minCriticalMaxRpm < rpmLimitRpm (regra 2, §6.4).
  const rpmCmd = eng.idleRpm + (eng.rpmLimitRpm - eng.idleRpm) * clamp(speedRatio01 * i.paceLoadFactor, 0, 1.0);
  const rpm = lagStep(i.prev.rpm, rpmCmd, dt, RACE_ENGINE_MODEL.rpmLagTauSec);
  const powerKw = clamp(engineLoad01, 0, 1) * eng.peakPowerKw * i.healthFactor01 * i.powerFactor01;

  // Boost (§4.4): teto de regime = min(alvo+offset, wastegate+creep) — SEM teto pela
  // proteção (molde dyno §3.1): wastegate alta no snapshot é quem fura a proteção.
  let boostBarAbs: number | null = null; let turboSpeedRpm: number | null = null;
  let intakeAbs: number;
  if (isTurbo) {
    const ceiling = Math.min(
      (eng.boostTargetBarAbs ?? 1) + i.boostOffsetBarAbs,
      (eng.wastegateCrackingBarAbs ?? 1) + DYNO_THRESHOLDS.wastegateCreepBar,
    );
    const boostCmd = DYNO_ATMOSPHERIC_BAR + (ceiling - DYNO_ATMOSPHERIC_BAR) * engineLoad01;
    boostBarAbs = lagStep(i.prev.boostBarAbs ?? DYNO_ATMOSPHERIC_BAR, boostCmd, dt, RACE_ENGINE_MODEL.boostLagTauSec);
    intakeAbs = boostBarAbs;
    turboSpeedRpm = (boostBarAbs - DYNO_ATMOSPHERIC_BAR) * DYNO_THRESHOLDS.turboSpeedPerBarRpm + rpm * DYNO_THRESHOLDS.turboSpeedPerEngineRpm;
  } else {
    intakeAbs = DYNO_ATMOSPHERIC_BAR * (0.25 + 0.75 * clamp(engineLoad01, 0, 1));
  }
  let chargeTempC: number;
  if (isTurbo) {
    // compressor/intercooler efetivos: fallback dyno (snapshot de corrida não os declara)
    chargeTempC = 20 + (intakeAbs - 1) * 75 * (0.72 / 0.72) * (1 - 0.65) + 0.10 * maxZero(i.prev.coolantC - 20);
  } else {
    chargeTempC = 20 + 0.15 * maxZero(i.prev.coolantC - 20);
  }

  const effectiveCr = isTurbo ? eng.compressionRatioUsed * (0.78 + 0.22 * intakeAbs) : eng.compressionRatioUsed;
  const advanceDeg = eng.advanceDegBtdcAt8000;
  const afr = eng.afrTarget + i.afrOffset;
  const boostForTerms = isTurbo ? intakeAbs : DYNO_ATMOSPHERIC_BAR;
  const mbtDeg = clamp(DYNO_MBT_BASE_DEG[eng.layout] - (effectiveCr - 9) * 1.2 - maxZero(boostForTerms - 1) * 3.5, 8, 40);

  const leanAfr = isTurbo ? RACE_KNOCK_COEFFICIENTS.leanAfrTurbo : RACE_KNOCK_COEFFICIENTS.leanAfrNa;
  const knockRaw =
    maxZero(effectiveCr - 9) * RACE_KNOCK_COEFFICIENTS.perEffectiveCrAbove9 +
    maxZero(intakeAbs - 2.2) * RACE_KNOCK_COEFFICIENTS.perBarBoostAbove22 +
    maxZero(advanceDeg - mbtDeg) * RACE_KNOCK_COEFFICIENTS.perDegreeAdvanceAboveMbt +
    maxZero(afr - leanAfr) * RACE_KNOCK_COEFFICIENTS.perAfrAboveLean -
    maxZero(RACE_KNOCK_COEFFICIENTS.richCoolingAfr - afr) * RACE_KNOCK_COEFFICIENTS.perAfrBelowRichCooling +
    maxZero(i.prev.coolantC - 95) * RACE_KNOCK_COEFFICIENTS.perCoolantCAbove95 +
    maxZero(chargeTempC - 50) * RACE_KNOCK_COEFFICIENTS.perChargeCAbove50 +
    maxZero(rpm - 9000) * RACE_KNOCK_COEFFICIENTS.perRpmAbove9000 -
    RACE_KNOCK_COEFFICIENTS.fuelAllowance + i.knockAdd01;
  const knock01 = clamp(lagStep(i.prev.knock01, knockRaw, dt, RACE_ENGINE_MODEL.knockLagTauSec), 0, 2);

  // Água: balanço dyno com airflow01 no lugar do ventilador (sem multiplicador 4,0)
  const airflow01 = clamp(i.speedMps / RACE_ENGINE_MODEL.referenceCoolingSpeedMps,
    RACE_ENGINE_MODEL.airflowMin01, RACE_ENGINE_MODEL.airflowMax01) * i.coolingFactor01;
  const thermostatBypass = clamp((i.prev.coolantC - (eng.thermostatOpeningC - 10)) / 15, 0.25, 1);
  const dissipKw = eng.radiatorCapacityKw * airflow01 * ((i.prev.coolantC - 20) / 55) * thermostatBypass;
  const heatKw = powerKw * RACE_ENGINE_MODEL.coolantHeatFraction * i.heatFactor01;
  const coolantC = i.prev.coolantC + (heatKw - dissipKw) * dt / (eng.coolantCapacityL * 4.186 * RACE_ENGINE_MODEL.coolantThermalMassCoeff);

  const oilTarget = coolantC + (10 + powerKw * 0.055) * (1 + (1 - i.oilCoolerHealth01));
  const oilTempC = lagStep(i.prev.oilTempC, oilTarget, dt, RACE_ENGINE_MODEL.oilLagTauSec);
  const egtTarget = clamp(
    600 + (powerKw / Math.max(eng.displacementL, 0.01)) * 0.55 + maxZero(mbtDeg - advanceDeg) * 6 +
    maxZero(afr - 13) * 25 - maxZero(12 - afr) * 18, 350, 1150,
  );
  const egtC = lagStep(i.prev.egtC, egtTarget, dt, RACE_ENGINE_MODEL.egtLagTauSec);

  const reliefCurve = rpm < 8000 ? rpm / 8000 : 1 + 0.15 * ((rpm - 8000) / 8000);
  const viscosityF = clamp(1 / (1 + 0.006 * maxZero(oilTempC - 90)), 0.7, 1.15);
  const oilPressureBar = Math.min(
    eng.oilPressureTargetAt8000Bar * reliefCurve * viscosityF * i.oilHealthFactor,
    RACE_ENGINE_MODEL.oilReliefMaxBar,
  );
  const oilMinBar = interpLinearTable(rpm, DYNO_OIL_PRESSURE_MIN_TABLE);

  // Vibração (dyno §6.8 sem stroke/memória de biela no snapshot de corrida: termo 0)
  const rpmK = rpm / 1000;
  const vibrationMmS =
    1.2 + rpmK * 0.55 + knock01 * 1.5 + (1 - i.healthFactor01) * 12 +
    (isTurbo && turboSpeedRpm != null ? maxZero(turboSpeedRpm - 150000) / 10000 : 0);

  const bsfc = RACE_BASE_BSFC_G_PER_KWH[eng.layout];
  const fuelRateBase = powerKw > 0 ? powerKw * bsfc / RACE_FUEL_DENSITY_G_PER_L : 0;

  return {
    rpm, powerKw, boostBarAbs, turboSpeedRpm, chargeTempC, coolantC, oilTempC, egtC,
    oilPressureBar, oilMinBar, knock01, vibrationMmS, engineLoad01,
    fuelRateLPerHour: fuelRateBase, effectiveCr, advanceDeg, afr, mbtDeg,
  };
}

// ---------------------------------------------------------------------------
// Desgaste (§4.6)
// ---------------------------------------------------------------------------

export function tyreWearFactorOf(entry: RaceCarEntryInput): number {
  const a = entry.driverAttributes;
  return (1 - RACE_DRIVER_FACTORS.aggressionWearBase + RACE_DRIVER_FACTORS.aggressionWearCoeff * (a.aggression / 100)) *
    (1 - (a.tyreManagement / 100) * RACE_DRIVER_FACTORS.tyreManagementWearReductionMaxFraction);
}

export function brakeTempTarget(ambientC: number, brakeStress01: number, paceBrakeFactor: number, speedRatio01: number, brakeCoolingFactor01: number): number {
  return ambientC + brakeStress01 * paceBrakeFactor * clamp(speedRatio01, 0, 1.2) * RACE_BRAKE_MODEL.tempSpanC / brakeCoolingFactor01;
}

export function componentBaseWear(id: RaceComponentId): number {
  return RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR[id];
}

// ---------------------------------------------------------------------------
// Pit (§5.2) e AI (§7)
// ---------------------------------------------------------------------------

export function pitDurationTicks(compound: RaceTyreCompoundId, lightRepairApplicable: boolean, lightRepair: boolean, pitCrewSkill01: number): number {
  const base = RACE_PIT_BASE_TICKS + RACE_TYRE_COMPOUNDS[compound].pitChangeTicks + (lightRepair && lightRepairApplicable ? RACE_PIT_LIGHT_REPAIR_TICKS : 0);
  const crewFactor = 1 - RACE_PIT_CREW_BONUS_MAX_FRACTION01 * pitCrewSkill01;
  return Math.max(RACE_PIT_MIN_TICKS, Math.round(base * crewFactor));
}

/** Reparo aplicável (§5.2): algum agregado de freio/suspensão/chassi < 100. */
export function lightRepairApplicable(car: RaceCarState): boolean {
  const c = car.componentHealthPercent;
  return c['brakes-front'] < 100 || c['brakes-rear'] < 100 || c.suspension < 100 || c.chassis < 100;
}

export function aiCompoundForRemaining(remainingFraction: number): RaceTyreCompoundId {
  if (remainingFraction <= 0.25) return 'soft';
  if (remainingFraction <= 0.6) return 'medium';
  return 'hard';
}

export interface AiDecision { paceMode: RaceCarState['paceMode']; engineMode: RaceCarState['engineMode'] }

/** Regras AI de ritmo/motor (§7.1) sobre o estado do início do tick. */
export function decideAiModes(
  profile: AiStrategyProfile, car: RaceCarState, gapAheadM: number | null, fuelLapsEst: number, lapsRemaining: number,
): AiDecision {
  let pace = profile.basePaceMode; let eng = profile.baseEngineMode;
  const tyre = tyreHealthMin(car);
  if (fuelLapsEst < profile.fuelSaveMarginLaps) { eng = 'conservative'; pace = 'save'; }
  else if (tyre <= profile.conserveTyreThresholdPercent) { pace = 'save'; }
  else if (lapsRemaining <= profile.attackRushLastLaps && profile.attackRushLastLaps > 0 &&
    tyre > profile.pitTyreHealthThresholdPercent) { pace = 'attack'; }
  if (car.coolantTemperatureC >= 115 || car.oilTemperatureC >= 130 || car.knockIndicator01 >= 0.7) eng = 'conservative';
  const brakeTempMax = Math.max(car.brakeTempFrontC, car.brakeTempRearC);
  if (brakeTempMax >= RACE_THRESHOLDS.brakeTempWarningC) pace = 'save';
  if (gapAheadM != null && gapAheadM < profile.overtakeGapM && tyre > 40 && car.controlMargin01 > 0.1 &&
    fuelLapsEst >= profile.fuelSaveMarginLaps) { pace = 'attack'; }
  return { paceMode: pace, engineMode: eng };
}

/** Regra AI de pit no cruzamento (§7.2). Retorna o pedido ou null. */
export function decideAiPitRequest(profile: AiStrategyProfile, car: RaceCarState, lapsTotal: number, lapsCompleted: number): RacePitRequest | null {
  const tyre = tyreHealthMin(car);
  const remainingFraction = lapsTotal > 0 ? (lapsTotal - lapsCompleted) / lapsTotal : 0;
  if (tyre <= profile.pitTyreHealthThresholdPercent) {
    return { tyreCompound: aiCompoundForRemaining(remainingFraction), lightRepair: false, requestedAtElapsedTicks: 0 };
  }
  const brakeMin = Math.min(car.componentHealthPercent['brakes-front'], car.componentHealthPercent['brakes-rear']);
  if (brakeMin <= profile.pitBrakeHealthThresholdPercent) {
    return { tyreCompound: car.tyreCompound, lightRepair: true, requestedAtElapsedTicks: 0 };
  }
  if ((car.componentHealthPercent.suspension < 60 || car.componentHealthPercent.chassis < 60) &&
    tyre <= profile.conserveTyreThresholdPercent + 10) {
    return { tyreCompound: car.tyreCompound, lightRepair: true, requestedAtElapsedTicks: 0 };
  }
  return null;
}
