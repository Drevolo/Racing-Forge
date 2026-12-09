/**
 * Racing Forge — F4 Corrida (gestão) 1985: contratos de dados (referência para rf-sim/rf-ui).
 *
 * FONTES: `Racing-Forge-plano-execucao.txt` (F4 Corrida) + `docs/f4-race-spec.md` +
 * contratos F1 (motor/falhas), F2 (dyno: limiares/durações em ticks/desgaste) e
 * F3 (economia: prêmio/dano/booking, `DriverAttributes`).
 * ESCOPO: SOMENTE tipos, interfaces e constantes/tabelas de contrato.
 *   - Sem lógica de simulação, sem funções de cálculo, sem UI.
 *   - rf-sim copia este arquivo para `src/sim/race/contracts.ts` e troca os imports
 *     abaixo para os caminhos relativos corretos a partir de src/
 *     (`../engine/contracts`, `../dyno/contracts`, `../economy/contracts`).
 *   - `TODO_BALANCEAMENTO`: estimativa inicial a calibrar; mudar qualquer valor
 *     exige spec + contrato + testes golden no mesmo passo.
 *
 * REGRA DE OURO (determinismo): tick fixo 60 Hz; ZERO RNG em física, desgaste,
 * falha e batida. Durações de condição são contadores INTEIROS de ticks (decisão
 * F2 §0 herdada). Batida só por condição determinística (§5 da spec), com log de
 * causa obrigatório. SEM reabastecimento: nenhum campo deste contrato representa
 * reposição de combustível durante a corrida.
 */
import type {
  CausingReading,
  EngineAssemblyState,
  EngineLayout,
  FailureEffectCode,
  FailureRuleId,
  PartInstance,
  PartSlotId,
} from '../engine/contracts';
import {
  DYNO_BASE_BSFC_G_PER_KWH,
  DYNO_BASE_WEAR_PERCENT_PER_HOUR,
  DYNO_FAILURE_DURATIONS_TICKS,
  DYNO_FAILURE_RULE_ORDER,
  DYNO_FUEL_DENSITY_G_PER_L,
  DYNO_KNOCK,
  DYNO_OIL_PRESSURE_MIN_TABLE,
} from '../dyno/contracts';
import type {
  DamageAssessmentInput,
  DriverAttributes,
  RaceCarEconomyInput,
} from '../economy/contracts';

/** Versão do contrato de corrida (F4). Incrementar junto com a spec. */
export const RACE_CONTRACT_VERSION = 1;

/** Era inicial travada no plano. */
export const RACE_ERA_YEAR = 1985;

// ---------------------------------------------------------------------------
// 1) Tempo, grid e pontuação
// ---------------------------------------------------------------------------

/** Deve ser igual a `TICK_RATE_HZ` em `src/core/tick.ts` (60 Hz, passo 1/60 s). */
export const RACE_TICK_HZ = 60;

/** Passo fixo de um tick (s). Derivação exibida/conversões apenas — nunca timer acumulado. */
export const RACE_STEP_SECONDS = 1 / 60;

/** Grid fixo do MVP: exatamente 20 carros (spec §3.2). */
export const RACE_GRID_SIZE = 20;

/** Carros da equipe do jogador no grid: exatamente 2 (os dois pilotos F3). */
export const RACE_PLAYER_CAR_COUNT = 2;
export const RACE_AI_CAR_COUNT = RACE_GRID_SIZE - RACE_PLAYER_CAR_COUNT; // 18

/**
 * Pontuação da era (top 6). DEVE ser idêntica a `POINTS_TOP6` em
 * `src/core/state.ts` / `ECONOMY_POINTS_TOP6` (economia). Pontos NÃO são
 * dólares: o prêmio é derivado pela F3 no booking a partir de `finishPosition`.
 */
export const RACE_POINTS_TOP6 = [9, 6, 4, 3, 2, 1] as const;

/** Espaçamento entre slots do grid na reta de largada (m). TODO_BALANCEAMENTO */
export const RACE_GRID_SLOT_SPACING_M = 10;

/** Stride default de amostras por carro (ticks). TODO_BALANCEAMENTO */
export const RACE_DEFAULT_SAMPLE_STRIDE_TICKS = 60;

/** Teto de segurança de ticks de uma corrida (guarda de run síncrono). TODO_BALANCEAMENTO */
export const RACE_MAX_TOTAL_TICKS = 1296000; // 6 h de simulação a 60 Hz

/** Ambiente/clima fixo do MVP (sem RNG, sem chuva — spec §3.1). */
export const RACE_AMBIENT_C = 20;

// ---------------------------------------------------------------------------
// 2) Pista, setores e clima fixo
// ---------------------------------------------------------------------------

export type RaceWeatherId = 'dry-fixed'; // único clima do MVP

/** Clima constante por pista (dado, nunca sorteado). Chuva/aquaplanagem: fora do F4 (§14). */
export interface RaceWeatherFixed {
  id: RaceWeatherId;
  ambientTemperatureC: number; // °C (20 no MVP)
  gripFactor01: number; // 1,0 seco fixo
  rainIntensity01: 0; // literal 0 no MVP
}

export const RACE_DRY_WEATHER: RaceWeatherFixed = {
  id: 'dry-fixed',
  ambientTemperatureC: RACE_AMBIENT_C,
  gripFactor01: 1.0,
  rainIntensity01: 0,
} as const;

/** Setor da volta. `lengthM` de todos os setores soma exatamente `lapLengthM` (gate G3). */
export interface RaceSectorDefinition {
  index: number; // 0-based, ordem da volta
  namePtBr: string; // nome genérico do trecho (sem marca)
  lengthM: number;
  /** Velocidade de referência (m/s) do carro de referência: ritmo normal, pneu novo, seco (spec §4.2). */
  referenceSpeedMps: number;
  /** Carga de motor do setor 0..1 (demanda térmica/consumo). */
  engineLoad01: number;
  /** Exigência de aderência do setor 0..1,35 (retas ≈ 0,15; curvas travadas ≈ 1,2). */
  gripDemand01: number;
  /** Estresse de frenagem do setor 0..1 (zonas de freada). */
  brakeStress01: number;
  /** Multiplicador de desgaste de pneus do setor (≥ 0). */
  tyreWearFactor01: number;
  /** Multiplicador de desgaste de suspensão do setor (bumpy/kerb ≥ 0). */
  bumpFactor01: number;
}

/** Definição de pista (entrada congelada da corrida; dado de catálogo de rf-sim). */
export interface RaceTrackDefinition {
  id: string; // estável de catálogo
  namePtBr: string; // genérico, sem licença/marca
  lapLengthM: number; // > 0
  laps: number; // inteiro ≥ 1
  /** Fator global de abrasividade da superfície (multiplica `tyreWearFactor01`). */
  surfaceFactor01: number;
  sectors: RaceSectorDefinition[]; // ordenados por `index`; soma(lengthM) == lapLengthM
  weather: RaceWeatherFixed;
}

// ---------------------------------------------------------------------------
// 3) Ritmo, modo de motor e compostos (tabelas do MVP — TODO_BALANCEAMENTO)
// ---------------------------------------------------------------------------

/** Ritmo comandável ao piloto (plano §2 Corrida). Gestão apenas — sem dirigir. */
export type RacePaceMode = 'attack' | 'normal' | 'save' | 'lift-and-coast';

/** Modo de motor comandável (boost/mistura). No NA aplica só potência/mistura (offset de boost ignorado). */
export type RaceEngineMode = 'aggressive' | 'standard' | 'conservative';

/** Compostos de pneu de corrida do MVP (genéricos). */
export type RaceTyreCompoundId = 'soft' | 'medium' | 'hard';

export interface RacePaceFactorSet {
  speedFactor: number; // multiplicador da velocidade-alvo do setor
  engineLoadFactor: number; // multiplicador da carga de motor demandada
  tyreWearFactor: number;
  brakeStressFactor: number;
  fuelFactor: number; // multiplicador do consumo (via potência demandada; ver spec §4.5)
  gripDemandFactor: number; // multiplicador da exigência de aderência (spec §6.1)
}

/** TODO_BALANCEAMENTO (spec §4.2): attack acelera desgaste/fuel; lift-and-coast poupa tudo. */
export const RACE_PACE_FACTORS: Readonly<Record<RacePaceMode, RacePaceFactorSet>> = {
  attack: { speedFactor: 1.06, engineLoadFactor: 1.12, tyreWearFactor: 1.35, brakeStressFactor: 1.25, fuelFactor: 1.18, gripDemandFactor: 1.15 },
  normal: { speedFactor: 1.0, engineLoadFactor: 1.0, tyreWearFactor: 1.0, brakeStressFactor: 1.0, fuelFactor: 1.0, gripDemandFactor: 1.0 },
  save: { speedFactor: 0.94, engineLoadFactor: 0.82, tyreWearFactor: 0.7, brakeStressFactor: 0.7, fuelFactor: 0.78, gripDemandFactor: 0.9 },
  'lift-and-coast': { speedFactor: 0.88, engineLoadFactor: 0.65, tyreWearFactor: 0.5, brakeStressFactor: 0.45, fuelFactor: 0.6, gripDemandFactor: 0.8 },
} as const;

export interface RaceEngineModeFactorSet {
  powerFactor01: number; // multiplicador da potência demandada
  fuelFactor01: number; // multiplicador adicional do consumo
  heatFactor01: number; // multiplicador do calor rejeitado (térmica)
  boostOffsetBarAbs: number; // turbo apenas; NA ignora (spec §4.4)
  afrOffset: number; // mistura: agressivo empobrece, conservador enriquece
  knockAdd01: number; // soma ao indicador de knock cru
}

/** TODO_BALANCEAMENTO (spec §4.4). Aggressive sobe boost/temperatura/knock: risco é determinístico. */
export const RACE_ENGINE_MODE_FACTORS: Readonly<Record<RaceEngineMode, RaceEngineModeFactorSet>> = {
  aggressive: { powerFactor01: 1.07, fuelFactor01: 1.15, heatFactor01: 1.12, boostOffsetBarAbs: 0.35, afrOffset: -0.4, knockAdd01: 0.08 },
  standard: { powerFactor01: 1.0, fuelFactor01: 1.0, heatFactor01: 1.0, boostOffsetBarAbs: 0, afrOffset: 0, knockAdd01: 0 },
  conservative: { powerFactor01: 0.94, fuelFactor01: 0.85, heatFactor01: 0.9, boostOffsetBarAbs: -0.3, afrOffset: 0.5, knockAdd01: -0.05 },
} as const;

export interface RaceTyreCompoundDefinition {
  grip01: number; // aderência base do composto (relativa)
  /** Desgaste base do conjunto (%/hora a ritmo normal, fator de pista 1). TODO_BALANCEAMENTO */
  wearPercentPerHour: number;
  /** Ticks parados somados na troca (todos os 4 pneus, um conjunto). TODO_BALANCEAMENTO */
  pitChangeTicks: number;
  /** Custo do conjunto p/ consumíveis do booking F3 (USD inteiro). TODO_BALANCEAMENTO */
  setCostUsd: number;
}

export const RACE_TYRE_COMPOUNDS: Readonly<Record<RaceTyreCompoundId, RaceTyreCompoundDefinition>> = {
  soft: { grip01: 1.02, wearPercentPerHour: 42, pitChangeTicks: 300, setCostUsd: 3500 }, // TODO_BALANCEAMENTO
  medium: { grip01: 1.0, wearPercentPerHour: 26, pitChangeTicks: 300, setCostUsd: 3000 }, // TODO_BALANCEAMENTO
  hard: { grip01: 0.97, wearPercentPerHour: 16, pitChangeTicks: 300, setCostUsd: 2600 }, // TODO_BALANCEAMENTO
} as const;

/** Custo de combustível de prova p/ consumíveis (USD/L inteiro). TODO_BALANCEAMENTO */
export const RACE_FUEL_COST_USD_PER_L = 3;

// ---------------------------------------------------------------------------
// 4) Componentes agregados de desgaste (pneus/freios têm estado próprio)
// ---------------------------------------------------------------------------

/** Componentes agregados de corrida. `engine` é agregado só para AI (spec §4.6). */
export type RaceComponentId = 'engine' | 'gearbox' | 'suspension' | 'chassis' | 'brakes-front' | 'brakes-rear';

/** Desgaste base agregado (%/hora a carga normal). TODO_BALANCEAMENTO (spec §4.6). */
export const RACE_COMPONENT_BASE_WEAR_PERCENT_PER_HOUR: Readonly<Record<RaceComponentId, number>> = {
  engine: 0, // AI: ver RACE_AI_ENGINE_BASE_WEAR_PERCENT_PER_HOUR; jogador: peças F1/F2
  gearbox: 1.4, // TODO_BALANCEAMENTO
  suspension: 1.1, // TODO_BALANCEAMENTO (× bumpFactor do setor)
  chassis: 0, // só dano de batida/evento (spec §6)
  'brakes-front': 6.0, // TODO_BALANCEAMENTO (× estresse de frenagem; temperatura à parte)
  'brakes-rear': 5.0, // TODO_BALANCEAMENTO
} as const;

/** Desgaste agregado do motor AI (%/hora a carga normal). TODO_BALANCEAMENTO */
export const RACE_AI_ENGINE_BASE_WEAR_PERCENT_PER_HOUR = 1.2;

/** Repartição eixo dianteiro/traseiro do desgaste de pneus (multiplicadores). TODO_BALANCEAMENTO */
export const RACE_TYRE_AXLE_WEAR_FACTOR = { front: 1.15, rear: 0.85 } as const;

// ---------------------------------------------------------------------------
// 5) Snapshots de entrada por carro (congelados no início — spec §3)
// ---------------------------------------------------------------------------

/**
 * Snapshot numérico do carro resolvido por rf-sim ANTES da corrida.
 * A sim de corrida consome estes números; ela nunca lê catálogo/assembly externo
 * durante os ticks (spec §3.3, invariante DYN-D7 herdada).
 */
export interface RaceCarSetupSnapshot {
  massKg: number; // > 0 (carro+pilot+combustível inicial, derivado por rf-sim)
  /** Fator de ritmo do conjunto carro/motor vs. carro de referência da pista (0,75–1,25). */
  paceFactor01: number;
  /** Fator de setup de aderência 0,8–1,2 (acertos de asa/suspensão pré-corrida). */
  gripFactor01: number;
  /** Vazão de arrefecimento do motor 0,5–1,5 (radiador/dutos resolvidos). */
  coolingFactor01: number;
  /** Vazão de freios 0,5–1,5 (dutos de freio resolvidos). */
  brakeCoolingFactor01: number;
  /** Habilidade média da equipe de boxes 0..1 (jogador: F3 `averageMechanicSkillLevel01`). */
  pitCrewSkill01: number;
}

/**
 * Snapshot do motor p/ o modelo de carga de corrida (spec §4.4) — resolvido por
 * rf-sim a partir do F1 (`EngineAssemblyState`/`DynoPhysicsSnapshot`) p/ o jogador
 * e do perfil de catálogo p/ cada AI. Limites efetivos inclusos (nunca sliders).
 */
export interface RaceEngineSnapshot {
  layout: EngineLayout; // 'turbo-1.5' | 'na-3.0'
  displacementL: number; // > 0
  peakPowerKw: number; // potência de pico de referência (> 0); NA/turbo conforme dyno
  idleRpm: number;
  rpmLimitRpm: number; // limitador da montagem/mapa
  /** Menor `maxRpm` crítico resolvido (overspeed); null = sem dado → condição inativa + warning. */
  minCriticalMaxRpm: number | null;
  springLimitRpm: number; // teto de flutuação de válvulas resolvido (regra F1/F2)
  boostTargetBarAbs: number | null; // null no NA (obrigatório)
  wastegateCrackingBarAbs: number | null; // gauge+1,0 resolvido; null no NA
  /** Limite estrutural/proteção de boost (bar abs); null no NA. */
  criticalBoostBarAbs: number | null;
  maxTurboSpeedRpm: number | null; // null no NA
  criticalCoolantC: number;
  criticalOilTempC: number;
  criticalEgtC: number;
  oilPressureTargetAt8000Bar: number;
  radiatorCapacityKw: number; // > 0 (fallback F2 registrado por rf-sim)
  coolantCapacityL: number; // > 0
  thermostatOpeningC: number;
  afrTarget: number; // AFR base do mapa (modo de motor aplica offset)
  advanceDegBtdcAt8000: number; // avanço resolvido a 8000 rpm (knock)
  compressionRatioUsed: number; // estimada F1 ou alvo (mesma precedência do dyno)
}

/** Estratégia determinística da AI (regras fixas — spec §7). Sem pesos aleatórios. */
export interface AiStrategyProfile {
  basePaceMode: RacePaceMode;
  baseEngineMode: RaceEngineMode;
  /** Pneu neste nível (ou abaixo) ⇒ pede pit na próxima linha (spec §5/§7). */
  pitTyreHealthThresholdPercent: number; // 0..100
  /** Freio (qualquer eixo) neste nível ⇒ pede pit com reparo leve. */
  pitBrakeHealthThresholdPercent: number; // 0..100
  /** Pneu neste nível ⇒ ritmo de conservação até o pit. */
  conserveTyreThresholdPercent: number; // 0..100
  /** Voltas de combustível estimado restantes abaixo disto ⇒ modo conservador. */
  fuelSaveMarginLaps: number; // ≥ 0
  /** Gap (m) p/ aproximação que dispara avaliação de ataque. */
  overtakeGapM: number; // > 0
  /** Últimas N voltas ⇒ ritmo base agressivo (se o perfil declarar). */
  attackRushLastLaps: number; // inteiro ≥ 0
}

/** Entrada de um dos 20 carros (snapshot congelado; ordem de iteração = `carIndex`). */
export interface RaceCarEntryInput {
  carIndex: number; // 0..19, único
  gridPosition: number; // 1..20, único
  controller: 'player' | 'ai';
  /** Só p/ carros do jogador: 0 ou 1 (chave do booking F3). AI: null. */
  teamCarIndex: 0 | 1 | null;
  teamNamePtBr: string; // genérico, sem marca
  driverNamePtBr: string; // genérico ou nome do piloto contratado (F3)
  driverId: string | null; // id F3 do piloto; AI: id de catálogo determinístico
  driverAttributes: DriverAttributes; // F3: 5 atributos 0..100 (mesmo tipo)
  aiProfile: AiStrategyProfile | null; // obrigatório sse controller==='ai'
  setup: RaceCarSetupSnapshot;
  engine: RaceEngineSnapshot;
  /** Motor montado F1 do jogador (cópia de trabalho); null em AI (motor agregado). */
  engineAssembly: EngineAssemblyState | null;
  initialTyreCompound: RaceTyreCompoundId;
  /** Combustível de largada (L). NUNCA reposto (sem reabastecimento). */
  startFuelL: number; // > 0
  tankCapacityL: number; // ≥ startFuelL
  /** Saúde inicial dos agregados 0..100; chave ausente = 100. `engine` do jogador é ignorado (deriva das peças). */
  initialComponentHealthPercent: Partial<Record<RaceComponentId, number>>;
  initialPaceMode: RacePaceMode;
  initialEngineMode: RaceEngineMode;
}

// ---------------------------------------------------------------------------
// 6) Configuração da corrida + gates
// ---------------------------------------------------------------------------

export interface RaceConfig {
  schemaVersion: 1;
  /** Determinístico, do core/save (contador) — nunca RNG/relógio. */
  id: string;
  round: number; // rodada do calendário (F5); ecoado no booking F3
  seasonYear: number;
  weekIndex: number; // semana corrente F3 no booking (WEEK_MISMATCH se divergir)
  track: RaceTrackDefinition;
  entries: RaceCarEntryInput[]; // exatamente 20 (2 player + 18 AI)
  sampleStrideTicks: number; // inteiro 1..600
  startTickGlobal: number; // tick global do core no tick 0 da corrida
}

export type RaceValidationIssueCode =
  | 'RACE_GRID_SIZE_INVALID'
  | 'RACE_DUPLICATE_GRID_POSITION'
  | 'RACE_DUPLICATE_CAR_INDEX'
  | 'RACE_PLAYER_CAR_COUNT_INVALID'
  | 'RACE_DRIVER_VACANCY'
  | 'RACE_DRIVER_ATTRIBUTES_INVALID'
  | 'RACE_AI_PROFILE_MISSING'
  | 'RACE_AI_ASSEMBLY_FORBIDDEN'
  | 'RACE_PLAYER_ASSEMBLY_MISSING'
  | 'RACE_PLAYER_ENGINE_NOT_RUNNABLE'
  | 'RACE_PLAYER_ENGINE_FAILED_PART' // spec §3.5 G5 (omitido na lista do contrato-fonte)
  | 'RACE_ENGINE_SNAPSHOT_INVALID'
  | 'RACE_TURBO_SNAPSHOT_MISMATCH'
  | 'RACE_TRACK_INVALID'
  | 'RACE_TRACK_SECTORS_SUM_MISMATCH'
  | 'RACE_START_FUEL_INVALID'
  | 'RACE_SAMPLE_STRIDE_INVALID'
  | 'RACE_CONFIG_OUT_OF_RANGE';

export interface RaceValidationIssue {
  code: RaceValidationIssueCode;
  severity: 'error' | 'warning';
  carIndex: number | null;
  fieldPath: string | null;
  value: number | string | null;
  unit: string | null;
  /** Parâmetros p/ rf-copy (a sim não fixa texto PT-BR). */
  messageParams: Record<string, number | string>;
}

export interface RaceConfigValidation {
  ok: boolean; // true somente sem issues 'error'
  configId: string;
  validatedAtStartTick: number;
  /** Ordenação: severity (error>warning), code, carIndex, fieldPath. */
  issues: RaceValidationIssue[];
}

// ---------------------------------------------------------------------------
// 7) Comandos (jogador entre ticks; AI decide internamente — spec §4.1/§7)
// ---------------------------------------------------------------------------

export type RaceCommandType = 'set-pace' | 'set-engine-mode' | 'request-pit';

export type RaceCommand =
  | { seq: number; carIndex: number; type: 'set-pace'; paceMode: RacePaceMode }
  | { seq: number; carIndex: number; type: 'set-engine-mode'; engineMode: RaceEngineMode }
  | { seq: number; carIndex: number; type: 'request-pit'; tyreCompound: RaceTyreCompoundId; lightRepair: boolean };

export type RaceCommandRejectionCode =
  | 'RACE_CMD_NOT_PLAYER_CAR'
  | 'RACE_CMD_CAR_NOT_RUNNING'
  | 'RACE_CMD_CAR_IN_PIT'
  | 'RACE_CMD_PIT_ALREADY_PENDING'
  | 'RACE_CMD_TOO_LATE_TO_PIT';

export interface RaceCommandRejection {
  seq: number;
  carIndex: number;
  code: RaceCommandRejectionCode;
  /** Tick global em que tentou aplicar (início do tick seguinte à emissão). */
  tick: number;
}

/** Pedido de pit aceito, aguardando a linha (spec §5): entra no próximo cruzamento. */
export interface RacePitRequest {
  tyreCompound: RaceTyreCompoundId;
  lightRepair: boolean;
  requestedAtElapsedTicks: number;
}

// ---------------------------------------------------------------------------
// 8) Pit (spec §5) — só pneu + reparo leve; SEM reabastecimento, sempre
// ---------------------------------------------------------------------------

/** Ticks parados base do pit stop (trajeto de boxes incluído no MVP). TODO_BALANCEAMENTO */
export const RACE_PIT_BASE_TICKS = 600; // 10 s

/** Ticks parados do reparo leve (freios/suspensão/chassi leve). TODO_BALANCEAMENTO */
export const RACE_PIT_LIGHT_REPAIR_TICKS = 900; // 15 s

/** Redução máxima da duração pelo pitCrewSkill01 (fórmula na spec §5.2). TODO_BALANCEAMENTO */
export const RACE_PIT_CREW_BONUS_MAX_FRACTION01 = 0.15;

/** Duração mínima de qualquer pit (piso após bônus). TODO_BALANCEAMENTO */
export const RACE_PIT_MIN_TICKS = 300; // 5 s

/** Restauração do reparo leve na saída, em pontos percentuais de saúde (tetos em §5.3). TODO_BALANCEAMENTO */
export const RACE_LIGHT_REPAIR_RESTORE_PERCENT = {
  brakesPercent: 35,
  suspensionPercent: 20,
  chassisPercent: 10,
} as const;

// ---------------------------------------------------------------------------
// 9) Estado de corrida por carro (sessão serializável — spec §4)
// ---------------------------------------------------------------------------

export type RaceCarStatus =
  | 'running'
  | 'in-pit'
  | 'finished'
  | 'retired' // falha mecânica / componente / freio (não batida)
  | 'crashed'; // batida determinística (§6)

export interface RaceCarState {
  carIndex: number;
  controller: 'player' | 'ai';
  gridPosition: number;
  status: RaceCarStatus;
  progressM: number; // distância total desde a linha (negativa atrás dela no grid)
  speedMps: number;
  targetSpeedMps: number;
  sectorIndex: number; // setor corrente (0-based)
  lapsCompleted: number; // cruzamentos da linha já completados
  lapStartElapsedTicks: number; // tick (elapsed) do início da volta corrente
  lapTimesSec: number[]; // tempo de cada volta completada (ticks*dt derivados por volta)
  bestLapTimeSec: number | null;
  bestLapNumber: number | null; // 1-based
  paceMode: RacePaceMode; // efetivo (AI: decidido por regra neste tick)
  engineMode: RaceEngineMode; // efetivo
  // --- pit ---
  pitPending: RacePitRequest | null;
  pitTicksRemaining: number; // > 0 sse in-pit
  pitActiveTyreCompound: RaceTyreCompoundId | null; // composto que será montado na saída
  pitActiveLightRepair: boolean;
  pitStops: number;
  // --- pneus/freios ---
  tyreCompound: RaceTyreCompoundId;
  tyreSetsUsed: number; // inclui o inicial (≥ 1 após largar)
  tyreHealthFrontPercent: number; // 0..100 por eixo (nunca sobe exceto pit)
  tyreHealthRearPercent: number;
  brakeTempFrontC: number;
  brakeTempRearC: number;
  // --- agregados/combustível ---
  componentHealthPercent: Record<RaceComponentId, number>; // engine: AI agregado; jogador derivado das peças
  initialFuelL: number;
  fuelRemainingL: number; // MONOTÔNICO decrescente — invariante RACE-D7
  fuelUsedL: number;
  // --- leituras de motor do último tick (jogador e AI, mesmo modelo §4.4) ---
  rpm: number;
  powerKw: number;
  boostBarAbs: number | null; // null no NA
  chargeTempC: number;
  coolantTemperatureC: number;
  oilTemperatureC: number;
  exhaustGasTemperatureC: number;
  oilPressureBar: number;
  knockIndicator01: number;
  vibrationMmS: number;
  engineLoad01: number;
  healthFactor01: number; // fator de saúde aplicado à velocidade/potência deste tick
  // --- risco/batida (§6) ---
  demandedGrip01: number;
  availableGrip01: number;
  controlMargin01: number; // available - demanded
  riskIntegral01: number; // ≥ 0; batida quando ≥ limiar + estado crítico
  lossOfControlStreakTicks: number; // inteiro: ticks consecutivos com margem < 0
  // --- falhas/abandono ---
  conditionActiveTicks: Partial<Record<RaceFailureRuleId, number>>; // INTEIROS (F2 M1)
  primaryCauseEventId: string | null;
  retirementRuleId: RaceFailureRuleId | null;
  finishElapsedTicks: number | null;
  finishGlobalTick: number | null;
  retiredElapsedTicks: number | null;
  // --- jogador: cópia de trabalho das peças (AI: null) ---
  enginePartsWorking: PartInstance[] | null;
}

// ---------------------------------------------------------------------------
// 10) Falhas de corrida: regras, durações (ticks inteiros) e ordem de emissão
// ---------------------------------------------------------------------------

/** Regras específicas de corrida (novas). Demais regras: `FailureRuleId` F1/F2 reutilizada. */
export type RaceSpecificRuleId =
  | 'CRASH_LOSS_OF_CONTROL' // risco acumulado + estado crítico (§6)
  | 'CRASH_BRAKE_DEMAND' // perda de frenagem → batida em demanda (§6.3)
  | 'RACE_BRAKE_SYSTEM_FAILURE' // freio falhou sem batida (carro ainda lento) (§6.3)
  | 'RACE_TYRE_DEPLETED' // conjunto em 0% (evento único; não abandona sozinho) (§4.6)
  | 'RACE_FUEL_DEPLETED' // tanque vazio = motor para (§4.5)
  | 'RACE_COMPONENT_FATIGUE'; // agregado (caixa/susp/freio) ou motor AI em 0 (§6.2)

export type RaceFailureRuleId = FailureRuleId | RaceSpecificRuleId;

/** Efeitos observáveis (F1 + corrida). Texto final é de rf-copy. */
export type RaceEffectCode =
  | FailureEffectCode
  | 'brake-failure'
  | 'tyre-depleted'
  | 'fuel-starvation'
  | 'loss-of-control'
  | 'crash'
  | 'chassis-damage'
  | 'race-retirement';

/** Durações das regras de motor: MESMAS do dyno (ticks inteiros, F2 §0). */
export const RACE_ENGINE_FAILURE_DURATIONS_TICKS = DYNO_FAILURE_DURATIONS_TICKS;

/** Ordem de avaliação das regras de motor (herdada do dyno, spec F2 §8). */
export const RACE_ENGINE_FAILURE_RULE_ORDER = DYNO_FAILURE_RULE_ORDER;

/** Durações das regras específicas (ticks inteiros). Crash usa integral de risco (§6). TODO_BALANCEAMENTO */
export const RACE_SPECIFIC_FAILURE_DURATIONS_TICKS: Readonly<Record<RaceSpecificRuleId, number>> = {
  CRASH_LOSS_OF_CONTROL: 0,
  CRASH_BRAKE_DEMAND: 0,
  RACE_BRAKE_SYSTEM_FAILURE: 300, // 5 s em temp. crítica
  RACE_TYRE_DEPLETED: 0,
  RACE_FUEL_DEPLETED: 0,
  RACE_COMPONENT_FATIGUE: 0,
} as const;

/** Durações completas por regra de corrida (motor + específicas). */
export const RACE_FAILURE_DURATIONS_TICKS: Readonly<Record<RaceFailureRuleId, number>> = {
  ...DYNO_FAILURE_DURATIONS_TICKS,
  ...RACE_SPECIFIC_FAILURE_DURATIONS_TICKS,
} as const;

/** Ordem fixa de emissão no mesmo tick (spec §6.4): crash → motor (dyno) → corrida. */
export const RACE_EVENT_RULE_ORDER: readonly RaceFailureRuleId[] = [
  'CRASH_BRAKE_DEMAND',
  'CRASH_LOSS_OF_CONTROL',
  ...DYNO_FAILURE_RULE_ORDER,
  'RACE_BRAKE_SYSTEM_FAILURE',
  'RACE_COMPONENT_FATIGUE',
  'RACE_FUEL_DEPLETED',
  'RACE_TYRE_DEPLETED',
] as const;

/**
 * Evento de causa da corrida (molde F1 `FailureEvent`/`CauseLogEntry` + contexto
 * de corrida). `context` é sempre `'corrida'`; `stepId` sempre null.
 */
export interface RaceCauseEvent {
  /** Determinístico: `${globalTick}-${carIndex}-${ruleId}-${seqNoTick}`. */
  id: string;
  /** Sequencial global da sessão (ordem de emissão). */
  seq: number;
  ruleId: RaceFailureRuleId;
  why: RaceFailureRuleId;
  context: 'corrida';
  stepId: null;
  carIndex: number;
  tick: number; // globalTick
  raceElapsedTicks: number;
  lapNumber: number; // volta corrente 1-based no evento
  sectorIndex: number;
  partId: string | null; // peça F1 (jogador, fadiga por peça); senão null
  slot: PartSlotId | null;
  componentId: RaceComponentId | null; // agregado culpado, quando aplicável
  whatBroke: string; // código curto PT-sem-texto-final (rf-copy traduz)
  causingReading: CausingReading; // OBRIGATÓRIA — evento sem leitura é bug
  secondaryReadings: CausingReading[];
  conditionActiveTicks: number; // inteiro no disparo
  conditionDurationSec: number; // = conditionActiveTicks * RACE_STEP_SECONDS (derivado)
  effects: RaceEffectCode[];
  healthAfterPercent: number | null;
  crashSeverity: RaceCrashSeverity | null; // só eventos CRASH_*
}

export type RaceCrashSeverity = 'light' | 'medium' | 'heavy';

/** Warnings agregados por carro (nunca abandonam). */
export type RaceWarningCode =
  | 'RACE_WARN_TYRE_LOW'
  | 'RACE_WARN_BRAKE_TEMP_HIGH'
  | 'RACE_WARN_FUEL_LOW'
  | 'RACE_WARN_COOLANT_HIGH'
  | 'RACE_WARN_OIL_TEMP_HIGH'
  | 'RACE_WARN_KNOCK_HIGH'
  | 'RACE_WARN_BOOST_NEAR_LIMIT'
  | 'RACE_WARN_RISK_RISING'
  | 'RACE_WARN_PIT_PENDING';

export interface RaceWarning {
  code: RaceWarningCode;
  carIndex: number;
  metric: string;
  firstElapsedTicks: number;
  firstGlobalTick: number;
  maxValue: number;
  unit: string;
  threshold: number;
}

// ---------------------------------------------------------------------------
// 11) Limiares e coeficientes do modelo de corrida (TODO_BALANCEAMENTO)
// ---------------------------------------------------------------------------

/** Limiares escalares da corrida. Herdados do F1/F2 onde indicado (não divergir sem spec). */
export const RACE_THRESHOLDS = {
  // motor — herdados F1/F2 (FAILURE_CONDITION_THRESHOLDS / DYNO_THRESHOLDS)
  knockFailure01: 1.0, // herdado F1
  coolantCriticalC: 130, // herdado F1 (efetivo = min c/ snapshot)
  oilTemperatureCriticalC: 145, // herdado F1
  vibrationCriticalMmS: 22, // herdado F2 DYNO_THRESHOLDS
  // pneus/freios
  tyreCriticalHealthPercent: 20, // estado crítico p/ batida (§6)
  tyreWarningHealthPercent: 35,
  brakeTempWarningC: 700, // TODO_BALANCEAMENTO
  brakeTempCriticalC: 950, // TODO_BALANCEAMENTO
  // combustível: voltas restantes estimadas p/ warning (fórmula §4.5)
  fuelWarningLapsRemaining: 3,
  // risco/batida (§6)
  riskThreshold01: 1.0,
  riskWarning01: 0.5,
  criticalDemand01: 1.35, // demanda que sozinha qualifica estado crítico
} as const;

/** Coeficientes do risco de perda de controle (spec §6.1). TODO_BALANCEAMENTO */
export const RACE_RISK = {
  accumulationRatePerSec: 2.5, // risk += effectiveExcess01 * dt * rate (margem < 0)
  recoveryPerSec: 0.35, // risk -= recovery * dt (margem ≥ 0), clamp ≥ 0
  /** Tolerância de consistência máxima (01), escalada por consistency/100. */
  consistencyAllowanceMax01: 0.12,
  /** Demand multiplier por agressividade: demand *= (0,85 + coeff*aggression01). */
  aggressionDemandCoeff: 0.3,
  /** Fade de freio na demanda: +coeff * (temp-warn)/(crit-warn) clampado. */
  brakeFadeDemandCoeff: 0.15,
} as const;

/** Bandas de severidade da batida por `crashEnergy01` (spec §6.2). TODO_BALANCEAMENTO */
export const RACE_CRASH_SEVERITY_BANDS = {
  lightBelow01: 0.45,
  mediumBelow01: 0.75,
  // ≥ mediumBelow01 = heavy
} as const;

/** Dano estrutural da batida (% de saúde perdido), por severidade×energia (spec §6.2). TODO_BALANCEAMENTO */
export const RACE_CRASH_DAMAGE_PERCENT = {
  chassisPerEnergy01: 85,
  suspensionPerEnergy01: 50,
  brakesPerEnergy01: 40,
  gearboxPerEnergy01: 25,
  tyresPerEnergy01: 60, // eixo dianteiro (spec §6.2)
} as const;

// ---------------------------------------------------------------------------
// 12) Velocidade, tráfego e tempos (spec §4.2)
// ---------------------------------------------------------------------------

/** Constantes do modelo de velocidade. TODO_BALANCEAMENTO */
export const RACE_SPEED = {
  /** Lag de 1ª ordem acelerando (s). */
  accelTauSec: 0.8,
  /** Lag de 1ª ordem freando (s). */
  decelTauSec: 0.5,
  /** Bônus máximo de velocidade com tanque vazio vs. cheio (fração). */
  fuelWeightBonusMaxFraction: 0.025,
  /** Fator de velocidade com pneu em 0% (piso). */
  wornTyreSpeedFloor: 0.84,
  /** Fator de velocidade por dano estrutural (piso, chassis/suspensão). */
  damageSpeedFloor: 0.7,
} as const;

/** Tráfego determinístico (sem contato carro-carro no MVP — spec §4.3). TODO_BALANCEAMENTO */
export const RACE_TRAFFIC = {
  gapM: 35,
  speedPenaltyFraction: 0.035,
  /** Ataque com margem folgada reduz a penalidade a esta fração. */
  attackPenaltyFractionOfBase: 0.5,
  attackMarginMin01: 0.1,
} as const;

/** Velocidade máxima com pneu zerado (limpando até os boxes). TODO_BALANCEAMENTO */
export const RACE_BLOWN_TYRE_CRAWL_MPS = 18;

// ---------------------------------------------------------------------------
// 13) Amostras (uma por carro por tick amostrado — spec §9.1)
// ---------------------------------------------------------------------------

export interface RaceSample {
  globalTick: number;
  elapsedTicks: number; // 0-based na corrida
  carIndex: number;
  classificationPosition: number; // 1..20 neste tick (ordem §8.1)
  progressM: number;
  lapNumber: number; // volta corrente 1-based (finished = total de voltas)
  sectorIndex: number;
  speedMps: number;
  targetSpeedMps: number;
  gapToLeaderM: number; // ≥ 0 (líder = 0)
  gapToAheadM: number | null; // null p/ o líder
  paceMode: RacePaceMode;
  engineMode: RaceEngineMode;
  inPit: boolean;
  pitTicksRemaining: number;
  pitPending: boolean;
  tyreCompound: RaceTyreCompoundId;
  tyreHealthPercent: number; // min(eixos)
  brakeTempFrontC: number;
  brakeTempRearC: number;
  brakeHealthPercent: number; // min(eixos agregados)
  fuelRemainingL: number;
  coolantTemperatureC: number;
  oilTemperatureC: number;
  exhaustGasTemperatureC: number;
  boostBarAbs: number | null; // null no NA
  knockIndicator01: number;
  rpm: number;
  controlMargin01: number;
  riskIntegral01: number;
  engineHealthPercent: number; // agregado AI ou mínimo crítico do jogador
  status: RaceCarStatus;
}

// ---------------------------------------------------------------------------
// 14) Dano de corrida → rascunho p/ a garantia F3 (custo é da F3 — spec §8.2)
// ---------------------------------------------------------------------------

export interface RaceDamageDraftLine {
  componentId: RaceComponentId | null;
  partId: string | null; // peça F1 culpada (fadiga do jogador), quando houver
  slot: PartSlotId | null;
  healthBeforePercent: number;
  healthAfterPercent: number;
  isTotalLossLine: boolean; // true só na linha de conjunto em perda total
}

export type RaceDamageDraftSeverity = 'repairable' | 'replacement-required' | 'total-loss';

/**
 * Rascunho entregue por F4; rf-sim converte em `DamageAssessmentInput` (F3) na
 * integração (replacementCostUsd vem da oferta de fabricação; perda total usa
 * `CHASSIS_REPLACEMENT_COST_USD` da F3). F4 NÃO calcula USD de dano aqui.
 */
export interface RaceDamageDraft {
  carIndex: number;
  sourceEventId: string;
  ruleId: RaceFailureRuleId;
  causingReading: CausingReading;
  severity: RaceDamageDraftSeverity;
  lines: RaceDamageDraftLine[];
}

// ---------------------------------------------------------------------------
// 15) Resultado final + draft de booking econômico (F3 — spec §8)
// ---------------------------------------------------------------------------

export interface RaceCarPeaks {
  maxBrakeTempFrontC: number;
  maxCoolantC: number;
  maxOilTempC: number;
  maxKnock01: number;
  maxRiskIntegral01: number;
  minTyreHealthPercent: number;
}

export interface RaceResultEntry {
  carIndex: number;
  teamCarIndex: 0 | 1 | null;
  controller: 'player' | 'ai';
  classificationPosition: number; // 1..20 (todos classificados, DNF por progresso — spec §8.1)
  finishPosition: number | null; // 1..N só p/ quem terminou; null = DNF (booking F3)
  finished: boolean;
  status: RaceCarStatus;
  retirementRuleId: RaceFailureRuleId | null;
  primaryCauseEventId: string | null;
  totalProgressM: number;
  lapsCompleted: number;
  finishElapsedTicks: number | null;
  finishGlobalTick: number | null;
  raceTimeSec: number | null; // finishElapsedTicks * RACE_STEP_SECONDS (derivado 1×)
  bestLapTimeSec: number | null;
  bestLapNumber: number | null;
  lapTimesSec: number[];
  pitStops: number;
  tyreSetsUsed: number;
  fuelUsedL: number;
  fuelRemainingL: number;
  /** Pontos da era: POINTS_TOP6[finishPosition-1] se terminou em 1–6; senão 0. */
  pointsEarned: number;
  componentHealthAfterPercent: Record<RaceComponentId, number>;
  tyreHealthAfterPercent: number; // min(eixos)
  peaks: RaceCarPeaks;
  causeEventIds: string[]; // eventos do carro, ordem de emissão
  damageDraft: RaceDamageDraft | null; // só jogador, só em falha/batida (§8.2)
  /** Peças finais do jogador (aplicar em EngineAssemblyState.parts); AI: null. */
  updatedEngineParts: PartInstance[] | null;
}

export interface RaceResult {
  id: string; // = config.id
  trackId: string;
  round: number;
  seasonYear: number;
  startTickGlobal: number;
  endTickExclusive: number; // start + totalTicksExecuted
  totalTicksExecuted: number;
  outcome: 'completed' | 'timeout'; // timeout = teto RACE_MAX_TOTAL_TICKS (spec §8.3)
  winnerCarIndex: number | null; // classificação 1º que terminou; null se ninguém terminou
  classification: RaceResultEntry[]; // ordenado por classificationPosition
  events: RaceCauseEvent[];
  samples: RaceSample[];
  warnings: RaceWarning[];
  updatedPlayerEnginePartsByCarIndex: Record<string, PartInstance[]>;
  /**
   * Entrada pronta p/ `bookRaceEconomy` (F3 §10.2): taxis/prêmio/objetivos são
   * calculados lá a partir de finishPosition/pointsEarned/consumablesUsd.
   * `damageAssessmentInputs` é montado por rf-sim a partir dos `damageDraft`.
   */
  economyBookingDraft: {
    round: number;
    seasonYear: number;
    weekIndex: number;
    cars: RaceCarEconomyInput[]; // 2 carros do jogador, por teamCarIndex
    damageAssessmentInputs: DamageAssessmentInput[];
  };
  configSnapshot: RaceConfig; // reprodutibilidade: resultado = f(config, comandos)
  commandLog: RaceCommand[]; // todos os comandos aceitos, ordem de aplicação
  rejectedCommands: RaceCommandRejection[];
}

// ---------------------------------------------------------------------------
// 16) Sessão serializável (API step do rf-sim — estado, sem funções)
// ---------------------------------------------------------------------------

export type RaceOutcome = 'completed' | 'timeout' | 'aborted-operator';

export interface RaceSessionState {
  contractVersion: typeof RACE_CONTRACT_VERSION;
  config: RaceConfig;
  startTickGlobal: number;
  /** Próximo tick a executar (0-based). Ao fim: == totalTicksExecuted. */
  nextElapsedTicks: number;
  abortRequested: boolean; // setado entre ticks; honrado no próximo step
  done: boolean;
  outcome: RaceOutcome | null; // null enquanto running
  cars: RaceCarState[]; // ordenado por carIndex asc (invariante de iteração)
  pendingCommands: RaceCommand[]; // enfileirados entre ticks; aplicados no início do tick, por seq
  commandSeqCounter: number; // próximo seq atribuído por rf-sim/core (persistido)
  appliedCommandLog: RaceCommand[];
  rejectedCommands: RaceCommandRejection[];
  events: RaceCauseEvent[];
  samples: RaceSample[];
  warnings: RaceWarning[];
  /** Ordem de classificação do último tick amostrado/tick (carIndex por posição). */
  lastClassificationOrder: number[];
  /** Contadores de evento do tick p/ ids determinísticos (`${tick}-${car}-${rule}-${n}`). */
  eventSeqCounter: number;
  /** Amostra-candidata do último tick por carro (stride pode não ter emitido). */
  lastTickSamplesByCarIndex: Record<string, RaceSample>;
  /** Extensões rf-sim (molde DynoSessionState): estado interno serializável por carro. */
  extByCarIndex: Record<string, RaceCarExtState>;
}

/** Estado interno por carro p/ o step não ler o exterior (DYN-D7 herdado). */
export interface RaceCarExtState {
  /** Projeção de consumo/vol ta do snapshot (§4.5), calculada 1× na criação. */
  snapshotFuelPerLapL: number;
  /** Saúde dos agregados no início da corrida (drafts de dano §8.2). */
  initialComponentHealthPercent: Record<RaceComponentId, number>;
  /** Saúde inicial das peças do jogador (drafts §8.2); AI: {}. */
  initialPartHealthByPartId: Record<string, number>;
  /** Compostos montados na corrida (inicial + cada saída de pit) — custo §8.3. */
  tyreCompoundHistory: RaceTyreCompoundId[];
  /** Evento RACE_TYRE_DEPLETED já emitido p/ o conjunto corrente? */
  tyreDepletedEmitted: boolean;
  /** Ciclo térmico de partida a frio já contado (§4.6)? */
  coldThermalCycleCounted: boolean;
  peaks: RaceCarPeaks;
}

/** Comando sem seq (o seq é atribuído por `enqueueRaceCommand` do contador persistido). */
export type RaceCommandInput =
  | { carIndex: number; type: 'set-pace'; paceMode: RacePaceMode }
  | { carIndex: number; type: 'set-engine-mode'; engineMode: RaceEngineMode }
  | { carIndex: number; type: 'request-pit'; tyreCompound: RaceTyreCompoundId; lightRepair: boolean };

// ---------------------------------------------------------------------------
// 17) Reuso explícito do modelo F2 (mesmos números, sem duplicar tabela)
// ---------------------------------------------------------------------------

/** Desgaste base por slot das peças do jogador (%/hora) — tabela F2 (§7.1). */
export const RACE_PLAYER_PART_BASE_WEAR_PERCENT_PER_HOUR = DYNO_BASE_WEAR_PERCENT_PER_HOUR;

/** Coeficientes de knock do dyno reusados no modelo de carga de corrida (spec §4.4). */
export const RACE_KNOCK_COEFFICIENTS = DYNO_KNOCK;

/** Tabela de pressão mínima de óleo por rpm (dyno) — limiar da regra de corrida. */
export const RACE_OIL_PRESSURE_MIN_TABLE = DYNO_OIL_PRESSURE_MIN_TABLE;

/** BSFC base por layout (g/kWh) e densidade de combustível (g/L) — herdados do dyno. */
export const RACE_BASE_BSFC_G_PER_KWH = DYNO_BASE_BSFC_G_PER_KWH;
export const RACE_FUEL_DENSITY_G_PER_L = DYNO_FUEL_DENSITY_G_PER_L;

// ---------------------------------------------------------------------------
// 18) Fatores de piloto, modelo térmico/de carga e desgaste (spec §4)
// ---------------------------------------------------------------------------

/** Conversão dos atributos F3 (0..100) em fatores de corrida. TODO_BALANCEAMENTO */
export const RACE_DRIVER_FACTORS = {
  /** driverPaceFactor = paceFactorMin + paceFactorSpan * (pace/100) → 0,92..1,08 */
  paceFactorMin: 0.92,
  paceFactorSpan: 0.16,
  /** wearPneu *= 1 - (tyreManagement/100) * tyreManagementWearReductionMaxFraction */
  tyreManagementWearReductionMaxFraction: 0.5,
  /** wearPneu *= (1 - aggressionWearBase + aggressionWearCoeff * aggression/100) */
  aggressionWearBase: 0.8,
  aggressionWearCoeff: 0.4,
  /** factor de saúde do motor (dyno §7.2): clamp(0,85 + 0,15 * minHealth/100, 0,70, 1) */
  healthFactorBase: 0.85,
  healthFactorSpan: 0.15,
  healthFactorMin: 0.7,
} as const;

/** Lags e coeficientes do modelo de carga/térmica de corrida (formas do dyno §6). TODO_BALANCEAMENTO */
export const RACE_ENGINE_MODEL = {
  rpmLagTauSec: 0.35,
  boostLagTauSec: 0.45,
  knockLagTauSec: 0.5,
  egtLagTauSec: 1.2,
  oilLagTauSec: 25,
  /** Fração do calor da potência rejeitada ao líquido (dyno: 0,38). */
  coolantHeatFraction: 0.38,
  /** Massa térmica efetiva do circuito: denominador coolantCapacityL * 4,186 * coeff. */
  coolantThermalMassCoeff: 2.5,
  /** Teto do regulador de pressão de óleo (dyno). */
  oilReliefMaxBar: 8.5,
  /** Velocidade de referência de fluxo de ar p/ arrefecimento (m/s). */
  referenceCoolingSpeedMps: 55,
  /** Piso do fator de fluxo de ar (carro parado/desacelerando). */
  airflowMin01: 0.25,
  /** Teto do fator de fluxo de ar. */
  airflowMax01: 1.3,
} as const;

/** Multiplicadores de desgaste do motor do jogador (formas do dyno §7.1). TODO_BALANCEAMENTO */
export const RACE_ENGINE_WEAR = {
  knockThreshold01: 0.5,
  knockCoeff: 4,
  vibrationThresholdMmS: 10,
  vibrationCoeff: 0.08,
  overspeedCoeff: 20,
  boostExcessThresholdRatio: 0.85,
  boostExcessCoeff: 3,
  /** tempExcessF = 1 + max(0, temp - softTemp) * coeff (°C). */
  tempExcessCoeffPerC: 0.03,
  /** Limiar de aviso p/ desgaste de pneus quando health cruza (warning, §6.5). */
  softTempFractionOfLimit: 0.7,
} as const;

/** Modelo de temperatura de freio (spec §4.6). TODO_BALANCEAMENTO */
export const RACE_BRAKE_MODEL = {
  /** Temp. alvo = ambient + brakeStress * paceFactor * speedRatio * tempSpanC. */
  tempSpanC: 880,
  /** Lag de 1ª ordem ao aquecer (s). */
  heatingTauSec: 8,
  /** Lag de 1ª ordem ao resfriar (s). */
  coolingTauSec: 12,
  /** Multiplicador de desgaste acima do aviso: 1 + max(0,temp-warn)/(crit-warn) * coeff. */
  tempWearCoeff: 2,
} as const;
