/**
 * Tela Dyno (F2) — dinamômetro determinístico sobre o core `src/sim/dyno`.
 *
 * Funções desta tela (somente UI; nenhuma regra/formula vive aqui):
 * - Montagem default SEGURA do motor (1.5L turbo ou 3.0L aspirado) via F1 core.
 * - Modos: pull de RPM / sustentado / confiabilidade (`DynoTestConfig`).
 * - Execução síncrona `runDynoTest` (determinística; sem RNG/relógio).
 * - Gráficos dinâmicos em Canvas 2D: curvas HP×RPM / torque×RPM no pull;
 *   séries temporais no sustentado/confiabilidade.
 * - Resultado: status, picos, leituras, log de causa (CauseLogEntry), rejeições.
 *
 * Proibido aqui: alterar `src/sim/*`, inventar cálculo de física/economia,
 * VTEC, reabastecimento, direção. Textos em PT-BR. Imports extensionless.
 */
import {
  DYNO_CONFIG_RANGES,
  DYNO_DEFAULT_COMMON,
  DYNO_DEFAULT_PULL,
  DYNO_DEFAULT_RELIABILITY_CYCLE,
  DYNO_DEFAULT_SUSTAINED,
  buildEffectiveMap,
  runDynoTest,
  validateDynoConfig,
  type DynoConfigValidation,
  type DynoFailureEvent,
  type DynoMode,
  type DynoResult,
  type DynoTestConfig,
  type DynoValidationIssue,
} from '../../sim/dyno';
import {
  buildEngineAssembly,
  createDefaultEngineSpec,
  validateAssemblyState,
  type CausingReading,
  type EngineAssemblyState,
  type EngineLayout,
  type FailureEffectCode,
  type FailureRuleId,
  type ValidationIssue,
  type ValidationResult,
} from '../../sim/engine';

// ---------------------------------------------------------------------------
// Constantes de apresentação (PT-BR; nunca alteram regras da sim)
// ---------------------------------------------------------------------------

const ENGINE_ID = 'dyno-ui-motor'; // id determinístico (nunca RNG/relógio)

const LAYOUT_LABELS_PTBR: Record<EngineLayout, string> = {
  'turbo-1.5': '1.5L turbo',
  'na-3.0': '3.0L aspirado',
};

const MODE_LABELS_PTBR: Record<DynoMode, string> = {
  pull: 'Pull de RPM',
  sustained: 'Sustentado',
  reliability: 'Confiabilidade',
};

const MODE_DESCRIPTIONS_PTBR: Record<DynoMode, string> = {
  pull: 'Varredura de rotação com curva de potência (HP) e torque × RPM.',
  sustained: 'Rotação sustentada com leituras de temperatura, pressão, AFR e vibração.',
  reliability: 'Ciclos prolongados para expor limites e desgaste acumulado.',
};

const OUTCOME_LABELS_PTBR: Record<string, string> = {
  completed: 'Concluído',
  failed: 'Falha por limite',
  'aborted-operator': 'Abortado pelo operador',
  aborted: 'Abortado',
  rejected: 'Rejeitado',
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

const COMPARATOR_LABELS_PTBR: Record<CausingReading['comparator'], string> = {
  '>': '>',
  '>=': '≥',
  '<': '<',
  '<=': '≤',
  '==': '=',
  'range-exit': 'fora da faixa',
};

const DYNO_VALIDATION_LABELS_PTBR: Record<DynoValidationIssue['code'], string> = {
  DYNO_NOT_CAN_START: 'Montagem não pode ir ao dyno',
  DYNO_ENGINE_FAILED_PART: 'Peça crítica com saúde zerada ou falha',
  DYNO_CONFIG_OUT_OF_RANGE: 'Valor fora da faixa permitida',
  DYNO_MODE_RANGE_INVERTED: 'Faixa invertida no modo',
  DYNO_PULL_RANGE_INVERTED: 'Início da varredura não é menor que o fim',
  DYNO_TURBO_OVERRIDE_ON_NA: 'Override de turbo proibido no aspirado',
  DYNO_TURBO_MAP_MISSING: 'Mapa de turbo incompleto',
  DYNO_MAP_OUT_OF_RANGE: 'Override de mapa fora da sanidade',
  DYNO_TOTAL_TICKS_EXCEEDED: 'Ticks planejados acima do teto',
};

// ---------------------------------------------------------------------------
// Estado local da tela (nada persiste; mesmas entradas = mesmo resultado)
// ---------------------------------------------------------------------------

interface PullValues {
  pullStartRpm: number;
  pullEndRpm: number;
  sweepRateRpmPerSec: number;
}

interface SustainedValues {
  holdRpm: number;
  rampTicks: number;
  holdDurationTicks: number;
}

interface ReliabilityValues {
  cycles: number;
  cyclePullStartRpm: number;
  cyclePullEndRpm: number;
  sweepRateRpmPerSec: number;
  holdRpm: number;
  holdTicksPerCycle: number;
  idleTicksPerCycle: number;
}

type ScreenResult =
  | { kind: 'rejected'; validation: DynoConfigValidation }
  | { kind: 'result'; result: DynoResult };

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
  return value.toFixed(digits).replace('.', ',');
}

function fmtInt(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

function renderInputValue(value: number): string {
  return Number.isFinite(value) ? String(value) : '';
}

function queryRequired<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Elemento obrigatório não encontrado: ${selector}`);
  return element;
}

function buildSafeAssembly(layout: EngineLayout): EngineAssemblyState {
  const spec = createDefaultEngineSpec(layout, ENGINE_ID);
  return buildEngineAssembly(spec).state;
}

function formatIssueValue(value: number | string | null): string {
  if (value == null) return '—';
  if (typeof value === 'number') return Number.isFinite(value) ? fmt(value, 3) : String(value);
  return value;
}

// ---------------------------------------------------------------------------
// Campos de formulário
// ---------------------------------------------------------------------------

interface NumberFieldOptions {
  min?: number;
  max?: number;
  step?: number;
  hint?: string;
}

function renderNumberField(name: string, labelPtBr: string, value: number, opts: NumberFieldOptions = {}): string {
  const id = `dyno-${name}`;
  const hintId = `${id}-hint`;
  const minAttr = opts.min != null ? ` min="${opts.min}"` : '';
  const maxAttr = opts.max != null ? ` max="${opts.max}"` : '';
  const stepAttr = ` step="${opts.step ?? 1}"`;
  const hint = opts.hint ? `<p class="hint" id="${hintId}">${escapeHtml(opts.hint)}</p>` : '';
  const describedBy = opts.hint ? ` aria-describedby="${hintId}"` : '';
  return `
    <div class="dyno-field">
      <label for="${id}">${escapeHtml(labelPtBr)}</label>
      <input
        id="${id}"
        name="${name}"
        type="number"
        data-dyno-number="${name}"
        value="${escapeHtml(renderInputValue(value))}"${minAttr}${maxAttr}${stepAttr}${describedBy}
      />
      ${hint}
    </div>`;
}

// ---------------------------------------------------------------------------
// Log de causa / rejeições
// ---------------------------------------------------------------------------

function renderReading(reading: CausingReading): string {
  const comparator = COMPARATOR_LABELS_PTBR[reading.comparator];
  const unit = reading.unit ? ` ${escapeHtml(reading.unit)}` : '';
  return `
    <span class="dyno-reading">
      <code>${escapeHtml(reading.metric)}</code>
      valor <strong>${fmt(reading.value, 3)}</strong>${unit}
      · limiar ${escapeHtml(comparator)} <strong>${fmt(reading.threshold, 3)}</strong>${unit}
    </span>`;
}

function renderCauseLogEntry(event: DynoFailureEvent): string {
  const slot = event.slot ? escapeHtml(event.slot) : '—';
  const partId = event.partId ? `<code>${escapeHtml(event.partId)}</code>` : '—';
  const effects =
    event.effects.length > 0
      ? event.effects.map((e) => escapeHtml(FAILURE_EFFECT_LABELS_PTBR[e] ?? e)).join(', ')
      : '—';
  const ruleLabel = FAILURE_RULE_LABELS_PTBR[event.ruleId] ?? event.ruleId;
  const secondary =
    event.secondaryReadings.length > 0
      ? `<details class="dyno-secondary-readings"><summary>Leituras secundárias (${event.secondaryReadings.length})</summary><ul>${event.secondaryReadings.map((r) => `<li>${renderReading(r)}</li>`).join('')}</ul></details>`
      : '';
  return `
    <div class="dyno-cause" role="group" aria-label="Log de causa">
      <p class="dyno-cause-row"><strong>O que quebrou:</strong> ${escapeHtml(event.whatBroke)} · peça ${partId} · slot ${slot}</p>
      <p class="dyno-cause-row"><strong>Por quê:</strong> ${escapeHtml(ruleLabel)} · <code>${escapeHtml(event.ruleId)}</code></p>
      <p class="dyno-cause-row"><strong>Leitura que causou:</strong> ${renderReading(event.causingReading)}</p>
      <p class="dyno-cause-row">
        <strong>Tick:</strong> ${event.tick} (global) · tick do teste ${event.dynoElapsedTicks}
        · condição ativa ${event.conditionActiveTicks} tick(s) · duração ${fmt(event.conditionDurationSec, 2)} s
      </p>
      <p class="dyno-cause-row"><strong>Efeitos:</strong> ${effects}</p>
      <p class="dyno-cause-row"><strong>Saúde após evento:</strong> ${event.healthAfterPercent == null ? '—' : `${fmt(event.healthAfterPercent, 1)}%`}</p>
      ${secondary}
    </div>`;
}

function renderDynoValidationIssue(issue: DynoValidationIssue): string {
  const field = issue.fieldPath ? `<code>${escapeHtml(issue.fieldPath)}</code>` : '';
  const slot = issue.slot ? `· slot ${escapeHtml(issue.slot)}` : '';
  const valueText = formatIssueValue(issue.value);
  const unit = issue.unit ? ` ${escapeHtml(issue.unit)}` : '';
  const mode = issue.mode ? `· modo ${escapeHtml(issue.mode)}` : '';
  return `
    <li class="dyno-issue dyno-issue--${issue.severity}">
      <div class="dyno-issue-head">
        <span class="dyno-issue-severity">${issue.severity === 'error' ? 'Erro' : 'Aviso'}</span>
        <span class="dyno-issue-label">${escapeHtml(DYNO_VALIDATION_LABELS_PTBR[issue.code] ?? issue.code)}</span>
        <code class="dyno-issue-code">${escapeHtml(issue.code)}</code>
      </div>
      <div class="dyno-issue-meta">${field}${slot}${mode}</div>
      <div class="dyno-issue-detail">valor: <strong>${escapeHtml(String(valueText))}</strong>${unit}</div>
    </li>`;
}

function renderEngineValidationIssue(issue: ValidationIssue): string {
  const field = issue.adjustmentPath ? `<code>${escapeHtml(issue.adjustmentPath)}</code>` : '';
  const slot = issue.slot ? `· slot ${escapeHtml(issue.slot)}` : '';
  const valueText = formatIssueValue(issue.value);
  const unit = issue.unit ? ` ${escapeHtml(issue.unit)}` : '';
  const safeRange = issue.safeRange ? `· faixa segura/limite: ${escapeHtml(issue.safeRange)}` : '';
  const severityLabel = issue.severity === 'error' ? 'Erro' : issue.severity === 'warning' ? 'Aviso' : 'Informação';
  return `
    <li class="dyno-issue dyno-issue--${issue.severity}">
      <div class="dyno-issue-head">
        <span class="dyno-issue-severity">${severityLabel}</span>
        <span class="dyno-issue-label">Montagem</span>
        <code class="dyno-issue-code">${escapeHtml(issue.code)}</code>
      </div>
      <div class="dyno-issue-meta">${field}${slot} · sistema ${escapeHtml(issue.system)}</div>
      <div class="dyno-issue-detail">valor: <strong>${escapeHtml(String(valueText))}</strong>${unit} ${safeRange}</div>
    </li>`;
}

// ---------------------------------------------------------------------------
// Gráficos Canvas 2D (código; sem recálculo de sim — só renderiza `samples`)
// ---------------------------------------------------------------------------

interface ChartPoint {
  x: number;
  y: number;
}

interface ChartSeries {
  label: string;
  color: string;
  points: ChartPoint[];
}

interface ChartOptions {
  title: string;
  xLabel: string;
  yLabel: string;
  ariaLabel: string;
}

const CHART_COLORS = {
  background: '#0a0e13',
  grid: 'rgba(147, 161, 177, 0.22)',
  axis: '#93a1b1',
  text: '#e6edf3',
  title: '#ffd9c2',
};

const SERIES_ACCENT = '#ff6b1a';
const SERIES_BLUE = '#4da3ff';
const SERIES_RED = '#e5534b';
const SERIES_GREEN = '#3fb950';

function drawEmptyChart(ctx: CanvasRenderingContext2D, width: number, height: number, title: string, message: string): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = CHART_COLORS.background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = CHART_COLORS.title;
  ctx.font = '600 13px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(title, 12, 10);
  ctx.fillStyle = CHART_COLORS.axis;
  ctx.font = '12px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(message, width / 2, height / 2);
}

function drawMultiXYChart(canvas: HTMLCanvasElement, rawSeries: readonly ChartSeries[], opts: ChartOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = canvas.width;
  const height = canvas.height;

  const series: ChartSeries[] = rawSeries
    .map((s) => ({ ...s, points: s.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)) }))
    .filter((s) => s.points.length > 0);

  if (series.length === 0) {
    drawEmptyChart(ctx, width, height, opts.title, 'Sem dados para exibir.');
    return;
  }

  const margin = { left: 58, right: 16, top: 34, bottom: 44 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of series) {
    for (const p of s.points) {
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      if (p.y < yMin) yMin = p.y;
      if (p.y > yMax) yMax = p.y;
    }
  }
  if (xMin === xMax) { xMin -= 1; xMax += 1; }
  if (yMin === yMax) {
    const pad = Math.abs(yMin) * 0.05 || 1;
    yMin -= pad;
    yMax += pad;
  } else {
    const pad = (yMax - yMin) * 0.05;
    yMin -= pad;
    yMax += pad;
  }

  const sx = (x: number): number => margin.left + ((x - xMin) / (xMax - xMin)) * plotW;
  const sy = (y: number): number => margin.top + plotH - ((y - yMin) / (yMax - yMin)) * plotH;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = CHART_COLORS.background;
  ctx.fillRect(0, 0, width, height);

  // Título
  ctx.fillStyle = CHART_COLORS.title;
  ctx.font = '600 13px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(opts.title, margin.left, 8);

  // Legenda (séries múltiplas)
  if (series.length > 1) {
    let legendX = margin.left + ctx.measureText(opts.title).width + 24;
    ctx.font = '11px Segoe UI, system-ui, sans-serif';
    for (const s of series) {
      ctx.fillStyle = s.color;
      ctx.fillRect(legendX, 10, 10, 10);
      ctx.fillStyle = CHART_COLORS.text;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(s.label, legendX + 14, 10);
      legendX += 18 + ctx.measureText(s.label).width + 14;
    }
  }

  // Grade + rótulos de eixos
  ctx.strokeStyle = CHART_COLORS.grid;
  ctx.lineWidth = 1;
  ctx.fillStyle = CHART_COLORS.axis;
  ctx.font = '10px Segoe UI, system-ui, sans-serif';
  const gridLines = 4;
  for (let i = 0; i <= gridLines; i++) {
    const t = i / gridLines;
    // horizontais
    const y = margin.top + t * plotH;
    ctx.beginPath();
    ctx.moveTo(margin.left, y);
    ctx.lineTo(margin.left + plotW, y);
    ctx.stroke();
    const yVal = yMax - t * (yMax - yMin);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(fmt(yVal, Math.abs(yMax - yMin) < 10 ? 1 : 0), margin.left - 6, y);
    // verticais
    const x = margin.left + t * plotW;
    ctx.beginPath();
    ctx.moveTo(x, margin.top);
    ctx.lineTo(x, margin.top + plotH);
    ctx.stroke();
    const xVal = xMin + t * (xMax - xMin);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(fmt(xVal, Math.abs(xMax - xMin) < 10 ? 1 : 0), x, margin.top + plotH + 6);
  }

  // Eixos
  ctx.strokeStyle = CHART_COLORS.axis;
  ctx.beginPath();
  ctx.moveTo(margin.left, margin.top);
  ctx.lineTo(margin.left, margin.top + plotH);
  ctx.lineTo(margin.left + plotW, margin.top + plotH);
  ctx.stroke();

  // Rótulos dos eixos
  ctx.fillStyle = CHART_COLORS.axis;
  ctx.font = '11px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText(opts.xLabel, margin.left + plotW / 2, height - 4);
  ctx.save();
  ctx.translate(12, margin.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(opts.yLabel, 0, 0);
  ctx.restore();

  // Séries
  for (const s of series) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let first = true;
    for (const p of s.points) {
      const px = sx(p.x);
      const py = sy(p.y);
      if (first) { ctx.moveTo(px, py); first = false; }
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }
}

function drawXYChart(canvas: HTMLCanvasElement, points: readonly ChartPoint[], opts: ChartOptions & { color?: string }): void {
  drawMultiXYChart(canvas, [{ label: opts.title, color: opts.color ?? SERIES_ACCENT, points: [...points] }], opts);
}

function samplesToPoints(samples: DynoResult['samples'], xKey: keyof DynoResult['samples'][number], yKey: keyof DynoResult['samples'][number]): ChartPoint[] {
  const points: ChartPoint[] = [];
  for (const s of samples) {
    const x = s[xKey];
    const y = s[yKey];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
  }
  return points;
}

function renderChartGrid(result: DynoResult): string {
  const primaryTitle = result.mode === 'pull' ? 'Potência (HP) × RPM' : 'Potência (HP) ao longo do teste';
  const primaryX = result.mode === 'pull' ? 'RPM' : 'Tick';
  const primaryAria =
    result.mode === 'pull'
      ? 'Curva de potência em HP versus RPM'
      : 'Potência em HP ao longo dos ticks do teste';
  const secondaryTitle = result.mode === 'pull' ? 'Torque (Nm) × RPM' : 'Temperaturas ao longo do teste';
  const secondaryX = result.mode === 'pull' ? 'RPM' : 'Tick';
  const secondaryAria =
    result.mode === 'pull'
      ? 'Curva de torque em Nm versus RPM'
      : 'Temperaturas de óleo, água e escape ao longo dos ticks';
  return `
    <div class="dyno-chart-grid">
      <figure class="dyno-chart">
        <canvas
          id="dyno-chart-primary"
          class="dyno-chart-canvas"
          width="560"
          height="320"
          role="img"
          aria-label="${escapeHtml(primaryAria)}"
        >${escapeHtml(primaryTitle)}</canvas>
        <figcaption class="hint">${escapeHtml(primaryTitle)} · eixo X: ${escapeHtml(primaryX)}</figcaption>
      </figure>
      <figure class="dyno-chart">
        <canvas
          id="dyno-chart-secondary"
          class="dyno-chart-canvas"
          width="560"
          height="320"
          role="img"
          aria-label="${escapeHtml(secondaryAria)}"
        >${escapeHtml(secondaryTitle)}</canvas>
        <figcaption class="hint">${escapeHtml(secondaryTitle)} · eixo X: ${escapeHtml(secondaryX)}</figcaption>
      </figure>
    </div>`;
}

function renderDynoChartsInto(result: DynoResult, primaryCanvas: HTMLCanvasElement, secondaryCanvas: HTMLCanvasElement): void {
  const samples = result.samples;
  if (result.mode === 'pull') {
    const pullSamples = samples.filter((s) => s.phase === 'pull');
    const curveSamples = pullSamples.length > 0 ? pullSamples : samples;
    drawXYChart(primaryCanvas, samplesToPoints(curveSamples, 'rpm', 'powerHp'), {
      title: 'Potência (HP) × RPM',
      xLabel: 'RPM',
      yLabel: 'Potência (HP)',
      ariaLabel: 'Curva de potência em HP versus RPM',
      color: SERIES_ACCENT,
    });
    drawXYChart(secondaryCanvas, samplesToPoints(curveSamples, 'rpm', 'torqueNm'), {
      title: 'Torque (Nm) × RPM',
      xLabel: 'RPM',
      yLabel: 'Torque (Nm)',
      ariaLabel: 'Curva de torque em Nm versus RPM',
      color: SERIES_BLUE,
    });
    return;
  }

  const hpPoints = samplesToPoints(samples, 'elapsedTicks', 'powerHp');
  drawXYChart(primaryCanvas, hpPoints, {
    title: 'Potência (HP) ao longo do teste',
    xLabel: 'Tick',
    yLabel: 'Potência (HP)',
    ariaLabel: 'Potência em HP ao longo dos ticks',
    color: SERIES_ACCENT,
  });

  const tempSeries: ChartSeries[] = [
    { label: 'Óleo', color: SERIES_ACCENT, points: samplesToPoints(samples, 'elapsedTicks', 'oilTemperatureC') },
    { label: 'Água', color: SERIES_BLUE, points: samplesToPoints(samples, 'elapsedTicks', 'coolantTemperatureC') },
    { label: 'EGT', color: SERIES_RED, points: samplesToPoints(samples, 'elapsedTicks', 'exhaustGasTemperatureC') },
  ];
  // Série extra de rotação só quando não há temperatura (não deve ocorrer); mantém MVP simples.
  if (tempSeries.every((s) => s.points.length === 0)) {
    drawXYChart(secondaryCanvas, samplesToPoints(samples, 'elapsedTicks', 'rpm'), {
      title: 'RPM ao longo do teste',
      xLabel: 'Tick',
      yLabel: 'RPM',
      ariaLabel: 'Rotação ao longo dos ticks',
      color: SERIES_GREEN,
    });
  } else {
    drawMultiXYChart(secondaryCanvas, tempSeries, {
      title: 'Temperaturas ao longo do teste',
      xLabel: 'Tick',
      yLabel: 'Temperatura (°C)',
      ariaLabel: 'Temperaturas de óleo, água e escape ao longo dos ticks',
    });
  }
}

// ---------------------------------------------------------------------------
// Render de resultados
// ---------------------------------------------------------------------------

function renderSummaryRow(labelPtBr: string, value: string, unit = ''): string {
  return `<tr><th scope="row">${escapeHtml(labelPtBr)}</th><td class="value">${escapeHtml(value)}${unit ? ` ${escapeHtml(unit)}` : ''}</td></tr>`;
}

function renderReadingsSummary(result: DynoResult): string {
  const last = result.samples[result.samples.length - 1] ?? null;
  const peaks = result.peaks;

  const rpm = last?.rpm ?? peaks.maxRpm.value;
  const hp = last?.powerHp ?? peaks.peakPower.powerHp;
  const torque = last?.torqueNm ?? peaks.peakTorque.torqueNm;
  const boost = last?.boostBarAbs ?? peaks.maxBoostBarAbs?.value ?? null;
  const afr = last?.afr;
  const oilTemp = last?.oilTemperatureC ?? peaks.maxOilTempC.value;
  const coolantTemp = last?.coolantTemperatureC ?? peaks.maxCoolantC.value;
  const egt = last?.exhaustGasTemperatureC ?? peaks.maxEgtC.value;
  const oilPressure = last?.oilPressureBar ?? peaks.minOilPressure.value;
  const knock = last?.knockIndicator01 ?? peaks.maxKnock01.value;
  const vibration = last?.vibrationMmS ?? peaks.maxVibrationMmS.value;
  const fuelUsedL = last?.fuelUsedL ?? result.fuelUsedL;
  const chargeTemp = last?.chargeTempC;

  const source = last ? 'Última leitura registrada' : 'Picos/agregados (sem amostras)';

  return `
    <table class="dyno-readings-table">
      <caption>${escapeHtml(source)}</caption>
      <tbody>
        ${renderSummaryRow('RPM', fmt(rpm, 0), 'rpm')}
        ${renderSummaryRow('Potência (HP)', fmt(hp, 1), 'HP')}
        ${renderSummaryRow('Torque', fmt(torque, 1), 'Nm')}
        ${renderSummaryRow('Boost', boost == null ? '—' : fmt(boost, 2), boost == null ? '' : 'bar abs')}
        ${renderSummaryRow('AFR', fmt(afr, 2))}
        ${renderSummaryRow('Temp. óleo', fmt(oilTemp, 1), '°C')}
        ${renderSummaryRow('Temp. água', fmt(coolantTemp, 1), '°C')}
        ${renderSummaryRow('EGT', fmt(egt, 1), '°C')}
        ${renderSummaryRow('Pressão de óleo', fmt(oilPressure, 2), 'bar')}
        ${renderSummaryRow('Knock', fmt(knock, 3))}
        ${renderSummaryRow('Vibração', fmt(vibration, 2), 'mm/s')}
        ${renderSummaryRow('Consumo acumulado', fmt(fuelUsedL, 3), 'L')}
        ${renderSummaryRow('Temp. carga', fmt(chargeTemp, 1), '°C')}
      </tbody>
    </table>`;
}

function renderDynoResult(result: DynoResult): string {
  const outcomeCode = result.outcome;
  const outcomeLabel = OUTCOME_LABELS_PTBR[outcomeCode] ?? outcomeCode;
  const peaks = result.peaks;
  const failedEvent =
    result.events.find((e) => e.id === result.primaryFailureEventId) ?? result.events[0] ?? null;

  let failureSection = '';
  if (failedEvent) {
    failureSection = `
      <section class="dyno-failure" aria-labelledby="dyno-failure-h">
        <h4 id="dyno-failure-h" class="dyno-subhead">Motivo de parada / falha</h4>
        ${renderCauseLogEntry(failedEvent)}
      </section>`;
  } else if (result.outcome === 'failed') {
    failureSection = `<div class="notice dyno-failure"><strong>Falha por limite</strong>, mas nenhum evento detalhado foi emitido.</div>`;
  } else if (result.outcome === 'aborted-operator') {
    failureSection = `<div class="notice"><strong>Abortado pelo operador.</strong> Sem evento de falha por limite.</div>`;
  } else if (result.outcome === 'completed') {
    failureSection = `<div class="notice dyno-no-failure">Teste concluído sem falha por limite.</div>`;
  }

  // Eventos adicionais (caso o teste tenha emitido mais que o primeiro)
  const extraEvents = result.events.length > 1 ? result.events.length - 1 : 0;

  return `
    <h3>Resultado</h3>
    <p class="dyno-status dyno-status--${escapeHtml(outcomeCode)}">
      Status: <strong>${escapeHtml(outcomeLabel)}</strong> <code>${escapeHtml(outcomeCode)}</code>
    </p>

    <div class="stat-row dyno-peaks">
      <span class="stat">Pico potência <strong>${fmt(peaks.peakPower.powerHp, 1)} HP</strong></span>
      <span class="stat">RPM no pico <strong>${fmtInt(peaks.peakPower.rpm)} rpm</strong></span>
      <span class="stat">Pico torque <strong>${fmt(peaks.peakTorque.torqueNm, 1)} Nm</strong></span>
      <span class="stat">RPM no pico torque <strong>${fmtInt(peaks.peakTorque.rpm)} rpm</strong></span>
      <span class="stat">Consumo <strong>${fmt(result.fuelUsedL, 3)} L</strong></span>
      <span class="stat">Ticks <strong>${result.totalTicksExecuted}/${result.totalPlannedTicks}</strong></span>
    </div>

    ${renderChartGrid(result)}

    <section class="dyno-readings" aria-labelledby="dyno-readings-h">
      <h4 id="dyno-readings-h" class="dyno-subhead">Leituras</h4>
      ${renderReadingsSummary(result)}
    </section>

    ${failureSection}

    ${extraEvents > 0 ? `<p class="hint">Mais ${extraEvents} evento(s) no log; causa principal exibida acima. Todos os eventos permanecem no resultado.</p>` : ''}

    ${
      result.warnings.length > 0
        ? `<details class="dyno-warnings"><summary>Avisos agregados (${result.warnings.length})</summary><ul>${result.warnings
            .slice(0, 12)
            .map((w) => `<li><code>${escapeHtml(w.code)}</code> ${escapeHtml(w.metric)} · máx ${fmt(w.maxValue, 3)}${w.unit ? ` ${escapeHtml(w.unit)}` : ''}</li>`)
            .join('')}</ul></details>`
        : ''
    }`;
}

function renderRejected(validation: DynoConfigValidation): string {
  const errorCount = validation.issues.filter((i) => i.severity === 'error').length;
  const warningCount = validation.issues.filter((i) => i.severity === 'warning').length;
  const issues =
    validation.issues.length > 0
      ? `<ul class="dyno-issue-list">${validation.issues.map(renderDynoValidationIssue).join('')}</ul>`
      : `<div class="notice">Rejeitado, mas nenhuma issue detalhada foi emitida.</div>`;
  return `
    <h3>Resultado</h3>
    <p class="dyno-status dyno-status--rejected">
      Status: <strong>${escapeHtml(OUTCOME_LABELS_PTBR.rejected)}</strong> <code>rejected</code>
    </p>
    <p class="hint">
      Teste rejeitado antes do tick 0 (gates G1–G7); zero amostras, zero desgaste, montagem intacta.
      ${errorCount} erro(s) · ${warningCount} aviso(s).
    </p>
    ${issues}`;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

export function renderDyno(container: HTMLElement): void {
  let layout: EngineLayout = 'turbo-1.5'; // 1.5L turbo (default)
  let mode: DynoMode = 'pull';
  let assembly: EngineAssemblyState = buildSafeAssembly(layout);
  let engineLoad01: number = DYNO_DEFAULT_COMMON.engineLoad01;
  let dynoFan01: number = DYNO_DEFAULT_COMMON.dynoFan01;
  let screenResult: ScreenResult | null = null;

  let pullValues: PullValues = { pullStartRpm: DYNO_DEFAULT_PULL.pullStartRpm, pullEndRpm: 0, sweepRateRpmPerSec: DYNO_DEFAULT_PULL.sweepRateRpmPerSec };
  let sustainedValues: SustainedValues = {
    holdRpm: DYNO_DEFAULT_SUSTAINED.holdRpm,
    rampTicks: DYNO_DEFAULT_SUSTAINED.rampTicks,
    holdDurationTicks: DYNO_DEFAULT_SUSTAINED.holdDurationTicks,
  };
  let reliabilityValues: ReliabilityValues = {
    cycles: DYNO_DEFAULT_RELIABILITY_CYCLE.cycles,
    cyclePullStartRpm: DYNO_DEFAULT_RELIABILITY_CYCLE.cyclePullStartRpm,
    cyclePullEndRpm: 0,
    sweepRateRpmPerSec: DYNO_DEFAULT_RELIABILITY_CYCLE.sweepRateRpmPerSec,
    holdRpm: DYNO_DEFAULT_RELIABILITY_CYCLE.holdRpm,
    holdTicksPerCycle: DYNO_DEFAULT_RELIABILITY_CYCLE.holdTicksPerCycle,
    idleTicksPerCycle: DYNO_DEFAULT_RELIABILITY_CYCLE.idleTicksPerCycle,
  };

  const resetValuesForAssembly = (): void => {
    const pullEndRpm = buildEffectiveMap(assembly.engine, {}).rpmLimitRpm;
    pullValues = {
      pullStartRpm: DYNO_DEFAULT_PULL.pullStartRpm,
      pullEndRpm,
      sweepRateRpmPerSec: DYNO_DEFAULT_PULL.sweepRateRpmPerSec,
    };
    sustainedValues = {
      holdRpm: DYNO_DEFAULT_SUSTAINED.holdRpm,
      rampTicks: DYNO_DEFAULT_SUSTAINED.rampTicks,
      holdDurationTicks: DYNO_DEFAULT_SUSTAINED.holdDurationTicks,
    };
    reliabilityValues = {
      cycles: DYNO_DEFAULT_RELIABILITY_CYCLE.cycles,
      cyclePullStartRpm: DYNO_DEFAULT_RELIABILITY_CYCLE.cyclePullStartRpm,
      cyclePullEndRpm: pullEndRpm,
      sweepRateRpmPerSec: DYNO_DEFAULT_RELIABILITY_CYCLE.sweepRateRpmPerSec,
      holdRpm: DYNO_DEFAULT_RELIABILITY_CYCLE.holdRpm,
      holdTicksPerCycle: DYNO_DEFAULT_RELIABILITY_CYCLE.holdTicksPerCycle,
      idleTicksPerCycle: DYNO_DEFAULT_RELIABILITY_CYCLE.idleTicksPerCycle,
    };
  };

  resetValuesForAssembly();

  // ----- Leitura de inputs ---------------------------------------------------

  const readNumber = (name: string, fallback: number): number => {
    const el = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (!el) return fallback;
    const raw = el.valueAsNumber;
    return typeof raw === 'number' ? raw : NaN; // validação do core rejeita; nunca corrige silenciosamente
  };

  const buildConfig = (): DynoTestConfig => {
    const common = {
      schemaVersion: 1 as const,
      id: `dyno-ui-${mode}`,
      startCondition: DYNO_DEFAULT_COMMON.startCondition,
      warmupTicks: DYNO_DEFAULT_COMMON.warmupTicks,
      warmupRpm: DYNO_DEFAULT_COMMON.warmupRpm,
      cooldownTicks: DYNO_DEFAULT_COMMON.cooldownTicks,
      idleRpm: DYNO_DEFAULT_COMMON.idleRpm,
      engineLoad01: readNumber('engineLoad01', engineLoad01),
      dynoFan01: readNumber('dynoFan01', dynoFan01),
      sampleStrideTicks: DYNO_DEFAULT_COMMON.sampleStrideTicks,
      mapOverrides: {},
    };
    if (mode === 'pull') {
      return {
        ...common,
        mode: 'pull',
        pullStartRpm: readNumber('pullStartRpm', pullValues.pullStartRpm),
        pullEndRpm: readNumber('pullEndRpm', pullValues.pullEndRpm),
        sweepRateRpmPerSec: readNumber('sweepRateRpmPerSec', pullValues.sweepRateRpmPerSec),
      };
    }
    if (mode === 'sustained') {
      return {
        ...common,
        mode: 'sustained',
        holdRpm: readNumber('holdRpm', sustainedValues.holdRpm),
        rampTicks: sustainedValues.rampTicks,
        holdDurationTicks: readNumber('holdDurationTicks', sustainedValues.holdDurationTicks),
      };
    }
    return {
      ...common,
      mode: 'reliability',
      cycles: readNumber('cycles', reliabilityValues.cycles),
      cyclePullStartRpm: reliabilityValues.cyclePullStartRpm,
      cyclePullEndRpm: reliabilityValues.cyclePullEndRpm,
      sweepRateRpmPerSec: reliabilityValues.sweepRateRpmPerSec,
      holdRpm: readNumber('holdRpm', reliabilityValues.holdRpm),
      holdTicksPerCycle: reliabilityValues.holdTicksPerCycle,
      idleTicksPerCycle: reliabilityValues.idleTicksPerCycle,
    };
  };

  // ----- Validação ------------------------------------------------------------

  const renderValidation = (): void => {
    const target = container.querySelector<HTMLElement>('#dyno-engine-status');
    if (!target) return;

    const engineValidation: ValidationResult = validateAssemblyState(assembly);
    let dynoValidation: DynoConfigValidation | null = null;
    let validationError: string | null = null;
    try {
      dynoValidation = validateDynoConfig(assembly, buildConfig());
    } catch (err) {
      validationError = err instanceof Error ? err.message : String(err);
    }

    const engineErrors = engineValidation.issues.filter((i) => i.severity === 'error').length;
    const engineWarnings = engineValidation.issues.filter((i) => i.severity === 'warning').length;
    const engineInfos = engineValidation.issues.filter((i) => i.severity === 'info').length;
    const dynoErrors = dynoValidation ? dynoValidation.issues.filter((i) => i.severity === 'error').length : 0;
    const dynoWarnings = dynoValidation ? dynoValidation.issues.filter((i) => i.severity === 'warning').length : 0;
    const totalErrors = engineErrors + dynoErrors;
    const totalWarnings = engineWarnings + dynoWarnings;

    const layoutLabel = LAYOUT_LABELS_PTBR[assembly.engine.layout];
    const ok = engineValidation.valid;
    const canStartDyno = engineValidation.canStartDyno;
    const displacementCc = engineValidation.derived.displacementCc;

    const engineIssuesHtml = engineValidation.issues.map(renderEngineValidationIssue).join('');
    const dynoIssuesHtml = dynoValidation ? dynoValidation.issues.map(renderDynoValidationIssue).join('') : '';
    const allIssues = `${engineIssuesHtml}${dynoIssuesHtml}`;
    const issuesSummary =
      totalErrors === 0 && totalWarnings === 0
        ? `<div class="notice dyno-no-failure">Nenhum erro ou aviso bloqueante. <code>issues</code> sem erros.</div>`
        : `<p class="hint">${totalErrors} erro(s) · ${totalWarnings} aviso(s)${engineInfos > 0 ? ` · ${engineInfos} informação(ões)` : ''} · ordenação do core. Somente erros bloqueiam.</p>
           <ul class="dyno-issue-list">${allIssues}</ul>`;

    target.innerHTML = `
      <p class="hint">Motor base: <strong>${escapeHtml(layoutLabel)}</strong> · cilindrada ${fmt(displacementCc, 0)} cc · id <code>${escapeHtml(assembly.engine.id)}</code></p>
      <div class="dyno-status-grid">
        <span class="stat">Válido (<code>valid</code>) <strong class="${ok ? 'dyno-ok' : 'dyno-bad'}">${ok ? 'sim' : 'não'}</strong></span>
        <span class="stat">Pode ir ao dyno (<code>canStartDyno</code>) <strong class="${canStartDyno ? 'dyno-ok' : 'dyno-bad'}">${canStartDyno ? 'sim' : 'não'}</strong></span>
        <span class="stat">Teste liberado (<code>ok</code>) <strong class="${dynoValidation?.ok ? 'dyno-ok' : 'dyno-bad'}">${dynoValidation?.ok ? 'sim' : 'não'}</strong></span>
        <span class="stat">Erros <strong>${totalErrors}</strong></span>
        <span class="stat">Avisos <strong>${totalWarnings}</strong></span>
        <span class="stat">Ticks planejados <strong>${dynoValidation?.totalPlannedTicks == null ? '—' : fmtInt(dynoValidation.totalPlannedTicks)}</strong></span>
      </div>
      ${validationError ? `<div class="notice dyno-blocked"><strong>Validação indisponível.</strong> ${escapeHtml(validationError)}</div>` : ''}
      ${issuesSummary}`;

    // Marcação de acessibilidade por campo (issues do dyno por fieldPath).
    container.querySelectorAll<HTMLInputElement>('input[data-dyno-number]').forEach((input) => {
      const name = input.name;
      const fieldIssues = dynoValidation
        ? dynoValidation.issues.filter((i) => i.fieldPath === name || (i.fieldPath != null && i.fieldPath.endsWith(`.${name}`)))
        : [];
      const hasError = fieldIssues.some((i) => i.severity === 'error');
      input.setAttribute('aria-invalid', hasError ? 'true' : 'false');
    });
  };

  // ----- Resultado ------------------------------------------------------------

  const renderResults = (): void => {
    const target = container.querySelector<HTMLElement>('#dyno-results');
    if (!target) return;
    if (!screenResult) {
      target.innerHTML = `
        <h3>Resultado</h3>
        <div class="notice">
          Nenhum teste rodado. Ajuste o modo e clique em <strong>Rodar teste</strong>.
          A execução é síncrona e determinística: mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado.
        </div>`;
      return;
    }
    if (screenResult.kind === 'rejected') {
      target.innerHTML = renderRejected(screenResult.validation);
      return;
    }
    target.innerHTML = renderDynoResult(screenResult.result);
    // Canvases recém-inseridos; desenhar agora (sem recálculo de sim).
    const primaryCanvas = queryRequired<HTMLCanvasElement>(container, '#dyno-chart-primary');
    const secondaryCanvas = queryRequired<HTMLCanvasElement>(container, '#dyno-chart-secondary');
    renderDynoChartsInto(screenResult.result, primaryCanvas, secondaryCanvas);
  };

  // ----- Campos por modo ------------------------------------------------------

  const renderModeFields = (): void => {
    const target = queryRequired<HTMLElement>(container, '#dyno-mode-fields');
    const R = DYNO_CONFIG_RANGES;
    if (mode === 'pull') {
      target.innerHTML = `
        ${renderNumberField('pullStartRpm', 'Início da varredura (rpm)', pullValues.pullStartRpm, { min: R.testRpmMin, max: R.testRpmMax, step: 50, hint: `Faixa: ${R.testRpmMin}–${R.testRpmMax} rpm.` })}
        ${renderNumberField('pullEndRpm', 'Fim da varredura (rpm)', pullValues.pullEndRpm, { min: R.testRpmMin, max: R.testRpmMax, step: 50, hint: 'Deve ser maior que o início. Default: limitador efetivo.' })}
        ${renderNumberField('sweepRateRpmPerSec', 'Taxa de varredura (rpm/s)', pullValues.sweepRateRpmPerSec, { min: R.sweepRateRpmPerSecMin, max: R.sweepRateRpmPerSecMax, step: 10, hint: `Faixa: ${R.sweepRateRpmPerSecMin}–${R.sweepRateRpmPerSecMax} rpm/s.` })}`;
    } else if (mode === 'sustained') {
      target.innerHTML = `
        ${renderNumberField('holdRpm', 'Rotação sustentada (rpm)', sustainedValues.holdRpm, { min: R.testRpmMin, max: R.testRpmMax, step: 50, hint: `Faixa: ${R.testRpmMin}–${R.testRpmMax} rpm.` })}
        ${renderNumberField('holdDurationTicks', 'Duração do hold (ticks)', sustainedValues.holdDurationTicks, { min: R.minHoldDurationTicks, step: 60, hint: `60 Hz · mínimo ${R.minHoldDurationTicks} ticks · ${fmt(DYNO_DEFAULT_SUSTAINED.holdDurationTicks / 60, 0)} s no default.` })}
        <p class="hint dyno-span">Rampa: ${sustainedValues.rampTicks} ticks (default do contrato). Carga ajustada acima.</p>`;
    } else {
      target.innerHTML = `
        ${renderNumberField('cycles', 'Ciclos', reliabilityValues.cycles, { min: R.cyclesMin, max: R.cyclesMax, step: 1, hint: `Faixa: ${R.cyclesMin}–${R.cyclesMax} ciclos.` })}
        ${renderNumberField('holdRpm', 'Rotação hold (rpm)', reliabilityValues.holdRpm, { min: R.testRpmMin, max: R.testRpmMax, step: 50, hint: `Faixa: ${R.testRpmMin}–${R.testRpmMax} rpm.` })}
        <p class="hint dyno-span">
          Por ciclo (defaults do contrato): pull ${fmtInt(reliabilityValues.cyclePullStartRpm)}→${fmtInt(reliabilityValues.cyclePullEndRpm)} rpm
          · varredura ${fmtInt(reliabilityValues.sweepRateRpmPerSec)} rpm/s
          · hold ${reliabilityValues.holdTicksPerCycle} ticks · idle ${reliabilityValues.idleTicksPerCycle} ticks.
        </p>`;
    }
  };

  const attachNumberListeners = (root: ParentNode): void => {
    root.querySelectorAll<HTMLInputElement>('input[data-dyno-number]').forEach((input) => {
      input.addEventListener('input', () => {
        const name = input.name;
        const raw = input.valueAsNumber; // NaN se vazio/inválido; validação mostra erro
        switch (name) {
          case 'engineLoad01': engineLoad01 = raw; break;
          case 'dynoFan01': dynoFan01 = raw; break;
          case 'pullStartRpm': pullValues.pullStartRpm = raw; break;
          case 'pullEndRpm': pullValues.pullEndRpm = raw; break;
          case 'sweepRateRpmPerSec':
            if (mode === 'reliability') reliabilityValues.sweepRateRpmPerSec = raw;
            else pullValues.sweepRateRpmPerSec = raw;
            break;
          case 'holdRpm':
            if (mode === 'reliability') reliabilityValues.holdRpm = raw;
            else sustainedValues.holdRpm = raw;
            break;
          case 'holdDurationTicks': sustainedValues.holdDurationTicks = raw; break;
          case 'cycles': reliabilityValues.cycles = raw; break;
          default: break;
        }
        renderValidation();
      });
    });
  };

  // ----- Montagem da tela -----------------------------------------------------

  const renderScreen = (): void => {
    container.innerHTML = `
      <div class="screen-head">
        <p class="eyebrow">Dinamômetro</p>
        <h2>Testes determinísticos do motor</h2>
        <p class="lead">
          Rode testes de pull, sustentado ou confiabilidade sobre uma montagem padrão
          segura (1.5L turbo ou 3.0L aspirado). Sem RNG, sem reabastecimento, sem VTEC,
          sem direção; mesmas entradas + mesmos ticks = mesmo resultado. HP/torque aqui
          é correto no Dyno (F2); a Oficina F1 não exibe HP.
        </p>
      </div>

      <section class="panel dyno-section" aria-labelledby="dyno-setup-h">
        <h3 id="dyno-setup-h">Configuração do teste</h3>

        <div class="dyno-setup-grid">
          <fieldset class="dyno-fieldset">
            <legend>Motor base</legend>
            <div class="dyno-choice-list" role="group" aria-label="Motor base">
              ${(['turbo-1.5', 'na-3.0'] as const)
                .map(
                  (option) => `
                <button
                  type="button"
                  class="dyno-choice"
                  data-layout="${option}"
                  aria-pressed="${layout === option ? 'true' : 'false'}"
                >
                  <span class="dyno-choice-title">${escapeHtml(LAYOUT_LABELS_PTBR[option])}</span>
                  <span class="dyno-choice-detail">${option === 'turbo-1.5' ? 'Motor 1.5L com turbo + intercooler + wastegate' : 'Motor 3.0L aspirado (sem turbo)'}</span>
                </button>`,
                )
                .join('')}
            </div>
          </fieldset>

          <fieldset class="dyno-fieldset">
            <legend>Modo de teste</legend>
            <div class="dyno-choice-list" role="group" aria-label="Modo de teste">
              ${(['pull', 'sustained', 'reliability'] as const)
                .map(
                  (option) => `
                <button
                  type="button"
                  class="dyno-choice"
                  data-mode="${option}"
                  aria-pressed="${mode === option ? 'true' : 'false'}"
                >
                  <span class="dyno-choice-title">${escapeHtml(MODE_LABELS_PTBR[option])}</span>
                  <span class="dyno-choice-detail">${escapeHtml(MODE_DESCRIPTIONS_PTBR[option])}</span>
                </button>`,
                )
                .join('')}
            </div>
          </fieldset>
        </div>

        <div class="dyno-mode-fields" id="dyno-mode-fields"></div>

        <div class="dyno-common">
          ${renderNumberField('engineLoad01', 'Carga do motor (0–1)', engineLoad01, { min: DYNO_CONFIG_RANGES.engineLoad01Min, max: DYNO_CONFIG_RANGES.engineLoad01Max, step: 0.05, hint: 'Throttle/carga de bancada; 1 = plena carga.' })}
          ${renderNumberField('dynoFan01', 'Ventilador de bancada (0–1,5)', dynoFan01, { min: DYNO_CONFIG_RANGES.dynoFan01Min, max: DYNO_CONFIG_RANGES.dynoFan01Max, step: 0.05, hint: 'Vazão do ventilador de bancada; 1 = normal.' })}
        </div>

        <div class="dyno-actions">
          <button type="button" id="dyno-run" class="dyno-primary">Rodar teste</button>
          <p class="hint" id="dyno-run-hint">Execução síncrona determinística; nada é gravado na montagem da Oficina.</p>
        </div>
      </section>

      <section class="panel dyno-section" aria-labelledby="dyno-status-h">
        <h3 id="dyno-status-h">Motor base e validação</h3>
        <div id="dyno-engine-status" aria-live="polite"></div>
      </section>

      <section class="panel dyno-section" id="dyno-results" aria-live="polite"></section>
    `;

    renderModeFields();

    // Layout
    container.querySelectorAll<HTMLButtonElement>('button[data-layout]').forEach((button) => {
      button.addEventListener('click', () => {
        const nextLayout: EngineLayout = button.dataset.layout === 'turbo-1.5' ? 'turbo-1.5' : 'na-3.0';
        if (layout === nextLayout) return;
        layout = nextLayout;
        assembly = buildSafeAssembly(layout);
        resetValuesForAssembly();
        renderScreen();
      });
    });

    // Modo
    container.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((button) => {
      button.addEventListener('click', () => {
        const raw = button.dataset.mode;
        const nextMode: DynoMode = raw === 'sustained' ? 'sustained' : raw === 'reliability' ? 'reliability' : 'pull';
        if (mode === nextMode) return;
        mode = nextMode;
        renderScreen();
      });
    });

    // Campos numéricos por modo + comum
    const modeFieldsRoot = queryRequired<HTMLElement>(container, '#dyno-mode-fields');
    attachNumberListeners(modeFieldsRoot);
    const commonRoot = queryRequired<HTMLElement>(container, '.dyno-common');
    attachNumberListeners(commonRoot);

    // Rodar teste
    queryRequired<HTMLButtonElement>(container, '#dyno-run').addEventListener('click', () => {
      const config = buildConfig();
      const run = runDynoTest(assembly, config);
      if ('validation' in run) {
        screenResult = { kind: 'rejected', validation: run.validation };
      } else {
        screenResult = { kind: 'result', result: run.result };
      }
      renderValidation();
      renderResults();
    });

    renderValidation();
    renderResults();
  };

  renderScreen();
}
