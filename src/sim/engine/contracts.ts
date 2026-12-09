/**
 * Racing Forge — F1 Oficina/Motor 1985: contratos de dados (referência para rf-sim/rf-ui).
 *
 * FONTES: `Racing-Forge-plano-execucao.txt` (regras travadas) + `docs/f1-engine-spec.md`.
 * ESCOPO DESTE ARQUIVO: SOMENTE tipos, interfaces e constantes de contrato.
 *   - Sem lógica de simulação, sem funções de cálculo, sem UI.
 *   - rf-sim deve copiar/adaptar estes tipos para `src/sim/*` (ou `src/core/*`)
 *     mantendo nomes/valores; qualquer mudança de faixa exige atualizar a spec junto.
 *   - `TODO_BALANCEAMENTO`: estimativa inicial coerente com 1985, a calibrar em F2.
 *     Marcação explícita — nunca tratar como constante física definitiva.
 *
 * REGRA DE OURO (determinismo): nenhum tipo/campo deste contrato usa RNG, relógio
 * de parede (`Date`/`performance.now`) ou aleatoriedade. Tempo de simulação é
 * sempre contador de ticks fixos.
 */

/** Versão do contrato de dados do motor (F1). Incrementar junto com a spec. */
export const ENGINE_CONTRACT_VERSION = 1;

/** Era inicial travada no plano. */
export const ENGINE_ERA_YEAR = 1985;

/**
 * Taxa de tick da simulação. DEVE ser igual a `TICK_RATE_HZ` em `src/core/tick.ts`
 * (60 Hz, passo fixo de 1/60 s). Se divergir, é erro de integração do rf-sim.
 */
export const ENGINE_SIM_TICK_HZ = 60;

/** Válvulas por cilindro no MVP F1 (2 admissão + 2 escape). 5+ válvulas: fora do F1. */
export const ENGINE_VALVES_PER_CYLINDER = 4;

/** Temperatura ambiente de referência para medições de montagem (ex.: lash a frio). */
export const ASSEMBLY_REFERENCE_TEMPERATURE_C = 20; // TODO_BALANCEAMENTO (convenção MVP)

// ---------------------------------------------------------------------------
// 1) Layout / configuração do motor 1985
// ---------------------------------------------------------------------------

/** Opções de motor permitidas na era 1985. Idêntico a `EngineLayout` em `src/core/state.ts`. */
export type EngineLayout = 'turbo-1.5' | 'na-3.0';

/** Configuração geométrica dos cilindros (MVP). Boxer/plano: fora do F1. */
export type CylinderConfiguration = 'inline' | 'v';

/** Combustível assumido no MVP (gasolina de corrida 1985). Não há escolha de etanol/E85 no F1. */
export type FuelType = 'race-gasoline-1985';

/** Cilindradas permitidas por layout no MVP (contagem de cilindros escolhida pelo jogador). */
export const TURBO_ALLOWED_CYLINDERS = [4, 6, 8] as const; // TODO_BALANCEAMENTO (catálogo F1)
export const NA_ALLOWED_CYLINDERS = [6, 8, 10, 12] as const; // TODO_BALANCEAMENTO (catálogo F1)

/** Configurações liberadas por contagem (MVP): inline somente 4/6; V somente 6/8/10/12. */
export const INLINE_ALLOWED_CYLINDERS = [4, 6] as const; // TODO_BALANCEAMENTO
export const V_ALLOWED_CYLINDERS = [6, 8, 10, 12] as const; // TODO_BALANCEAMENTO

export interface BoreStrokeRangeMm {
  boreMinMm: number;
  boreMaxMm: number;
  strokeMinMm: number;
  strokeMaxMm: number;
}

/** Faixas individuais de bore/stroke por layout. A combinação deve satisfazer a cilindrada. */
export const BORE_STROKE_RANGES_MM: Readonly<Record<EngineLayout, BoreStrokeRangeMm>> = {
  // TODO_BALANCEAMENTO: faixas de catálogo MVP 1985 (não são limites físicos absolutos).
  'turbo-1.5': { boreMinMm: 74, boreMaxMm: 90, strokeMinMm: 38, strokeMaxMm: 58 },
  'na-3.0': { boreMinMm: 67, boreMaxMm: 92, strokeMinMm: 42, strokeMaxMm: 72 },
} as const;

export interface DisplacementLimitsCc {
  /** Acima deste valor: ERRO BLOQUEANTE (ultrapassa o regulamento da era). */
  maxRegulationCc: number;
  /** Abaixo deste valor: WARNING "subdimensionado" (legal, mas fora do envelope competitivo MVP). */
  minCompetitiveCc: number;
}

/** Limites de cilindrada total (derivada de bore x stroke x cilindros). */
export const DISPLACEMENT_LIMITS_CC: Readonly<Record<EngineLayout, DisplacementLimitsCc>> = {
  // TODO_BALANCEAMENTO: tetos são regra de produto (1.5L/3.0L); pisos são envelope MVP.
  'turbo-1.5': { maxRegulationCc: 1500, minCompetitiveCc: 1350 },
  'na-3.0': { maxRegulationCc: 3000, minCompetitiveCc: 2700 },
} as const;

/**
 * Faixas de taxa de compressão geométrica alvo (ver `targetCompressionRatio`).
 * O risco real depende de combustível, boost, AFR e ignição — ver regras de falha na spec.
 */
export interface CompressionRange {
  safeMin: number;
  safeMax: number;
  hardMin: number;
  hardMax: number;
}

export const COMPRESSION_RATIO_RANGES: Readonly<Record<EngineLayout, CompressionRange>> = {
  // TODO_BALANCEAMENTO: NA aspirado de corrida 1985 vs. turbo com compressão geométrica baixa.
  'turbo-1.5': { safeMin: 6.8, safeMax: 7.8, hardMin: 5.8, hardMax: 9.0 },
  'na-3.0': { safeMin: 10.5, safeMax: 12.0, hardMin: 8.5, hardMax: 13.2 },
} as const;

// ---------------------------------------------------------------------------
// 2) Peças do MVP (catálogo × instância montada)
// ---------------------------------------------------------------------------

/** Slots de peça do MVP F1 Oficina/Motor. Turbo-only: `turbocharger`, `intercooler`, `wastegate`. */
export type PartSlotId =
  | 'block'
  | 'crankshaft'
  | 'main-bearings'
  | 'rod-bearings'
  | 'connecting-rods'
  | 'pistons'
  | 'piston-rings'
  | 'wrist-pins'
  | 'cylinder-head'
  | 'head-gasket'
  | 'intake-valves'
  | 'exhaust-valves'
  | 'valve-springs'
  | 'valve-retainers-seals'
  | 'camshaft'
  | 'cam-drive'
  | 'intake-system'
  | 'fuel-system'
  | 'exhaust-system'
  | 'turbocharger'
  | 'intercooler'
  | 'wastegate'
  | 'oil-pump'
  | 'oil-pan'
  | 'oil-cooler'
  | 'cooling-system'
  | 'ignition-system'
  | 'sensors';

/** Slots obrigatórios em qualquer montagem válida; turbo-only exigidos somente no layout turbo. */
export const REQUIRED_SLOTS_NA: readonly PartSlotId[] = [
  'block',
  'crankshaft',
  'main-bearings',
  'rod-bearings',
  'connecting-rods',
  'pistons',
  'piston-rings',
  'wrist-pins',
  'cylinder-head',
  'head-gasket',
  'intake-valves',
  'exhaust-valves',
  'valve-springs',
  'valve-retainers-seals',
  'camshaft',
  'cam-drive',
  'intake-system',
  'fuel-system',
  'exhaust-system',
  'oil-pump',
  'oil-pan',
  'oil-cooler',
  'cooling-system',
  'ignition-system',
  'sensors',
] as const;

/** Slots que somente existem no motor 1.5 turbo. No NA, instalá-los é erro de compatibilidade. */
export const TURBO_ONLY_SLOTS: readonly PartSlotId[] = [
  'turbocharger',
  'intercooler',
  'wastegate',
] as const;

/** Materiais MVP (P&D de materiais é F3; aqui são apenas taxonomia do catálogo). */
export type PartMaterial =
  | 'cast-iron'
  | 'aluminium'
  | 'forged-aluminium'
  | 'forged-steel'
  | 'steel'
  | 'titanium'
  | 'magnesium'
  | 'superalloy'
  | 'composite'
  | 'other';

/** Grau de tolerância de fabricação da peça (efeitos completos de P&D: fora do F1). */
export type ManufacturingToleranceGrade = 'standard' | 'precision' | 'race';

/** Condição da rosca no aperto (afeta o fator de atrito/pre-carga estimado na validação). */
export type ThreadCondition = 'dry' | 'oiled';

/** Estado de vida de uma instância de peça na Oficina. */
export type PartCondition =
  | 'catalogue' // definição disponível, não instanciada
  | 'new' // instância nova, não montada
  | 'installed' // montada e sem dano de montagem relevante
  | 'used' // já operou (horas/ciclos > 0) — preenchido a partir de F2
  | 'damaged' // dano de montagem ou desgaste acima do limiar de atenção (health > 0)
  | 'failed' // health <= 0 ou condição de falha atingida (health pode ser 0)
  | 'removed'; // desmontada/retirada do motor atual

/** Tipos de folga mensuráveis na montagem (chaves de `measuredClearancesMm`). */
export type ClearanceKind =
  | 'main-bearing'
  | 'rod-bearing'
  | 'piston-to-bore'
  | 'top-ring-end-gap'
  | 'crank-end-play'
  | 'rod-side-clearance'
  | 'valve-lash-intake-cold'
  | 'valve-lash-exhaust-cold'
  | 'piston-to-valve-intake'
  | 'piston-to-valve-exhaust';

/**
 * Atributos específicos por peça (todos opcionais — aplicabilidade por slot na spec, §4).
 * Campo ausente = "não se aplica / catálogo ainda não informou" (validação gera WARNING,
 * nunca inventa valor). Unidades nos comentários; sufixos `Mm`, `Cc`, `Kg`, `N`, `C` etc.
 */
export interface PartAttributes {
  // Geometria / conjunto rotativo
  boreMm?: number;
  strokeMm?: number;
  journalDiameterMm?: number;
  rodLengthMm?: number;
  pistonDiameterMm?: number;
  pistonCompressionHeightMm?: number;
  pistonCrownVolumeCc?: number; // + = cova (dished); − = domo (domed), convenção da spec §7
  deckClearanceMm?: number; // + = pistão abaixo do topo (volume); − = acima
  headChamberVolumeCcPerCylinder?: number;
  gasketThicknessMm?: number;
  crankThrowMm?: number;
  counterweightMassKg?: number;
  // Válvulas / comando / molas
  valveCountPerCylinder?: number; // MVP: 4 (2 adm + 2 esc) — ver ENGINE_VALVES_PER_CYLINDER
  valveHeadDiameterMm?: number;
  valveStemDiameterMm?: number;
  camLiftIntakeMm?: number;
  camLiftExhaustMm?: number;
  camDurationIntakeDegCrankAt1Mm?: number;
  camDurationExhaustDegCrankAt1Mm?: number;
  springRateNPerMm?: number;
  springSeatPressureN?: number;
  springInstalledLengthMm?: number;
  springCoilBindLengthMm?: number;
  minPistonValveClearanceMm?: number;
  // Turbo / admissão / escape
  turboMaxSpeedRpm?: number;
  compressorEfficiency01?: number; // 0..1 (TODO_BALANCEAMENTO F2)
  turbineEfficiency01?: number; // 0..1 (TODO_BALANCEAMENTO F2)
  intercoolerEffectiveness01?: number; // 0..1 efetividade térmica (TODO_BALANCEAMENTO F2)
  wastegateCrackingPressureBarGaugeCatalogue?: number;
  exhaustMaxTemperatureC?: number;
  // Óleo / arrefecimento / ignição / sensores
  oilPumpFlowLPerMinAt8000Rpm?: number;
  oilPanCapacityL?: number;
  radiatorCapacityKw?: number; // TODO_BALANCEAMENTO F2 (dissipação a condições de referência)
  coolantCapacityL?: number;
  ignitionEnergyMj?: number; // TODO_BALANCEAMENTO
  sparkPlugHeatRange?: string; // TODO_BALANCEAMENTO (catálogo rf-sim/data; texto livre MVP)
}

/** Definição de catálogo (template). Preço/tempo de fabricação P&D: F3 (fora do F1). */
export interface PartDefinition {
  id: string; // id estável do catálogo (fornecido por rf-sim/data, determinístico)
  slot: PartSlotId;
  namePtBr: string;
  compatibleLayouts: readonly EngineLayout[];
  compatibleCylinderCounts: readonly number[];
  compatibleConfigurations: readonly CylinderConfiguration[];
  material: PartMaterial;
  massKg: number;
  manufacturingToleranceGrade: ManufacturingToleranceGrade;
  /** Quantas unidades por cilindro/banco esta definição representa (ex.: jogo de anéis). */
  quantityPerCylinderOrBank: number;
  attributes: PartAttributes;
  // Limites físicos da peça (null = sem limite declarado no catálogo → WARNING na validação)
  maxTemperatureC: number | null;
  maxPressureBarAbs: number | null;
  maxRpm: number | null;
  maxLoadFactor01: number | null; // 0..1+ fator de carga estrutural (TODO_BALANCEAMENTO F2)
}

/** Instância concreta de peça (no estoque ou montada). Vida/contadores em zero na Oficina F1. */
export interface PartInstance {
  id: string; // id determinístico fornecido pelo core (ex.: contador sequencial salvo) — nunca RNG/relógio
  definitionId: string;
  slot: PartSlotId;
  labelPtBr: string;
  cylinderIndex: number | null; // 0..n−1 para peças por cilindro; null = peça única/global
  bankIndex: number | null; // 0/1 em V (ex.: cabeçotes); null = inline ou peça global
  quantity: number;
  material: PartMaterial;
  massKg: number;
  manufacturingToleranceGrade: ManufacturingToleranceGrade;
  /** Saúde 0..100 (100 = nova). 0 = falhou. Só diminui com uso/dano (nunca sobe sozinha). */
  healthPercent: number;
  /** Dano registrado no ato da montagem por torque/folga fora de spec (0..100). Começa em 0. */
  assemblyDamagePercent: number;
  operatingHours: number; // horas de operação acumuladas (F2+); 0 na Oficina
  thermalCycles: number; // ciclos térmicos acumulados (F2+); 0 na Oficina
  mechanicalCycles: number; // ciclos mecânicos/revoluções úteis acumulados (F2+); 0 na Oficina
  condition: PartCondition;
  installedAtStep: AssemblyStepId | null;
  installedAtTick: number | null; // tick fixo da montagem (não é relógio de parede)
  attributes: PartAttributes;
  measuredClearancesMm: Partial<Record<ClearanceKind, number>>;
}

/** Leitura de runtime por peça (preenchida em F2/F4; na Oficina fica em null/"—"). */
export interface PartRuntimeState {
  partId: string;
  temperatureC: number | null; // null = ainda não operou (Oficina)
  pressureBarAbs: number | null;
  loadFactor01: number | null;
  vibrationMmS: number | null; // velocidade RMS de vibração, mm/s
  wearPercentPerHourLastTick: number | null; // TODO_BALANCEAMENTO F2
}

// ---------------------------------------------------------------------------
// 3) Etapas de montagem (ordem fixa — pré-requisitos por etapa)
// ---------------------------------------------------------------------------

export type AssemblyStepId =
  | '01-inspection-prep'
  | '02-crankshaft-main-bearings'
  | '03-piston-rod-subassembly'
  | '04-install-pistons-rods'
  | '05-valvetrain-bench'
  | '06-cylinder-head-install'
  | '07-camshaft-timing'
  | '08-induction-exhaust-turbo'
  | '09-lubrication'
  | '10-cooling'
  | '11-ignition-fuel-sensors'
  | '12-final-checks';

export interface AssemblyStepDefinition {
  id: AssemblyStepId;
  order: number; // 1..12, estritamente crescente
  labelPtBr: string;
  requiredSlots: readonly PartSlotId[];
}

/** Sequência obrigatória de montagem do MVP. Etapa fora de ordem = erro de validação. */
export const ASSEMBLY_STEPS: readonly AssemblyStepDefinition[] = [
  { id: '01-inspection-prep', order: 1, labelPtBr: 'Preparação e inspeção do bloco', requiredSlots: ['block'] },
  { id: '02-crankshaft-main-bearings', order: 2, labelPtBr: 'Virabrequim e bronzinas principais', requiredSlots: ['crankshaft', 'main-bearings'] },
  { id: '03-piston-rod-subassembly', order: 3, labelPtBr: 'Subconjunto pistão–biela (anéis, pinos, bronzinas de biela)', requiredSlots: ['connecting-rods', 'pistons', 'piston-rings', 'wrist-pins', 'rod-bearings'] },
  { id: '04-install-pistons-rods', order: 4, labelPtBr: 'Instalação dos pistões/bielas no bloco', requiredSlots: [] },
  { id: '05-valvetrain-bench', order: 5, labelPtBr: 'Válvulas, molas e retentores (bancada)', requiredSlots: ['intake-valves', 'exhaust-valves', 'valve-springs', 'valve-retainers-seals'] },
  { id: '06-cylinder-head-install', order: 6, labelPtBr: 'Cabeçote e junta (torque em sequência)', requiredSlots: ['cylinder-head', 'head-gasket'] },
  { id: '07-camshaft-timing', order: 7, labelPtBr: 'Comando, acionamento, LCA e lash', requiredSlots: ['camshaft', 'cam-drive'] },
  { id: '08-induction-exhaust-turbo', order: 8, labelPtBr: 'Admissão, escape e turbo (se aplicável)', requiredSlots: ['intake-system', 'exhaust-system'] },
  { id: '09-lubrication', order: 9, labelPtBr: 'Lubrificação: bomba, cárter e cooler de óleo', requiredSlots: ['oil-pump', 'oil-pan', 'oil-cooler'] },
  { id: '10-cooling', order: 10, labelPtBr: 'Arrefecimento', requiredSlots: ['cooling-system'] },
  { id: '11-ignition-fuel-sensors', order: 11, labelPtBr: 'Ignição, combustível e sensores de época', requiredSlots: ['ignition-system', 'fuel-system', 'sensors'] },
  { id: '12-final-checks', order: 12, labelPtBr: 'Conferência final de torques e folgas', requiredSlots: [] },
] as const;

// ---------------------------------------------------------------------------
// 4) Ajustes do jogador (inputs de época) + faixas/limites iniciais
// ---------------------------------------------------------------------------

/** Faixa bilateral de um ajuste (unidades no nome do campo). Limites INCLUSIVOS. */
export interface AdjustmentRange {
  safeMin: number;
  safeMax: number;
  hardMin: number;
  hardMax: number;
  unit: string;
  labelPtBr: string;
}

/**
 * Faixas seguras / de risco / de falha dos ajustes (TODO_BALANCEAMENTO — calibrar em F2).
 * Classificação (spec §6): dentro de [safeMin,safeMax] = OK; fora disso e dentro de
 * [hardMin,hardMax] = WARNING/risco; fora de [hardMin,hardMax] = ERRO (bloqueia dyno).
 * Limites declarados na DEFINIÇÃO da peça prevalecem quando forem mais estreitos.
 */
export const ADJUSTMENT_RANGES = {
  // --- Torques de aperto (Nm, rosca na condição escolhida em `threadCondition`) ---
  headBoltsNaNm: { safeMin: 95, safeMax: 115, hardMin: 70, hardMax: 145, unit: 'Nm', labelPtBr: 'Torque dos parafusos do cabeçote (NA)' },
  headBoltsTurboNm: { safeMin: 110, safeMax: 135, hardMin: 80, hardMax: 165, unit: 'Nm', labelPtBr: 'Torque dos parafusos do cabeçote (turbo)' },
  mainCapsNaNm: { safeMin: 85, safeMax: 105, hardMin: 60, hardMax: 135, unit: 'Nm', labelPtBr: 'Torque das capas principais (NA)' },
  mainCapsTurboNm: { safeMin: 100, safeMax: 125, hardMin: 70, hardMax: 155, unit: 'Nm', labelPtBr: 'Torque das capas principais (turbo)' },
  rodCapsNaNm: { safeMin: 45, safeMax: 60, hardMin: 32, hardMax: 78, unit: 'Nm', labelPtBr: 'Torque das capas de biela (NA)' },
  rodCapsTurboNm: { safeMin: 55, safeMax: 72, hardMin: 40, hardMax: 92, unit: 'Nm', labelPtBr: 'Torque das capas de biela (turbo)' },
  camCapsNm: { safeMin: 18, safeMax: 28, hardMin: 12, hardMax: 36, unit: 'Nm', labelPtBr: 'Torque das capas do comando' },
  crankPulleyNm: { safeMin: 160, safeMax: 220, hardMin: 115, hardMax: 290, unit: 'Nm', labelPtBr: 'Torque da polia do virabrequim' },
  sparkPlugsNm: { safeMin: 24, safeMax: 32, hardMin: 14, hardMax: 48, unit: 'Nm', labelPtBr: 'Torque das velas' },
  // TODO_BALANCEAMENTO: torques acima são estimativas de catálogo MVP; a definição da
  // peça (bloco/cabeçote/biela) pode declarar nominal próprio em F2 — ver spec §6.3.
  // --- Folgas (mm) ---
  mainBearingClearanceNaMm: { safeMin: 0.035, safeMax: 0.065, hardMin: 0.015, hardMax: 0.110, unit: 'mm', labelPtBr: 'Folga da bronzina principal (NA)' },
  mainBearingClearanceTurboMm: { safeMin: 0.045, safeMax: 0.075, hardMin: 0.020, hardMax: 0.110, unit: 'mm', labelPtBr: 'Folga da bronzina principal (turbo)' },
  rodBearingClearanceNaMm: { safeMin: 0.035, safeMax: 0.060, hardMin: 0.015, hardMax: 0.100, unit: 'mm', labelPtBr: 'Folga da bronzina de biela (NA)' },
  rodBearingClearanceTurboMm: { safeMin: 0.040, safeMax: 0.070, hardMin: 0.018, hardMax: 0.105, unit: 'mm', labelPtBr: 'Folga da bronzina de biela (turbo)' },
  pistonToBoreNaMm: { safeMin: 0.060, safeMax: 0.110, hardMin: 0.025, hardMax: 0.180, unit: 'mm', labelPtBr: 'Folga pistão–cilindro (NA)' },
  pistonToBoreTurboMm: { safeMin: 0.080, safeMax: 0.130, hardMin: 0.035, hardMax: 0.200, unit: 'mm', labelPtBr: 'Folga pistão–cilindro (turbo)' },
  topRingEndGapPerBoreMm: { safeMin: 0.0035, safeMax: 0.0060, hardMin: 0.0015, hardMax: 0.0100, unit: 'mm/mm de bore', labelPtBr: 'Abertura do anel de topo por mm de bore' },
  crankEndPlayMm: { safeMin: 0.050, safeMax: 0.150, hardMin: 0.020, hardMax: 0.300, unit: 'mm', labelPtBr: 'Folga axial do virabrequim' },
  rodSideClearanceMm: { safeMin: 0.150, safeMax: 0.300, hardMin: 0.050, hardMax: 0.450, unit: 'mm', labelPtBr: 'Folga lateral da biela' },
  // --- Compressão / junta ---
  headGasketThicknessMm: { safeMin: 0.8, safeMax: 1.6, hardMin: 0.5, hardMax: 2.2, unit: 'mm', labelPtBr: 'Espessura da junta do cabeçote' },
  // --- Comando / válvulas (todos os ângulos em GRAUS DE VIRABREQUIM, ver spec §2) ---
  intakeLiftMm: { safeMin: 9.0, safeMax: 13.0, hardMin: 6.0, hardMax: 16.0, unit: 'mm', labelPtBr: 'Lift de admissão' },
  exhaustLiftMm: { safeMin: 10.0, safeMax: 15.0, hardMin: 6.0, hardMax: 17.0, unit: 'mm', labelPtBr: 'Lift de escape' },
  intakeDurationDegCrankAt1Mm: { safeMin: 240, safeMax: 300, hardMin: 180, hardMax: 340, unit: '° virab.', labelPtBr: 'Duração de admissão a 1 mm' },
  exhaustDurationDegCrankAt1Mm: { safeMin: 250, safeMax: 310, hardMin: 190, hardMax: 350, unit: '° virab.', labelPtBr: 'Duração de escape a 1 mm' },
  intakeCenterlineDegCrank: { safeMin: 102, safeMax: 114, hardMin: 85, hardMax: 130, unit: '° virab. após PMS', labelPtBr: 'LCA de admissão' },
  exhaustCenterlineDegCrank: { safeMin: 105, safeMax: 118, hardMin: 88, hardMax: 132, unit: '° virab. após PMS', labelPtBr: 'LCA de escape' },
  camAdvanceDegCrank: { safeMin: -6, safeMax: 6, hardMin: -12, hardMax: 12, unit: '° virab.', labelPtBr: 'Avanço/atraso do comando' },
  intakeLashColdMm: { safeMin: 0.12, safeMax: 0.20, hardMin: 0.02, hardMax: 0.40, unit: 'mm', labelPtBr: 'Lash de admissão (a frio)' },
  exhaustLashColdMm: { safeMin: 0.18, safeMax: 0.30, hardMin: 0.04, hardMax: 0.50, unit: 'mm', labelPtBr: 'Lash de escape (a frio)' },
  springSeatPressureN: { safeMin: 320, safeMax: 560, hardMin: 180, hardMax: 720, unit: 'N', labelPtBr: 'Pressão de assentamento da mola' },
  // --- Ignição / combustível ---
  advanceAt3000RpmNaDegBtdc: { safeMin: 12, safeMax: 24, hardMin: 4, hardMax: 36, unit: '° APMS', labelPtBr: 'Avanço aos 3000 rpm (NA)' },
  advanceAt3000RpmTurboDegBtdc: { safeMin: 8, safeMax: 18, hardMin: 2, hardMax: 30, unit: '° APMS', labelPtBr: 'Avanço aos 3000 rpm (turbo)' },
  maxAdvanceNaDegBtdc: { safeMin: 28, safeMax: 38, hardMin: 20, hardMax: 44, unit: '° APMS', labelPtBr: 'Avanço máximo (NA)' },
  maxAdvanceTurboDegBtdc: { safeMin: 22, safeMax: 30, hardMin: 16, hardMax: 36, unit: '° APMS', labelPtBr: 'Avanço máximo (turbo)' },
  advanceSlopeDegPer1000Rpm: { safeMin: 0, safeMax: 3, hardMin: -2, hardMax: 5, unit: '°/1000 rpm', labelPtBr: 'Inclinação do avanço' },
  retardPerBarBoostDeg: { safeMin: 2, safeMax: 6, hardMin: 0, hardMax: 10, unit: '°/bar', labelPtBr: 'Atraso por bar de boost' },
  peakPowerAfrNa: { safeMin: 12.2, safeMax: 13.2, hardMin: 10.5, hardMax: 15.0, unit: 'AFR', labelPtBr: 'AFR de pico de potência (NA)' },
  peakPowerAfrTurbo: { safeMin: 11.0, safeMax: 12.5, hardMin: 9.8, hardMax: 13.8, unit: 'AFR', labelPtBr: 'AFR de pico de potência (turbo)' },
  fuelPressureBar: { safeMin: 3.5, safeMax: 5.5, hardMin: 2.0, hardMax: 7.0, unit: 'bar', labelPtBr: 'Pressão de combustível' },
  // --- Turbo (somente layout turbo; valores null no NA) ---
  boostTargetBarAbs: { safeMin: 1.8, safeMax: 3.8, hardMin: 1.2, hardMax: 5.2, unit: 'bar abs', labelPtBr: 'Boost alvo (corrida, MVP)' },
  wastegateCrackingBarGauge: { safeMin: 1.0, safeMax: 2.8, hardMin: 0.4, hardMax: 3.6, unit: 'bar man.', labelPtBr: 'Pressão de abertura da wastegate' },
  maxBoostProtectionBarAbs: { safeMin: 2.0, safeMax: 4.5, hardMin: 1.5, hardMax: 5.5, unit: 'bar abs', labelPtBr: 'Limite de proteção de boost' },
  // --- Óleo / arrefecimento / limite de rotação ---
  oilPressureTargetAt8000RpmNaBar: { safeMin: 4.5, safeMax: 6.5, hardMin: 3.0, hardMax: 8.0, unit: 'bar', labelPtBr: 'Pressão de óleo alvo a 8000 rpm (NA)' },
  oilPressureTargetAt8000RpmTurboBar: { safeMin: 5.0, safeMax: 7.0, hardMin: 3.5, hardMax: 8.5, unit: 'bar', labelPtBr: 'Pressão de óleo alvo a 8000 rpm (turbo)' },
  thermostatOpeningC: { safeMin: 70, safeMax: 85, hardMin: 55, hardMax: 95, unit: '°C', labelPtBr: 'Abertura do termostato' },
  rpmLimitNa: { safeMin: 9500, safeMax: 11800, hardMin: 8000, hardMax: 12500, unit: 'rpm', labelPtBr: 'Limitador de rotação (NA)' },
  rpmLimitTurbo: { safeMin: 10000, safeMax: 12200, hardMin: 8500, hardMax: 12800, unit: 'rpm', labelPtBr: 'Limitador de rotação (turbo)' },
} as const satisfies Record<string, AdjustmentRange>;

/** Mínimos unilaterais (spec §6): abaixo = risco/erro conforme a regra associada. */
export const MINIMUM_LIMITS = {
  minPistonValveClearanceIntakeMm: 2.5, // TODO_BALANCEAMENTO: contato determinístico abaixo de ~1,0 mm
  minPistonValveClearanceExhaustMm: 3.0, // TODO_BALANCEAMENTO
  pistonValveContactMm: 1.0, // TODO_BALANCEAMENTO: < isto = erro bloqueante no MVP
  minSpringCoilBindMarginMm: 0.8, // TODO_BALANCEAMENTO: curso livre até o bind
  meanPistonSpeedWarningMPerS: 25.0, // TODO_BALANCEAMENTO a 8500+ rpm com curso longo
  meanPistonSpeedHardMPerS: 28.0, // TODO_BALANCEAMENTO
} as const;

/** Óleos de corrida admissíveis no MVP (viscosidade é atributo de catálogo/ajuste, sem marcas). */
export type OilGrade = 'race-10w-40' | 'race-15w-50' | 'race-20w-50';

/** Formato de coroa do pistão escolhido (altera o volume da câmara — ver spec §7). */
export type PistonCrown = 'flat' | 'domed' | 'dished';

/**
 * Conjunto completo de ajustes do jogador (inputs de época 1985).
 * Campos `... | null` de turbo: `null` obrigatório no NA; número obrigatório no turbo.
 * Todos os ângulos de comando em graus de VIRABREQUIM (não de comando) — ver spec §2.
 */
export interface AdjustmentSettings {
  fasteners: {
    headBoltsNm: number;
    mainCapsNm: number;
    rodCapsNm: number;
    camCapsNm: number;
    crankPulleyNm: number;
    sparkPlugsNm: number;
    threadCondition: ThreadCondition;
  };
  clearances: {
    mainBearingMm: number;
    rodBearingMm: number;
    pistonToBoreMm: number;
    topRingEndGapMm: number;
    crankEndPlayMm: number;
    rodSideClearanceMm: number;
  };
  compression: {
    targetCompressionRatio: number;
    headGasketThicknessMm: number;
    pistonCrown: PistonCrown;
  };
  camAndValvetrain: {
    liftIntakeMm: number;
    liftExhaustMm: number;
    durationIntakeDegCrankAt1Mm: number;
    durationExhaustDegCrankAt1Mm: number;
    intakeCenterlineDegCrank: number; // LCA de admissão, ° virab. após PMS de admissão
    exhaustCenterlineDegCrank: number; // LCA de escape, ° virab. após PMS de escape
    camAdvanceDegCrank: number; // + = comando adiantado (centralines diminuem); − = atrasado
    lashIntakeColdMm: number; // medido a 20 °C (ASSEMBLY_REFERENCE_TEMPERATURE_C)
    lashExhaustColdMm: number;
    springSeatPressureN: number;
  };
  ignitionAndFuel: {
    advanceDegBtdcAt3000Rpm: number; // referência fixa de 3000 rpm para o mapa base MVP
    advanceSlopeDegPer1000Rpm: number;
    maxAdvanceDegBtdc: number; // teto do avanço total (centrífugo/vacuum de época, sem ECU moderna)
    retardPerBarAboveReferenceBoost: number; // turbo; ignorado (0) no NA
    peakPowerAfrTarget: number; // AFR (lambda = AFR/14.7 para gasolina — ver spec §2)
    fuelPressureBar: number;
  };
  turbo: {
    boostTargetBarAbs: number | null;
    wastegateCrackingPressureBarGauge: number | null;
    maxBoostProtectionBarAbs: number | null;
  };
  lubricationAndCooling: {
    oilGrade: OilGrade;
    oilPressureTargetAt8000RpmBar: number;
    thermostatOpeningC: number;
  };
  rpmLimitRpm: number;
}

/**
 * Defaults SEGUROS sugeridos (dentro das faixas safe acima) para rf-ui pré-preencher
 * os sliders. São dados, não lógica. TODO_BALANCEAMENTO: refinar com o dyno (F2).
 */
export const SAFE_DEFAULT_ADJUSTMENTS_NA: AdjustmentSettings = {
  fasteners: { headBoltsNm: 105, mainCapsNm: 95, rodCapsNm: 52, camCapsNm: 23, crankPulleyNm: 190, sparkPlugsNm: 28, threadCondition: 'oiled' },
  clearances: { mainBearingMm: 0.050, rodBearingMm: 0.048, pistonToBoreMm: 0.085, topRingEndGapMm: 0.35, crankEndPlayMm: 0.10, rodSideClearanceMm: 0.22 },
  compression: { targetCompressionRatio: 11.3, headGasketThicknessMm: 1.2, pistonCrown: 'flat' },
  camAndValvetrain: { liftIntakeMm: 11.0, liftExhaustMm: 12.0, durationIntakeDegCrankAt1Mm: 268, durationExhaustDegCrankAt1Mm: 278, intakeCenterlineDegCrank: 108, exhaustCenterlineDegCrank: 112, camAdvanceDegCrank: 0, lashIntakeColdMm: 0.16, lashExhaustColdMm: 0.24, springSeatPressureN: 440 },
  ignitionAndFuel: { advanceDegBtdcAt3000Rpm: 18, advanceSlopeDegPer1000Rpm: 1.5, maxAdvanceDegBtdc: 33, retardPerBarAboveReferenceBoost: 0, peakPowerAfrTarget: 12.7, fuelPressureBar: 4.5 },
  turbo: { boostTargetBarAbs: null, wastegateCrackingPressureBarGauge: null, maxBoostProtectionBarAbs: null },
  lubricationAndCooling: { oilGrade: 'race-15w-50', oilPressureTargetAt8000RpmBar: 5.5, thermostatOpeningC: 78 },
  rpmLimitRpm: 10800,
} as const;

export const SAFE_DEFAULT_ADJUSTMENTS_TURBO: AdjustmentSettings = {
  fasteners: { headBoltsNm: 122, mainCapsNm: 112, rodCapsNm: 63, camCapsNm: 23, crankPulleyNm: 200, sparkPlugsNm: 28, threadCondition: 'oiled' },
  clearances: { mainBearingMm: 0.060, rodBearingMm: 0.055, pistonToBoreMm: 0.105, topRingEndGapMm: 0.45, crankEndPlayMm: 0.10, rodSideClearanceMm: 0.24 },
  compression: { targetCompressionRatio: 7.3, headGasketThicknessMm: 1.4, pistonCrown: 'dished' },
  camAndValvetrain: { liftIntakeMm: 11.5, liftExhaustMm: 12.5, durationIntakeDegCrankAt1Mm: 278, durationExhaustDegCrankAt1Mm: 288, intakeCenterlineDegCrank: 114, exhaustCenterlineDegCrank: 116, camAdvanceDegCrank: 0, lashIntakeColdMm: 0.16, lashExhaustColdMm: 0.26, springSeatPressureN: 480 },
  ignitionAndFuel: { advanceDegBtdcAt3000Rpm: 13, advanceSlopeDegPer1000Rpm: 0.8, maxAdvanceDegBtdc: 26, retardPerBarAboveReferenceBoost: 4, peakPowerAfrTarget: 11.8, fuelPressureBar: 4.5 },
  turbo: { boostTargetBarAbs: 3.2, wastegateCrackingPressureBarGauge: 2.2, maxBoostProtectionBarAbs: 4.0 },
  lubricationAndCooling: { oilGrade: 'race-15w-50', oilPressureTargetAt8000RpmBar: 6.0, thermostatOpeningC: 78 },
  rpmLimitRpm: 11500,
} as const;

// ---------------------------------------------------------------------------
// 5) Spec do motor (intenção do jogador) + estado de montagem
// ---------------------------------------------------------------------------

/**
 * Especificação completa do motor desejado pelo jogador (F1).
 * `layout`/`cylinders`/`boreMm`/`strokeMm` são idênticos a `EngineConfig` em
 * `src/core/state.ts` — rf-sim deve reutilizar/migrar sem renomear.
 */
export interface EngineSpec {
  schemaVersion: 1;
  id: string; // determinístico (fornecido pelo core/save) — nunca gerado por RNG/relógio
  layout: EngineLayout;
  configuration: CylinderConfiguration;
  cylinders: number;
  boreMm: number;
  strokeMm: number;
  fuelType: FuelType;
  /** Definição de catálogo escolhida por slot (uniforme por conjunto: ver spec §4.3). */
  selectedPartDefinitionIds: Partial<Record<PartSlotId, string>>;
  adjustments: AdjustmentSettings;
}

/** Registro imutável de um torque aplicado em uma etapa (snapshot p/ rastreabilidade). */
export interface AppliedTorqueRecord {
  jointKey: string; // ex.: 'headBoltsNm' (chave de AdjustmentSettings.fasteners / ADJUSTMENT_RANGES)
  targetNm: number;
  threadCondition: ThreadCondition;
  stepId: AssemblyStepId;
  tick: number; // tick fixo em que foi aplicado (não é relógio de parede)
}

/** Estado global derivado (leituras de época) — preenchido por F2/F4; null na Oficina. */
export interface EngineRuntimeState {
  status: 'incomplete' | 'assembled' | 'running' | 'failed' | 'retired';
  rpm: number | null;
  oilPressureBar: number | null;
  oilTemperatureC: number | null;
  coolantTemperatureC: number | null;
  boostBarAbs: number | null;
  vibrationMmS: number | null;
  knockIndicator01: number | null; // 0..1+ indicador determinístico de detonação (F2)
  /** Segundos acumulados com cada condição de falha ativa (reseta só conforme a regra — spec §9). */
  conditionTimersSec: Partial<Record<FailureRuleId, number>>;
}

/**
 * Estado de montagem persistível (Oficina F1). É a única fonte de verdade do motor
 * montado; `EngineSpec` é a intenção e este estado é o que foi efetivamente montado.
 */
export interface EngineAssemblyState {
  specId: string;
  engine: EngineSpec;
  tick: number; // contador de ticks fixos já executados (de src/core/tick.ts)
  completedSteps: AssemblyStepId[]; // em ordem de ASSEMBLY_STEPS, sem repetir
  parts: PartInstance[]; // ordenado deterministicamente por rf-sim (slot, bank, cylinder, id)
  appliedTorques: AppliedTorqueRecord[];
  /** Etapas que precisam ser refeitas se um ajuste mudou após a montagem (spec §5.2). */
  reworkRequiredSteps: AssemblyStepId[];
  runtimeByPartId: Record<string, PartRuntimeState>;
  engineRuntime: EngineRuntimeState;
  failureEvents: FailureEvent[]; // ordem cronológica por tick (logs já emitidos)
  lastValidation: ValidationResult | null;
}

// ---------------------------------------------------------------------------
// 6) Validação / derivados / riscos (saída da Oficina para a UI)
// ---------------------------------------------------------------------------

export type ValidationSeverity = 'error' | 'warning' | 'info';
export type RiskLevel = 'ok' | 'attention' | 'risk' | 'critical';

/** Códigos estáveis de issue (rf-copy traduz; rf-tests asserta por código, não por texto). */
export type ValidationIssueCode =
  | 'DISPLACEMENT_OVER_REGULATION'
  | 'DISPLACEMENT_UNDER_COMPETITIVE'
  | 'CYLINDER_COUNT_NOT_ALLOWED'
  | 'CONFIGURATION_NOT_ALLOWED'
  | 'BORE_OUT_OF_RANGE'
  | 'STROKE_OUT_OF_RANGE'
  | 'MISSING_PART_SLOT'
  | 'FORBIDDEN_PART_SLOT_FOR_LAYOUT'
  | 'PART_INCOMPATIBLE_CYLINDERS'
  | 'PART_INCOMPATIBLE_CONFIGURATION'
  | 'PART_INCOMPATIBLE_LAYOUT'
  | 'ADJUSTMENT_OUT_OF_HARD_RANGE'
  | 'ADJUSTMENT_OUT_OF_SAFE_RANGE'
  | 'PART_LIMIT_EXCEEDED_BY_ADJUSTMENT'
  | 'COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS'
  | 'PISTON_VALVE_CLEARANCE_RISK'
  | 'VALVE_SPRING_COIL_BIND_RISK'
  | 'RING_GAP_TOO_SMALL_FOR_BORE'
  | 'TURBO_FIELDS_MISSING_FOR_TURBO_LAYOUT'
  | 'TURBO_FIELDS_FORBIDDEN_FOR_NA_LAYOUT'
  | 'WASTEGATE_BOOST_MISMATCH'
  | 'ASSEMBLY_STEP_OUT_OF_ORDER'
  | 'REWORK_REQUIRED_AFTER_ADJUSTMENT_CHANGE'
  | 'PART_ATTRIBUTE_MISSING'
  | 'MEAN_PISTON_SPEED_HIGH';

export interface ValidationIssue {
  code: ValidationIssueCode;
  severity: ValidationSeverity;
  system: string; // grupo p/ agrupar na UI: 'motor'|'torque'|'folgas'|'comando'|'ignicao'|'turbo'|'oleo'|'montagem'
  slot: PartSlotId | null;
  adjustmentPath: string | null; // caminho pontuado, ex.: 'camAndValvetrain.springSeatPressureN'
  value: number | string | null; // leitura que causou o issue (sem unidade embutida)
  unit: string | null;
  safeRange: string | null; // ex.: '320–560 N' (texto montado por rf-sim a partir das constantes)
  /** Parâmetros p/ rf-copy montar o texto PT-BR (a sim NÃO fixa o microtexto final). */
  messageParams: Record<string, number | string>;
}

export interface EngineDerivedMetrics {
  cylinders: number;
  displacementPerCylinderCc: number; // pi/4 * bore² * stroke (spec §7)
  displacementCc: number; // perCylinder * cylinders
  boreStrokeRatio: number; // bore / stroke (adimensional)
  meanPistonSpeedAtRpmLimitMPerS: number | null; // 2 * stroke(m) * rpmLimit / 60
  compressionRatioEstimated: number | null; // null se faltar volume de câmara/junta/pistão
  totalEngineMassKg: number | null; // soma das massas instaladas (ordem fixa — spec §7)
  banks: number; // 1 = inline; 2 = V
  headsPerBank: 1; // MVP F1
  camOverlapDegCrank: number | null; // TODO_BALANCEAMENTO F2 (null no MVP — ver spec §7)
}

export interface RiskSummary {
  overall: RiskLevel;
  bySystem: Record<string, RiskLevel>; // mesmas chaves de sistema de ValidationIssue.system
}

export interface ValidationResult {
  valid: boolean; // true somente se ZERO issues 'error'
  canStartDyno: boolean; // F1: valid && todas as etapas concluídas && sem rework pendente (F2 consome)
  specId: string;
  validatedAtTick: number; // tick fixo da validação (não é relógio de parede)
  derived: EngineDerivedMetrics;
  missingSlots: PartSlotId[]; // obrigatórios ausentes para o layout
  incompatibleSlots: PartSlotId[]; // presentes mas incompatíveis (layout/cilindros/configuração)
  risk: RiskSummary;
  /** Ordenação obrigatória: severity (error>warning>info), depois code, depois adjustmentPath. */
  issues: ValidationIssue[];
}

// ---------------------------------------------------------------------------
// 7) Falha determinística / log de causa (contrato reutilizado em F2/F4)
// ---------------------------------------------------------------------------

export type FailureRuleId =
  | 'ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE'
  | 'OIL_PRESSURE_LOW_BEARING_STARVATION'
  | 'OVERSPEED_VALVE_AND_ROD_DAMAGE'
  | 'VALVE_FLOAT_SPRING_INSUFFICIENT'
  | 'DETONATION_PISTON_RING_DAMAGE'
  | 'OVERHEAT_HEAD_GASKET_FAILURE'
  | 'RING_BUTT_SEIZURE'
  | 'PISTON_BORE_SCORING'
  | 'TURBO_OVERBOOST_OR_OVERSPEED'
  | 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP'
  | 'PISTON_VALVE_CONTACT'
  | 'ASSEMBLY_TORQUE_EXTREME' // dano imediato no ato da montagem (Oficina F1)
  // --- F2 Dyno (extensão retrocompatível, spec F2 §8) ---
  | 'EXHAUST_OVERTEMPERATURE_DAMAGE'
  | 'VIBRATION_EXCESS_DAMAGE'
  | 'FATIGUE_HEALTH_EXHAUSTED';

/** Efeitos observáveis de uma falha (sem probabilidade; lista fechada no MVP). */
export type FailureEffectCode =
  | 'power-loss'
  | 'vibration-increase'
  | 'overheating'
  | 'oil-pressure-loss'
  | 'oil-leak'
  | 'coolant-leak'
  | 'engine-seizure'
  | 'valve-damage'
  | 'piston-damage'
  | 'bearing-damage'
  | 'head-gasket-blowout'
  | 'turbo-damage'
  | 'engine-stopped';

export type SimContextId = 'oficina' | 'dyno' | 'corrida';

/** Leitura que cruzou o limiar (obrigatória — sem ela o evento é inválido). */
export interface CausingReading {
  metric: string; // ex.: 'oilPressureBar', 'rodCapsNm', 'coolantTemperatureC'
  value: number;
  unit: string;
  threshold: number;
  comparator: '>' | '>=' | '<' | '<=' | '==' | 'range-exit';
}

/**
 * Log de causa obrigatório (plano §2): "o que quebrou / por quê / leitura que causou",
 * acrescido de tick/etapa para rastreabilidade. rf-copy monta a frase PT-BR a partir
 * destes campos; a sim nunca emite evento sem `causingReading` e `tick`.
 */
export interface FailureEvent {
  id: string; // determinístico: sequencial por tick/regra dentro do save (sem RNG/relógio)
  ruleId: FailureRuleId;
  context: SimContextId;
  stepId: AssemblyStepId | null; // etapa da Oficina (null em dyno/corrida)
  tick: number; // tick fixo do evento
  partId: string | null;
  slot: PartSlotId | null;
  whatBroke: string; // código/rótulo curto do componente que quebrou (ex.: 'bronzina-de-biela-cil-3')
  why: FailureRuleId; // regra/limiar que explica a causa (texto final é de rf-copy)
  causingReading: CausingReading;
  secondaryReadings: CausingReading[]; // contexto adicional (pode ser vazio)
  conditionDurationSec: number; // tempo contínuo acima do limiar até o evento (0 = imediato)
  effects: FailureEffectCode[];
  healthAfterPercent: number | null; // saúde da peça após o evento (null se não aplicável)
}

/** Alias: todo FailureEvent é uma entrada do log de causa visível ao jogador. */
export type CauseLogEntry = FailureEvent;

// ---------------------------------------------------------------------------
// 8) Limiares de condição de falha referenciados pela spec §9 (TODO_BALANCEAMENTO)
// ---------------------------------------------------------------------------

/**
 * Limiares de ATIVAÇÃO das regras de falha por condição contínua (dinâmica F2/F4).
 * Na Oficina F1 apenas `ASSEMBLY_TORQUE_EXTREME` e os ris `risk` da validação são
 * exercidos; os demais são contrato para dyno/corrida não reinventarem valores.
 */
export const FAILURE_CONDITION_THRESHOLDS = {
  oilPressureMinBarAtIdleReference: 1.0, // TODO_BALANCEAMENTO F2 (função de rpm real em F2)
  overheatCoolantWarningC: 115, // TODO_BALANCEAMENTO
  overheatCoolantCriticalC: 130, // TODO_BALANCEAMENTO
  oilTemperatureCriticalC: 145, // TODO_BALANCEAMENTO
  knockIndicatorFailure01: 1.0, // TODO_BALANCEAMENTO: indicador acumulado F2
  conditionComparisonEpsilonSec: 0, // comparação exata de duração (sem tolerância aleatória)
} as const;

/** Durações mínimas contínuas para a condição virar falha (segundos de simulação). */
export const FAILURE_CONDITION_DURATIONS_SEC: Readonly<Record<FailureRuleId, number>> = {
  // TODO_BALANCEAMENTO: 0 = dano imediato ao cruzar (ex.: torque extremo, contato válvula).
  ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE: 0,
  OIL_PRESSURE_LOW_BEARING_STARVATION: 2.0,
  OVERSPEED_VALVE_AND_ROD_DAMAGE: 0.5,
  VALVE_FLOAT_SPRING_INSUFFICIENT: 1.0,
  DETONATION_PISTON_RING_DAMAGE: 1.0,
  OVERHEAT_HEAD_GASKET_FAILURE: 10.0,
  RING_BUTT_SEIZURE: 3.0,
  PISTON_BORE_SCORING: 5.0,
  TURBO_OVERBOOST_OR_OVERSPEED: 1.0,
  HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP: 0,
  PISTON_VALVE_CONTACT: 0,
  ASSEMBLY_TORQUE_EXTREME: 0,
  // F2 (spec §8): EGT sustentado 5,0 s; vibração excessiva 3,0 s; fadiga imediata ao cruzar health ≤ 0.
  EXHAUST_OVERTEMPERATURE_DAMAGE: 5.0, // TODO_BALANCEAMENTO F2
  VIBRATION_EXCESS_DAMAGE: 3.0, // TODO_BALANCEAMENTO F2
  FATIGUE_HEALTH_EXHAUSTED: 0,
} as const;
