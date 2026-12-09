/**
 * Racing Forge — F4 Corrida: catálogo determinístico de pista/AI (TODO_BALANCEAMENTO).
 * Nomes genéricos PT-BR, sem marcas. Perfis AI por aritmética fixa do índice (sem RNG).
 */
import type { AiStrategyProfile, RaceEngineSnapshot, RacePaceMode, RaceEngineMode, RaceTrackDefinition } from './contracts';
import { RACE_DRY_WEATHER } from './contracts';

/** Pista-semente curta (3 setores) p/ testes/UI inicial. ΣlengthM == lapLengthM. */
export const RACE_TRACK_COAST_SEED: RaceTrackDefinition = {
  id: 'circuito-costa-seed',
  namePtBr: 'Circuito da Costa (semente)',
  lapLengthM: 4800,
  laps: 20,
  surfaceFactor01: 1.0,
  weather: RACE_DRY_WEATHER,
  sectors: [
    { index: 0, namePtBr: 'Reta principal', lengthM: 1600, referenceSpeedMps: 78, engineLoad01: 0.55, gripDemand01: 0.2, brakeStress01: 0.7, tyreWearFactor01: 0.7, bumpFactor01: 0.2 },
    { index: 1, namePtBr: 'Curvas travadas', lengthM: 1800, referenceSpeedMps: 42, engineLoad01: 0.75, gripDemand01: 1.05, brakeStress01: 0.55, tyreWearFactor01: 1.2, bumpFactor01: 0.6 },
    { index: 2, namePtBr: 'Trecho rápido', lengthM: 1400, referenceSpeedMps: 68, engineLoad01: 0.85, gripDemand01: 0.75, brakeStress01: 0.35, tyreWearFactor01: 1.0, bumpFactor01: 0.4 },
  ],
};

/** 18 perfis AI determinísticos (variação fixa por índice). */
export const RACE_AI_PROFILES: readonly AiStrategyProfile[] = Array.from({ length: 18 }, (_, i) => {
  const paceModes: RacePaceMode[] = ['normal', 'normal', 'attack', 'save'];
  const engineModes: RaceEngineMode[] = ['standard', 'standard', 'aggressive', 'conservative'];
  return {
    basePaceMode: paceModes[i % 4],
    baseEngineMode: engineModes[i % 4],
    pitTyreHealthThresholdPercent: 30 + (i % 5) * 3, // 30..42 TODO_BALANCEAMENTO
    pitBrakeHealthThresholdPercent: 35,
    conserveTyreThresholdPercent: 45 + (i % 3) * 5,
    fuelSaveMarginLaps: 2,
    overtakeGapM: 30,
    attackRushLastLaps: i % 3 === 0 ? 0 : 3,
  };
});

export function aiProfileForIndex(aiOrdinal: number): AiStrategyProfile {
  const p = RACE_AI_PROFILES[Math.abs(Math.trunc(aiOrdinal)) % RACE_AI_PROFILES.length];
  return { ...p };
}

/** Motor AI semente por layout/variação (snapshot de catálogo). TODO_BALANCEAMENTO */
export function aiEngineSnapshot(layout: 'turbo-1.5' | 'na-3.0', variant: number): RaceEngineSnapshot {
  const turbo = layout === 'turbo-1.5';
  const v = Math.abs(Math.trunc(variant)) % 5;
  return {
    layout,
    displacementL: turbo ? 1.5 : 3.0,
    peakPowerKw: turbo ? 520 - v * 8 : 430 - v * 8,
    idleRpm: 2000,
    rpmLimitRpm: turbo ? 11500 : 10800,
    minCriticalMaxRpm: turbo ? 12200 : 11800,
    springLimitRpm: turbo ? 12000 : 11300,
    boostTargetBarAbs: turbo ? 3.0 : null,
    wastegateCrackingBarAbs: turbo ? 3.2 : null,
    criticalBoostBarAbs: turbo ? 4.2 : null,
    maxTurboSpeedRpm: turbo ? 180000 : null,
    criticalCoolantC: 130,
    criticalOilTempC: 145,
    criticalEgtC: turbo ? 950 : 850,
    oilPressureTargetAt8000Bar: turbo ? 6.0 : 5.5,
    radiatorCapacityKw: 220,
    coolantCapacityL: 12,
    thermostatOpeningC: 78,
    afrTarget: turbo ? 11.8 : 12.7,
    advanceDegBtdcAt8000: turbo ? 18 : 26,
    compressionRatioUsed: turbo ? 7.3 : 11.3,
  };
}
