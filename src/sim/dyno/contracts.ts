/**
 * Racing Forge — F2 Dinamômetro 1985: contratos de dados (referência para rf-sim/rf-ui).
 *
 * FONTES: `Racing-Forge-plano-execucao.txt` (F2) + `docs/f2-dyno-spec.md` + contratos F1.
 * ESCOPO: SOMENTE tipos, interfaces e constantes/tabelas de contrato.
 *   - Sem lógica de simulação, sem funções de cálculo, sem UI.
 *   - rf-sim copia este arquivo para `src/sim/dyno/contracts.ts` e troca o import
 *     de tipos F1 abaixo para o caminho relativo correto a partir de src/.
 *   - `TODO_BALANCEAMENTO`: estimativa inicial a calibrar com rf-formulas/rf-review;
 *     mudar qualquer valor exige spec + contrato + testes golden no mesmo passo.
 *
 * REGRA DE OURO (determinismo): nenhum campo usa RNG ou relógio.
 * Durações de condição são contadores INTEIROS de ticks (spec §0/M1) — nunca
 * segundos float acumulados.
 */
import type {
  AssemblyStepId,
  EngineAssemblyState,
  EngineDerivedMetrics,
  EngineLayout,
  FailureEffectCode,
  FailureRuleId,
  PartInstance,
  PartRuntimeState,
  PartSlotId,
  ValidationResult,
} from '../engine/contracts';

/** Versão do contrato do dyno (F2). Incrementar junto com a spec. */
export const DYNO_CONTRACT_VERSION = 1;

// ---------------------------------------------------------------------------
// 1) Tempo, unidades de referência e constantes físicas do MVP
// ---------------------------------------------------------------------------

/** Deve ser igual a `TICK_RATE_HZ` em `src/core/tick.ts` (60 Hz, passo 1/60 s). */
export const DYNO_TICK_HZ = 60;

/** Passo fixo de um tick, em segundos de simulação. Usado só em derivação exibida
 *  (ex.: conditionDurationSec) e multiplicações por tick — nunca acumulado como timer. */
export const DYNO_STEP_SECONDS = 1 / 60;

/** Pressão atmosférica de bancada (bar abs), fixa no MVP. */
export const DYNO_ATMOSPHERIC_BAR = 1.0;

/** Ambiente de bancada (°C) — mesmo valor de ASSEMBLY_REFERENCE_TEMPERATURE_C (F1). */
export const DYNO_AMBIENT_C = 20;

/** hp por kW (1 hp mecânico = 745,699872 W). HP é derivado; kW é a unidade de cálculo. */
export const DYNO_HP_PER_KW = 1.3410220896;

/** Torque (Nm) por bar de BMEP × litro de cilindrada (4 tempos): 10^5·10^-3/(4π) ≈ 7,957747. */
export const DYNO_TORQUE_NM_PER_BMEP_BAR_LITER = 7.957747;

/** Estoiquiometria da gasolina de corrida 1985 (AFR) — herdada do F1. */
export const DYNO_STOICHIOMETRIC_AFR = 14.7;

/** Densidade do combustível p/ conversão consumo (g/L). TODO_BALANCEAMENTO */
export const DYNO_FUEL_DENSITY_G_PER_L = 750;

/** Boost de referência p/ o atraso de ignição por bar (bar abs). TODO_BALANCEAMENTO */
export const DYNO_REFERENCE_BOOST_BAR_ABS = 1.0;

// ---------------------------------------------------------------------------
// 2) Modos, fases, condições iniciais
// ---------------------------------------------------------------------------

export type DynoMode = 'pull' | 'sustained' | 'reliability';

export type DynoPhase =
  | 'warmup'
  | 'pull'
  | 'ramp'
  | 'hold'
  | 'cycle-pull'
  | 'cycle-hold'
  | 'cycle-idle'
  | 'cooldown';

export type DynoStartCondition = 'cold' | 'warm';

/** Temperaturas iniciais (todas as leituras) no startCondition 'warm'. TODO_BALANCEAMENTO */
export const DYNO_WARM_START_TEMPERATURES_C = {
  coolant: 80,
  oil: 78,
  egt: 350,
  charge: 35,
} as const;

/** Pré-aquecimento do turbo (lag de boost), rotação (lag do conjunto) e knock:
 *  constantes de tempo (s) dos lags de 1ª ordem do modelo. TODO_BALANCEAMENTO */
export const DYNO_RPM_LAG_TAU_SEC = 0.35;
export const DYNO_BOOST_LAG_TAU_SEC = 0.45;
export const DYNO_KNOCK_LAG_TAU_SEC = 0.5;
export const DYNO_EGT_LAG_TAU_SEC = 1.2;
export const DYNO_OIL_LAG_TAU_SEC = 25;

/** Queda mínima de coolant num ciclo (pico→idle) p/ contar 1 thermalCycle. TODO_BALANCEAMENTO */
export const DYNO_THERMAL_CYCLE_SWING_C = 40;

/** Health abaixo disto (após operar) ⇒ condition 'damaged'. TODO_BALANCEAMENTO */
export const DYNO_DAMAGED_HEALTH_THRESHOLD_PERCENT = 50;

/** Teto de ticks planejados num teste (guarda de run síncrono/memória). TODO_BALANCEAMENTO */
export const DYNO_MAX_TOTAL_TICKS = 720000; // 3,33 h de simulação a 60 Hz

// ---------------------------------------------------------------------------
// 3) Mapa de teste (overrides) e mapa efetivo
// ---------------------------------------------------------------------------

/**
 * Experimento de bancada sobre o ajuste da Oficina (não remonta o motor, não gera
 * rework). Campos turbo omitidos/proibidos no NA (gate G5 da spec).
 */
export interface DynoMapOverrides {
  peakPowerAfrTarget?: number;
  advanceOffsetDegBtdc?: number; // delta somado a advanceDegBtdcAt3000Rpm
  maxAdvanceDegBtdc?: number;
  retardPerBarAboveReferenceBoost?: number;
  boostTargetBarAbs?: number;
  wastegateCrackingPressureBarGauge?: number;
  maxBoostProtectionBarAbs?: number;
  rpmLimitRpm?: number;
}

/** Mapa completo efetivamente usado no teste (ecoado no DynoResult). */
export interface DynoEffectiveMap {
  peakPowerAfrTarget: number;
  advanceDegBtdcAt3000Rpm: number; // já com advanceOffset aplicado
  advanceSlopeDegPer1000Rpm: number;
  maxAdvanceDegBtdc: number;
  retardPerBarAboveReferenceBoost: number;
  boostTargetBarAbs: number | null; // null no NA
  wastegateCrackingPressureBarGauge: number | null;
  wastegateCrackingBarAbs: number | null; // gauge + DYNO_ATMOSPHERIC_BAR (derivado 1× no snapshot)
  maxBoostProtectionBarAbs: number | null;
  rpmLimitRpm: number;
}

/** Sanidade absoluta dos overrides (fronteira entre "mapa agressivo" e erro de digitação). */
export const DYNO_MAP_OVERRIDE_RANGES = {
  peakPowerAfrTarget: { min: 9.8, max: 15.0 },
  advanceOffsetDegBtdc: { min: -15, max: 15 },
  maxAdvanceDegBtdc: { min: 10, max: 44 },
  retardPerBarAboveReferenceBoost: { min: 0, max: 10 },
  boostTargetBarAbs: { min: 1.0, max: 6.0 },
  wastegateCrackingPressureBarGauge: { min: 0, max: 4.0 },
  maxBoostProtectionBarAbs: { min: 1.2, max: 6.0 },
  rpmLimitRpm: { min: 8000, max: 14000 },
} as const; // TODO_BALANCEAMENTO

// ---------------------------------------------------------------------------
// 4) Configuração do teste (união discriminada; ticks são a forma canônica)
// ---------------------------------------------------------------------------

export interface DynoCommonConfig {
  schemaVersion: 1;
  /** Determinístico, fornecido pelo core/save (contador sequencial) — nunca RNG/relógio. */
  id: string;
  startCondition: DynoStartCondition;
  warmupTicks: number; // inteiro ≥ 0
  warmupRpm: number;
  cooldownTicks: number; // inteiro ≥ 0
  idleRpm: number;
  engineLoad01: number; // 0..1 throttle/carga de bancada
  dynoFan01: number; // 0..1,5 vazão do ventilador de bancada
  sampleStrideTicks: number; // inteiro 1..60
  mapOverrides: DynoMapOverrides;
}

export interface DynoPullConfig extends DynoCommonConfig {
  mode: 'pull';
  pullStartRpm: number;
  pullEndRpm: number;
  sweepRateRpmPerSec: number;
}

export interface DynoSustainedConfig extends DynoCommonConfig {
  mode: 'sustained';
  holdRpm: number;
  rampTicks: number; // inteiro ≥ 0 (0 = degrau p/ holdRpm no tick seguinte ao warmup)
  holdDurationTicks: number; // inteiro ≥ 60
}

export interface DynoReliabilityConfig extends DynoCommonConfig {
  mode: 'reliability';
  cycles: number; // inteiro 1..200
  cyclePullStartRpm: number;
  cyclePullEndRpm: number;
  sweepRateRpmPerSec: number;
  holdRpm: number;
  holdTicksPerCycle: number; // inteiro ≥ 60
  idleTicksPerCycle: number; // inteiro ≥ 60
}

export type DynoTestConfig = DynoPullConfig | DynoSustainedConfig | DynoReliabilityConfig;

/** Faixas duras da config (gate G3). Limites inclusivos. TODO_BALANCEAMENTO */
export const DYNO_CONFIG_RANGES = {
  testRpmMin: 1500,
  testRpmMax: 14000,
  idleRpmMin: 800,
  idleRpmMax: 4000,
  warmupRpmMin: 2000,
  warmupRpmMax: 5000,
  sweepRateRpmPerSecMin: 50,
  sweepRateRpmPerSecMax: 2000,
  engineLoad01Min: 0,
  engineLoad01Max: 1,
  dynoFan01Min: 0,
  dynoFan01Max: 1.5,
  sampleStrideTicksMin: 1,
  sampleStrideTicksMax: 60,
  minHoldDurationTicks: 60,
  minCycleSegmentTicks: 60,
  cyclesMin: 1,
  cyclesMax: 200,
  warmupTicksMin: 0,
  cooldownTicksMin: 0,
  rampTicksMin: 0,
} as const;

/** Defaults seguros sugeridos p/ rf-ui montar a config (exceto id/mode).
 *  Dados, não lógica. TODO_BALANCEAMENTO — calibrar junto com o modelo §6. */
export const DYNO_DEFAULT_COMMON = {
  startCondition: 'cold',
  warmupTicks: 1800, // 30 s de aquecimento
  warmupRpm: 3000,
  cooldownTicks: 900, // 15 s em idle
  idleRpm: 2000,
  engineLoad01: 1,
  dynoFan01: 1,
  sampleStrideTicks: 1,
} as const;

export const DYNO_DEFAULT_PULL = {
  pullStartRpm: 3000,
  sweepRateRpmPerSec: 300,
} as const; // pullEndRpm default = rpmLimitRpm do mapa efetivo (decisão da UI/core, registrada na config)

export const DYNO_DEFAULT_SUSTAINED = {
  holdRpm: 9000,
  rampTicks: 180,
  holdDurationTicks: 1800, // 30 s
} as const;

export const DYNO_DEFAULT_RELIABILITY_CYCLE = {
  cycles: 12,
  cyclePullStartRpm: 3500,
  sweepRateRpmPerSec: 300,
  holdRpm: 9500,
  holdTicksPerCycle: 300, // 5 s
  idleTicksPerCycle: 300, // 5 s
} as const;

// ---------------------------------------------------------------------------
// 5) Validação de config (gates G1–G7 da spec §3.2)
// ---------------------------------------------------------------------------

export type DynoValidationIssueCode =
  | 'DYNO_NOT_CAN_START'
  | 'DYNO_ENGINE_FAILED_PART'
  | 'DYNO_CONFIG_OUT_OF_RANGE'
  | 'DYNO_MODE_RANGE_INVERTED'
  | 'DYNO_PULL_RANGE_INVERTED'
  | 'DYNO_TURBO_OVERRIDE_ON_NA'
  | 'DYNO_TURBO_MAP_MISSING'
  | 'DYNO_MAP_OUT_OF_RANGE'
  | 'DYNO_TOTAL_TICKS_EXCEEDED';

export interface DynoValidationIssue {
  code: DynoValidationIssueCode;
  severity: 'error' | 'warning';
  mode: DynoMode | null;
  fieldPath: string | null; // ex.: 'pullEndRpm', 'mapOverrides.boostTargetBarAbs'
  slot: PartSlotId | null;
  value: number | string | null;
  unit: string | null;
  /** Parâmetros p/ rf-copy (a sim não fixa texto PT-BR). */
  messageParams: Record<string, number | string>;
}

export interface DynoConfigValidation {
  ok: boolean; // true somente sem issues 'error'
  configId: string;
  validatedAtStartTick: number;
  /** Ordenação: severity (error>warning), code, fieldPath — mesma convenção F1. */
  issues: DynoValidationIssue[];
  totalPlannedTicks: number | null; // null quando a config nem permite calcular (§4.3)
}

// ---------------------------------------------------------------------------
// 6) Amostras, peaks, resultado
// ---------------------------------------------------------------------------

/** Limiares de warning agregado (não falham/abortam). TODO_BALANCEAMENTO */
export const DYNO_WARNING_THRESHOLDS = {
  knockIndicator01: 0.7,
  coolantWarningC: 115, // = FAILURE_CONDITION_THRESHOLDS.overheatCoolantWarningC (F1)
  oilTemperatureWarningC: 130,
  boostRatioOfCritical: 0.9, // boost >= 0,9 * criticalBoostBarAbs
  vibrationWarningMmS: 14,
  egtRatioOfCritical: 0.9,
  oilPressureRatioOfMin: 1.15, // oilP < 1,15 * oilMin(rpm)
} as const;

export type DynoWarningCode =
  | 'DYNO_WARN_KNOCK_HIGH'
  | 'DYNO_WARN_COOLANT_HIGH'
  | 'DYNO_WARN_OIL_TEMP_HIGH'
  | 'DYNO_WARN_BOOST_NEAR_LIMIT'
  | 'DYNO_WARN_VIBRATION_HIGH'
  | 'DYNO_WARN_EGT_NEAR_LIMIT'
  | 'DYNO_WARN_OIL_PRESSURE_NEAR_MIN'
  | 'DYNO_ATTR_FALLBACK_USED'; // atributo de peça ausente → fallback DYNO_FALLBACK_* usado (slot/campo no warning)

export interface DynoWarning {
  code: DynoWarningCode;
  slot: PartSlotId | null;
  metric: string; // ex.: 'knockIndicator01', 'attributes.radiatorCapacityKw'
  firstElapsedTicks: number;
  firstGlobalTick: number;
  maxValue: number;
  unit: string;
  threshold: number;
}

/**
 * Leitura de UM tick executado (pós-pipeline). Unidades nos comentários/sufixos.
 * NA: boostBarAbs/turboSpeedRpm são sempre null; intakePressureBarAbs é a pressão do coletor.
 */
export interface DynoSample {
  globalTick: number;
  elapsedTicks: number; // 0-based dentro do teste
  mode: DynoMode;
  phase: DynoPhase;
  rpmCmdRpm: number;
  rpm: number; // atual (com lag), nunca o comando
  torqueNm: number;
  powerKw: number;
  powerHp: number; // derivado: powerKw * DYNO_HP_PER_KW
  bmepNetBar: number;
  bmepFrictionBar: number;
  intakePressureBarAbs: number;
  boostBarAbs: number | null;
  turboSpeedRpm: number | null;
  chargeTempC: number;
  afr: number; // AFR efetivo do mapa (sem correção em malha)
  ignitionAdvanceDegBtdc: number;
  knockIndicator01: number; // suavizado, clamp [0,2]
  coolantTemperatureC: number;
  oilTemperatureC: number;
  exhaustGasTemperatureC: number;
  oilPressureBar: number;
  vibrationMmS: number;
  meanPistonSpeedMPerS: number;
  fuelRateLPerHour: number;
  fuelUsedL: number; // acumulado do teste até este tick
  engineLoad01: number;
  healthFactor01: number; // fator de saúde aplicado ao torque DESTE tick
  worstPartHealthPercent: number; // mínimo entre peças críticas, pós-desgaste do tick
  worstWearRatePercentPerHour: number; // maior taxa (%/h) aplicada neste tick
}

export interface DynoPeakPoint {
  value: number;
  rpm: number;
  elapsedTicks: number;
  globalTick: number;
}

/** Máximos sobre TODOS os ticks executados (incl. não amostrados). */
export interface DynoPeaks {
  peakPower: DynoPeakPoint & { powerKw: number; powerHp: number };
  peakTorque: DynoPeakPoint & { torqueNm: number };
  maxRpm: DynoPeakPoint;
  maxBoostBarAbs: DynoPeakPoint | null; // null no NA
  maxTurboSpeedRpm: DynoPeakPoint | null;
  maxCoolantC: DynoPeakPoint;
  maxOilTempC: DynoPeakPoint;
  maxEgtC: DynoPeakPoint;
  maxKnock01: DynoPeakPoint;
  maxVibrationMmS: DynoPeakPoint;
  minOilPressure: DynoPeakPoint; // value=rpm do tick de menor pressão (qualquer rotação)
}

export type DynoOutcome = 'completed' | 'failed' | 'aborted-operator';

export interface DynoPartHealthChange {
  partId: string;
  slot: PartSlotId;
  cylinderIndex: number | null;
  bankIndex: number | null;
  healthBeforePercent: number;
  healthAfterPercent: number;
  wearPercent: number; // before - after (≥ 0)
  operatingHoursDelta: number;
  mechanicalCyclesDelta: number;
  thermalCyclesDelta: number;
}

export interface DynoResult {
  id: string; // = config.id
  mode: DynoMode;
  outcome: DynoOutcome;
  startTick: number;
  endTickExclusive: number; // startTick + totalTicksExecuted
  totalPlannedTicks: number;
  totalTicksExecuted: number;
  samples: DynoSample[];
  events: DynoFailureEvent[];
  primaryFailureEventId: string | null; // primeiro evento (ordem §8), null se completed/aborted
  peaks: DynoPeaks;
  fuelUsedL: number;
  totalRevolutions: number; // Σ rpm*dt/60 sobre os ticks
  operatingHoursDelta: number; // = totalTicksExecuted/216000 (derivado, igual p/ todas as peças)
  healthChanges: DynoPartHealthChange[]; // ordem canônica: slot → banco → cilindro → id
  updatedParts: PartInstance[]; // aplicar em EngineAssemblyState.parts (cópia pura do rf-sim)
  finalRuntimeByPartId: Record<string, PartRuntimeState>;
  warnings: DynoWarning[]; // agregados (1 por código+slot+métrica), ordem de primeira ocorrência
  effectiveMap: DynoEffectiveMap;
  compressionRatioUsed: number;
  compressionRatioSource: 'estimated' | 'target';
  displacementCc: number;
}

// ---------------------------------------------------------------------------
// 7) Falhas do dyno: regras, durações em ticks inteiros, limiares e tabelas
// ---------------------------------------------------------------------------

/**
 * Regras do F1 reutilizadas + 3 novas do F2. rf-sim deve somar as 3 novas à união
 * `FailureRuleId` de `src/sim/engine/contracts.ts` junto com
 * `FAILURE_CONDITION_DURATIONS_SEC` (registro exaustivo) — spec §8.
 */
// Após a extensão F2 de `FailureRuleId` (engine/contracts.ts), o conjunto do dyno
// é exatamente o conjunto F1 — o alias preserva o nome do contrato F2.
export type DynoFailureRuleId = FailureRuleId;

/**
 * Durações mínimas contínuas por regra, em TICKS INTEIROS (decisão M1, spec §0).
 * Valores herdados do F1 são sec*60 exatos (0,5 s→30 etc.), escritos literalmente.
 * Regras só de montagem (ASSEMBLY_TORQUE_EXTREME etc.) constam com o valor F1 por
 * completude do Record; não são condições de operação do dyno (spec §8).
 */
export const DYNO_FAILURE_DURATIONS_TICKS: Readonly<Record<DynoFailureRuleId, number>> = {
  ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE: 0,
  OIL_PRESSURE_LOW_BEARING_STARVATION: 120, // F1: 2,0 s
  OVERSPEED_VALVE_AND_ROD_DAMAGE: 30, // F1: 0,5 s
  VALVE_FLOAT_SPRING_INSUFFICIENT: 60, // F1: 1,0 s
  DETONATION_PISTON_RING_DAMAGE: 60, // F1: 1,0 s
  OVERHEAT_HEAD_GASKET_FAILURE: 600, // F1: 10,0 s
  RING_BUTT_SEIZURE: 180, // F1: 3,0 s
  PISTON_BORE_SCORING: 300, // F1: 5,0 s
  TURBO_OVERBOOST_OR_OVERSPEED: 60, // F1: 1,0 s
  HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP: 0, // F1: 0 (montagem)
  PISTON_VALVE_CONTACT: 0, // F1: 0
  ASSEMBLY_TORQUE_EXTREME: 0, // F1: 0 (montagem)
  EXHAUST_OVERTEMPERATURE_DAMAGE: 300, // 5,0 s — TODO_BALANCEAMENTO F2
  VIBRATION_EXCESS_DAMAGE: 180, // 3,0 s — TODO_BALANCEAMENTO F2
  FATIGUE_HEALTH_EXHAUSTED: 0, // imediato ao cruzar health ≤ 0
} as const;

/** Ordem fixa de avaliação/emissão no mesmo tick (spec §8, tabela numerada). */
export const DYNO_FAILURE_RULE_ORDER: readonly DynoFailureRuleId[] = [
  'TURBO_OVERBOOST_OR_OVERSPEED',
  'OVERSPEED_VALVE_AND_ROD_DAMAGE',
  'DETONATION_PISTON_RING_DAMAGE',
  'OIL_PRESSURE_LOW_BEARING_STARVATION',
  'OVERHEAT_HEAD_GASKET_FAILURE',
  'EXHAUST_OVERTEMPERATURE_DAMAGE',
  'VALVE_FLOAT_SPRING_INSUFFICIENT',
  'RING_BUTT_SEIZURE',
  'PISTON_BORE_SCORING',
  'ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE',
  'VIBRATION_EXCESS_DAMAGE',
  'PISTON_VALVE_CONTACT',
  'FATIGUE_HEALTH_EXHAUSTED', // avaliada após o desgaste do tick, ordem canônica de peças
] as const;

/** Limiares escalares do modelo de falha/leitura (TODO_BALANCEAMENTO, exceto os herdados do F1). */
export const DYNO_THRESHOLDS = {
  knockFailure01: 1.0, // herdado: FAILURE_CONDITION_THRESHOLDS.knockIndicatorFailure01 (F1)
  coolantCriticalC: 130, // herdado: overheatCoolantCriticalC (F1); efetivo = min(c/ cooling.maxTemperatureC)
  oilTemperatureCriticalC: 145, // herdado: oilTemperatureCriticalC (F1)
  vibrationCriticalMmS: 22, // TODO_BALANCEAMENTO F2
  wastegateCreepBar: 0.2, // TODO: creep da wastegate acima do cracking (bar gauge→abs somado)
  oilReliefMaxBar: 8.5, // TODO: teto do regulador de pressão de óleo
  turboSpeedPerBarRpm: 45000, // TODO: rpm do turbo por bar acima do ambiente
  turboSpeedPerEngineRpm: 7, // TODO: parcela acoplada à rotação do motor
  ringButtOilTempMinC: 95, // TODO: anel só encosta com óleo quente
  pistonScoringCoolantMinC: 95, // TODO: scoring exige temperatura de trabalho
  springLimitBaseRpm: 9200, // TODO: fórmula §8 regra 7 — 9200 + seatP*7 − max(0,liftSum−23)*250
  springLimitPerN: 7,
  springLimitLiftPenaltyPerMm: 250,
  springLimitMinRpm: 7000,
  springLimitMaxRpm: 13500,
} as const;

/** Pressão mínima de óleo (bar) por rotação — substitui a referência única do F1 no dyno. */
export interface DynoTablePoint {
  x: number;
  y: number;
}

export const DYNO_OIL_PRESSURE_MIN_TABLE: readonly DynoTablePoint[] = [
  // TODO_BALANCEAMENTO F2: (rpm, bar mínimo)
  // CALIBRADO na implementação F2: o segmento de baixa rotação original
  // (0,8@0 / 1,8@3000 ⇒ 1,47 bar a 2000 rpm) fazia TODO teste default falhar por
  // OIL_PRESSURE_LOW no cooldown em idle (óleo default a 2000 rpm ≈ 1,38–1,45 bar
  // pela curva de alívio §6.7), contradizendo os cenários completed de §13
  // (T03/T04/T09/T12). Segmento ≥8000 rpm mantido (3,0 bar — T10).
  { x: 0, y: 0.6 },
  { x: 3000, y: 1.4 },
  { x: 6000, y: 2.2 },
  { x: 8000, y: 3.0 },
  { x: 11000, y: 3.4 },
  { x: 14000, y: 3.8 },
] as const;

/** Fator de potência por AFR absoluto (pico perto do AFR de potência do layout). */
export const DYNO_AFR_POWER_FACTOR_TABLE: readonly DynoTablePoint[] = [
  // TODO_BALANCEAMENTO F2: (AFR, fator)
  { x: 10.0, y: 0.88 },
  { x: 11.0, y: 0.96 },
  { x: 11.8, y: 1.0 },
  { x: 12.5, y: 1.02 },
  { x: 13.2, y: 1.0 },
  { x: 14.7, y: 0.92 },
  { x: 16.0, y: 0.8 },
] as const;

/** Fator por desvio do avanço em relação ao MBT estimado (graus). */
export const DYNO_IGNITION_FACTOR_TABLE: readonly DynoTablePoint[] = [
  // TODO_BALANCEAMENTO F2: (delta °, fator)
  { x: -20, y: 0.82 },
  { x: -12, y: 0.93 },
  { x: -6, y: 0.99 },
  { x: 0, y: 1.0 },
  { x: 6, y: 0.985 },
  { x: 12, y: 0.94 },
  { x: 20, y: 0.84 },
] as const;

/** Fator térmico por compressão efetiva (normalizado em CR≈9 → 1,0). */
export const DYNO_COMPRESSION_FACTOR_TABLE: readonly DynoTablePoint[] = [
  // TODO_BALANCEAMENTO F2: (CR efetiva, fator)
  { x: 5, y: 0.86 },
  { x: 7, y: 0.94 },
  { x: 9, y: 1.0 },
  { x: 11, y: 1.05 },
  { x: 12.5, y: 1.09 },
  { x: 14, y: 1.12 },
] as const;

/**
 * Evento de falha do dyno: mesmos campos obrigatórios do log de causa F1
 * (`FailureEvent`/`CauseLogEntry`) + contadores inteiros do teste.
 * `conditionDurationSec` = conditionActiveTicks * DYNO_STEP_SECONDS (derivação, §0.5).
 */
export interface DynoFailureEvent {
  id: string; // determinístico: `${globalTick}-${ruleId}-${sequence}` (mesmo esquema F1)
  ruleId: DynoFailureRuleId;
  why: DynoFailureRuleId;
  context: 'dyno';
  stepId: AssemblyStepId | null; // sempre null no dyno (contrato F1)
  tick: number; // globalTick do tick do evento
  dynoElapsedTicks: number; // elapsedTicks do mesmo tick
  conditionActiveTicks: number; // inteiro no disparo (= duração exigida, ou 0/1 em imediatas)
  conditionDurationSec: number;
  partId: string | null;
  slot: PartSlotId | null;
  whatBroke: string;
  causingReading: { metric: string; value: number; unit: string; threshold: number; comparator: '>' | '>=' | '<' | '<=' | '==' | 'range-exit' };
  secondaryReadings: DynoFailureEvent['causingReading'][];
  effects: FailureEffectCode[];
  healthAfterPercent: number | null;
}

// ---------------------------------------------------------------------------
// 8) Modelo físico: coeficientes (TODO_BALANCEAMENTO) e fallbacks de atributo
// ---------------------------------------------------------------------------

/** BMEP bruta de referência a 1 bar abs de admissão, CR≈9, VE=1 (ver spec §6.3). */
export const DYNO_BASE_GROSS_BMEP_BAR: Readonly<Record<EngineLayout, number>> = {
  'na-3.0': 19.8, // TODO_BALANCEAMENTO F2 (calibração MVP: ~430-500hp alvo NA 3.0)
  'turbo-1.5': 20.8, // TODO_BALANCEAMENTO F2 (calibração MVP: ~700-900hp alvo turbo 1.5 @~3.2bar)
} as const;

/** BSFC base (g/kWh) por layout. TODO_BALANCEAMENTO F2 */
export const DYNO_BASE_BSFC_G_PER_KWH: Readonly<Record<EngineLayout, number>> = {
  'na-3.0': 280,
  'turbo-1.5': 275,
} as const;

/** Fração do calor rejeitado à água (fração da potência) e multiplicador de bancada
 *  do radiador (duto/ventilador vs. condição de referência do catálogo). TODO */
export const DYNO_COOLANT_HEAT_FRACTION = 0.38;
export const DYNO_BENCH_RADIATOR_MULTIPLIER = 4.0;

/** Parâmetros do knock (spec §6.5). TODO_BALANCEAMENTO F2 */
export const DYNO_KNOCK = {
  // CALIBRADO na implementação F2 (TODO_BALANCEAMENTO): com os valores originais o
  // cenário T07 (NA, avanço+12°, AFR 14,2, sustained 9000) ficava em knock≈0,47 (<1,
  // nunca detonava) e o T08 (fan 0) falhava por detonação ~240 ticks após cruzar
  // 130 °C, antes dos 600 ticks de overheat. Sensibilidades de CR/avanço/AFR-pobre
  // sobem (lemas do T07) e a de temperatura do líquido desce (T08 falha por
  // OVERHEAT_HEAD_GASKET_FAILURE, como manda §13).
  perEffectiveCrAbove9: 0.3, // era 0,22
  perBarBoostAbove22: 0.35,
  perDegreeAdvanceAboveMbt: 0.12, // era 0,045
  perAfrAboveLean: 1.0, // era 0,35
  perAfrBelowRichCooling: 0.06,
  perCoolantCAbove95: 0.004, // era 0,012
  perChargeCAbove50: 0.004,
  perRpmAbove9000: 0.00003,
  fuelAllowance: 0.35, // octanagem da gasolina de corrida 1985 (margem fixa)
  leanAfrNa: 13.8,
  leanAfrTurbo: 12.8,
  richCoolingAfr: 12.0,
} as const;

/** MBT estimado de referência por layout, antes dos termos de CR/boost (spec §6.3). */
export const DYNO_MBT_BASE_DEG: Readonly<Record<EngineLayout, number>> = {
  'na-3.0': 32, // TODO_BALANCEAMENTO F2
  'turbo-1.5': 27,
} as const;

/**
 * Desgaste base por slot (%/hora de simulação, antes dos fatores de estresse).
 * Cobre TODOS os slots F1 (zeros não existem: tudo que opera desgasta um pouco).
 * TODO_BALANCEAMENTO F2 — calibrar com rf-formulas + review; goldens travam valores.
 */
export const DYNO_BASE_WEAR_PERCENT_PER_HOUR: Readonly<Record<PartSlotId, number>> = {
  block: 0.05,
  crankshaft: 0.3,
  'main-bearings': 0.6,
  'rod-bearings': 0.8,
  'connecting-rods': 0.35,
  pistons: 0.5,
  'piston-rings': 0.6,
  'wrist-pins': 0.4,
  'cylinder-head': 0.3,
  'head-gasket': 0.4,
  'intake-valves': 0.25,
  'exhaust-valves': 0.45,
  'valve-springs': 0.45,
  'valve-retainers-seals': 0.2,
  camshaft: 0.35,
  'cam-drive': 0.2,
  'intake-system': 0.08,
  'fuel-system': 0.15,
  'exhaust-system': 0.3,
  turbocharger: 1.2,
  intercooler: 0.05,
  wastegate: 0.25,
  'oil-pump': 0.4,
  'oil-pan': 0.03,
  'oil-cooler': 0.1,
  'cooling-system': 0.15,
  'ignition-system': 0.15,
  sensors: 0.05,
} as const;

/** Slots cuja menor `maxRpm` não-nula forma o teto de overspeed (spec §3.1). */
export const DYNO_CRITICAL_RPM_SLOTS: readonly PartSlotId[] = [
  'crankshaft',
  'main-bearings',
  'rod-bearings',
  'connecting-rods',
  'pistons',
  'piston-rings',
  'wrist-pins',
  'cylinder-head',
  'intake-valves',
  'exhaust-valves',
  'valve-springs',
  'camshaft',
  'cam-drive',
  'oil-pump',
  'ignition-system',
] as const;

/** Slots cuja menor `maxPressureBarAbs` não-nula limita o boost estrutural (turbo). */
export const DYNO_BOOST_LIMIT_SLOTS: readonly PartSlotId[] = [
  'pistons',
  'cylinder-head',
  'head-gasket',
  'turbocharger',
  'intercooler',
  'wastegate',
  'intake-system',
  'exhaust-system',
] as const;

/**
 * Peso do EGT na temperatura estimada da peça (0 = só coolant, 1 = só EGT).
 * Slots ausentes = peso 0. Usado em PartRuntimeState.temperatureC final (spec §10.4).
 */
export const DYNO_PART_TEMP_EGT_WEIGHT: Partial<Record<PartSlotId, number>> = {
  pistons: 0.35,
  'piston-rings': 0.35,
  'cylinder-head': 0.3,
  'head-gasket': 0.3,
  'exhaust-valves': 0.55,
  'intake-valves': 0.15,
  'exhaust-system': 0.9,
  turbocharger: 0.85,
  wastegate: 0.8,
} as const; // TODO_BALANCEAMENTO F2

/** Fallbacks quando o catálogo não declara o atributo (registrados como warning). */
export const DYNO_FALLBACK_ATTRIBUTES = {
  intakeValveHeadDiameterMm: 32,
  exhaustValveHeadDiameterMm: 28,
  compressorEfficiency01: 0.72,
  turbineEfficiency01: 0.75,
  intercoolerEffectiveness01: 0.65,
  turboMaxSpeedRpm: 180000,
  exhaustMaxTemperatureNaC: 850,
  exhaustMaxTemperatureTurboC: 950,
  oilPumpFlowLPerMinAt8000Rpm: 85,
  radiatorCapacityKw: 45,
  coolantCapacityL: 10,
} as const; // TODO_BALANCEAMENTO F2 (valores = catálogo MVP atual)

// ---------------------------------------------------------------------------
// 9) Sessão serializável (API step do rf-sim — estado, sem funções)
// ---------------------------------------------------------------------------

/**
 * Snapshot físico congelado no ato de criar a sessão (spec §3.1, DYN-D7):
 * todos os números que o step precisa, já resolvidos (instância > definição >
 * fallback registrado). Dado plano serializável — nenhum step lê fora da sessão.
 */
export interface DynoPhysicsSnapshot {
  layout: EngineLayout;
  isTurbo: boolean;
  displacementCc: number;
  displacementL: number;
  compressionRatioUsed: number;
  compressionRatioSource: 'estimated' | 'target';
  boreMm: number;
  strokeMm: number;
  cylinders: number;
  // Limites efetivos (§3.1)
  minCriticalMaxRpm: number;
  weakestRpmSlot: PartSlotId | null;
  criticalBoostBarAbs: number | null; // null no NA
  boostCeilingAbs: number | null; // teto de regime turbo (§6.1); null no NA
  criticalCoolantC: number;
  criticalOilTempC: number;
  criticalEgtC: number;
  maxTurboSpeedRpm: number | null;
  springLimitRpm: number;
  springBindTravelMm: number | null; // null = sem dado de bind no catálogo
  springMaxLiftMm: number;
  pistonValveClearanceMm: number | null; // dinâmica MVP (§8 regra 12); null = sem dado estático
  // Ajustes/mapa congelados
  thermostatOpeningC: number;
  oilPressureTargetAt8000Bar: number;
  rodCapsNm: number;
  rodSafeMinNm: number;
  headBoltsNm: number;
  headSafeMinNm: number;
  pistonToBoreMm: number;
  pistonToBoreSafeMinMm: number;
  topRingEndGapMm: number;
  topRingHardMinMm: number;
  mainBearingMm: number;
  rodBearingMm: number;
  camLiftIntakeMm: number;
  camLiftExhaustMm: number;
  camDurationIntakeDegCrank: number;
  camAdvanceDegCrank: number;
  lashIntakeMm: number;
  lashExhaustMm: number;
  // Atributos resolvidos (com fallback registrado em warnings quando aplicável)
  intakeValveDiameterMm: number;
  compressorEfficiency01: number;
  intercoolerEffectiveness01: number;
  oilPumpFlowLPerMinAt8000: number;
  radiatorCapacityKw: number;
  coolantCapacityL: number;
  /** Limite térmico (°C) por slot presente no snapshot (softTemp = 70% disto). */
  thermalLimitBySlot: Partial<Record<PartSlotId, number>>;
}

/**
 * Estado completo de um teste em andamento (dado plano, save/load-safe).
 * `partsWorking` é a cópia de trabalho das instâncias (health/contadores evoluem
 * por tick); o assembly externo só é tocado em finalizeDynoSession.
 */
export interface DynoSessionState {
  contractVersion: typeof DYNO_CONTRACT_VERSION;
  config: DynoTestConfig;
  effectiveMap: DynoEffectiveMap;
  startTick: number;
  totalPlannedTicks: number;
  /** Próximo tick a executar (0-based). Ao fim: == totalTicksExecuted. */
  nextElapsedTicks: number;
  phase: DynoPhase; // fase do último tick executado ('warmup' convencionado antes do tick 0)
  cycleIndex: number; // modo reliability: ciclo atual 0-based; demais modos: 0
  abortRequested: boolean; // setado pelo chamador entre ticks (step honra no próximo)
  done: boolean;
  outcome: DynoOutcome | null; // null enquanto running
  // --- estado físico (floats avançados tick a tick, ordem do pipeline) ---
  rpmActual: number;
  boostBarAbs: number; // NA: intakeAbs corrente (espelho de carga); healthFactor usa-o só no turbo
  chargeTempC: number;
  coolantTemperatureC: number;
  oilTemperatureC: number;
  exhaustGasTemperatureC: number;
  knockIndicator01: number; // suavizado
  oilPressureBar: number;
  vibrationMmS: number;
  // --- acumuladores ---
  fuelUsedL: number;
  totalRevolutions: number;
  conditionActiveTicks: Partial<Record<DynoFailureRuleId, number>>; // INTEIROS (M1)
  peaks: DynoPeaks;
  coolantPeakInCycleC: number; // p/ thermalCycles do modo reliability (§4.2c)
  samples: DynoSample[];
  events: DynoFailureEvent[];
  warnings: DynoWarning[];
  partsWorking: PartInstance[];
  /** Taxa de desgaste do último tick por peça (%/h) — alimenta wearPercentPerHourLastTick. */
  lastWearRatePercentPerHourByPartId: Record<string, number>;
  /** Snapshot p/ finalize: health/contadores do início + derivados congelados. */
  initialHealthByPartId: Record<string, number>;
  validationAtStart: ValidationResult | null;
  derivedAtStart: EngineDerivedMetrics;
  assemblySnapshotTick: number; // = startTick (assert de não-mutação externa)
  // --- Extensões F2 do rf-sim (snapshot p/ step sem ler o exterior, DYN-D7/D11) ---
  /** Snapshot físico congelado (limites/atributos resolvidos no ato da criação). */
  physicsSnapshot: DynoPhysicsSnapshot;
  /** Contadores iniciais por peça (p/ healthChanges no finalize). */
  initialCountersByPartId: Record<string, { operatingHours: number; mechanicalCycles: number; thermalCycles: number }>;
  /** Amostra-candidata do último tick executado (mesmo quando o stride não a emitiu). */
  lastTickSample: DynoSample | null;
  /** Fator de carga por peça no último tick (p/ PartRuntimeState.loadFactor01 final). */
  lastLoadFactorByPartId: Record<string, number>;
  /** Ciclo térmico de partida a frio já contado? (§3.3) */
  coldThermalCycleCounted: boolean;
  /**
   * Cópia profunda serializável do assembly no início do teste (snapshot §3.1).
   * Necessária p/ finalizeDynoSession(session) aplicar o resultado sem ler o
   * exterior (DYN-D7); nunca é mutada pelo step/finalize.
   */
  assemblySnapshot?: EngineAssemblyState;
}
