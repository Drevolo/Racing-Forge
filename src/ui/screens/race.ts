/**
 * Tela Corrida (F4) — MVP determinístico de gestão/estratégia (somente gestão; sem dirigir).
 *
 * Monta uma `RaceConfig` simples e determinística (pista-semente `RACE_TRACK_COAST_SEED`;
 * 2 carros do jogador + 18 AI de catálogo; motor default seguro turbo 1.5L ou NA 3.0L
 * selecionável; SEM reabastecimento) e executa `runRaceSession` de forma síncrona.
 *
 * Controles do jogador (carIndex 0): ritmo (`RacePaceMode`), modo de motor
 * (`RaceEngineMode`), pit com troca de composto + reparo leve (NUNCA combustível)
 * e motor `turbo-1.5` / `na-3.0`.
 *
 * Resultado: classificação (posição, nome, voltas/tempo/status), pontos 9-6-4-3-2-1
 * (`RACE_POINTS_TOP6`) para quem termina, abandonos com causa completa
 * (o que quebrou / por quê / leitura que causou / limiar / tick / volta / setor /
 * condição ativa), log/eventos resumido e `economyBookingDraft` (rascunho F3;
 * NÃO aplica economia automaticamente; neste MVP o rascunho é só exibido —
 * aplicar exigiria ato explícito com `bookRaceEconomy` + `syncTeamBalanceMirror`).
 *
 * Regras: zero RNG, zero relógio, sem mudar `src/sim/*`/`src/core/*`, sem estilo
 * global. Textos em PT-BR; códigos estáveis da sim exibidos junto. Imports extensionless.
 */
import { getGameState, syncTeamBalanceMirror, updateGameState } from '../../core/state';
import { saveGame } from '../../core/save';
import { bookRaceEconomy, type DriverAttributes } from '../../sim/economy';
import { applyRaceResult, getNextRoundContext, markRoundBooked } from '../../sim/season';
import {
  buildEngineAssembly,
  createDefaultEngineSpec,
  type CausingReading,
  type EngineAssemblyState,
  type EngineLayout,
} from '../../sim/engine';
import {
  RACE_DEFAULT_SAMPLE_STRIDE_TICKS,
  RACE_GRID_SIZE,
  RACE_POINTS_TOP6,
  RACE_TRACK_COAST_SEED,
  RACE_TYRE_COMPOUNDS,
  aiEngineSnapshot,
  aiProfileForIndex,
  derivePaceFactor01,
  runRaceSession,
  type RaceCarEntryInput,
  type RaceCommandInput,
  type RaceCommandRejection,
  type RaceConfig,
  type RaceEngineMode,
  type RaceFailureRuleId,
  type RacePaceMode,
  type RaceResult,
  type RaceResultEntry,
  type RaceTrackDefinition,
  type RaceTyreCompoundId,
  type RaceValidationIssue,
} from '../../sim/race';
import tracksJson from '../../data/tracks.json';

// ---------------------------------------------------------------------------
// Constantes de apresentação (PT-BR; nunca alteram regras da sim)
// ---------------------------------------------------------------------------

const ENGINE_ID = 'race-ui-motor'; // id determinístico (nunca RNG/relógio)
const PLAYER_CAR_INDEX = 0; // controles sempre no carro 0 do jogador
const TANK_CAPACITY_L = 60;
const START_FUEL_L = 60; // combustível de largada; NUNCA reposto na corrida
const CAR_MASS_KG = 750;

const PACE_MODE_LABELS_PTBR: Record<RacePaceMode, string> = {
  attack: 'Ataque (attack)',
  normal: 'Normal (normal)',
  save: 'Poupar (save)',
  'lift-and-coast': 'Lift & coast (lift-and-coast)',
};

const ENGINE_MODE_LABELS_PTBR: Record<RaceEngineMode, string> = {
  aggressive: 'Agressivo (aggressive)',
  standard: 'Padrão (standard)',
  conservative: 'Conservador (conservative)',
};

const TYRE_COMPOUND_LABELS_PTBR: Record<RaceTyreCompoundId, string> = {
  soft: 'Macio (soft)',
  medium: 'Médio (medium)',
  hard: 'Duro (hard)',
};

const LAYOUT_LABELS_PTBR: Record<EngineLayout, string> = {
  'turbo-1.5': '1.5L turbo',
  'na-3.0': '3.0L aspirado',
};

const STATUS_LABELS_PTBR: Record<RaceResultEntry['status'], string> = {
  running: 'Em pista',
  'in-pit': 'No pit',
  finished: 'Terminou',
  retired: 'Abandonou',
  crashed: 'Batida',
};

const COMPARATOR_LABELS_PTBR: Record<CausingReading['comparator'], string> = {
  '>': '>',
  '>=': '≥',
  '<': '<',
  '<=': '≤',
  '==': '=',
  'range-exit': 'fora da faixa',
};

/** Rótulos PT-BR para regras de falha/batida (códigos estáveis exibidos junto). */
const RULE_LABELS_PTBR: Record<string, string> = {
  // --- corrida (F4) ---
  CRASH_LOSS_OF_CONTROL: 'Batida por perda de controle',
  CRASH_BRAKE_DEMAND: 'Batida por perda de frenagem em demanda',
  RACE_BRAKE_SYSTEM_FAILURE: 'Falha de sistema de freio',
  RACE_TYRE_DEPLETED: 'Pneu em 0% (aviso; não abandona sozinho)',
  RACE_FUEL_DEPLETED: 'Tanque vazio (sem reabastecimento)',
  RACE_COMPONENT_FATIGUE: 'Fadiga de componente (caixa/suspensão/chassi/motor)',
  // --- motor herdado F1/F2 ---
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

const VALIDATION_LABELS_PTBR: Record<string, string> = {
  RACE_GRID_SIZE_INVALID: 'Grid com número de carros inválido',
  RACE_DUPLICATE_GRID_POSITION: 'Posição de grid duplicada',
  RACE_DUPLICATE_CAR_INDEX: 'carIndex duplicado',
  RACE_PLAYER_CAR_COUNT_INVALID: 'Número de carros do jogador + AI inválido',
  RACE_DRIVER_VACANCY: 'Piloto não contratado (vaga vazia)',
  RACE_DRIVER_ATTRIBUTES_INVALID: 'Atributos de piloto inválidos',
  RACE_AI_PROFILE_MISSING: 'Perfil AI ausente',
  RACE_AI_ASSEMBLY_FORBIDDEN: 'Assembly de motor proibido para AI',
  RACE_PLAYER_ASSEMBLY_MISSING: 'Assembly de motor do jogador ausente',
  RACE_PLAYER_ENGINE_NOT_RUNNABLE: 'Motor do jogador não pode correr',
  RACE_PLAYER_ENGINE_FAILED_PART: 'Peça crítica com saúde zerada ou falha',
  RACE_ENGINE_SNAPSHOT_INVALID: 'Snapshot de motor inválido',
  RACE_TURBO_SNAPSHOT_MISMATCH: 'Snapshot turbo×NA inconsistente',
  RACE_TRACK_INVALID: 'Pista inválida',
  RACE_TRACK_SECTORS_SUM_MISMATCH: 'Soma dos setores ≠ volta',
  RACE_START_FUEL_INVALID: 'Combustível de largada inválido',
  RACE_SAMPLE_STRIDE_INVALID: 'sampleStrideTicks inválido',
  RACE_CONFIG_OUT_OF_RANGE: 'Config fora da faixa',
};

const TYRE_COMPOUND_IDS = Object.keys(RACE_TYRE_COMPOUNDS) as RaceTyreCompoundId[];

// ---------------------------------------------------------------------------
// Helpers puros (formatação / render; não alteram sim)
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

function fmtUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `$${Math.round(value)}`;
}

function formatRaceTimeSec(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0').replace('.', ',')}`;
}

function queryRequired<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Elemento obrigatório não encontrado: ${selector}`);
  return element;
}

function renderOptions(options: readonly { value: string; label: string }[], selected: string): string {
  return options
    .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
    .join('');
}

function renderField(id: string, labelPtBr: string, controlHtml: string, hint?: string): string {
  const hintId = `${id}-hint`;
  const control = hint ? controlHtml.replace(/^<select\b/, `<select aria-describedby="${hintId}"`) : controlHtml;
  return `
    <div class="dyno-field">
      <label for="${escapeHtml(id)}">${escapeHtml(labelPtBr)}</label>
      ${control}
      ${hint ? `<p class="hint" id="${escapeHtml(hintId)}">${escapeHtml(hint)}</p>` : ''}
    </div>`;
}

// ---------------------------------------------------------------------------
// Montagem determinística da config (nada aqui muda regras; só entradas F4)
// ---------------------------------------------------------------------------

function fallbackAttributes(): DriverAttributes {
  return { pace: 50, consistency: 50, tyreManagement: 50, aggression: 50, technicalFeedback: 50 };
}

function contractedPlayerDrivers(): { id: string | null; namePtBr: string; attributes: DriverAttributes }[] {
  // Lê (não altera) o catálogo F3 determinístico; vaga vazia é rejeitada pela sim.
  const state = getGameState();
  const drivers = state.economy.drivers;
  const pick = (teamCarIndex: 0 | 1): { id: string | null; namePtBr: string; attributes: DriverAttributes } => {
    const contracted = drivers.find((d) => d.driverIndex === teamCarIndex && d.contractId != null);
    const any = drivers.find((d) => d.driverIndex === teamCarIndex);
    const d = contracted ?? any;
    if (!d) {
      return { id: `piloto-${teamCarIndex + 1}`, namePtBr: `Piloto ${teamCarIndex + 1}`, attributes: fallbackAttributes() };
    }
    return { id: d.id, namePtBr: d.namePtBr, attributes: { ...d.attributes } };
  };
  return [pick(0), pick(1)];
}

function safeAssembly(layout: EngineLayout, id: string): EngineAssemblyState {
  // Motor default SEGURO do engine core (1.5L turbo OU 3.0L aspirado); nada é alterado.
  return buildEngineAssembly(createDefaultEngineSpec(layout, id)).state;
}

interface PlayerRaceControls {
  layout: EngineLayout;
  paceMode: RacePaceMode;
  engineMode: RaceEngineMode;
  pitRequested: boolean;
  pitCompound: RaceTyreCompoundId;
  lightRepair: boolean;
}

let lastRaceResult: RaceResult | null = null;
let lastApplyMessage: { kind: 'ok' | 'error'; text: string } | null = null;

function aiAttributes(): DriverAttributes {
  return { pace: 50, consistency: 50, tyreManagement: 50, aggression: 50, technicalFeedback: 50 };
}

function buildRaceConfig(controls: PlayerRaceControls): RaceConfig {
  const layout = controls.layout;
  const players = contractedPlayerDrivers();
  const entries: RaceCarEntryInput[] = [];
  const savedAssembly = getGameState().engineAssembly;
  const useSaved = savedAssembly && savedAssembly.engine.layout === layout;

  // --- carIndex 0: jogador, controles desta tela ---
  const p0 = players[0] ?? { id: 'piloto-1', namePtBr: 'Piloto 1', attributes: fallbackAttributes() };
  const p0Engine = aiEngineSnapshot(layout, 0); // snapshot seguro; layout coerente c/ assembly
  const p0Assembly = useSaved ? savedAssembly : safeAssembly(layout, ENGINE_ID + '-p0');
  entries.push({
    carIndex: 0,
    gridPosition: 1,
    controller: 'player',
    teamCarIndex: 0,
    teamNamePtBr: 'Equipe do Jogador',
    driverNamePtBr: p0.namePtBr,
    driverId: p0.id,
    driverAttributes: p0.attributes,
    aiProfile: null,
    setup: {
      massKg: CAR_MASS_KG,
      paceFactor01: derivePaceFactor01(p0Engine.peakPowerKw, CAR_MASS_KG),
      gripFactor01: 1,
      coolingFactor01: 1,
      brakeCoolingFactor01: 1,
      pitCrewSkill01: 0.5,
    },
    engine: p0Engine,
    engineAssembly: p0Assembly,
    initialTyreCompound: 'medium',
    startFuelL: START_FUEL_L,
    tankCapacityL: TANK_CAPACITY_L,
    initialComponentHealthPercent: {},
    initialPaceMode: 'normal',
    initialEngineMode: 'standard',
  });

  // --- carIndex 1: segundo carro do jogador, sem comandos por UI (base fixa) ---
  const p1 = players[1] ?? { id: 'piloto-2', namePtBr: 'Piloto 2', attributes: fallbackAttributes() };
  const p1Engine = aiEngineSnapshot(layout, 1);
  const p1Assembly = useSaved
    ? { ...savedAssembly, specId: savedAssembly.specId + '-p1', engine: { ...savedAssembly.engine, id: savedAssembly.engine.id + '-p1' } }
    : safeAssembly(layout, ENGINE_ID + '-p1');
  entries.push({
    carIndex: 1,
    gridPosition: 2,
    controller: 'player',
    teamCarIndex: 1,
    teamNamePtBr: 'Equipe do Jogador',
    driverNamePtBr: p1.namePtBr,
    driverId: p1.id,
    driverAttributes: p1.attributes,
    aiProfile: null,
    setup: {
      massKg: CAR_MASS_KG,
      paceFactor01: derivePaceFactor01(p1Engine.peakPowerKw, CAR_MASS_KG),
      gripFactor01: 1,
      coolingFactor01: 1,
      brakeCoolingFactor01: 1,
      pitCrewSkill01: 0.5,
    },
    engine: p1Engine,
    engineAssembly: p1Assembly,
    initialTyreCompound: 'medium',
    startFuelL: START_FUEL_L,
    tankCapacityL: TANK_CAPACITY_L,
    initialComponentHealthPercent: {},
    initialPaceMode: 'normal',
    initialEngineMode: 'standard',
  });

  // --- 18 carros AI determinísticos do catálogo ---
  const aiCount = RACE_GRID_SIZE - 2;
  for (let i = 0; i < aiCount; i++) {
    const engine = aiEngineSnapshot(layout, 2 + i);
    entries.push({
      carIndex: 2 + i,
      gridPosition: 3 + i,
      controller: 'ai',
      teamCarIndex: null,
      teamNamePtBr: `Equipe AI ${i + 1}`,
      driverNamePtBr: `Piloto AI ${i + 1}`,
      driverId: `ai-${i}`,
      driverAttributes: aiAttributes(),
      aiProfile: aiProfileForIndex(i),
      setup: {
        massKg: CAR_MASS_KG,
        paceFactor01: derivePaceFactor01(engine.peakPowerKw, CAR_MASS_KG),
        gripFactor01: 1,
        coolingFactor01: 1,
        brakeCoolingFactor01: 1,
        pitCrewSkill01: 0.5,
      },
      engine: engine,
      engineAssembly: null,
      initialTyreCompound: 'medium',
      startFuelL: START_FUEL_L,
      tankCapacityL: TANK_CAPACITY_L,
      initialComponentHealthPercent: {},
      initialPaceMode: 'normal',
      initialEngineMode: 'standard',
    });
  }

  const state = getGameState();
  const nextRound = getNextRoundContext(state.season);
  const round = nextRound?.roundNumber ?? 1;
  const weekIndex = nextRound?.scheduledWeekIndex ?? state.economy.weekIndex;

  const trackFromSeason = nextRound
    ? ((tracksJson as { tracks: RaceTrackDefinition[] }).tracks.find((t) => t.id === nextRound.trackId) ?? null)
    : null;
  const track: RaceTrackDefinition = trackFromSeason ?? RACE_TRACK_COAST_SEED;

  return {
    schemaVersion: 1,
    id: 'corrida-r' + round + '-y' + state.eraYear + '-w' + weekIndex,
    round,
    seasonYear: state.eraYear,
    weekIndex,
    track,
    entries,
    sampleStrideTicks: RACE_DEFAULT_SAMPLE_STRIDE_TICKS,
    startTickGlobal: state.ticks,
  };
}

function buildPlayerCommands(controls: PlayerRaceControls): Record<number, readonly RaceCommandInput[]> {
  const playerCommands: RaceCommandInput[] = [
    { carIndex: PLAYER_CAR_INDEX, type: 'set-pace', paceMode: controls.paceMode },
    { carIndex: PLAYER_CAR_INDEX, type: 'set-engine-mode', engineMode: controls.engineMode },
  ];
  if (controls.pitRequested) {
    playerCommands.push({
      carIndex: PLAYER_CAR_INDEX,
      type: 'request-pit',
      tyreCompound: controls.pitCompound, // troca de composto
      lightRepair: controls.lightRepair, // reparo leve; SEM reabastecimento (impossível por contrato)
    });
  }
  return { 0: playerCommands }; // comandos aplicados no início do tick 0, em ordem de seq
}

// ---------------------------------------------------------------------------
// Render — resultado
// ---------------------------------------------------------------------------

function ruleLabel(ruleId: string | null | undefined): string {
  if (!ruleId) return '—';
  const label = RULE_LABELS_PTBR[ruleId];
  const safeId = escapeHtml(ruleId);
  return label ? `${escapeHtml(label)} <code>${safeId}</code>` : `<code>${safeId}</code>`;
}

function statusLabel(status: RaceResultEntry['status']): string {
  return STATUS_LABELS_PTBR[status] ?? status;
}

function readingValue(reading: CausingReading): string {
  const unit = reading.unit ? ` ${escapeHtml(reading.unit)}` : '';
  return `<strong>${fmt(reading.value, 3)}</strong>${unit}`;
}

function readingThreshold(reading: CausingReading): string {
  const unit = reading.unit ? ` ${escapeHtml(reading.unit)}` : '';
  const comparator = escapeHtml(COMPARATOR_LABELS_PTBR[reading.comparator] ?? reading.comparator);
  return `${comparator} <strong>${fmt(reading.threshold, 3)}</strong>${unit}`;
}

function renderReading(reading: CausingReading): string {
  return `<code>${escapeHtml(reading.metric)}</code> ${readingValue(reading)} · limiar ${readingThreshold(reading)}`;
}

function entryOf(result: RaceResult, carIndex: number): RaceCarEntryInput | null {
  return result.configSnapshot.entries.find((e) => e.carIndex === carIndex) ?? null;
}

function carLabel(result: RaceResult, carIndex: number): string {
  const e = entryOf(result, carIndex);
  if (!e) return `Carro ${carIndex}`;
  return `${e.teamNamePtBr} · ${e.driverNamePtBr}`;
}

function renderClassification(result: RaceResult): string {
  const rows = result.classification
    .map((c) => {
      const e = entryOf(result, c.carIndex);
      const name = e ? `${escapeHtml(e.teamNamePtBr)} · ${escapeHtml(e.driverNamePtBr)}` : `Carro ${c.carIndex}`;
      const time = c.finished ? formatRaceTimeSec(c.raceTimeSec) : '—';
      const laps = `${c.lapsCompleted}`;
      const points = c.pointsEarned > 0 ? `<strong>${c.pointsEarned}</strong>` : '0';
      const controller = c.controller === 'player' ? 'Jogador' : 'AI';
      return `
        <tr>
          <td>${c.classificationPosition}</td>
          <td>${name}<span class="hint"> ${controller}</span></td>
          <td>${laps}</td>
          <td>${escapeHtml(time)}</td>
          <td>${escapeHtml(statusLabel(c.status))}</td>
          <td>${points}</td>
        </tr>`;
    })
    .join('');

  return `
    <div class="garage-table-wrap">
      <table class="garage-parts-table">
        <caption>Classificação final (posição, nome, voltas/tempo/status, pontos)</caption>
        <thead>
          <tr><th scope="col">Pos.</th><th scope="col">Carro / piloto</th><th scope="col">Voltas</th><th scope="col">Tempo</th><th scope="col">Status</th><th scope="col">Pontos</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderPointsSummary(result: RaceResult): string {
  const points = RACE_POINTS_TOP6.map((p, i) => `<li><strong>${i + 1}º</strong> <span class="value">${p} ponto${p === 1 ? '' : 's'}</span></li>`).join('');
  const earned = result.classification.filter((c) => c.pointsEarned > 0);
  const earnedRows =
    earned.length > 0
      ? earned
          .sort((a, b) => a.classificationPosition - b.classificationPosition)
          .map(
            (c) =>
              `<li><span>${escapeHtml(carLabel(result, c.carIndex))}</span><span class="value">${c.pointsEarned}</span></li>`,
          )
          .join('')
      : '<li><span>Nenhum carro pontuou.</span><span class="value">0</span></li>';
  return `
    <section class="panel" aria-labelledby="race-points-h">
      <h3 id="race-points-h">Pontos 9-6-4-3-2-1</h3>
      <p class="hint">Pontos da era só para quem termina nas primeiras 6 posições. Código: <code>RACE_POINTS_TOP6</code>.</p>
      <div class="split">
        <ul class="points-list">${points}</ul>
        <ul class="plain-list" aria-label="Pontos por carro">${earnedRows}</ul>
      </div>
    </section>`;
}

function renderAbandono(entry: RaceResultEntry, result: RaceResult): string {
  const carEvents = result.events.filter((e) => e.carIndex === entry.carIndex);
  const primary =
    (entry.primaryCauseEventId ? carEvents.find((e) => e.id === entry.primaryCauseEventId) : null) ??
    (entry.retirementRuleId ? [...carEvents].reverse().find((e) => e.ruleId === entry.retirementRuleId) : null) ??
    [...carEvents].reverse().find((e) => e.effects.includes('race-retirement') || e.ruleId.startsWith('CRASH_')) ??
    null;
  const ruleId: RaceFailureRuleId | string | null = entry.retirementRuleId ?? primary?.ruleId ?? null;
  const reading = primary?.causingReading ?? null;
  const title = `${carLabel(result, entry.carIndex)} — ${statusLabel(entry.status)}`;
  const whatBroke = primary ? escapeHtml(primary.whatBroke) : 'Sem evento detalhado emitido.';
  const porque = ruleId ? ruleLabel(ruleId) : '—';
  const leitura = reading ? renderReading(reading) : '—';
  const limiar = reading ? readingThreshold(reading) : '—';
  const tickGlobal = primary ? fmtInt(primary.tick) : '—';
  const tickElapsed = primary ? fmtInt(primary.raceElapsedTicks) : '—';
  const lapNumber = primary ? fmtInt(primary.lapNumber) : '—';
  const sectorIndex = primary ? fmtInt(primary.sectorIndex) : '—';
  const conditionTicks = primary ? fmtInt(primary.conditionActiveTicks) : '—';
  const conditionDuration = primary ? `${fmt(primary.conditionDurationSec, 3)} s` : '—';
  const secondary =
    primary && primary.secondaryReadings.length > 0
      ? `<details class="dyno-secondary-readings"><summary>Leituras secundárias (${primary.secondaryReadings.length})</summary><ul>${primary.secondaryReadings
          .map((r) => `<li>${renderReading(r)}</li>`)
          .join('')}</ul></details>`
      : '';
  const effects =
    primary && primary.effects.length > 0
      ? `<p><strong>Efeitos:</strong> ${primary.effects.map((e) => escapeHtml(e)).join(', ')}</p>`
      : '';
  const idLine = primary ? `<p class="hint"><strong>Evento:</strong> <code>${escapeHtml(primary.id)}</code></p>` : '';

  return `
    <article class="garage-issue garage-issue--error" aria-label="Abandono ${escapeHtml(title)}">
      <h4>${escapeHtml(title)}</h4>
      <p><strong>O que quebrou:</strong> ${whatBroke}</p>
      <p><strong>Por quê:</strong> ${porque}</p>
      <p><strong>Leitura que causou:</strong> ${leitura}</p>
      <p><strong>Limiar:</strong> ${limiar}</p>
      <p><strong>Tick:</strong> global ${tickGlobal} · na corrida ${tickElapsed} · volta ${lapNumber} · setor ${sectorIndex}</p>
      <p><strong>Condição ativa:</strong> ${conditionTicks} ticks · ${escapeHtml(conditionDuration)}</p>
      <p><strong>Progresso:</strong> ${fmt(entry.totalProgressM, 1)} m · voltas ${entry.lapsCompleted}</p>
      ${effects}
      ${idLine}
      ${secondary}
    </article>`;
}

function renderAbandonos(result: RaceResult): string {
  const dnf = result.classification.filter((c) => !c.finished);
  if (dnf.length === 0) return '<p class="notice dyno-no-failure">Nenhum abandono: todos terminaram.</p>';
  return `
    <section class="panel" aria-labelledby="race-dnf-h">
      <h3 id="race-dnf-h">Abandonos com causa (${dnf.length})</h3>
      <p class="hint">O que quebrou / por quê / leitura que causou / limiar / tick. Condição, nunca sorte.</p>
      <div class="garage-failure-list">${dnf.map((c) => renderAbandono(c, result)).join('')}</div>
    </section>`;
}

function renderEventSummary(result: RaceResult): string {
  const counts = new Map<string, number>();
  for (const e of result.events) counts.set(e.ruleId, (counts.get(e.ruleId) ?? 0) + 1);
  const countRows =
    counts.size > 0
      ? [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .map(([ruleId, n]) => `<li><span>${ruleLabel(ruleId)}</span><span class="value">${n}</span></li>`)
          .join('')
      : '<li><span>Sem eventos.</span><span class="value">0</span></li>';

  const recent = result.events.slice(-25);
  const eventRows =
    recent.length > 0
      ? recent
          .map(
            (e) => `
        <tr>
          <td>${fmtInt(e.tick)}</td>
          <td>${escapeHtml(carLabel(result, e.carIndex))}</td>
          <td>${fmtInt(e.lapNumber)}</td>
          <td>${fmtInt(e.sectorIndex)}</td>
          <td>${ruleLabel(e.ruleId)}</td>
          <td><code>${escapeHtml(e.whatBroke)}</code></td>
          <td>${renderReading(e.causingReading)}</td>
        </tr>`,
          )
          .join('')
      : '<tr><td colspan="7">Sem eventos emitidos.</td></tr>';

  return `
    <section class="panel" aria-labelledby="race-events-h">
      <h3 id="race-events-h">Log / eventos resumido</h3>
      <p class="hint">Total ${result.events.length} evento(s). Últimos ${recent.length}. Warnings agregados: ${result.warnings.length}.</p>
      <div class="split">
        <ul class="plain-list" aria-label="Eventos por regra">${countRows}</ul>
        <div class="garage-table-wrap">
          <table class="garage-parts-table">
            <caption>Eventos mais recentes</caption>
            <thead><tr><th scope="col">Tick</th><th scope="col">Carro</th><th scope="col">Volta</th><th scope="col">Setor</th><th scope="col">Regra</th><th scope="col">O que quebrou</th><th scope="col">Leitura</th></tr></thead>
            <tbody>${eventRows}</tbody>
          </table>
        </div>
      </div>
      ${renderWarningsSummary(result)}
    </section>`;
}

function renderWarningsSummary(result: RaceResult): string {
  if (result.warnings.length === 0) return '';
  const recent = result.warnings.slice(0, 20);
  return `
    <details class="dyno-secondary-readings">
      <summary>Warnings agregados (nunca abandonam) — ${result.warnings.length}</summary>
      <ul>
        ${recent
          .map(
            (w) =>
              `<li><code>${escapeHtml(w.code)}</code> carro ${w.carIndex} · <code>${escapeHtml(w.metric)}</code> máx ${fmt(w.maxValue, 3)} ${escapeHtml(w.unit)} · limiar ${fmt(w.threshold, 3)} · tick ${fmtInt(w.firstGlobalTick)}</li>`,
          )
          .join('')}
      </ul>
    </details>`;
}

function renderEconomyDraft(result: RaceResult): string {
  const eco = result.economyBookingDraft;
  const totalConsumables = eco.cars.reduce((acc, c) => acc + c.consumablesUsd, 0);
  const totalPoints = eco.cars.reduce((acc, c) => acc + c.pointsEarned, 0);
  const damageCount = eco.damageAssessmentInputs.length;
  const damageAmount = eco.damageAssessmentInputs.reduce(
    (acc, d) => acc + d.lineItems.reduce((sum, l) => sum + l.amountUsd, 0),
    0,
  );
  const damageBySeverity = new Map<string, number>();
  for (const d of eco.damageAssessmentInputs) damageBySeverity.set(d.severity, (damageBySeverity.get(d.severity) ?? 0) + 1);
  const severityText =
    damageBySeverity.size > 0 ? [...damageBySeverity.entries()].map(([k, v]) => `${escapeHtml(k)} ${v}`).join(' | ') : '-';

  const classificationByTeam = new Map<number, RaceResultEntry>();
  for (const c of result.classification) {
    if (c.controller === 'player' && c.teamCarIndex != null) classificationByTeam.set(c.teamCarIndex, c);
  }

  const carRows = eco.cars
    .map((c) => {
      const cls = classificationByTeam.get(c.carIndex);
      const name = cls ? carLabel(result, cls.carIndex) : `Carro ${c.carIndex}`;
      return `
        <tr>
          <td>${c.carIndex}</td>
          <td>${escapeHtml(name)}</td>
          <td>${c.driverId ? `<code>${escapeHtml(c.driverId)}</code>` : '-'}</td>
          <td>${c.entered ? 'sim' : 'não'}</td>
          <td>${c.finishPosition ?? 'DNF'}</td>
          <td>${c.finished ? 'sim' : 'não'}</td>
          <td>${c.pointsEarned}</td>
          <td>${fmtUsd(c.consumablesUsd)}</td>
        </tr>`;
    })
    .join('');

  const applyMsg = lastApplyMessage
    ? `<p class="hint" style="color:${lastApplyMessage.kind === 'error' ? '#b42318' : '#157347'};"><strong>${lastApplyMessage.kind === 'error' ? 'Erro' : 'OK'}:</strong> ${escapeHtml(lastApplyMessage.text)}</p>`
    : '';

  return `
    <section class="panel" aria-labelledby="race-economy-h">
      <h3 id="race-economy-h">Economia / campeonato (aplicação manual)</h3>
      <p class="hint">
        <code>economyBookingDraft</code> pronto para <code>bookRaceEconomy</code> (F3). Ordem canônica:
        <code>applyRaceResult</code> (F5) -> <code>bookRaceEconomy</code> (F3) -> <code>markRoundBooked</code> (F5) -> salvar.
        Depois feche a semana / avance a rodada na tela Campeonato.
      </p>
      <div class="stat-row">
        <span class="stat">Rodada <strong>${eco.round}</strong></span>
        <span class="stat">Temporada <strong>${eco.seasonYear}</strong></span>
        <span class="stat">Semana <strong>${eco.weekIndex}</strong></span>
        <span class="stat">Carros <strong>${eco.cars.length}</strong></span>
      </div>
      <div class="stat-row">
        <span class="stat">Pontos (equipe) <strong>${totalPoints}</strong></span>
        <span class="stat">Consumíveis <strong>${fmtUsd(totalConsumables)}</strong></span>
        <span class="stat">Avaliações de dano <strong>${damageCount}</strong></span>
        <span class="stat">Dano estimado <strong>${fmtUsd(damageAmount)}</strong></span>
      </div>
      <p class="hint">Dano por severidade: ${severityText}. Sem reabastecimento.</p>
      <div class="garage-toolbar">
        <button type="button" id="race-apply-result" class="garage-primary">Aplicar resultado na carreira</button>
      </div>
      ${applyMsg}
      <div class="garage-table-wrap">
        <table class="garage-parts-table">
          <caption>Carros do jogador no draft (por teamCarIndex)</caption>
          <thead>
            <tr><th scope="col">#</th><th scope="col">Carro</th><th scope="col">Piloto</th><th scope="col">Inscrito</th><th scope="col">Posição</th><th scope="col">Terminou</th><th scope="col">Pontos</th><th scope="col">Consumíveis</th></tr>
          </thead>
          <tbody>${carRows}</tbody>
        </table>
      </div>
    </section>`;
}

function renderSummary(result: RaceResult): string {
  const finishers = result.classification.filter((c) => c.finished);
  const dnf = result.classification.length - finishers.length;
  const winner = result.winnerCarIndex != null ? carLabel(result, result.winnerCarIndex) : '—';
  const playerResults = result.classification.filter((c) => c.controller === 'player');
  const playerPoints = playerResults.reduce((acc, c) => acc + c.pointsEarned, 0);
  return `
    <section class="panel" aria-labelledby="race-summary-h">
      <h3 id="race-summary-h">Resumo</h3>
      <div class="stat-row">
        <span class="stat">Resultado <strong>${result.outcome === 'completed' ? 'Concluída' : 'Tempo esgotado'}</strong></span>
        <span class="stat">Vencedor <strong>${escapeHtml(winner)}</strong></span>
        <span class="stat">Terminaram <strong>${finishers.length}</strong></span>
        <span class="stat">Abandonos <strong>${dnf}</strong></span>
      </div>
      <div class="stat-row">
        <span class="stat">Pista <strong>${escapeHtml(result.trackId)}</strong></span>
        <span class="stat">Ticks <strong>${fmtInt(result.totalTicksExecuted)}</strong></span>
        <span class="stat">Tempo total <strong>${fmt(result.totalTicksExecuted / 60, 1)} s</strong></span>
        <span class="stat">Pontos jogador <strong>${playerPoints}</strong></span>
      </div>
      <p class="hint">
        Grid de ${result.classification.length} carros (2 jogador + ${result.classification.length - 2} AI).
        Corrida síncrona determinística; mesmas entradas + mesmos comandos + mesmos ticks = mesmo resultado.
      </p>
    </section>`;
}

function renderRejectedCommands(rejected: readonly RaceCommandRejection[]): string {
  if (rejected.length === 0) return '';
  return `
    <section class="panel" aria-labelledby="race-rejected-h">
      <h3 id="race-rejected-h">Comandos rejeitados (${rejected.length})</h3>
      <ul class="plain-list">
        ${rejected
          .map(
            (r) =>
              `<li><span><code>${escapeHtml(r.code)}</code> carro ${r.carIndex} seq ${r.seq}</span><span class="value">tick ${fmtInt(r.tick)}</span></li>`,
          )
          .join('')}
      </ul>
    </section>`;
}

function renderRaceResult(result: RaceResult): string {
  const commands = result.commandLog
    .map((c) => `<li><code>${escapeHtml(c.type)}</code> carro ${c.carIndex} seq ${c.seq}</li>`)
    .join('');
  return `
    ${renderSummary(result)}
    ${renderClassification(result)}
    ${renderPointsSummary(result)}
    ${renderAbandonos(result)}
    ${renderEconomyDraft(result)}
    ${renderEventSummary(result)}
    ${renderRejectedCommands(result.rejectedCommands)}
    <details class="dyno-secondary-readings">
      <summary>Comandos aceitos (${result.commandLog.length})</summary>
      <ul>${commands || '<li>Nenhum comando.</li>'}</ul>
    </details>
    <p class="hint">Reprodutibilidade: resultado = f(config, comandos); config id <code>${escapeHtml(result.configSnapshot.id)}</code>.</p>`;
}

function renderValidation(issues: readonly RaceValidationIssue[], configId: string, validatedAtStartTick: number): string {
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  const renderIssue = (issue: RaceValidationIssue): string => {
    const label = VALIDATION_LABELS_PTBR[issue.code] ?? issue.code;
    const params = Object.entries(issue.messageParams ?? {})
      .map(([k, v]) => `${escapeHtml(k)}=${escapeHtml(String(v))}`)
      .join(' · ');
    const value = issue.value == null ? '—' : escapeHtml(String(issue.value));
    const unit = issue.unit ? ` ${escapeHtml(issue.unit)}` : '';
    return `
      <li class="dyno-issue dyno-issue--${issue.severity === 'error' ? 'error' : 'warning'}">
        <div class="dyno-issue-head">
          <span class="dyno-issue-severity">${issue.severity === 'error' ? 'Erro' : 'Aviso'}</span>
          <span class="dyno-issue-label">${escapeHtml(label)}</span>
          <code class="dyno-issue-code">${escapeHtml(issue.code)}</code>
        </div>
        <div class="dyno-issue-meta">
          carro ${issue.carIndex ?? '—'} · campo ${issue.fieldPath ? escapeHtml(issue.fieldPath) : '—'}
        </div>
        <div class="dyno-issue-detail">valor: <strong>${value}</strong>${unit}${params ? ` · ${params}` : ''}</div>
      </li>`;
  };
  return `
    <section class="panel" aria-labelledby="race-validation-h">
      <h3 id="race-validation-h">Corrida rejeitada nos gates</h3>
      <p class="hint">Config <code>${escapeHtml(configId)}</code> · tick ${fmtInt(validatedAtStartTick)}. Rejeição antes do tick 0; nada foi simulado.</p>
      <div class="stat-row">
        <span class="stat">Erros <strong>${errors.length}</strong></span>
        <span class="stat">Avisos <strong>${warnings.length}</strong></span>
      </div>
      <ul class="garage-issue-list">${issues.map(renderIssue).join('') || '<li>Sem issues.</li>'}</ul>
    </section>`;
}

function renderRuntimeError(message: string): string {
  return `
    <section class="panel" aria-labelledby="race-error-h">
      <h3 id="race-error-h">Erro ao simular</h3>
      <p class="notice">${escapeHtml(message)}</p>
      <p class="hint">Nenhuma economia foi aplicada. Ajuste as opções e tente novamente.</p>
    </section>`;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

function paceOptions(): { value: string; label: string }[] {
  return (Object.keys(PACE_MODE_LABELS_PTBR) as RacePaceMode[]).map((value) => ({ value, label: PACE_MODE_LABELS_PTBR[value] }));
}

function engineModeOptions(): { value: string; label: string }[] {
  return (Object.keys(ENGINE_MODE_LABELS_PTBR) as RaceEngineMode[]).map((value) => ({
    value,
    label: ENGINE_MODE_LABELS_PTBR[value],
  }));
}

function tyreOptions(): { value: string; label: string }[] {
  return TYRE_COMPOUND_IDS.map((value) => ({ value, label: TYRE_COMPOUND_LABELS_PTBR[value] }));
}

function layoutOptions(): { value: string; label: string }[] {
  return (Object.keys(LAYOUT_LABELS_PTBR) as EngineLayout[]).map((value) => ({ value, label: LAYOUT_LABELS_PTBR[value] }));
}

function paceModeOf(value: string): RacePaceMode {
  if (value === 'attack' || value === 'normal' || value === 'save' || value === 'lift-and-coast') return value;
  return 'normal';
}

function engineModeOf(value: string): RaceEngineMode {
  if (value === 'aggressive' || value === 'standard' || value === 'conservative') return value;
  return 'standard';
}

function tyreCompoundOf(value: string): RaceTyreCompoundId {
  if (value === 'soft' || value === 'medium' || value === 'hard') return value;
  return 'medium';
}

function layoutOf(value: string): EngineLayout {
  return value === 'na-3.0' ? 'na-3.0' : 'turbo-1.5';
}

function syncPitButton(button: HTMLButtonElement): void {
  const pitRequested = button.getAttribute('aria-pressed') === 'true';
  button.textContent = pitRequested ? 'Pit solicitado (cancelar)' : 'Solicitar pit';
}

function wireApplyResult(resultEl: HTMLElement): void {
  const btn = resultEl.querySelector<HTMLButtonElement>('#race-apply-result');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!lastRaceResult) {
      lastApplyMessage = { kind: 'error', text: 'Nenhum resultado de corrida para aplicar.' };
      resultEl.innerHTML = '<p class="hint">Nenhum resultado para aplicar.</p>';
      return;
    }
    const result = lastRaceResult;
    const state = getGameState();
    const season = state.season;

    const applied = applyRaceResult(season, result);
    if (!applied.ok) {
      lastApplyMessage = { kind: 'error', text: `applyRaceResult falhou: ${applied.issue.code}` };
      resultEl.innerHTML = renderRaceResult(result);
      wireApplyResult(resultEl);
      return;
    }

    const ecoInput = {
      round: result.economyBookingDraft.round,
      seasonYear: result.economyBookingDraft.seasonYear,
      weekIndex: result.economyBookingDraft.weekIndex,
      cars: result.economyBookingDraft.cars,
      damageAssessmentInputs: result.economyBookingDraft.damageAssessmentInputs,
    };
    const booked = bookRaceEconomy(state.economy, ecoInput, state.ticks);
    if (!booked.ok) {
      lastApplyMessage = { kind: 'error', text: `bookRaceEconomy falhou: ${booked.issue.code}` };
      resultEl.innerHTML = renderRaceResult(result);
      wireApplyResult(resultEl);
      return;
    }

    const marked = markRoundBooked(applied.state, result.round);
    if (!marked.ok) {
      lastApplyMessage = { kind: 'error', text: `markRoundBooked falhou: ${marked.issue.code}` };
      resultEl.innerHTML = renderRaceResult(result);
      wireApplyResult(resultEl);
      return;
    }

    updateGameState((s) => syncTeamBalanceMirror({
      ...s,
      season: marked.state,
      economy: booked.state,
      raceSession: null,
    }));
    try { saveGame(getGameState()); } catch { /* ambiente sem localStorage */ }

    lastApplyMessage = {
      kind: 'ok',
      text: `Resultado aplicado (rodada ${result.round}). Economia lançada e rodada marcada como reservada. Feche a semana/avance a rodada na tela Campeonato.`,
    };
    resultEl.innerHTML = renderRaceResult(result);
    wireApplyResult(resultEl);
  });
}

export function renderRace(container: HTMLElement): void {
  container.innerHTML = `
    <div class="screen-head">
      <p class="eyebrow">Corrida</p>
      <h2>Gestão por ticks — F4 MVP</h2>
      <p class="lead">
        Somente gestão/estratégia: sem dirigir. Corrida síncrona determinística de
        ${RACE_GRID_SIZE} carros (2 do jogador + ${RACE_GRID_SIZE - 2} IA); sem reabastecimento;
        pit = troca de composto + reparo leve; pontos 9-6-4-3-2-1 para quem termina.
      </p>
    </div>

    <form class="panel garage-section" id="race-form" aria-label="Configuração e comandos da corrida">
      <h3>Comandos por piloto — carro ${PLAYER_CAR_INDEX}</h3>
      <p class="hint" id="race-context"></p>
      <p class="hint">Comandos iniciais aplicados no tick 0 para o carro ${PLAYER_CAR_INDEX}. O carro 1 do jogador usa setup base fixo (MVP).</p>

      <div class="dyno-setup-grid">
        ${renderField(
          'race-pace',
          'Ritmo',
          `<select class="garage-input" id="race-pace" name="paceMode">${renderOptions(paceOptions(), 'normal')}</select>`,
        )}
        ${renderField(
          'race-engine-mode',
          'Modo motor',
          `<select class="garage-input" id="race-engine-mode" name="engineMode">${renderOptions(engineModeOptions(), 'standard')}</select>`,
          'boost/mistura por mapa fixo; no NA o offset de boost é ignorado.',
        )}
        ${renderField(
          'race-layout',
          'Motor',
          `<select class="garage-input" id="race-layout" name="layout">${renderOptions(layoutOptions(), 'turbo-1.5')}</select>`,
          'motor default seguro via engine core.',
        )}
        ${renderField(
          'race-pit-compound',
          'Composto no pit',
          `<select class="garage-input" id="race-pit-compound" name="pitCompound">${renderOptions(tyreOptions(), 'medium')}</select>`,
        )}
      </div>

      <div class="dyno-fieldset">
        <label for="race-light-repair">
          <input type="checkbox" id="race-light-repair" name="lightRepair" />
          Reparo leve no pit (freios/suspensão/chassi; motor NÃO é reparado; sem reabastecimento)
        </label>
      </div>

      <div class="garage-toolbar">
        <button type="button" id="race-pit-button" data-race-pit aria-pressed="false">Solicitar pit</button>
        <button type="button" id="race-run-button" class="garage-primary" data-race-run>Simular corrida</button>
      </div>
      <p class="hint">Pit (quando solicitado): troca de composto + reparo leve opcional; nunca combustível. Entra no próximo cruzamento de linha.</p>
    </form>

    <div id="race-result" aria-live="polite" aria-label="Resultado da corrida">
      <p class="hint">Configure ritmo, modo motor, motor e pit; depois clique em “Iniciar/Simular corrida”.</p>
    </div>
  `;

  const initialCtx = container.querySelector<HTMLElement>('#race-context');
  if (initialCtx) {
    const st0 = getGameState();
    const nr0 = getNextRoundContext(st0.season);
    const trackName0 = nr0
      ? (((tracksJson as { tracks: RaceTrackDefinition[] }).tracks.find((t) => t.id === nr0.trackId)?.namePtBr) ?? nr0.trackId)
      : (RACE_TRACK_COAST_SEED.namePtBr ?? RACE_TRACK_COAST_SEED.id);
    initialCtx.textContent = nr0
      ? `Próxima rodada: ${nr0.roundNumber}/${st0.season.calendar.length} · ${trackName0} · semana ${nr0.scheduledWeekIndex}. Simule e depois aplique o resultado.`
      : `Simulação livre (temporada não iniciada ou sem rodada pendente) · pista ${trackName0} · semana economia ${st0.economy.weekIndex}.`;
  }

  let pitRequested = false;

  const pitButton = queryRequired<HTMLButtonElement>(container, '[data-race-pit]');
  pitButton.addEventListener('click', () => {
    pitRequested = !pitRequested;
    pitButton.setAttribute('aria-pressed', pitRequested ? 'true' : 'false');
    syncPitButton(pitButton);
  });

  const runButton = queryRequired<HTMLButtonElement>(container, '[data-race-run]');
  runButton.addEventListener('click', () => {
    const resultEl = queryRequired<HTMLElement>(container, '#race-result');
    const pace = queryRequired<HTMLSelectElement>(container, '#race-pace').value;
    const engineMode = queryRequired<HTMLSelectElement>(container, '#race-engine-mode').value;
    const layout = queryRequired<HTMLSelectElement>(container, '#race-layout').value;
    const pitCompound = queryRequired<HTMLSelectElement>(container, '#race-pit-compound').value;
    const lightRepair = queryRequired<HTMLInputElement>(container, '#race-light-repair').checked;

    const controls: PlayerRaceControls = {
      layout: layoutOf(layout),
      paceMode: paceModeOf(pace),
      engineMode: engineModeOf(engineMode),
      pitRequested,
      pitCompound: tyreCompoundOf(pitCompound),
      lightRepair,
    };

    try {
      const config = buildRaceConfig(controls);
      const outcome = runRaceSession(config, buildPlayerCommands(controls));
      if ('validation' in outcome) {
        lastRaceResult = null;
        lastApplyMessage = null;
        resultEl.innerHTML = renderValidation(outcome.validation.issues, outcome.validation.configId, outcome.validation.validatedAtStartTick);
      } else {
        lastRaceResult = outcome.result;
        lastApplyMessage = null;
        resultEl.innerHTML = renderRaceResult(outcome.result);
        wireApplyResult(resultEl);

        const ctx = container.querySelector<HTMLElement>('#race-context');
        if (ctx) {
          const st = getGameState();
          const nr = getNextRoundContext(st.season);
          const trackName = lastRaceResult.trackId;
          const roundLabel = nr ? `Próxima rodada pendente: ${nr.roundNumber}/${st.season.calendar.length}` : 'Sem rodada pendente no campeonato';
          ctx.textContent = `${roundLabel} · pista ${trackName} · rodada simulada ${lastRaceResult.round} · ticks ${lastRaceResult.totalTicksExecuted}. Resultado pronto para aplicação manual.`;
        }
        resultEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resultEl.innerHTML = renderRuntimeError(message);
    }
  });
}
