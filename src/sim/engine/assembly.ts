/**
 * Racing Forge — F1 Oficina/Motor: montagem por etapas determinística (spec §5).
 *
 * Ordem fixa de ASSEMBLY_STEPS; avaliação de limites é pura (`evaluateAssemblyLimits`
 * + faixas do contrato); dano de montagem (§5.1) é aplicado UMA vez por instalação
 * quando torque/folga está fora da faixa hard, subtraindo de healthPercent (nunca
 * abaixo de 0) e emitindo FailureEvent com leitura causadora. Sem RNG, sem relógio.
 */
import {
  ADJUSTMENT_RANGES,
  ASSEMBLY_STEPS,
  SAFE_DEFAULT_ADJUSTMENTS_NA,
  SAFE_DEFAULT_ADJUSTMENTS_TURBO,
  TURBO_ONLY_SLOTS,
  type AdjustmentSettings,
  type AppliedTorqueRecord,
  type AssemblyStepId,
  type EngineAssemblyState,
  type EngineLayout,
  type EngineRuntimeState,
  type EngineSpec,
  type FailureEvent,
  type PartDefinition,
  type PartInstance,
  type PartRuntimeState,
  type PartSlotId,
} from './contracts';
import { buildCatalogueById, ENGINE_PART_CATALOGUE } from './catalogue';
import {
  PER_BANK_SLOTS,
  PER_CYLINDER_SLOTS,
  comparePartInstances,
} from './derived';
import {
  assemblyDamagePercentForReading,
  createFailureEvent,
  evaluateAssemblyLimits,
  fastenerRangeForLayout,
  type FastenerJointKey,
} from './failures';
import { validateEngineSpec } from './validation';

// ---------------------------------------------------------------------------
// Defaults seguros (NA e turbo) — valores das constantes do contrato (spec §13)
// ---------------------------------------------------------------------------

function cloneAdjustments(a: AdjustmentSettings): AdjustmentSettings {
  return JSON.parse(JSON.stringify(a)) as AdjustmentSettings;
}

const DEFAULT_SELECTED_NA: Partial<Record<PartSlotId, string>> = {
  block: 'block-na-92',
  crankshaft: 'crankshaft-na-69',
  'main-bearings': 'main-bearings-race',
  'rod-bearings': 'rod-bearings-race',
  'connecting-rods': 'connecting-rods-race',
  pistons: 'pistons-na-92',
  'piston-rings': 'piston-rings-race',
  'wrist-pins': 'wrist-pins-race',
  'cylinder-head': 'cylinder-head-na',
  'head-gasket': 'head-gasket-na',
  'intake-valves': 'intake-valves-race',
  'exhaust-valves': 'exhaust-valves-race',
  'valve-springs': 'valve-springs-race',
  'valve-retainers-seals': 'valve-retainers-seals-race',
  camshaft: 'camshaft-na',
  'cam-drive': 'cam-drive-race',
  'intake-system': 'intake-system-race',
  'fuel-system': 'fuel-system-race',
  'exhaust-system': 'exhaust-system-na',
  'oil-pump': 'oil-pump-race',
  'oil-pan': 'oil-pan-race',
  'oil-cooler': 'oil-cooler-race',
  'cooling-system': 'cooling-system-race',
  'ignition-system': 'ignition-system-race',
  sensors: 'sensors-race',
};

const DEFAULT_SELECTED_TURBO: Partial<Record<PartSlotId, string>> = {
  ...DEFAULT_SELECTED_NA,
  block: 'block-turbo-90',
  crankshaft: 'crankshaft-turbo-58',
  pistons: 'pistons-turbo-90',
  'cylinder-head': 'cylinder-head-turbo',
  'head-gasket': 'head-gasket-turbo',
  camshaft: 'camshaft-turbo',
  'exhaust-system': 'exhaust-system-turbo',
  turbocharger: 'turbocharger-race',
  intercooler: 'intercooler-race',
  wastegate: 'wastegate-race',
};

/**
 * EngineSpec padrão SEGURO (dentro das faixas seguras do contrato) p/ o layout.
 * Geometria nominal do catálogo MVP: NA inline-6 92x69; turbo inline-4 90x58.
 * O `id` é fornecido pelo chamador (nunca gerado por RNG/relógio na sim).
 */
export function createDefaultEngineSpec(layout: EngineLayout, id = 'engine-1'): EngineSpec {
  if (layout === 'turbo-1.5') {
    return {
      schemaVersion: 1,
      id,
      layout,
      configuration: 'inline',
      cylinders: 4,
      boreMm: 90,
      strokeMm: 58,
      fuelType: 'race-gasoline-1985',
      selectedPartDefinitionIds: { ...DEFAULT_SELECTED_TURBO },
      adjustments: cloneAdjustments(SAFE_DEFAULT_ADJUSTMENTS_TURBO),
    };
  }
  return {
    schemaVersion: 1,
    id,
    layout,
    configuration: 'inline',
    cylinders: 6,
    // 92x69 = 2752cc (dentro do teto 3000cc e acima do mínimo competitivo 2700cc do MVP).
    boreMm: 92,
    strokeMm: 69,
    fuelType: 'race-gasoline-1985',
    selectedPartDefinitionIds: { ...DEFAULT_SELECTED_NA },
    adjustments: cloneAdjustments(SAFE_DEFAULT_ADJUSTMENTS_NA),
  };
}

// ---------------------------------------------------------------------------
// Instanciação de peças do catálogo (replicação spec §4.1/§4.3)
// ---------------------------------------------------------------------------

export interface BuildPartInstancesOptions {
  /** Catálogo (default: MVP de parts.json). */
  catalogue?: readonly PartDefinition[];
}

/**
 * Cria as PartInstances das definições SELECIONADAS na spec, replicadas por
 * cilindro/banco conforme §4.1, em ordem canônica (slot → banco → cilindro → id).
 * IDs determinísticos sequenciais: `${spec.id}:p0001...` na ordem de criação.
 * quantity da instância = quantityPerCylinderOrBank da definição;
 * massKg da instância = massa unitária * quantity (soma §7.4 usa esse valor).
 * Slots sem definição conhecida no catálogo são omitidos (a validação os sinaliza).
 */
export function buildPartInstances(
  spec: EngineSpec,
  options: BuildPartInstancesOptions = {},
): PartInstance[] {
  const catalogueById = options.catalogue ? buildCatalogueById(options.catalogue) : null;
  const lookup = (defId: string): PartDefinition | null => {
    if (catalogueById) return catalogueById.get(defId) ?? null;
    return ENGINE_PART_CATALOGUE.find((d) => d.id === defId) ?? null;
  };

  const banks = spec.configuration === 'v' ? 2 : 1;
  const parts: PartInstance[] = [];
  let counter = 0;
  const nextId = (): string => {
    counter += 1;
    return `${spec.id}:p${String(counter).padStart(4, '0')}`;
  };

  const makeInstance = (
    def: PartDefinition,
    cylinderIndex: number | null,
    bankIndex: number | null,
  ): PartInstance => ({
    id: nextId(),
    definitionId: def.id,
    slot: def.slot,
    labelPtBr: def.namePtBr,
    cylinderIndex,
    bankIndex,
    quantity: def.quantityPerCylinderOrBank,
    material: def.material,
    massKg: def.massKg * def.quantityPerCylinderOrBank,
    manufacturingToleranceGrade: def.manufacturingToleranceGrade,
    healthPercent: 100,
    assemblyDamagePercent: 0,
    operatingHours: 0,
    thermalCycles: 0,
    mechanicalCycles: 0,
    condition: 'new',
    installedAtStep: null,
    installedAtTick: null,
    attributes: { ...def.attributes },
    measuredClearancesMm: {},
  });

  // Ordem canônica explícita de slots (a mesma de PART_SLOT_ORDER, por construção via required+turbo
  // ordenados pelo índice canônico é evitada aqui: iteramos a lista declarada em contracts).
  const slotScanOrder: readonly PartSlotId[] = [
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
    'turbocharger',
    'intercooler',
    'wastegate',
    'oil-pump',
    'oil-pan',
    'oil-cooler',
    'cooling-system',
    'ignition-system',
    'sensors',
  ];

  for (const slot of slotScanOrder) {
    const defId = spec.selectedPartDefinitionIds[slot];
    if (defId === undefined) continue;
    const def = lookup(defId);
    if (!def || def.slot !== slot) continue;

    if (PER_CYLINDER_SLOTS.has(slot)) {
      for (let cyl = 0; cyl < spec.cylinders; cyl++) {
        const bankIndex =
          spec.configuration === 'v'
            ? Math.floor(cyl / Math.max(1, Math.floor(spec.cylinders / banks)))
            : null;
        parts.push(makeInstance(def, cyl, bankIndex));
      }
    } else if (PER_BANK_SLOTS.has(slot)) {
      for (let bank = 0; bank < banks; bank++) {
        parts.push(makeInstance(def, null, spec.configuration === 'v' ? bank : null));
      }
    } else {
      parts.push(makeInstance(def, null, null));
    }
  }

  parts.sort(comparePartInstances);
  // Reatribui ids sequenciais APÓS a ordenação canônica final (determinístico).
  return parts.map((p, i) => ({ ...p, id: `${spec.id}:p${String(i + 1).padStart(4, '0')}` }));
}

// ---------------------------------------------------------------------------
// Estado de montagem
// ---------------------------------------------------------------------------

export interface CreateAssemblyStateOptions {
  catalogue?: readonly PartDefinition[];
  tick?: number;
}

function cloneSpec(spec: EngineSpec): EngineSpec {
  return JSON.parse(JSON.stringify(spec)) as EngineSpec;
}

function emptyRuntimeByPartId(parts: readonly PartInstance[]): Record<string, PartRuntimeState> {
  const out: Record<string, PartRuntimeState> = {};
  for (const p of parts) {
    out[p.id] = {
      partId: p.id,
      temperatureC: null,
      pressureBarAbs: null,
      loadFactor01: null,
      vibrationMmS: null,
      wearPercentPerHourLastTick: null,
    };
  }
  return out;
}

function emptyEngineRuntime(): EngineRuntimeState {
  return {
    status: 'incomplete',
    rpm: null,
    oilPressureBar: null,
    oilTemperatureC: null,
    coolantTemperatureC: null,
    boostBarAbs: null,
    vibrationMmS: null,
    knockIndicator01: null,
    conditionTimersSec: {},
  };
}

/** Estado de montagem inicial: peças instanciadas (novas), nenhuma etapa concluída. */
export function createEngineAssemblyState(
  spec: EngineSpec,
  options: CreateAssemblyStateOptions = {},
): EngineAssemblyState {
  const cloned = cloneSpec(spec);
  const parts = buildPartInstances(cloned, { catalogue: options.catalogue });
  return {
    specId: cloned.id,
    engine: cloned,
    tick: options.tick ?? 0,
    completedSteps: [],
    parts,
    appliedTorques: [],
    reworkRequiredSteps: [],
    runtimeByPartId: emptyRuntimeByPartId(parts),
    engineRuntime: emptyEngineRuntime(),
    failureEvents: [],
    lastValidation: null,
  };
}

// ---------------------------------------------------------------------------
// Execução de etapas (pura) + dano de montagem
// ---------------------------------------------------------------------------

/** Juntas conferidas em cada etapa (ordem fixa dentro da etapa). */
const STEP_JOINTS: Readonly<Partial<Record<AssemblyStepId, readonly FastenerJointKey[]>>> = {
  '02-crankshaft-main-bearings': ['mainCapsNm'],
  '03-piston-rod-subassembly': ['rodCapsNm'],
  '06-cylinder-head-install': ['headBoltsNm'],
  '07-camshaft-timing': ['camCapsNm'],
  '11-ignition-fuel-sensors': ['crankPulleyNm', 'sparkPlugsNm'],
};

/** Slots exigidos por etapa: definição do contrato + slots turbo-only na etapa 08. */
export function requiredSlotsForStep(stepId: AssemblyStepId, layout: EngineLayout): PartSlotId[] {
  const def = ASSEMBLY_STEPS.find((s) => s.id === stepId);
  const base = def ? [...def.requiredSlots] : [];
  if (stepId === '08-induction-exhaust-turbo' && layout === 'turbo-1.5') {
    return [...base, ...TURBO_ONLY_SLOTS];
  }
  return base;
}

/** Dano do ato derivado de um evento de torque extremo (por leitura fora da hard). */
function damageForTorqueEvent(spec: EngineSpec, joint: FastenerJointKey): number {
  const range = fastenerRangeForLayout(joint, spec.layout);
  return assemblyDamagePercentForReading(spec.adjustments.fasteners[joint], range);
}

export interface CompleteStepOptions {
  tick: number;
  catalogue?: readonly PartDefinition[];
}

export interface CompleteStepResult {
  state: EngineAssemblyState;
  /** Eventos emitidos NESTA chamada (também acrescentados a state.failureEvents). */
  events: FailureEvent[];
  completed: boolean;
}

/**
 * Executa UMA etapa de montagem (ordem fixa): exige etapas anteriores concluídas
 * e slots da etapa instalados; aplica dano de montagem por torque/folga fora da
 * faixa hard (uma vez, nesta chamada) e NÃO conclui a etapa nesses casos.
 * Pura: não muta `state` nem seus arrays/objetos.
 */
export function completeAssemblyStep(
  state: EngineAssemblyState,
  stepId: AssemblyStepId,
  options: CompleteStepOptions,
): CompleteStepResult {
  const stepDef = ASSEMBLY_STEPS.find((s) => s.id === stepId);
  if (!stepDef) throw new Error(`Etapa de montagem desconhecida: ${stepId}`);
  const catalogueById = options.catalogue ? buildCatalogueById(options.catalogue) : undefined;
  const spec = state.engine;

  // Pré-requisitos: todas as etapas anteriores concluídas e sem rework.
  const priorIds = ASSEMBLY_STEPS.filter((s) => s.order < stepDef.order).map((s) => s.id);
  const priorsDone = priorIds.every((id) => state.completedSteps.includes(id));
  const alreadyDone = state.completedSteps.includes(stepId);
  const missingSlots = requiredSlotsForStep(stepId, spec.layout).filter(
    (slot) => !state.parts.some((p) => p.slot === slot),
  );

  const priorEventsCount = state.failureEvents.length;
  const newEvents = evaluateAssemblyLimits(spec, {
    tick: options.tick,
    stepId,
    context: 'oficina',
    parts: state.parts,
    catalogueById: catalogueById ?? null,
    sequenceBase: priorEventsCount,
  }).filter((e) => {
    // Eventos desta chamada só contam se a sua junta/regra pertence a esta etapa
    // (evaluateAssemblyLimits avalia a spec inteira; a etapa filtra o seu escopo).
    return eventBelongsToStep(e.ruleId, e.causingReading.metric, stepId);
  });
  // Reindexa sequencial local de forma contígua após o filtro (ids determinísticos).
  const reindexed = newEvents.map((e, i) =>
    createFailureEvent({
      ruleId: e.ruleId,
      context: e.context,
      stepId: e.stepId,
      tick: e.tick,
      sequence: priorEventsCount + i,
      partId: e.partId,
      slot: e.slot,
      whatBroke: e.whatBroke,
      causingReading: e.causingReading,
      secondaryReadings: e.secondaryReadings,
      conditionDurationSec: e.conditionDurationSec,
      effects: e.effects,
      healthAfterPercent: e.healthAfterPercent,
    }),
  );

  // Aplica dano às peças afetadas (cópias novas; health nunca sobe nem sai de [0,100]).
  let parts: PartInstance[] = state.parts.map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } }));
  for (const event of reindexed) {
    const affectedSlots = slotsAffectedByEvent(event);
    const damagePct = damagePercentForEvent(spec, event);
    if (damagePct <= 0 || affectedSlots.length === 0) continue;
    parts = parts.map((p) => {
      if (!affectedSlots.includes(p.slot)) return p;
      const nextDamage = Math.min(100, p.assemblyDamagePercent + damagePct);
      const nextHealth = Math.max(0, p.healthPercent - damagePct);
      return {
        ...p,
        assemblyDamagePercent: nextDamage,
        healthPercent: nextHealth,
        condition: nextHealth <= 0 ? 'failed' : 'damaged',
      };
    });
    // healthAfterPercent do evento reflete a 1ª peça afetada na ordem canônica (auditável).
    const firstAffected = [...parts].sort(comparePartInstances).find((p) => affectedSlots.includes(p.slot));
    event.healthAfterPercent = firstAffected ? firstAffected.healthPercent : null;
  }

  // Snapshot de torques da etapa (sempre registrado, concluindo ou não — D6).
  const appliedTorques: AppliedTorqueRecord[] = [...state.appliedTorques];
  for (const joint of STEP_JOINTS[stepId] ?? []) {
    appliedTorques.push({
      jointKey: joint,
      targetNm: spec.adjustments.fasteners[joint],
      threadCondition: spec.adjustments.fasteners.threadCondition,
      stepId,
      tick: options.tick,
    });
  }

  const completedNow = priorsDone && !alreadyDone && missingSlots.length === 0 && reindexed.length === 0;
  const completedSteps: AssemblyStepId[] = completedNow
    ? ASSEMBLY_STEPS.map((s) => s.id).filter((id) => state.completedSteps.includes(id) || id === stepId)
    : [...state.completedSteps];
  const reworkRequiredSteps: AssemblyStepId[] = state.reworkRequiredSteps.filter((id) => id !== stepId);

  if (completedNow) {
    const stepSlots = new Set(requiredSlotsForStep(stepId, spec.layout));
    parts = parts.map((p) =>
      stepSlots.has(p.slot) && p.condition !== 'failed' && p.condition !== 'damaged'
        ? { ...p, condition: 'installed' as const, installedAtStep: stepId, installedAtTick: options.tick }
        : p,
    );
  }

  const failureEvents = [...state.failureEvents, ...reindexed];
  const nextState: EngineAssemblyState = {
    ...state,
    tick: options.tick,
    completedSteps,
    parts,
    appliedTorques,
    reworkRequiredSteps,
    failureEvents,
    engine: cloneSpec(spec),
    engineRuntime: { ...state.engineRuntime, conditionTimersSec: { ...state.engineRuntime.conditionTimersSec } },
    runtimeByPartId: { ...state.runtimeByPartId },
    lastValidation: state.lastValidation,
  };
  return { state: nextState, events: reindexed, completed: completedNow };
}

function eventBelongsToStep(ruleId: string, metric: string, stepId: AssemblyStepId): boolean {
  switch (ruleId) {
    case 'ASSEMBLY_TORQUE_EXTREME':
    case 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP': {
      const joint = metric.replace('fasteners.', '') as FastenerJointKey;
      return (STEP_JOINTS[stepId] ?? []).includes(joint);
    }
    case 'RING_BUTT_SEIZURE':
      return stepId === '03-piston-rod-subassembly';
    case 'PISTON_VALVE_CONTACT':
      return stepId === '07-camshaft-timing';
    case 'VALVE_FLOAT_SPRING_INSUFFICIENT':
      return stepId === '05-valvetrain-bench';
    default:
      return false;
  }
}

function slotsAffectedByEvent(event: FailureEvent): PartSlotId[] {
  if (event.ruleId === 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP') return ['cylinder-head', 'head-gasket'];
  if (event.ruleId === 'RING_BUTT_SEIZURE') return ['piston-rings', 'pistons'];
  if (event.ruleId === 'PISTON_VALVE_CONTACT') return ['cylinder-head', 'intake-valves', 'exhaust-valves'];
  if (event.ruleId === 'VALVE_FLOAT_SPRING_INSUFFICIENT') return ['valve-springs'];
  const joint = event.causingReading.metric.replace('fasteners.', '') as FastenerJointKey;
  switch (joint) {
    case 'mainCapsNm':
      return ['main-bearings', 'crankshaft'];
    case 'rodCapsNm':
      return ['rod-bearings', 'connecting-rods'];
    case 'camCapsNm':
      return ['camshaft'];
    case 'crankPulleyNm':
      return ['crankshaft'];
    case 'sparkPlugsNm':
      return ['ignition-system'];
    case 'headBoltsNm':
      return ['cylinder-head', 'head-gasket'];
    default:
      return event.slot ? [event.slot] : [];
  }
}

function damagePercentForEvent(spec: EngineSpec, event: FailureEvent): number {
  if (event.ruleId === 'ASSEMBLY_TORQUE_EXTREME' || event.ruleId === 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP') {
    const joint = event.causingReading.metric.replace('fasteners.', '') as FastenerJointKey;
    return damageForTorqueEvent(spec, joint);
  }
  if (event.ruleId === 'RING_BUTT_SEIZURE') {
    const perBore = ADJUSTMENT_RANGES.topRingEndGapPerBoreMm;
    const minGapMm = perBore.hardMin * spec.boreMm;
    // Reusa a fórmula: leitura = abertura/mm de bore equivalente — usa faixa por bore em mm absolutos.
    const range = { hardMin: minGapMm, hardMax: perBore.hardMax * spec.boreMm };
    return assemblyDamagePercentForReading(spec.adjustments.clearances.topRingEndGapMm, range);
  }
  if (event.ruleId === 'PISTON_VALVE_CONTACT') return 40; // TODO_BALANCEAMENTO (contato determinístico)
  if (event.ruleId === 'VALVE_FLOAT_SPRING_INSUFFICIENT') return 0; // bind avaliado p/ conclusão da etapa; dano em F2
  return 0;
}

export interface BuildEngineAssemblyOptions {
  catalogue?: readonly PartDefinition[];
  /** Tick inicial (default: state.tick = 0). Cada etapa consome 1 tick a partir daí. */
  startTick?: number;
}

export interface BuildEngineAssemblyResult {
  state: EngineAssemblyState;
  events: FailureEvent[];
}

/**
 * Monta o motor executando as 12 etapas EM ORDEM a partir de uma spec.
 * Para na primeira etapa não concluída (slots faltantes ou hard-range violado),
 * preservando evento/dano registrados. Ao final, anexa `lastValidation`.
 */
export function buildEngineAssembly(
  spec: EngineSpec,
  options: BuildEngineAssemblyOptions = {},
): BuildEngineAssemblyResult {
  let state = createEngineAssemblyState(spec, { catalogue: options.catalogue, tick: options.startTick ?? 0 });
  const allEvents: FailureEvent[] = [];
  let tick = options.startTick ?? 0;
  for (const step of ASSEMBLY_STEPS) {
    const result = completeAssemblyStep(state, step.id, { tick, catalogue: options.catalogue });
    state = result.state;
    allEvents.push(...result.events);
    tick += 1;
    if (!result.completed) break;
  }
  state = {
    ...state,
    tick,
    lastValidation: validateEngineSpec(state.engine, {
      catalogue: options.catalogue,
      assemblyState: state,
      installedParts: state.parts,
      tick,
    }),
  };
  return { state, events: allEvents };
}

/** Executa as etapas restantes de um estado parcial (mesma semântica de buildEngineAssembly). */
export function continueAssembly(
  state: EngineAssemblyState,
  options: BuildEngineAssemblyOptions = {},
): BuildEngineAssemblyResult {
  let current = state;
  const allEvents: FailureEvent[] = [];
  let tick = options.startTick ?? state.tick;
  for (const step of ASSEMBLY_STEPS) {
    if (current.completedSteps.includes(step.id)) continue;
    const result = completeAssemblyStep(current, step.id, { tick, catalogue: options.catalogue });
    current = result.state;
    allEvents.push(...result.events);
    tick += 1;
    if (!result.completed) break;
  }
  current = {
    ...current,
    tick,
    lastValidation: validateEngineSpec(current.engine, {
      catalogue: options.catalogue,
      assemblyState: current,
      installedParts: current.parts,
      tick,
    }),
  };
  return { state: current, events: allEvents };
}

// ---------------------------------------------------------------------------
// Rework: ajuste alterado após a etapa concluída (spec §5.2)
// ---------------------------------------------------------------------------

/** Ajuste (caminho pontuado) → etapa que precisa ser refeita quando ele muda. */
const ADJUSTMENT_PATH_TO_STEP: ReadonlyArray<readonly [string, AssemblyStepId]> = [
  ['fasteners.mainCapsNm', '02-crankshaft-main-bearings'],
  ['clearances.mainBearingMm', '02-crankshaft-main-bearings'],
  ['clearances.crankEndPlayMm', '02-crankshaft-main-bearings'],
  ['fasteners.rodCapsNm', '03-piston-rod-subassembly'],
  ['clearances.rodBearingMm', '03-piston-rod-subassembly'],
  ['clearances.pistonToBoreMm', '03-piston-rod-subassembly'],
  ['clearances.topRingEndGapMm', '03-piston-rod-subassembly'],
  ['compression.pistonCrown', '03-piston-rod-subassembly'],
  ['clearances.rodSideClearanceMm', '04-install-pistons-rods'],
  ['camAndValvetrain.springSeatPressureN', '05-valvetrain-bench'],
  ['fasteners.headBoltsNm', '06-cylinder-head-install'],
  ['compression.headGasketThicknessMm', '06-cylinder-head-install'],
  ['compression.targetCompressionRatio', '06-cylinder-head-install'],
  ['fasteners.camCapsNm', '07-camshaft-timing'],
  ['camAndValvetrain.liftIntakeMm', '07-camshaft-timing'],
  ['camAndValvetrain.liftExhaustMm', '07-camshaft-timing'],
  ['camAndValvetrain.durationIntakeDegCrankAt1Mm', '07-camshaft-timing'],
  ['camAndValvetrain.durationExhaustDegCrankAt1Mm', '07-camshaft-timing'],
  ['camAndValvetrain.intakeCenterlineDegCrank', '07-camshaft-timing'],
  ['camAndValvetrain.exhaustCenterlineDegCrank', '07-camshaft-timing'],
  ['camAndValvetrain.camAdvanceDegCrank', '07-camshaft-timing'],
  ['camAndValvetrain.lashIntakeColdMm', '07-camshaft-timing'],
  ['camAndValvetrain.lashExhaustColdMm', '07-camshaft-timing'],
  ['turbo.boostTargetBarAbs', '08-induction-exhaust-turbo'],
  ['turbo.wastegateCrackingPressureBarGauge', '08-induction-exhaust-turbo'],
  ['turbo.maxBoostProtectionBarAbs', '08-induction-exhaust-turbo'],
  ['lubricationAndCooling.oilGrade', '09-lubrication'],
  ['lubricationAndCooling.oilPressureTargetAt8000RpmBar', '09-lubrication'],
  ['lubricationAndCooling.thermostatOpeningC', '10-cooling'],
  ['fasteners.crankPulleyNm', '11-ignition-fuel-sensors'],
  ['fasteners.sparkPlugsNm', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.advanceDegBtdcAt3000Rpm', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.advanceSlopeDegPer1000Rpm', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.maxAdvanceDegBtdc', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.retardPerBarAboveReferenceBoost', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.peakPowerAfrTarget', '11-ignition-fuel-sensors'],
  ['ignitionAndFuel.fuelPressureBar', '11-ignition-fuel-sensors'],
  ['rpmLimitRpm', '12-final-checks'],
];

function getPathValue(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * Etapas que viram rework quando `next` difere de `previous` em ajustes de uma
 * etapa já concluída (spec §5.2). Mudança de geometria/layout/seleção de peças
 * marca a etapa 01 (e a validação sinaliza o restante). Ordem de ASSEMBLY_STEPS.
 */
export function detectReworkRequiredSteps(
  previous: EngineSpec,
  next: EngineSpec,
  completedSteps: readonly AssemblyStepId[],
): AssemblyStepId[] {
  const required = new Set<AssemblyStepId>();
  const geometryChanged =
    previous.layout !== next.layout ||
    previous.configuration !== next.configuration ||
    previous.cylinders !== next.cylinders ||
    previous.boreMm !== next.boreMm ||
    previous.strokeMm !== next.strokeMm ||
    JSON.stringify(previous.selectedPartDefinitionIds) !== JSON.stringify(next.selectedPartDefinitionIds);
  if (geometryChanged && completedSteps.length > 0) required.add('01-inspection-prep');
  for (const [path, stepId] of ADJUSTMENT_PATH_TO_STEP) {
    if (!completedSteps.includes(stepId)) continue;
    if (getPathValue(previous.adjustments, path) !== getPathValue(next.adjustments, path)) {
      required.add(stepId);
    }
  }
  return ASSEMBLY_STEPS.map((s) => s.id).filter((id) => required.has(id));
}

/**
 * Aplica a nova spec ao estado: etapas afetadas saem de `completedSteps` e entram
 * em `reworkRequiredSteps`; dano/horas já aplicados são preservados (spec §5.2).
 * Pura (não muta o estado de entrada).
 */
export function applySpecChange(state: EngineAssemblyState, nextSpec: EngineSpec): EngineAssemblyState {
  const rework = detectReworkRequiredSteps(state.engine, nextSpec, state.completedSteps);
  const mergedRework = ASSEMBLY_STEPS.map((s) => s.id).filter(
    (id) => [...state.reworkRequiredSteps, ...rework].includes(id),
  );
  return {
    ...state,
    engine: cloneSpec(nextSpec),
    specId: nextSpec.id,
    completedSteps: state.completedSteps.filter((id) => !rework.includes(id)),
    reworkRequiredSteps: mergedRework,
    parts: state.parts.map((p) => ({ ...p, attributes: { ...p.attributes }, measuredClearancesMm: { ...p.measuredClearancesMm } })),
    appliedTorques: [...state.appliedTorques],
    failureEvents: [...state.failureEvents],
    runtimeByPartId: { ...state.runtimeByPartId },
    engineRuntime: { ...state.engineRuntime, conditionTimersSec: { ...state.engineRuntime.conditionTimersSec } },
    lastValidation: state.lastValidation,
  };
}

export { TURBO_ONLY_SLOTS };
