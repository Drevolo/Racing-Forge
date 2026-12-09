/**
 * Tela Oficina (F1) — montagem e ajuste do motor sobre o core determinístico.
 *
 * Consome SOMENTE a API pública `src/sim/engine` (F1: validação pura +
 * montagem por etapas + log de causa + métricas derivadas de geometria/massa).
 * Nenhuma fórmula, regra ou estado de simulação vive aqui; a UI apenas liga
 * eventos do usuário a `buildEngineAssembly` / `validateAssemblyState`.
 *
 * Regras desta tela:
 * - Layout `turbo-1.5` (1.5L turbo) ou `na-3.0` (3.0L aspirado); ao trocar,
 *   reaplica os ajustes/peças seguros (`createDefaultEngineSpec`).
 * - SEM HP/torque (F2), SEM economia/P&D (F3), SEM VTEC, SEM reabastecimento,
 *   SEM RNG e SEM tick automático: só remonta/revalida por clique do usuário.
 * - Nada promove "válido" só por etapa marcada: `valid`, `canStartDyno`,
 *   `issues`, `reworkRequiredSteps`, `missingSlots` e `incompatibleSlots`
 *   são exibidos em conjunto; `canStartDyno` + `issues` são a fonte de bloqueio.
 * - Textos em PT-BR. Códigos estáveis da sim são exibidos junto do texto.
 */
import {
  ADJUSTMENT_RANGES,
  ASSEMBLY_STEPS,
  DISPLACEMENT_LIMITS_CC,
  PART_SLOT_ORDER,
  buildEngineAssembly,
  createDefaultEngineSpec,
  totalMassKgOfParts,
  validateAssemblyState,
} from '../../sim/engine';
import { getGameState, updateGameState } from '../../core/state';
import { saveGame } from '../../core/save';
import type {
  AdjustmentRange,
  AssemblyStepId,
  CausingReading,
  EngineAssemblyState,
  EngineLayout,
  EngineSpec,
  FailureEffectCode,
  FailureEvent,
  FailureRuleId,
  PartCondition,
  PartInstance,
  PartMaterial,
  PartSlotId,
  RiskLevel,
  ValidationIssue,
  ValidationIssueCode,
  ValidationResult,
  ValidationSeverity,
} from '../../sim/engine';

// ---------------------------------------------------------------------------
// Constantes de apresentação (PT-BR; nunca alteram regras da sim)
// ---------------------------------------------------------------------------

const ENGINE_ID = 'oficina-motor'; // id determinístico (nunca RNG/relógio)
const TOTAL_STEPS = ASSEMBLY_STEPS.length;

const LAYOUT_LABELS_PTBR: Record<EngineLayout, string> = {
  'turbo-1.5': '1.5L turbo',
  'na-3.0': '3.0L aspirado',
};

const CONFIGURATION_LABELS_PTBR: Record<EngineSpec['configuration'], string> = {
  inline: 'Em linha',
  v: 'Em V',
};

const SEVERITY_LABELS_PTBR: Record<ValidationSeverity, string> = {
  error: 'Erro',
  warning: 'Aviso',
  info: 'Informação',
};

const RISK_LABELS_PTBR: Record<RiskLevel, string> = {
  ok: 'OK',
  attention: 'Atenção',
  risk: 'Risco',
  critical: 'Crítico',
};

const ISSUE_LABELS_PTBR: Record<ValidationIssueCode, string> = {
  DISPLACEMENT_OVER_REGULATION: 'Cilindrada acima do teto regulamentar',
  DISPLACEMENT_UNDER_COMPETITIVE: 'Cilindrada abaixo do piso competitivo',
  CYLINDER_COUNT_NOT_ALLOWED: 'Número de cilindros não permitido',
  CONFIGURATION_NOT_ALLOWED: 'Configuração não permitida',
  BORE_OUT_OF_RANGE: 'Diâmetro (bore) fora da faixa',
  STROKE_OUT_OF_RANGE: 'Curso (stroke) fora da faixa',
  MISSING_PART_SLOT: 'Slot de peça obrigatório faltante',
  FORBIDDEN_PART_SLOT_FOR_LAYOUT: 'Slot proibido para este layout',
  PART_INCOMPATIBLE_CYLINDERS: 'Peça incompatível com o número de cilindros',
  PART_INCOMPATIBLE_CONFIGURATION: 'Peça incompatível com a configuração',
  PART_INCOMPATIBLE_LAYOUT: 'Peça incompatível com o layout',
  ADJUSTMENT_OUT_OF_HARD_RANGE: 'Ajuste fora da faixa limite (hard)',
  ADJUSTMENT_OUT_OF_SAFE_RANGE: 'Ajuste fora da faixa segura',
  PART_LIMIT_EXCEEDED_BY_ADJUSTMENT: 'Ajuste excede limite declarado da peça',
  COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS: 'Compressão alvo inalcançável com as peças',
  PISTON_VALVE_CLEARANCE_RISK: 'Risco de folga pistão–válvula',
  VALVE_SPRING_COIL_BIND_RISK: 'Risco de bind na mola da válvula',
  RING_GAP_TOO_SMALL_FOR_BORE: 'Abertura do anel pequena demais para o bore',
  TURBO_FIELDS_MISSING_FOR_TURBO_LAYOUT: 'Campos de turbo obrigatórios faltando',
  TURBO_FIELDS_FORBIDDEN_FOR_NA_LAYOUT: 'Campos de turbo proibidos no aspirado',
  WASTEGATE_BOOST_MISMATCH: 'Wastegate incompatível com o boost alvo',
  ASSEMBLY_STEP_OUT_OF_ORDER: 'Etapa de montagem fora de ordem',
  REWORK_REQUIRED_AFTER_ADJUSTMENT_CHANGE: 'Rework exigido após mudança de ajuste',
  PART_ATTRIBUTE_MISSING: 'Atributo de peça não informado',
  MEAN_PISTON_SPEED_HIGH: 'Velocidade média do pistão alta',
};

const SLOT_LABELS_PTBR: Record<PartSlotId, string> = {
  block: 'Bloco',
  crankshaft: 'Virabrequim',
  'main-bearings': 'Bronzinas principais',
  'rod-bearings': 'Bronzinas de biela',
  'connecting-rods': 'Bielas',
  pistons: 'Pistões',
  'piston-rings': 'Anéis',
  'wrist-pins': 'Pinos',
  'cylinder-head': 'Cabeçote',
  'head-gasket': 'Junta do cabeçote',
  'intake-valves': 'Válvulas de admissão',
  'exhaust-valves': 'Válvulas de escape',
  'valve-springs': 'Molas de válvula',
  'valve-retainers-seals': 'Retentores e guardas',
  camshaft: 'Comando',
  'cam-drive': 'Acionamento do comando',
  'intake-system': 'Admissão',
  'fuel-system': 'Combustível',
  'exhaust-system': 'Escape',
  turbocharger: 'Turbo',
  intercooler: 'Intercooler',
  wastegate: 'Wastegate',
  'oil-pump': 'Bomba de óleo',
  'oil-pan': 'Cárter',
  'oil-cooler': 'Cooler de óleo',
  'cooling-system': 'Arrefecimento',
  'ignition-system': 'Ignição',
  sensors: 'Sensores',
};

const MATERIAL_LABELS_PTBR: Record<PartMaterial, string> = {
  'cast-iron': 'Ferro fundido',
  aluminium: 'Alumínio',
  'forged-aluminium': 'Alumínio forjado',
  'forged-steel': 'Aço forjado',
  steel: 'Aço',
  titanium: 'Titânio',
  magnesium: 'Magnésio',
  superalloy: 'Superliga',
  composite: 'Compósito',
  other: 'Outro',
};

const CONDITION_LABELS_PTBR: Record<PartCondition, string> = {
  catalogue: 'Catálogo',
  new: 'Nova',
  installed: 'Montada',
  used: 'Usada',
  damaged: 'Danificada',
  failed: 'Falhou',
  removed: 'Removida',
};

const FAILURE_RULE_LABELS_PTBR: Record<FailureRuleId, string> = {
  ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE: 'Parafuso de biela frouxo gerando dano na bronzina',
  OIL_PRESSURE_LOW_BEARING_STARVATION: 'Pressão de óleo baixa causando bronzina sem lubrificação',
  OVERSPEED_VALVE_AND_ROD_DAMAGE: 'Rotação acima do limite danificando válvulas e bielas',
  VALVE_FLOAT_SPRING_INSUFFICIENT: 'Mola insuficiente para o float da válvula',
  DETONATION_PISTON_RING_DAMAGE: 'Detonação danificando pistão e anéis',
  OVERHEAT_HEAD_GASKET_FAILURE: 'Superaquecimento causando falha da junta do cabeçote',
  RING_BUTT_SEIZURE: 'Abertura de anel insuficiente levando a encosto/seizure',
  PISTON_BORE_SCORING: 'Cilindro rayado por folga pistão–cilindro insuficiente',
  TURBO_OVERBOOST_OR_OVERSPEED: 'Sobre-pressão ou overspeed do turbo',
  HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP: 'Torque do cabeçote acima/abaixo da faixa da junta',
  PISTON_VALVE_CONTACT: 'Contato pistão–válvula',
  ASSEMBLY_TORQUE_EXTREME: 'Torque de montagem fora da faixa limite (hard)',
  EXHAUST_OVERTEMPERATURE_DAMAGE: 'Temperatura de escape excessiva danificando o sistema de escape',
  VIBRATION_EXCESS_DAMAGE: 'Vibração excessiva danificando bronzinas',
  FATIGUE_HEALTH_EXHAUSTED: 'Peça falhou por fadiga (saúde esgotada)',
};

const FAILURE_EFFECT_LABELS_PTBR: Record<FailureEffectCode, string> = {
  'power-loss': 'perda de potência',
  'vibration-increase': 'aumento de vibração',
  overheating: 'superaquecimento',
  'oil-pressure-loss': 'perda de pressão de óleo',
  'oil-leak': 'vazamento de óleo',
  'coolant-leak': 'vazamento de arrefecimento',
  'engine-seizure': 'seizure do motor',
  'valve-damage': 'dano na válvula',
  'piston-damage': 'dano no pistão',
  'bearing-damage': 'dano na bronzina',
  'head-gasket-blowout': 'estouro da junta do cabeçote',
  'turbo-damage': 'dano no turbo',
  'engine-stopped': 'motor parado',
};

const STEP_STATUS_LABELS_PTBR = {
  completed: 'Concluída',
  current: 'Atual',
  pending: 'Pendente',
  rework: 'Rework exigido',
} as const;

type StepStatus = keyof typeof STEP_STATUS_LABELS_PTBR;

const COMPARATOR_LABELS_PTBR: Record<CausingReading['comparator'], string> = {
  '>': '>',
  '>=': '≥',
  '<': '<',
  '<=': '≤',
  '==': '=',
  'range-exit': 'fora da faixa',
};

// ---------------------------------------------------------------------------
// Campos de ajuste de época expostos na tela (subconjunto mínimo F1)
// ---------------------------------------------------------------------------

type AdjustmentFieldKey =
  | 'fasteners.rodCapsNm'
  | 'fasteners.mainCapsNm'
  | 'fasteners.headBoltsNm'
  | 'ignitionAndFuel.advanceDegBtdcAt3000Rpm'
  | 'ignitionAndFuel.peakPowerAfrTarget'
  | 'turbo.boostTargetBarAbs'
  | 'turbo.wastegateCrackingPressureBarGauge';

interface AdjustmentFieldDef {
  key: AdjustmentFieldKey;
  labelPtBr: string;
}

const BASE_ADJUSTMENT_FIELDS: readonly AdjustmentFieldDef[] = [
  { key: 'fasteners.mainCapsNm', labelPtBr: 'Torque das capas principais (bronzinas principais)' },
  { key: 'fasteners.rodCapsNm', labelPtBr: 'Torque das capas de biela (bronzinas de biela)' },
  { key: 'fasteners.headBoltsNm', labelPtBr: 'Torque dos parafusos do cabeçote' },
  { key: 'ignitionAndFuel.advanceDegBtdcAt3000Rpm', labelPtBr: 'Avanço de ignição aos 3000 rpm' },
  { key: 'ignitionAndFuel.peakPowerAfrTarget', labelPtBr: 'AFR alvo de pico de potência' },
];

const TURBO_ADJUSTMENT_FIELDS: readonly AdjustmentFieldDef[] = [
  { key: 'turbo.boostTargetBarAbs', labelPtBr: 'Boost alvo (corrida)' },
  { key: 'turbo.wastegateCrackingPressureBarGauge', labelPtBr: 'Pressão de abertura da wastegate' },
];

function adjustmentFieldsFor(spec: EngineSpec): readonly AdjustmentFieldDef[] {
  return spec.layout === 'turbo-1.5'
    ? [...BASE_ADJUSTMENT_FIELDS, ...TURBO_ADJUSTMENT_FIELDS]
    : BASE_ADJUSTMENT_FIELDS;
}

function rangeForField(spec: EngineSpec, key: AdjustmentFieldKey): Readonly<AdjustmentRange> {
  const turbo = spec.layout === 'turbo-1.5';
  switch (key) {
    case 'fasteners.rodCapsNm':
      return turbo ? ADJUSTMENT_RANGES.rodCapsTurboNm : ADJUSTMENT_RANGES.rodCapsNaNm;
    case 'fasteners.mainCapsNm':
      return turbo ? ADJUSTMENT_RANGES.mainCapsTurboNm : ADJUSTMENT_RANGES.mainCapsNaNm;
    case 'fasteners.headBoltsNm':
      return turbo ? ADJUSTMENT_RANGES.headBoltsTurboNm : ADJUSTMENT_RANGES.headBoltsNaNm;
    case 'ignitionAndFuel.advanceDegBtdcAt3000Rpm':
      return turbo
        ? ADJUSTMENT_RANGES.advanceAt3000RpmTurboDegBtdc
        : ADJUSTMENT_RANGES.advanceAt3000RpmNaDegBtdc;
    case 'ignitionAndFuel.peakPowerAfrTarget':
      return turbo ? ADJUSTMENT_RANGES.peakPowerAfrTurbo : ADJUSTMENT_RANGES.peakPowerAfrNa;
    case 'turbo.boostTargetBarAbs':
      return ADJUSTMENT_RANGES.boostTargetBarAbs;
    case 'turbo.wastegateCrackingPressureBarGauge':
      return ADJUSTMENT_RANGES.wastegateCrackingBarGauge;
  }
}

function getAdjustment(spec: EngineSpec, key: AdjustmentFieldKey): number {
  const a = spec.adjustments;
  switch (key) {
    case 'fasteners.rodCapsNm':
      return a.fasteners.rodCapsNm;
    case 'fasteners.mainCapsNm':
      return a.fasteners.mainCapsNm;
    case 'fasteners.headBoltsNm':
      return a.fasteners.headBoltsNm;
    case 'ignitionAndFuel.advanceDegBtdcAt3000Rpm':
      return a.ignitionAndFuel.advanceDegBtdcAt3000Rpm;
    case 'ignitionAndFuel.peakPowerAfrTarget':
      return a.ignitionAndFuel.peakPowerAfrTarget;
    case 'turbo.boostTargetBarAbs':
      return a.turbo.boostTargetBarAbs ?? 0;
    case 'turbo.wastegateCrackingPressureBarGauge':
      return a.turbo.wastegateCrackingPressureBarGauge ?? 0;
  }
}

/**
 * Atualização imutável de UM ajuste numérico. Constrói o objeto inteiro em
 * ordem de chave estável (spreads preservam inserção); nunca reordena chaves,
 * nunca muta a spec anterior (caveat M2: sem reconstrução equivalente
 * com ordem de chave diferente).
 */
function setAdjustment(spec: EngineSpec, key: AdjustmentFieldKey, value: number): EngineSpec {
  const a = spec.adjustments;
  switch (key) {
    case 'fasteners.rodCapsNm':
      return {
        ...spec,
        adjustments: { ...a, fasteners: { ...a.fasteners, rodCapsNm: value } },
      };
    case 'fasteners.mainCapsNm':
      return {
        ...spec,
        adjustments: { ...a, fasteners: { ...a.fasteners, mainCapsNm: value } },
      };
    case 'fasteners.headBoltsNm':
      return {
        ...spec,
        adjustments: { ...a, fasteners: { ...a.fasteners, headBoltsNm: value } },
      };
    case 'ignitionAndFuel.advanceDegBtdcAt3000Rpm':
      return {
        ...spec,
        adjustments: {
          ...a,
          ignitionAndFuel: { ...a.ignitionAndFuel, advanceDegBtdcAt3000Rpm: value },
        },
      };
    case 'ignitionAndFuel.peakPowerAfrTarget':
      return {
        ...spec,
        adjustments: {
          ...a,
          ignitionAndFuel: { ...a.ignitionAndFuel, peakPowerAfrTarget: value },
        },
      };
    case 'turbo.boostTargetBarAbs':
      return {
        ...spec,
        adjustments: { ...a, turbo: { ...a.turbo, boostTargetBarAbs: value } },
      };
    case 'turbo.wastegateCrackingPressureBarGauge':
      return {
        ...spec,
        adjustments: {
          ...a,
          turbo: { ...a.turbo, wastegateCrackingPressureBarGauge: value },
        },
      };
  }
}

// ---------------------------------------------------------------------------
// Helpers de formatação / render (puras; não alteram sim)
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  const map: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return value.replace(/[&<>"']/g, (ch) => map[ch] ?? ch);
}

function fmt(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const fixed = value.toFixed(digits);
  return fixed.replace('.', ',');
}

function fmtInt(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

function fieldId(key: AdjustmentFieldKey): string {
  return `adj-${key.replace(/\./g, '-')}`;
}

function queryRequired<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Elemento obrigatório não encontrado: ${selector}`);
  return element;
}

// ---------------------------------------------------------------------------
// Blocos de render
// ---------------------------------------------------------------------------

function renderLayoutChooser(spec: EngineSpec): string {
  const btn = (layout: EngineLayout, shortName: string, detail: string): string => `
    <button
      type="button"
      class="garage-layout-option"
      data-layout="${layout}"
      aria-pressed="${spec.layout === layout ? 'true' : 'false'}"
    >
      <span class="garage-layout-title">${escapeHtml(shortName)}</span>
      <span class="garage-layout-detail">${escapeHtml(detail)}</span>
    </button>`;
  return `
    <section class="panel garage-section" aria-labelledby="garage-layout-h">
      <h3 id="garage-layout-h">Configuração do motor</h3>
      <div class="garage-layout-choice" role="group" aria-label="Layout do motor">
        ${btn('turbo-1.5', '1.5L turbo', 'Motor 1.5L com turbo + intercooler + wastegate')}
        ${btn('na-3.0', '3.0L aspirado', 'Motor 3.0L aspirado (sem turbo)')}
      </div>
      <p class="hint">
        Trocar de layout reaplica os ajustes e peças padrão seguros deste layout
        (<code>createDefaultEngineSpec</code>). Ajustes reais de época ficam abaixo;
        sem VTEC, sem reabastecimento, sem câmbio automático.
      </p>
      <ul class="plain-list garage-spec-list">
        <li><span>Layout</span><span class="value">${escapeHtml(LAYOUT_LABELS_PTBR[spec.layout])}</span></li>
        <li><span>Configuração</span><span class="value">${escapeHtml(CONFIGURATION_LABELS_PTBR[spec.configuration])}</span></li>
        <li><span>Cilindros</span><span class="value">${spec.cylinders}</span></li>
        <li><span>Bore × stroke</span><span class="value">${fmt(spec.boreMm, 0)} × ${fmt(spec.strokeMm, 0)} mm</span></li>
        <li><span>Reabastecimento</span><span class="value">Não permitido</span></li>
      </ul>
      <div class="garage-toolbar">
        <button type="button" id="garage-rebuild" class="garage-primary">Remontar motor</button>
        <button type="button" id="garage-revalidate">Revalidar</button>
        <button type="button" id="garage-reset">Repor padrões seguros</button>
      </div>
      <p class="hint" id="garage-dirty" role="status"></p>
      <p class="hint" id="garage-status" aria-live="polite"></p>
    </section>`;
}

function renderAdjustmentField(spec: EngineSpec, field: AdjustmentFieldDef): string {
  const range = rangeForField(spec, field.key);
  const value = getAdjustment(spec, field.key);
  const id = fieldId(field.key);
  const hintId = `${id}-hint`;
  const issuesId = `${id}-issues`;
  const unit = range.unit;
  return `
    <div class="garage-adjustment" data-field="${field.key}">
      <label for="${id}">${escapeHtml(field.labelPtBr)} <span class="garage-unit">(${escapeHtml(unit)})</span></label>
      <input
        id="${id}"
        class="garage-input"
        type="number"
        step="0.1"
        data-adjustment="${field.key}"
        value="${escapeHtml(String(value))}"
        aria-describedby="${hintId} ${issuesId}"
      />
      <p class="hint" id="${hintId}">
        Faixa segura: ${fmt(range.safeMin, 2)}–${fmt(range.safeMax, 2)} ${escapeHtml(unit)} ·
        limite hard: ${fmt(range.hardMin, 2)}–${fmt(range.hardMax, 2)} ${escapeHtml(unit)}
      </p>
      <div class="garage-field-issues" id="${issuesId}"></div>
    </div>`;
}

function renderAdjustments(spec: EngineSpec): string {
  const fields = adjustmentFieldsFor(spec);
  const turboNote =
    spec.layout === 'turbo-1.5'
      ? '<p class="hint">Ajustes de boost e wastegate exibidos porque o layout é turbo. No aspirado, campos de turbo são nulos/proibidos.</p>'
      : '<p class="hint">Boost/wastegate só existem no layout 1.5L turbo. No aspirado os campos de turbo são nulos.</p>';
  return `
    <section class="panel garage-section" aria-labelledby="garage-adjustments-h">
      <h3 id="garage-adjustments-h">Ajustes de época</h3>
      <p class="hint">
        Altere os valores e clique em <strong>Remontar motor</strong>. Nada é
        recalculado automaticamente; não há tick automático. Faixas vêm das
        constantes <code>ADJUSTMENT_RANGES</code> do core (nunca redesenhadas na UI).
      </p>
      <div class="garage-adjustment-grid">
        ${fields.map((f) => renderAdjustmentField(spec, f)).join('')}
      </div>
      ${turboNote}
      <p class="hint">Mantido nesta montagem: sem VTEC, sem reabastecimento, sem HP/torque (F2).</p>
    </section>`;
}

function renderSummary(): string {
  return `
    <section class="panel garage-section" aria-labelledby="garage-summary-h">
      <h3 id="garage-summary-h">Resumo do motor</h3>
      <div id="garage-summary"></div>
    </section>`;
}

function renderAssemblySection(): string {
  return `
    <section class="panel garage-section" aria-labelledby="garage-assembly-h">
      <h3 id="garage-assembly-h">Montagem por etapas (${TOTAL_STEPS})</h3>
      <div id="garage-assembly"></div>
    </section>`;
}

function renderIssuesSection(): string {
  return `
    <section class="panel garage-section" aria-labelledby="garage-issues-h">
      <h3 id="garage-issues-h">Riscos, avisos e erros</h3>
      <div id="garage-issues"></div>
    </section>`;
}

function renderPartsSection(): string {
  return `
    <section class="panel garage-section" aria-labelledby="garage-parts-h">
      <h3 id="garage-parts-h">Peças e saúde</h3>
      <div id="garage-parts"></div>
    </section>`;
}

function renderFailuresSection(): string {
  return `
    <section class="panel garage-section" aria-labelledby="garage-failures-h">
      <h3 id="garage-failures-h">Log de causa</h3>
      <div id="garage-failures"></div>
    </section>`;
}

// ----- Saída: resumo derivado -------------------------------------------------

function displacementVsRegulation(
  spec: EngineSpec,
  validation: ValidationResult,
): { label: string; className: string } {
  const limits = DISPLACEMENT_LIMITS_CC[spec.layout];
  const cc = validation.derived.displacementCc;
  if (validation.issues.some((i) => i.code === 'DISPLACEMENT_OVER_REGULATION')) {
    return { label: `Erro · acima do teto ${limits.maxRegulationCc} cc`, className: 'critical' };
  }
  if (validation.issues.some((i) => i.code === 'DISPLACEMENT_UNDER_COMPETITIVE')) {
    return { label: `Aviso · abaixo do piso ${limits.minCompetitiveCc} cc`, className: 'risk' };
  }
  if (cc > limits.maxRegulationCc) return { label: 'Erro · acima do teto', className: 'critical' };
  return { label: `OK · teto ${limits.maxRegulationCc} cc`, className: 'ok' };
}

function renderSummaryInto(target: HTMLElement, spec: EngineSpec, validation: ValidationResult): void {
  const d = validation.derived;
  const a = spec.adjustments;
  const dispTag = displacementVsRegulation(spec, validation);
  const turbo = spec.layout === 'turbo-1.5';
  const displacementLiters = d.displacementCc / 1000;
  const turboRows =
    turbo && a.turbo.boostTargetBarAbs != null
      ? `
        <li><span>Boost alvo</span><span class="value">${fmt(a.turbo.boostTargetBarAbs, 2)} bar abs</span></li>
        <li><span>Proteção de boost</span><span class="value">${fmt(a.turbo.maxBoostProtectionBarAbs, 2)} bar abs</span></li>
        <li><span>Wastegate (abertura)</span><span class="value">${fmt(a.turbo.wastegateCrackingPressureBarGauge, 2)} bar man.</span></li>`
      : '';
  target.innerHTML = `
    <ul class="plain-list">
      <li><span>Layout</span><span class="value">${escapeHtml(LAYOUT_LABELS_PTBR[spec.layout])}</span></li>
      <li><span>Configuração</span><span class="value">${escapeHtml(CONFIGURATION_LABELS_PTBR[spec.configuration])} · ${spec.cylinders} cilindros</span></li>
      <li>
        <span>Cilindrada derivada</span>
        <span class="value">
          ${fmt(d.displacementCc, 0)} cc (${fmt(displacementLiters, 2)} L)
          <span class="tag garage-risk--${dispTag.className}">${escapeHtml(dispTag.label)}</span>
        </span>
      </li>
      <li><span>Cilindrada por cilindro</span><span class="value">${fmt(d.displacementPerCylinderCc, 1)} cc</span></li>
      <li><span>Bore × stroke</span><span class="value">${fmt(spec.boreMm, 0)} × ${fmt(spec.strokeMm, 0)} mm</span></li>
      <li><span>Razão bore/stroke</span><span class="value">${fmt(d.boreStrokeRatio, 2)}</span></li>
      <li>
        <span>Compressão alvo vs. estimada</span>
        <span class="value">${fmt(a.compression.targetCompressionRatio, 2)} :1 · ${d.compressionRatioEstimated == null ? '—' : `${fmt(d.compressionRatioEstimated, 2)} :1`}</span>
      </li>
      <li><span>Bancos</span><span class="value">${d.banks}</span></li>
      <li><span>Cabeçotes por banco</span><span class="value">${d.headsPerBank}</span></li>
      <li><span>Massa total do motor</span><span class="value">${d.totalEngineMassKg == null ? '— (parcial)' : `${fmt(d.totalEngineMassKg, 1)} kg`}</span></li>
      <li><span>Limitador de rotação</span><span class="value">${fmtInt(a.rpmLimitRpm)} rpm</span></li>
      <li><span>Velocidade média do pistão no limitador</span><span class="value">${d.meanPistonSpeedAtRpmLimitMPerS == null ? '—' : `${fmt(d.meanPistonSpeedAtRpmLimitMPerS, 1)} m/s`}</span></li>
      ${turboRows}
      <li><span>Estado geral de risco</span><span class="value"><span class="tag garage-risk--${validation.risk.overall}">${escapeHtml(RISK_LABELS_PTBR[validation.risk.overall])}</span></span></li>
    </ul>
    <p class="hint">
      Somente valores derivados do core (geometria/massa/compressão estimada).
      Nenhuma potência/torque (HP/torque é F2); nenhuma leitura de operação.
    </p>`;
}

// ----- Saída: etapas ----------------------------------------------------------

function stepStatus(
  stepId: AssemblyStepId,
  order: number,
  state: EngineAssemblyState,
): StepStatus {
  if (state.reworkRequiredSteps.includes(stepId)) return 'rework';
  if (state.completedSteps.includes(stepId)) return 'completed';
  const firstIncomplete = ASSEMBLY_STEPS.find((s) => !state.completedSteps.includes(s.id));
  if (firstIncomplete && firstIncomplete.order === order) return 'current';
  return 'pending';
}

function renderStepsInto(target: HTMLElement, state: EngineAssemblyState, validation: ValidationResult): void {
  const completed = state.completedSteps.length;
  const errorCount = validation.issues.filter((i) => i.severity === 'error').length;
  const warningCount = validation.issues.filter((i) => i.severity === 'warning').length;
  const infoCount = validation.issues.filter((i) => i.severity === 'info').length;
  const rework = state.reworkRequiredSteps;
  const canStartDyno = validation.canStartDyno;

  const stepsHtml = ASSEMBLY_STEPS.map((step) => {
    const status = stepStatus(step.id, step.order, state);
    return `
      <li class="garage-step garage-step--${status}">
        <span class="garage-step-order" aria-hidden="true">${step.order}</span>
        <span class="garage-step-label">${escapeHtml(step.labelPtBr)}</span>
        <span class="garage-step-id"><code>${escapeHtml(step.id)}</code></span>
        <span class="garage-step-status">${STEP_STATUS_LABELS_PTBR[status]}</span>
      </li>`;
  }).join('');

  const blockingReasons: string[] = [];
  if (errorCount > 0) blockingReasons.push(`${errorCount} erro(s) em issues`);
  if (completed < TOTAL_STEPS) blockingReasons.push(`${TOTAL_STEPS - completed} etapa(s) não concluída(s)`);
  if (rework.length > 0) blockingReasons.push(`${rework.length} etapa(s) em rework`);
  if (validation.missingSlots.length > 0) blockingReasons.push(`${validation.missingSlots.length} slot(s) faltante(s)`);
  if (validation.incompatibleSlots.length > 0) blockingReasons.push(`${validation.incompatibleSlots.length} slot(s) incompatível(is)`);
  if (!validation.valid && errorCount === 0) blockingReasons.push('validação com erros');

  const riskBySystem = Object.entries(validation.risk.bySystem)
    .map(
      ([system, level]) =>
        `<li><span>${escapeHtml(system)}</span><span class="value tag garage-risk--${level}">${escapeHtml(RISK_LABELS_PTBR[level as RiskLevel] ?? level)}</span></li>`,
    )
    .join('');

  target.innerHTML = `
    <div class="garage-status-grid">
      <span class="stat">Etapas concluídas <strong>${completed}/${TOTAL_STEPS}</strong></span>
      <span class="stat">Válido <strong class="${validation.valid ? 'garage-ok' : 'garage-bad'}">${validation.valid ? 'sim' : 'não'}</strong></span>
      <span class="stat">Pode ir ao dyno <strong class="${canStartDyno ? 'garage-ok' : 'garage-bad'}">${canStartDyno ? 'sim' : 'não'}</strong></span>
      <span class="stat">Erros <strong>${errorCount}</strong></span>
      <span class="stat">Avisos <strong>${warningCount}</strong></span>
      <span class="stat">Informações <strong>${infoCount}</strong></span>
      <span class="stat">Rework <strong>${rework.length}</strong></span>
      <span class="stat">Tick de validação <strong>${validation.validatedAtTick}</strong></span>
    </div>

    ${
      canStartDyno
        ? '<div class="notice garage-can-start">Montagem completa e sem pendências bloqueantes: <code>canStartDyno=true</code> (requer <code>valid</code> + 12 etapas + sem rework + sem issues de erro).</div>'
        : `<div class="notice garage-blocked"><strong>Dyno bloqueado.</strong> Motivo pelos dados do core: ${blockingReasons.length ? escapeHtml(blockingReasons.join(' · ')) : 'canStartDyno=false'}.</div>`
    }

    <ol class="garage-steps" aria-label="Checklist das 12 etapas">${stepsHtml}</ol>

    ${
      validation.missingSlots.length > 0
        ? `<p class="hint"><strong>Slots faltantes:</strong> ${validation.missingSlots.map((s) => escapeHtml(SLOT_LABELS_PTBR[s])).join(', ')}</p>`
        : ''
    }
    ${
      validation.incompatibleSlots.length > 0
        ? `<p class="hint"><strong>Slots incompatíveis:</strong> ${validation.incompatibleSlots.map((s) => escapeHtml(SLOT_LABELS_PTBR[s])).join(', ')}</p>`
        : ''
    }
    ${
      rework.length > 0
        ? `<p class="hint"><strong>Rework exigido em:</strong> ${rework.map((s) => escapeHtml(s)).join(', ')}</p>`
        : ''
    }

    <details class="garage-risk-by-system">
      <summary>Risco por sistema</summary>
      <ul class="plain-list">${riskBySystem}</ul>
    </details>`;
}

// ----- Saída: issues ----------------------------------------------------------

function renderInlineIssues(issues: readonly ValidationIssue[]): string {
  if (issues.length === 0) return '';
  return issues
    .map(
      (issue) => `
      <p class="garage-field-issue garage-field-issue--${issue.severity}">
        <span class="garage-field-issue-severity">${SEVERITY_LABELS_PTBR[issue.severity]}</span>
        ${escapeHtml(ISSUE_LABELS_PTBR[issue.code])}
        <code>${escapeHtml(issue.code)}</code>
        ${issue.safeRange ? `· faixa: ${escapeHtml(issue.safeRange)}` : ''}
      </p>`,
    )
    .join('');
}

function renderIssue(issue: ValidationIssue): string {
  const slot = issue.slot ? SLOT_LABELS_PTBR[issue.slot] : null;
  const valueText =
    issue.value == null
      ? '—'
      : typeof issue.value === 'number'
        ? fmt(issue.value, 3)
        : issue.value;
  return `
    <li class="garage-issue garage-issue--${issue.severity}">
      <div class="garage-issue-head">
        <span class="garage-issue-severity">${SEVERITY_LABELS_PTBR[issue.severity]}</span>
        <span class="garage-issue-label">${escapeHtml(ISSUE_LABELS_PTBR[issue.code])}</span>
        <code class="garage-issue-code">${escapeHtml(issue.code)}</code>
      </div>
      <div class="garage-issue-meta">
        <span class="garage-issue-chip">sistema: ${escapeHtml(issue.system)}</span>
        ${slot ? `<span class="garage-issue-chip">peça: ${escapeHtml(slot)}</span>` : ''}
        ${issue.adjustmentPath ? `<span class="garage-issue-chip">ajuste: <code>${escapeHtml(issue.adjustmentPath)}</code></span>` : ''}
      </div>
      <div class="garage-issue-detail">
        valor: <strong>${escapeHtml(String(valueText))}</strong>${issue.unit ? ` ${escapeHtml(issue.unit)}` : ''}
        ${issue.safeRange ? `· faixa segura/limite: ${escapeHtml(issue.safeRange)}` : ''}
      </div>
    </li>`;
}

function renderIssuesInto(target: HTMLElement, validation: ValidationResult): void {
  const issues = validation.issues;
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;
  if (issues.length === 0) {
    target.innerHTML = `
      <div class="notice garage-can-start">Nenhum erro, aviso ou informação. <code>issues=[]</code>.</div>`;
    return;
  }
  target.innerHTML = `
    <p class="hint">
      ${errorCount} erro(s) · ${warningCount} aviso(s) · ${infoCount} informação(ões) ·
      ordenação do core (erro → aviso → info; código; caminho). Somente issues com
      severidade <strong>erro</strong> bloqueiam; <code>canStartDyno</code> exige zero erros + 12 etapas + sem rework.
    </p>
    <ul class="garage-issue-list">${issues.map(renderIssue).join('')}</ul>`;
}

// ----- Saída: peças -----------------------------------------------------------

function healthLevel(health: number): 'ok' | 'attention' | 'risk' | 'critical' {
  if (!Number.isFinite(health) || health <= 0) return 'critical';
  if (health < 50) return 'risk';
  if (health < 80) return 'attention';
  return 'ok';
}

function renderHealthBar(health: number, label: string): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(health) ? health : 0));
  const level = healthLevel(clamped);
  return `
    <div class="garage-health">
      <div
        class="garage-health-bar"
        role="meter"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow="${clamped}"
        aria-label="Saúde ${escapeHtml(label)}"
      ><div class="garage-health-fill garage-health-fill--${level}" style="width:${clamped}%"></div></div>
      <span class="garage-health-value">${fmt(clamped, 1)}%</span>
    </div>`;
}

function renderCylinderBank(part: PartInstance): string {
  const cil = part.cylinderIndex == null ? '—' : `cil. ${part.cylinderIndex}`;
  const bank = part.bankIndex == null ? '—' : `banco ${part.bankIndex}`;
  if (part.cylinderIndex == null && part.bankIndex == null) return '—';
  return `${cil} · ${bank}`;
}

function renderPart(part: PartInstance): string {
  return `
    <tr>
      <td>
        <span class="garage-part-label">${escapeHtml(part.labelPtBr)}</span>
        <span class="garage-part-id"><code>${escapeHtml(part.id)}</code></span>
      </td>
      <td>${renderCylinderBank(part)}</td>
      <td>${part.quantity}</td>
      <td>${escapeHtml(MATERIAL_LABELS_PTBR[part.material])}</td>
      <td>${fmt(part.massKg, 3)} kg</td>
      <td>${renderHealthBar(part.healthPercent, part.labelPtBr)}</td>
      <td>${fmt(part.assemblyDamagePercent, 1)}%</td>
      <td>${CONDITION_LABELS_PTBR[part.condition]}</td>
      <td>${part.operatingHours === 0 && part.thermalCycles === 0 && part.mechanicalCycles === 0 ? '0 h / novo' : `${fmt(part.operatingHours, 1)} h`}</td>
    </tr>`;
}

function renderPartsInto(target: HTMLElement, state: EngineAssemblyState): void {
  if (state.parts.length === 0) {
    target.innerHTML = '<div class="notice">Nenhuma peça instanciada.</div>';
    return;
  }
  const groups = new Map<PartSlotId, PartInstance[]>();
  for (const part of state.parts) {
    const list = groups.get(part.slot);
    if (list) list.push(part);
    else groups.set(part.slot, [part]);
  }
  const totalParts = state.parts.length;
  const damaged = state.parts.filter((p) => p.assemblyDamagePercent > 0 || p.healthPercent < 100);
  const minHealth = state.parts.reduce((m, p) => Math.min(m, p.healthPercent), 100);
  const totalMass = totalMassKgOfParts(state.parts); // ordem canônica, como §7.4

  const slotsInCanonicalOrder = PART_SLOT_ORDER.filter((slot) => groups.has(slot));
  const extraSlots = [...groups.keys()].filter((slot) => !PART_SLOT_ORDER.includes(slot));
  const orderedSlots = [...slotsInCanonicalOrder, ...extraSlots];

  const groupsHtml = orderedSlots
    .map((slot) => {
      const parts = groups.get(slot) ?? [];
      const minSlotHealth = parts.reduce((m, p) => Math.min(m, p.healthPercent), 100);
      const damagedCount = parts.filter((p) => p.assemblyDamagePercent > 0 || p.healthPercent < 100).length;
      return `
        <details class="garage-part-slot">
          <summary>
            <span class="garage-part-slot-name">${escapeHtml(SLOT_LABELS_PTBR[slot])}</span>
            <span class="garage-issue-chip">${parts.length} peça(s)</span>
            <span class="garage-issue-chip">saúde mín. ${fmt(minSlotHealth, 1)}%</span>
            ${damagedCount > 0 ? `<span class="garage-issue-chip garage-chip--warning">${damagedCount} com dano</span>` : ''}
          </summary>
          <div class="garage-table-wrap">
            <table class="garage-parts-table">
              <thead>
                <tr>
                  <th>Peça</th><th>Cilindro / banco</th><th>Qtd</th><th>Material</th>
                  <th>Massa</th><th>Saúde</th><th>Dano montagem</th><th>Condição</th><th>Horas/ciclos</th>
                </tr>
              </thead>
              <tbody>${parts.map(renderPart).join('')}</tbody>
            </table>
          </div>
        </details>`;
    })
    .join('');

  target.innerHTML = `
    <div class="stat-row">
      <span class="stat">Peças <strong>${totalParts}</strong></span>
      <span class="stat">Slots <strong>${orderedSlots.length}</strong></span>
      <span class="stat">Com dano <strong>${damaged.length}</strong></span>
      <span class="stat">Saúde mínima <strong>${fmt(minHealth, 1)}%</strong></span>
      <span class="stat">Massa somada <strong>${fmt(totalMass, 1)} kg</strong></span>
    </div>
    <p class="hint">
      Saúde 0–100 (100 = nova); dano de montagem registrado pelo core quando
      torque/folga está fora da faixa hard. Na Oficina F1 horas/ciclos = 0;
      runtime (temperatura/pressão/vibração) = <code>null</code> → "—"/não operado.
    </p>
    ${groupsHtml}`;
}

// ----- Saída: log de causa ----------------------------------------------------

function renderReading(reading: CausingReading): string {
  const comparator = COMPARATOR_LABELS_PTBR[reading.comparator];
  return `
    <span class="garage-reading">
      <code>${escapeHtml(reading.metric)}</code>
      valor <strong>${fmt(reading.value, 3)}</strong>${reading.unit ? ` ${escapeHtml(reading.unit)}` : ''}
      · limiar ${escapeHtml(comparator)} <strong>${fmt(reading.threshold, 3)}</strong>${reading.unit ? ` ${escapeHtml(reading.unit)}` : ''}
    </span>`;
}

function renderFailureEvent(event: FailureEvent, index: number | null = null): string {
  const slot = event.slot ? SLOT_LABELS_PTBR[event.slot] : null;
  const effects =
    event.effects.length > 0
      ? event.effects.map((e) => escapeHtml(FAILURE_EFFECT_LABELS_PTBR[e] ?? e)).join(', ')
      : '—';
  const secondary =
    event.secondaryReadings.length > 0
      ? `<details class="garage-secondary-readings"><summary>Leituras secundárias (${event.secondaryReadings.length})</summary><ul>${event.secondaryReadings.map((r) => `<li>${renderReading(r)}</li>`).join('')}</ul></details>`
      : '';
  return `
    <li class="garage-failure">
      <div class="garage-failure-head">
        ${index != null ? `<span class="garage-issue-chip">#${index}</span>` : ''}
        <span class="garage-issue-severity garage-issue-severity--error">Falha</span>
        <strong class="garage-failure-title">${escapeHtml(event.whatBroke)}</strong>
        <code>${escapeHtml(event.ruleId)}</code>
      </div>
      <p class="garage-failure-why"><strong>Por quê:</strong> ${escapeHtml(FAILURE_RULE_LABELS_PTBR[event.ruleId])} · <code>${escapeHtml(event.why)}</code></p>
      <p class="garage-failure-cause"><strong>Leitura que causou:</strong> ${renderReading(event.causingReading)}</p>
      <p class="garage-failure-meta">
        tick ${event.tick} · etapa <code>${escapeHtml(event.stepId ?? '—')}</code> · contexto ${escapeHtml(event.context)}
        ${slot ? `· peça: ${escapeHtml(slot)}` : ''}
        ${event.partId ? `· <code>${escapeHtml(event.partId)}</code>` : ''}
      </p>
      <p class="garage-failure-meta">
        efeitos: ${effects} · duração da condição ${fmt(event.conditionDurationSec, 2)} s ·
        saúde após evento ${event.healthAfterPercent == null ? '—' : `${fmt(event.healthAfterPercent, 1)}%`}
      </p>
      ${secondary}
    </li>`;
}

function renderFailuresInto(target: HTMLElement, state: EngineAssemblyState): void {
  const events = [...state.failureEvents].sort((a, b) => a.tick - b.tick);
  if (events.length === 0) {
    target.innerHTML = `
      <div class="notice">Nenhuma falha registrada. <code>failureEvents=[]</code>; nenhum <code>lastFailure</code>.</div>
      <p class="hint">Log de causa (o que quebrou / por quê / leitura que causou / tick + etapa) aparece aqui quando o core emitir eventos.</p>`;
    return;
  }
  const lastFailure = events[events.length - 1];
  target.innerHTML = `
    <p class="hint">${events.length} evento(s) em ordem cronológica de tick. Todo evento traz o que quebrou, por quê e a leitura causadora.</p>
    <h4 class="garage-subhead">Última falha (<code>lastFailure</code>)</h4>
    <ul class="garage-failure-list garage-failure-list--last">${renderFailureEvent(lastFailure)}</ul>
    <h4 class="garage-subhead">Histórico (<code>failureEvents</code>)</h4>
    <ul class="garage-failure-list">${events.map((e, i) => renderFailureEvent(e, i + 1)).join('')}</ul>`;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

export function renderGarage(container: HTMLElement): void {
  const saved = getGameState().engineAssembly;
  let spec: EngineSpec = saved?.engine
    ? { ...saved.engine }
    : createDefaultEngineSpec('na-3.0', ENGINE_ID);
  let assemblyState: EngineAssemblyState;
  let validation: ValidationResult;
  let dirty = false;
  let announcement = saved ? 'Montagem carregada do estado atual.' : 'Padrões seguros carregados. Clique em "Remontar motor" após ajustar.';

  const rebuild = (message: string): void => {
    // Monta as 12 etapas em ordem a partir de uma spec estavel; revalida; puro.
    const result = buildEngineAssembly(spec);
    assemblyState = result.state;
    validation = validateAssemblyState(assemblyState);
    dirty = false;
    announcement = message;
    // Persiste montagem no estado global (integração F1/F4/F5) sem alterar regras da sim.
    updateGameState((st) => ({ ...st, engineAssembly: assemblyState, engine: { layout: spec.layout, cylinders: spec.cylinders, boreMm: spec.boreMm, strokeMm: spec.strokeMm } }));
    try { saveGame(getGameState()); } catch { /* ambiente sem localStorage */ }
  };

  const renderDirty = (): void => {
    const el = container.querySelector<HTMLElement>('#garage-dirty');
    if (!el) return;
    el.textContent = dirty
      ? 'Ajustes alterados ainda não aplicados — clique em "Remontar motor".'
      : 'Montagem em sincronia com os ajustes.';
    el.classList.toggle('garage-dirty-flag', dirty);
  };

  const renderStatus = (): void => {
    const el = container.querySelector<HTMLElement>('#garage-status');
    if (el) el.textContent = announcement;
  };

  const applyValidationToFields = (): void => {
    for (const field of adjustmentFieldsFor(spec)) {
      const id = fieldId(field.key);
      const input = container.querySelector<HTMLInputElement>(`input[data-adjustment="${field.key}"]`);
      if (!input) continue;
      const matching = validation.issues.filter((i) => i.adjustmentPath === field.key);
      const hasError = matching.some((i) => i.severity === 'error');
      const hasWarning = matching.some((i) => i.severity === 'warning');
      input.setAttribute('aria-invalid', hasError || hasWarning ? 'true' : 'false');
      const issuesEl = container.querySelector<HTMLElement>(`#${id}-issues`);
      if (issuesEl) issuesEl.innerHTML = renderInlineIssues(matching);
    }
  };

  const refreshOutputs = (): void => {
    const summary = queryRequired<HTMLElement>(container, '#garage-summary');
    renderSummaryInto(summary, spec, validation);
    renderStepsInto(queryRequired<HTMLElement>(container, '#garage-assembly'), assemblyState, validation);
    renderIssuesInto(queryRequired<HTMLElement>(container, '#garage-issues'), validation);
    renderPartsInto(queryRequired<HTMLElement>(container, '#garage-parts'), assemblyState);
    renderFailuresInto(queryRequired<HTMLElement>(container, '#garage-failures'), assemblyState);
    renderDirty();
    renderStatus();
    applyValidationToFields();
  };

  const renderScreen = (): void => {
    container.innerHTML = `
      <div class="screen-head">
        <p class="eyebrow">Oficina</p>
        <h2>Montagem e ajustes do motor</h2>
        <p class="lead">
          Monte o motor pelas 12 etapas com peças e ajustes de época 1985.
          Tudo é determinístico: mesmas entradas + mesmos ajustes = mesmo
          resultado; nenhum valor de HP/torque é exibido (F2); sem economia/P&D (F3).
        </p>
      </div>

      <div class="split">
        ${renderLayoutChooser(spec)}
        ${renderSummary()}
      </div>

      ${renderAdjustments(spec)}
      ${renderAssemblySection()}
      ${renderIssuesSection()}
      ${renderFailuresSection()}
      ${renderPartsSection()}
    `;

    // Layout
    container.querySelectorAll<HTMLButtonElement>('button[data-layout]').forEach((button) => {
      button.addEventListener('click', () => {
        const layout: EngineLayout = button.dataset.layout === 'turbo-1.5' ? 'turbo-1.5' : 'na-3.0';
        if (spec.layout === layout) return;
        spec = createDefaultEngineSpec(layout, ENGINE_ID);
        rebuild(`Layout ${LAYOUT_LABELS_PTBR[layout]}: padrões seguros reaplicados e motor remontado.`);
        renderScreen();
      });
    });

    // Ajustes numéricos (só atualizam a spec; remontagem por clique explícito)
    container.querySelectorAll<HTMLInputElement>('input[data-adjustment]').forEach((input) => {
      input.addEventListener('change', () => {
        const key = input.dataset.adjustment as AdjustmentFieldKey;
        const raw = input.valueAsNumber;
        if (!Number.isFinite(raw)) {
          // Valor inválido digitado: restaura o último valor válido da spec.
          input.value = String(getAdjustment(spec, key));
          return;
        }
        spec = setAdjustment(spec, key, raw); // ordem de chave estável; nada é clonado fora de ordem
        dirty = true;
        renderDirty();
      });
    });

    queryRequired<HTMLButtonElement>(container, '#garage-rebuild').addEventListener('click', () => {
      rebuild('Motor remontado e revalidado.');
      refreshOutputs();
    });

    queryRequired<HTMLButtonElement>(container, '#garage-revalidate').addEventListener('click', () => {
      // Revalidação pura do estado montado atual (não relê ajustes não remontados).
      validation = validateAssemblyState(assemblyState);
      announcement = 'Revalidação concluída sobre a montagem atual.';
      refreshOutputs();
    });

    queryRequired<HTMLButtonElement>(container, '#garage-reset').addEventListener('click', () => {
      spec = createDefaultEngineSpec(spec.layout, ENGINE_ID);
      rebuild('Padrões seguros restaurados e motor remontado.');
      renderScreen();
    });

    refreshOutputs();
  };

  rebuild('Padrões seguros carregados; motor remontado.');
  renderScreen();
}
