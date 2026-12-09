/**
 * Tela Equipe & Financeiro (F3) — economia / staff / P&D / fabricação.
 *
 * Consome SOMENTE a API pública determinística `src/sim/economy`
 * (`createEconomyState`, `closeWeek`, `hirePerson`, `terminateContract`,
 * `startRnDProject`, `cancelRnDProject`, `placeManufacturingOrder`,
 * `getStaffEffectSnapshot`, `getRnDProjectAvailability`, catálogos
 * `STAFF_OFFER_CATALOGUE`, `DRIVER_OFFER_CATALOGUE`, `RND_PROJECT_CATALOG_MVP`,
 * `MANUFACTURING_OFFERS`, `SPONSOR_OFFER_CATALOGUE`…) e os helpers puros de
 * `src/core/state` (`syncTeamBalanceMirror`). Nenhuma regra de produto,
 * fórmula ou valor é inventado na UI; rejeições (`ok:false`) exibem o
 * `issue.code` com rótulo PT-BR.
 *
 * O app atual não expõe um store global `getGameState/updateGameState`
 * (src/ui/app.ts guarda o `GameState` no fechamento de `mountApp`, e esta
 * tela não pode alterar `src/core` nem `src/ui/app.ts`). Por isso a tela
 * mantém um `GameState` local determinístico no módulo e aplica as mudanças
 * de economia no molde puro exigido:
 *
 *   updateGameState((s) => syncTeamBalanceMirror({ ...s, economy: newEconomy }))
 *
 * Sem RNG, sem `Date`, sem `performance.now`; `tick` passado às APIs é o
 * `weekIndex` corrente (carimbo apenas; não participa de contas — F3 §0 M2).
 * PT-BR. DOM simples. Tudo em `src/ui/screens/team.ts`.
 */
import {
  DRIVER_OFFER_CATALOGUE,
  FOUNDING_CONTRACT_DURATION_WEEKS,
  MANUFACTURING_OFFERS,
  MAX_ACTIVE_MANUFACTURING_ORDERS,
  MAX_ACTIVE_RND_PROJECTS,
  MAX_DRIVERS,
  RND_PROJECT_CATALOG_MVP,
  STAFF_OFFER_CATALOGUE,
  cancelRnDProject,
  closeWeek,
  effectiveManufacturingDurationWeeks,
  effectiveRnDDurationWeeks,
  getPartDefinition,
  getRnDProjectAvailability,
  getStaffEffectSnapshot,
  hasCompletedProject,
  hirePerson,
  isInsolvent,
  placeManufacturingOrder,
  startRnDProject,
  terminateContract,
  type Contract,
  type Driver,
  type DriverOffer,
  type EconomyIssueCode,
  type EconomyState,
  type LedgerCauseCode,
  type LedgerEntry,
  type ManufacturingOrder,
  type PartManufacturingOffer,
  type RnDProjectAvailability,
  type RnDProjectDefinition,
  type RnDProjectInstance,
  type StaffEffectSnapshot,
  type StaffMember,
  type StaffOffer,
  type StaffRole,
  type WeekCloseSummary,
} from '../../sim/economy';
import type { PartSlotId } from '../../sim/engine';
import { getGameState, syncTeamBalanceMirror, updateGameState, type GameState } from '../../core/state';

// ---------------------------------------------------------------------------
// Constantes de apresentação (PT-BR; nunca alteram regras da sim)
// ---------------------------------------------------------------------------

const LEDGER_PREVIEW_COUNT = 12;

const ROLE_LABELS_PTBR: Record<StaffRole, string> = {
  'engineering-chief': 'Chefe de engenharia',
  mechanic: 'Mecânico',
  strategist: 'Estrategista',
  aerodynamicist: 'Aerodinâmica',
};

const AVAILABILITY_LABELS_PTBR: Record<RnDProjectAvailability, string> = {
  locked: 'Bloqueado',
  available: 'Disponível',
  'in-progress': 'Em andamento',
  completed: 'Concluído',
};

const CATEGORY_LABELS_PTBR: Record<RnDProjectDefinition['category'], string> = {
  material: 'Material',
  part: 'Peça',
  manufacturing: 'Fabricação',
  setup: 'Acerto',
  'chassis-aero': 'Chassi / aerodinâmica',
};

const CAUSE_LABELS_PTBR: Record<LedgerCauseCode, string> = {
  'initial-funding': 'Fundação inicial',
  'salary-staff-weekly': 'Salário de staff (semanal)',
  'salary-driver-weekly': 'Salário de piloto (semanal)',
  'facility-weekly': 'Instalação/manutenção (semanal)',
  'logistics-weekly': 'Logística (semanal)',
  'admin-weekly': 'Administração (semanal)',
  'signing-fee': 'Taxa de assinatura',
  severance: 'Rescisão',
  'rnd-project-start': 'Início de projeto de P&D',
  'manufacturing-order': 'Pedido de fabricação',
  'race-entry-fee': 'Taxa de entrada em corrida',
  'race-consumables': 'Consumíveis de corrida',
  'race-prize': 'Prêmio de corrida',
  'sponsor-base-weekly': 'Patrocínio base (semanal)',
  'sponsor-per-race': 'Patrocínio por corrida',
  'sponsor-objective': 'Objetivo de patrocinador',
  'championship-prize': 'Prêmio de campeonato',
  'repair-damage': 'Reparo de dano',
  'dyno-test': 'Custo de bancada (dyno)',
};

const ISSUE_LABELS_PTBR: Record<EconomyIssueCode, string> = {
  'economy-insufficient-funds': 'Saldo insuficiente para concluir esta ação.',
  'economy-invalid-amount': 'Valor inválido (inteiro e dentro dos limites exigidos).',
  'economy-invalid-week': 'Semana ou duração inválida (inteiro ≥ 1 quando aplicável).',
  'economy-invalid-attribute': 'Atributo inválido para esta operação.',
  'economy-person-not-found': 'Pessoa ou oferta de catálogo não encontrada.',
  'economy-contract-not-found': 'Contrato ativo não encontrado.',
  'economy-duplicate-active-contract': 'Já existe contrato ativo para esta pessoa.',
  'economy-role-capacity-exceeded': 'Capacidade deste papel já foi atingida.',
  'economy-driver-capacity-exceeded': `Vagas de piloto esgotadas (máximo ${MAX_DRIVERS}); vaga já ocupada.`,
  'economy-project-not-found': 'Projeto de P&D não encontrado.',
  'economy-project-prerequisite-not-met': 'Pré-requisito ainda não cumprido (projeto ou capacidade faltante).',
  'economy-project-already-completed': 'Projeto já concluído; não pode reiniciar.',
  'economy-project-already-in-progress': 'Projeto já está em andamento.',
  'economy-rnd-slot-unavailable': `Slots de P&D indisponíveis (máximo ${MAX_ACTIVE_RND_PROJECTS} em andamento).`,
  'economy-part-not-unlocked': 'Peça ainda não desbloqueada.',
  'economy-part-definition-not-found': 'Definição de peça não encontrada.',
  'economy-manufacturing-slot-unavailable': `Slots de fabricação indisponíveis (máximo ${MAX_ACTIVE_MANUFACTURING_ORDERS} em andamento).`,
  'economy-order-not-found': 'Pedido de fabricação não encontrado.',
  'economy-damage-assessment-not-found': 'Avaliação de dano não encontrada.',
  'economy-damage-assessment-not-pending': 'Avaliação de dano não está pendente.',
  'economy-sponsor-capacity-exceeded': 'Capacidade de patrocinadores atingida.',
  'economy-race-already-booked': 'Corrida já reservada.',
  'economy-championship-already-booked': 'Campeonato já reservado.',
  'economy-points-mismatch': 'Pontos divergem da tabela da era.',
  'economy-week-mismatch': 'Semana informada diverge da semana atual.',
  'economy-invalid-position': 'Posição inválida.',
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

// ---------------------------------------------------------------------------
// Estado local da tela + atualização pura (molde updateGameState + M8)
// ---------------------------------------------------------------------------

let lastCloseSummary: WeekCloseSummary | null = null;

/** Aplica nova economia + espelho `team.balance` (`syncTeamBalanceMirror`, M8). */
function applyEconomy(newEconomy: EconomyState): void {
  updateGameState((s: GameState) => syncTeamBalanceMirror({ ...s, economy: newEconomy }));
}

function economy(): EconomyState {
  return getGameState().economy;
}

/** Tick carimbo (nunca entra em contas); derivado da semana corrente. */
function currentTick(): number {
  return economy().weekIndex;
}

// ---------------------------------------------------------------------------
// Formatação / escape (puras; apresentação apenas)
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

/** USD inteiro com agrupamento de milhar (determinístico; sem float). */
function formatUsd(value: number): string {
  const integer = Number.isFinite(value) ? Math.trunc(value) : 0;
  const sign = integer < 0 ? '-' : '';
  let rest = String(Math.abs(integer));
  const parts: string[] = [];
  while (rest.length > 3) {
    parts.unshift(rest.slice(-3));
    rest = rest.slice(0, -3);
  }
  parts.unshift(rest);
  return `${sign}US$ ${parts.join('.')}`;
}

function formatSignedUsd(value: number): string {
  if (value > 0) return `+${formatUsd(value)}`;
  return formatUsd(value);
}

function weeksLabel(n: number): string {
  const safe = Math.max(0, Math.trunc(n));
  return safe === 1 ? '1 semana' : `${safe} semanas`;
}

function parseDurationWeeks(raw: string): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function friendlyIssue(code: EconomyIssueCode): string {
  return ISSUE_LABELS_PTBR[code] ?? `Erro na economia (${code}).`;
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

interface Feedback {
  kind: 'error' | 'success';
  text: string;
  code?: EconomyIssueCode;
}

function renderFeedback(feedback: Feedback | null): string {
  if (!feedback) return '<div id="team-feedback" class="team-feedback" aria-live="polite"></div>';
  if (feedback.kind === 'error') {
    return `
      <div id="team-feedback" class="notice team-feedback team-feedback--error" role="alert" aria-live="assertive">
        <strong>${escapeHtml(feedback.text)}</strong>
        ${feedback.code ? ` <code class="team-issue-code">${escapeHtml(feedback.code)}</code>` : ''}
      </div>`;
  }
  return `<div id="team-feedback" class="notice team-feedback team-feedback--success" role="status" aria-live="polite">${escapeHtml(feedback.text)}</div>`;
}

function errorFeedback(code: EconomyIssueCode): Feedback {
  return { kind: 'error', code, text: friendlyIssue(code) };
}

// ---------------------------------------------------------------------------
// Contratos: ajudantes de leitura
// ---------------------------------------------------------------------------

function staffPerson(contractId: string): StaffMember | null {
  return economy().staff.find((p) => p.contractId === contractId) ?? null;
}

function driverPerson(contractId: string): Driver | null {
  return economy().drivers.find((p) => p.contractId === contractId) ?? null;
}

function personNameForContract(contract: Contract): string {
  if (contract.kind === 'driver') return driverPerson(contract.id)?.namePtBr ?? contract.personId;
  return staffPerson(contract.id)?.namePtBr ?? contract.personId;
}

function weeksRemaining(contract: Contract): number {
  return Math.max(0, contract.endWeekIndexExclusive - economy().weekIndex);
}

function activeContracts(kind: Contract['kind']): Contract[] {
  return economy().contracts.filter((c) => c.kind === kind && c.status === 'active');
}

function activeRnDCount(): number {
  return economy().rndInstances.filter((i) => i.status === 'in-progress').length;
}

function activeManufacturingCount(): number {
  return economy().manufacturingOrders.filter((o) => o.status === 'in-progress').length;
}

function activeManufacturingOrders(): ManufacturingOrder[] {
  return economy().manufacturingOrders.filter((o) => o.status === 'in-progress');
}

// ---------------------------------------------------------------------------
// Blocos de render: Financeiro
// ---------------------------------------------------------------------------

function renderFinance(): string {
  const eco = economy();
  const insolvent = isInsolvent(eco);
  return `
    <section class="panel team-panel team-finance" aria-labelledby="team-finance-h">
      <div class="team-panel-head">
        <h3 id="team-finance-h">Financeiro</h3>
        <span class="tag team-status-tag ${insolvent ? 'team-status--danger' : 'team-status--ok'}">
          ${insolvent ? 'Insolvente' : 'Solvente'}
        </span>
      </div>
      <ul class="plain-list">
        <li><span>Saldo atual</span><span class="value team-money ${insolvent ? 'team-negative' : ''}">${formatUsd(eco.cashBalanceUsd)}</span></li>
        <li><span>Semana</span><span class="value">${eco.weekIndex}</span></li>
        <li><span>Status</span><span class="value">${insolvent ? 'Insolvente (ações voluntárias bloqueadas pela economia)' : 'Solvente'}</span></li>
        <li><span>Saldo espelhado (team.balance)</span><span class="value">${formatUsd(getGameState().team.balance)}</span></li>
      </ul>
      <div class="team-toolbar">
        <button type="button" id="team-close-week" class="team-primary">Avançar semana</button>
      </div>
      <p class="hint">Fecha a semana atual (C1–C7) em <code>closeWeek</code>; atualiza economia + <code>syncTeamBalanceMirror</code>. Determinístico; sem RNG.</p>
    </section>`;
}

function renderWeekClose(): string {
  const eco = economy();
  const history = eco.weekCloseHistory;
  const summary: WeekCloseSummary | null =
    lastCloseSummary ?? (history.length > 0 ? history[history.length - 1] : null);

  let body: string;
  if (!summary) {
    body = '<p class="hint">Nenhuma semana fechada ainda. Clique em “Avançar semana”.</p>';
  } else {
    const totals = Object.entries(summary.totalByCauseUsd)
      .filter(([, value]) => (value ?? 0) !== 0)
      .map(([cause, value]) => ({ cause, value: value ?? 0 }))
      .sort((a, b) => (a.cause < b.cause ? -1 : a.cause > b.cause ? 1 : 0));

    const totalsHtml =
      totals.length === 0
        ? '<p class="hint">Sem lançamentos na semana.</p>'
        : `<ul class="team-close-totals">
            ${totals
              .map(
                (t) => `
              <li>
                <span>${escapeHtml(CAUSE_LABELS_PTBR[t.cause as LedgerCauseCode] ?? t.cause)} <code>${escapeHtml(t.cause)}</code></span>
                <span class="team-amount ${t.value < 0 ? 'team-negative' : 'team-positive'}">${formatSignedUsd(t.value)}</span>
              </li>`,
              )
              .join('')}
          </ul>`;

    body = `
      <ul class="plain-list team-close-meta">
        <li><span>Semana fechada</span><span class="value">${summary.closedWeekIndex}</span></li>
        <li><span>Primeiro lançamento (seq)</span><span class="value">${summary.firstLedgerSeq ?? '—'}</span></li>
        <li><span>Último lançamento (seq)</span><span class="value">${summary.lastLedgerSeq ?? '—'}</span></li>
      </ul>
      <h4 class="team-subhead">Totais por causa</h4>
      ${totalsHtml}`;
  }

  return `
    <section class="panel team-panel" aria-labelledby="team-close-h">
      <h3 id="team-close-h">Último fechamento</h3>
      ${body}
    </section>`;
}

// ---------------------------------------------------------------------------
// Blocos de render: Staff
// ---------------------------------------------------------------------------

function renderStaffContracts(): string {
  const contracts = activeContracts('staff');
  const rows =
    contracts.length === 0
      ? `<tr><td colspan="5" class="team-empty">Nenhum contrato de staff ativo.</td></tr>`
      : contracts
          .map((c) => {
            const person = staffPerson(c.id);
            const roleLabel = person ? ROLE_LABELS_PTBR[person.role] : c.role ? ROLE_LABELS_PTBR[c.role] : '—';
            const level = person ? `nível ${person.skillLevel}` : '—';
            return `
              <tr>
                <td>
                  <span class="team-name">${escapeHtml(personNameForContract(c))}</span>
                  <span class="team-id"><code>${escapeHtml(c.id)}</code></span>
                </td>
                <td>${escapeHtml(roleLabel)}</td>
                <td>${escapeHtml(level)}</td>
                <td class="team-amount">${formatUsd(c.weeklySalaryUsd)}<span class="team-per">/semana</span></td>
                <td>
                  ${weeksRemaining(c) === 1 ? '1 semana' : `${weeksRemaining(c)} semanas`}
                  <button type="button" class="danger team-btn-sm" data-terminate-contract="${escapeHtml(c.id)}">Demitir / encerrar</button>
                </td>
              </tr>`;
          })
          .join('');

  return `
    <div class="team-table-wrap">
      <table class="team-table">
        <thead>
          <tr><th>Pessoa</th><th>Função</th><th>Nível</th><th>Salário</th><th>Semanas restantes</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function staffOfferLabel(offer: StaffOffer): string {
  return `${offer.namePtBr} · ${ROLE_LABELS_PTBR[offer.role]} · nível ${offer.skillLevel} · salário ${formatUsd(offer.weeklySalaryUsd)}/semana · assinatura ${formatUsd(offer.signingFeeUsd)}`;
}

function renderHireStaff(staffOfferId: string, staffDurationWeeks: string): string {
  const options = STAFF_OFFER_CATALOGUE.map(
    (o) => `<option value="${escapeHtml(o.personOfferId)}" ${o.personOfferId === staffOfferId ? 'selected' : ''}>${escapeHtml(staffOfferLabel(o))}</option>`,
  ).join('');

  return `
    <fieldset class="team-hire">
      <legend>Contratar staff (catálogo)</legend>
      <div class="team-form-grid">
        <div>
          <label for="team-staff-offer">Oferta</label>
          <select id="team-staff-offer">${options}</select>
        </div>
        <div>
          <label for="team-staff-duration">Duração (semanas)</label>
          <input id="team-staff-duration" type="number" min="1" step="1" value="${escapeHtml(staffDurationWeeks)}" />
        </div>
        <div class="team-form-action">
          <button type="button" id="team-hire-staff">Contratar</button>
        </div>
      </div>
    </fieldset>`;
}

function renderStaff(snapshot: StaffEffectSnapshot, staffOfferId: string, staffDurationWeeks: string): string {
  return `
    <section class="panel team-panel" aria-labelledby="team-staff-h">
      <h3 id="team-staff-h">Staff</h3>
      <p class="hint">
        Chefe de engenharia <strong>${snapshot.chiefSkillLevel ?? '—'}</strong> ·
        mecânicos <strong>${snapshot.mechanicCount}</strong> · melhor nível <strong>${snapshot.bestMechanicSkillLevel ?? '—'}</strong> ·
        estrategista <strong>${snapshot.strategistSkillLevel ?? '—'}</strong> · aerodinâmica <strong>${snapshot.aeroSkillLevel ?? '—'}</strong> ·
        bônus P&amp;D <strong>${(snapshot.rndTimeBonusBp / 100).toFixed(0)}%</strong> ·
        bônus fabricação <strong>${(snapshot.manufacturingTimeBonusBp / 100).toFixed(0)}%</strong>
      </p>
      ${renderStaffContracts()}
      ${renderHireStaff(staffOfferId, staffDurationWeeks)}
    </section>`;
}

// ---------------------------------------------------------------------------
// Blocos de render: Pilotos (2 vagas)
// ---------------------------------------------------------------------------

function renderDriverContracts(): string {
  const contracts = activeContracts('driver');

  const slots = ([0, 1] as const).map((slot) => {
    const c = contracts.find((x) => x.driverIndex === slot) ?? null;
    if (!c) {
      return `
        <tr class="team-slot team-slot--empty">
          <td>Vaga ${slot + 1}</td>
          <td colspan="4" class="team-empty">Vaga aberta</td>
        </tr>`;
    }
    return `
      <tr class="team-slot">
        <td>Vaga ${slot + 1}</td>
        <td>
          <span class="team-name">${escapeHtml(personNameForContract(c))}</span>
          <span class="team-id"><code>${escapeHtml(c.id)}</code></span>
        </td>
        <td class="team-amount">${formatUsd(c.weeklySalaryUsd)}<span class="team-per">/semana</span></td>
        <td>${weeksRemaining(c) === 1 ? '1 semana' : `${weeksRemaining(c)} semanas`}</td>
        <td><button type="button" class="danger team-btn-sm" data-terminate-contract="${escapeHtml(c.id)}">Encerrar</button></td>
      </tr>`;
  }).join('');

  return `
    <div class="team-table-wrap">
      <table class="team-table">
        <thead>
          <tr><th>Vaga</th><th>Piloto</th><th>Salário</th><th>Semanas restantes</th><th>Ação</th></tr>
        </thead>
        <tbody>${slots}</tbody>
      </table>
    </div>`;
}

function driverOfferLabel(offer: DriverOffer): string {
  const a = offer.attributes;
  return `${offer.namePtBr} · ritmo ${a.pace} · consistência ${a.consistency} · pneus ${a.tyreManagement} · agressividade ${a.aggression} · feedback ${a.technicalFeedback} · salário ${formatUsd(offer.weeklySalaryUsd)}/semana · assinatura ${formatUsd(offer.signingFeeUsd)}`;
}

function renderHireDriver(driverOfferId: string, driverDurationWeeks: string, driverSlotChoice: string): string {
  const options = DRIVER_OFFER_CATALOGUE.map(
    (o) => `<option value="${escapeHtml(o.personOfferId)}" ${o.personOfferId === driverOfferId ? 'selected' : ''}>${escapeHtml(driverOfferLabel(o))}</option>`,
  ).join('');

  const active = activeContracts('driver');
  const slot0Used = active.some((c) => c.driverIndex === 0);
  const slot1Used = active.some((c) => c.driverIndex === 1);
  const full = active.length >= MAX_DRIVERS;

  return `
    <fieldset class="team-hire">
      <legend>Contratar piloto (catálogo)</legend>
      <div class="team-form-grid">
        <div>
          <label for="team-driver-offer">Oferta</label>
          <select id="team-driver-offer">${options}</select>
        </div>
        <div>
          <label for="team-driver-duration">Duração (semanas)</label>
          <input id="team-driver-duration" type="number" min="1" step="1" value="${escapeHtml(driverDurationWeeks)}" />
        </div>
        <div>
          <label for="team-driver-slot">Vaga</label>
          <select id="team-driver-slot">
            <option value="" ${driverSlotChoice === '' ? 'selected' : ''}>Automática</option>
            <option value="0" ${driverSlotChoice === '0' ? 'selected' : ''} ${slot0Used ? 'disabled' : ''}>Vaga 1</option>
            <option value="1" ${driverSlotChoice === '1' ? 'selected' : ''} ${slot1Used ? 'disabled' : ''}>Vaga 2</option>
          </select>
        </div>
        <div class="team-form-action">
          <button type="button" id="team-hire-driver" ${full ? 'disabled' : ''}>Contratar piloto</button>
        </div>
      </div>
      <p class="hint">Exatamente ${MAX_DRIVERS} vagas. Trocar piloto = encerrar (com rescisão) + contratar.</p>
    </fieldset>`;
}

function renderDrivers(driverOfferId: string, driverDurationWeeks: string, driverSlotChoice: string): string {
  return `
    <section class="panel team-panel" aria-labelledby="team-drivers-h">
      <h3 id="team-drivers-h">Pilotos</h3>
      ${renderDriverContracts()}
      ${renderHireDriver(driverOfferId, driverDurationWeeks, driverSlotChoice)}
    </section>`;
}

// ---------------------------------------------------------------------------
// Blocos de render: P&D
// ---------------------------------------------------------------------------

function renderPrerequisites(def: RnDProjectDefinition): string {
  const eco = economy();
  const projects = def.requiredProjectIds.map((id) => ({
    id,
    name: RND_PROJECT_CATALOG_MVP.find((p) => p.id === id)?.namePtBr ?? id,
    done: hasCompletedProject(eco, id),
  }));
  const caps = def.requiredCapabilityIds.map((id) => ({ id, ok: eco.unlockedCapabilityIds.includes(id) }));

  if (projects.length === 0 && caps.length === 0) {
    return '<span class="tag team-chip team-chip--ok">Sem pré-requisitos</span>';
  }
  const projectChips = projects.map(
    (p) => `<li class="team-chip ${p.done ? 'team-chip--ok' : 'team-chip--blocked'}">${p.done ? '✓' : '✕'} ${escapeHtml(p.name)} <code>${escapeHtml(p.id)}</code></li>`,
  );
  const capChips = caps.map(
    (c) => `<li class="team-chip ${c.ok ? 'team-chip--ok' : 'team-chip--blocked'}">${c.ok ? '✓' : '✕'} capacidade <code>${escapeHtml(c.id)}</code></li>`,
  );
  return `<ul class="team-chips">${[...projectChips, ...capChips].join('')}</ul>`;
}

function rndInstanceFor(projectId: string, status: RnDProjectInstance['status']): RnDProjectInstance | null {
  return economy().rndInstances.find((i) => i.projectId === projectId && i.status === status) ?? null;
}

function renderRnDProject(def: RnDProjectDefinition): string {
  const eco = economy();
  const availability = getRnDProjectAvailability(eco, def.id);
  const inProgress = rndInstanceFor(def.id, 'in-progress');
  const completed = rndInstanceFor(def.id, 'completed');
  const projectedWeeks = effectiveRnDDurationWeeks(eco, def);
  const slotsUsed = activeRnDCount();
  const slotsTotal = MAX_ACTIVE_RND_PROJECTS;

  const statusClass = `team-status--${availability === 'completed' ? 'ok' : availability === 'in-progress' ? 'progress' : availability === 'available' ? 'available' : 'blocked'}`;

  const progressLine = inProgress
    ? `<p class="hint">Em andamento: <strong>${inProgress.weeksRemaining}</strong> de ${inProgress.durationWeeks} semana(s) restante(s); iniciado na semana ${inProgress.startedWeekIndex}. Custo pago: ${formatUsd(inProgress.costUsd)}.</p>`
    : completed
      ? `<p class="hint">Concluído na semana ${completed.completedWeekIndex ?? '—'}; duração ${weeksLabel(completed.durationWeeks)}; custo pago ${formatUsd(completed.costUsd)}.</p>`
      : '';

  const action = inProgress
    ? `<button type="button" class="danger team-btn-sm" data-cancel-rnd="${escapeHtml(inProgress.id)}">Cancelar</button>`
    : `<button type="button" class="team-btn-sm" data-start-rnd="${escapeHtml(def.id)}" ${availability === 'available' ? '' : 'disabled'}>Iniciar</button>`;

  return `
    <article class="team-rnd-card" aria-labelledby="team-rnd-${escapeHtml(def.id)}">
      <div class="team-panel-head">
        <h4 id="team-rnd-${escapeHtml(def.id)}" class="team-subhead">${escapeHtml(def.namePtBr)}</h4>
        <span class="tag team-status-tag ${statusClass}">${AVAILABILITY_LABELS_PTBR[availability]}</span>
      </div>
      <p class="team-id"><code>${escapeHtml(def.id)}</code> · ${escapeHtml(CATEGORY_LABELS_PTBR[def.category])}</p>
      <ul class="plain-list team-compact">
        <li><span>Custo</span><span class="value team-amount">${formatUsd(def.costUsd)}</span></li>
        <li><span>Duração base</span><span class="value">${weeksLabel(def.baseDurationWeeks)}</span></li>
        <li><span>Duração prevista (staff atual)</span><span class="value">${weeksLabel(projectedWeeks)}</span></li>
        <li><span>Slots P&amp;D</span><span class="value">${slotsUsed}/${slotsTotal} em uso</span></li>
      </ul>
      <h5 class="team-subhead-sm">Pré-requisitos</h5>
      ${renderPrerequisites(def)}
      ${progressLine}
      <div class="team-toolbar">${action}</div>
    </article>`;
}

function renderRnD(): string {
  const projects = RND_PROJECT_CATALOG_MVP.map((def) => renderRnDProject(def)).join('');
  const slotsUsed = activeRnDCount();
  return `
    <section class="panel team-panel" aria-labelledby="team-rnd-h">
      <div class="team-panel-head">
        <h3 id="team-rnd-h">Pesquisa &amp; Desenvolvimento</h3>
        <span class="tag">${slotsUsed}/${MAX_ACTIVE_RND_PROJECTS} slots em uso</span>
      </div>
      <p class="hint">Custo pago no ato; duração congelada no início; conclusão desbloqueia fabricação; cancelar não reembolsa. Disponibilidade via <code>getRnDProjectAvailability</code>.</p>
      <div class="team-rnd-grid">${projects}</div>
    </section>`;
}

// ---------------------------------------------------------------------------
// Blocos de render: Fabricação + estoque
// ---------------------------------------------------------------------------

function partDefinitionName(partDefinitionId: string): string {
  return getPartDefinition(partDefinitionId)?.namePtBr ?? partDefinitionId;
}

function renderManufacturingOffer(offer: PartManufacturingOffer): string {
  const eco = economy();
  // Nome/slot da definição F1, quando existir.
  // (`getPartDefinition` re-exportado por economia; evita reinventar atributos.)
  const name = partDefinitionName(offer.partDefinitionId);
  const slotLabel = SLOT_LABELS_PTBR[offer.slot] ?? offer.slot;
  const unlocked = eco.unlockedPartDefinitionIds.includes(offer.partDefinitionId);
  const inStock = eco.inventoryPartDefinitionIds[offer.partDefinitionId] ?? 0;
  const projectedWeeks = effectiveManufacturingDurationWeeks(eco, offer);

  const requiredProjects = offer.requiredProjectIds.map((id) => ({
    id,
    name: RND_PROJECT_CATALOG_MVP.find((p) => p.id === id)?.namePtBr ?? id,
    done: hasCompletedProject(eco, id),
  }));
  const requiredCaps = offer.requiredCapabilityIds.map((id) => ({ id, ok: eco.unlockedCapabilityIds.includes(id) }));
  const prereqCount = requiredProjects.length + requiredCaps.length;

  const prereqsHtml =
    prereqCount === 0
      ? '<span class="tag team-chip team-chip--ok">Sem pré-requisitos</span>'
      : `<ul class="team-chips">
          ${requiredProjects.map((p) => `<li class="team-chip ${p.done ? 'team-chip--ok' : 'team-chip--blocked'}">${p.done ? '✓' : '✕'} ${escapeHtml(p.name)}</li>`).join('')}
          ${requiredCaps.map((c) => `<li class="team-chip ${c.ok ? 'team-chip--ok' : 'team-chip--blocked'}">${c.ok ? '✓' : '✕'} <code>${escapeHtml(c.id)}</code></li>`).join('')}
        </ul>`;

  return `
    <tr class="${unlocked ? '' : 'team-row--muted'}">
      <td>
        <span class="team-name">${escapeHtml(name)}</span>
        <span class="team-id"><code>${escapeHtml(offer.partDefinitionId)}</code></span>
      </td>
      <td>${escapeHtml(slotLabel)}</td>
      <td class="team-amount">${formatUsd(offer.manufactureCostUsd)}</td>
      <td>${weeksLabel(offer.baseBuildWeeks)} → <strong>${weeksLabel(projectedWeeks)}</strong></td>
      <td>${prereqsHtml}</td>
      <td><span class="team-stock ${inStock > 0 ? 'team-stock--has' : ''}">${inStock}</span></td>
      <td><span class="tag team-chip ${unlocked ? 'team-chip--ok' : 'team-chip--blocked'}">${unlocked ? 'Desbloqueada' : 'Bloqueada'}</span></td>
      <td><button type="button" class="team-btn-sm" data-place-order="${escapeHtml(offer.partDefinitionId)}">Fazer pedido</button></td>
    </tr>`;
}

function renderManufacturingInProgress(): string {
  const orders = activeManufacturingOrders();
  if (orders.length === 0) return '<p class="hint">Nenhum pedido em andamento.</p>';
  return `
    <div class="team-table-wrap">
      <table class="team-table team-table--compact">
        <thead><tr><th>Pedido</th><th>Peça</th><th>Restante</th><th>Duração</th><th>Custo</th></tr></thead>
        <tbody>
          ${orders
            .map(
              (o) => `
            <tr>
              <td><code>${escapeHtml(o.id)}</code></td>
              <td>${escapeHtml(partDefinitionName(o.partDefinitionId))} <span class="team-id"><code>${escapeHtml(o.partDefinitionId)}</code></span></td>
              <td>${o.weeksRemaining}</td>
              <td>${o.durationWeeks}</td>
              <td class="team-amount">${formatUsd(o.costUsd)}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function renderInventory(): string {
  const eco = economy();
  const entries = Object.keys(eco.inventoryPartDefinitionIds)
    .sort()
    .map((partDefinitionId) => ({ partDefinitionId, count: eco.inventoryPartDefinitionIds[partDefinitionId] ?? 0 }))
    .filter((e) => e.count > 0);

  if (entries.length === 0) {
    return '<div class="notice team-empty-state">Estoque vazio. Concluir pedidos de fabricação soma 1 conjunto por peça.</div>';
  }
  return `
    <div class="team-table-wrap">
      <table class="team-table team-table--compact">
        <thead><tr><th>Peça</th><th>Slot</th><th>Conjuntos</th></tr></thead>
        <tbody>
          ${entries
            .map((e) => `
              <tr>
                <td><span class="team-name">${escapeHtml(partDefinitionName(e.partDefinitionId))}</span><span class="team-id"><code>${escapeHtml(e.partDefinitionId)}</code></span></td>
                <td>${escapeHtml(SLOT_LABELS_PTBR[getPartDefinition(e.partDefinitionId)?.slot ?? 'block'])}</td>
                <td class="team-stock team-stock--has">${e.count}</td>
              </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function renderManufacturing(): string {
  const offersHtml = MANUFACTURING_OFFERS.map((offer) => renderManufacturingOffer(offer)).join('');
  const slotsUsed = activeManufacturingCount();
  return `
    <section class="panel team-panel" aria-labelledby="team-manufacturing-h">
      <div class="team-panel-head">
        <h3 id="team-manufacturing-h">Fabricação</h3>
        <span class="tag">${slotsUsed}/${MAX_ACTIVE_MANUFACTURING_ORDERS} slots em uso</span>
      </div>
      <p class="hint">Catálogo <code>MANUFACTURING_OFFERS</code>; pedido paga custo no ato; conclusão (C5) soma 1 conjunto; cancelar não reembolsa (aqui só pedidos em andamento são listados; <code>cancelManufacturingOrder</code> não é exposto nesta tela).</p>
      <div class="team-table-wrap">
        <table class="team-table">
          <thead>
            <tr>
              <th>Peça</th><th>Slot</th><th>Custo</th><th>Duração</th><th>Pré-requisitos</th><th>Estoque</th><th>Catálogo</th><th>Ação</th>
            </tr>
          </thead>
          <tbody>${offersHtml}</tbody>
        </table>
      </div>

      <h4 class="team-subhead">Pedidos em andamento</h4>
      ${renderManufacturingInProgress()}

      <h4 class="team-subhead">Estoque</h4>
      ${renderInventory()}
    </section>`;
}

// ---------------------------------------------------------------------------
// Bloco de render: Ledger
// ---------------------------------------------------------------------------

function renderLedgerEntry(entry: LedgerEntry): string {
  const causeLabel = CAUSE_LABELS_PTBR[entry.causeCode] ?? entry.causeCode;
  const amountClass = entry.amountUsd < 0 ? 'team-negative' : 'team-positive';
  return `
    <tr>
      <td>${entry.seq}</td>
      <td>${entry.weekIndex}</td>
      <td>
        <span>${escapeHtml(causeLabel)}</span>
        <span class="team-id"><code>${escapeHtml(entry.causeCode)}</code></span>
      </td>
      <td><code>${escapeHtml(entry.refId)}</code></td>
      <td class="team-amount ${amountClass}">${formatSignedUsd(entry.amountUsd)}</td>
      <td class="team-amount">${formatUsd(entry.balanceAfterUsd)}</td>
    </tr>`;
}

function renderLedger(): string {
  const eco = economy();
  const recent = eco.ledger.slice(Math.max(0, eco.ledger.length - LEDGER_PREVIEW_COUNT));
  const body =
    recent.length === 0
      ? `<tr><td colspan="6" class="team-empty">Ledger vazio.</td></tr>`
      : recent.map(renderLedgerEntry).join('');

  return `
    <section class="panel team-panel" aria-labelledby="team-ledger-h">
      <div class="team-panel-head">
        <h3 id="team-ledger-h">Ledger (últimas ${LEDGER_PREVIEW_COUNT})</h3>
        <span class="tag">${eco.ledger.length} lançamento(s) total</span>
      </div>
      <div class="team-table-wrap">
        <table class="team-table team-table--compact">
          <thead>
            <tr><th>Seq</th><th>Semana</th><th>Causa</th><th>Referência</th><th>Valor</th><th>Saldo após</th></tr>
          </thead>
          <tbody>${body}</tbody>
        </table>
      </div>
    </section>`;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

export function renderTeam(container: HTMLElement): void {
  let staffOfferId: string = STAFF_OFFER_CATALOGUE[0]?.personOfferId ?? '';
  let staffDurationWeeks = String(FOUNDING_CONTRACT_DURATION_WEEKS);
  let driverOfferId: string = DRIVER_OFFER_CATALOGUE[0]?.personOfferId ?? '';
  let driverDurationWeeks = String(FOUNDING_CONTRACT_DURATION_WEEKS);
  let driverSlotChoice = '';
  let feedback: Feedback | null = null;

  const render = (): void => {
    const eco = economy();
    const snapshot = getStaffEffectSnapshot(eco);

    container.innerHTML = `
      <div class="screen-head">
        <p class="eyebrow">Equipe &amp; Financeiro</p>
        <h2>Pessoas, contratos, orçamento, P&amp;D e fabricação</h2>
        <p class="lead">
          F3 determinístico (semana discreta; dinheiro inteiro USD; sem RNG; sem reabastecimento;
          pontos 9-6-4-3-2-1; câmbio manual; eletrônica limitada; era 1985; sem VTEC; sem marcas).
        </p>
      </div>

      ${renderFeedback(feedback)}

      <div class="split">
        ${renderFinance()}
        ${renderWeekClose()}
      </div>

      <div class="split">
        ${renderStaff(snapshot, staffOfferId, staffDurationWeeks)}
        ${renderDrivers(driverOfferId, driverDurationWeeks, driverSlotChoice)}
      </div>

      ${renderRnD()}
      ${renderManufacturing()}
      ${renderLedger()}
    `;

    bind();
  };

  const fail = (code: EconomyIssueCode): void => {
    feedback = errorFeedback(code);
    render();
  };

  const succeed = (message: string): void => {
    feedback = { kind: 'success', text: message };
    render();
  };

  const hireStaff = (): void => {
    const offerSelect = container.querySelector<HTMLSelectElement>('#team-staff-offer');
    const durationInput = container.querySelector<HTMLInputElement>('#team-staff-duration');
    const personOfferId = offerSelect?.value ?? staffOfferId;
    const durationRaw = durationInput?.value ?? staffDurationWeeks;
    staffOfferId = personOfferId;
    staffDurationWeeks = durationRaw;

    const durationWeeks = parseDurationWeeks(durationRaw);
    if (durationWeeks === null) {
      fail('economy-invalid-week');
      return;
    }
    if (personOfferId === '') {
      fail('economy-person-not-found');
      return;
    }
    const result = hirePerson(economy(), { personOfferId, durationWeeks }, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed('Contratação de staff registrada.');
  };

  const hireDriver = (): void => {
    const offerSelect = container.querySelector<HTMLSelectElement>('#team-driver-offer');
    const durationInput = container.querySelector<HTMLInputElement>('#team-driver-duration');
    const slotSelect = container.querySelector<HTMLSelectElement>('#team-driver-slot');
    const personOfferId = offerSelect?.value ?? driverOfferId;
    const durationRaw = durationInput?.value ?? driverDurationWeeks;
    const slotRaw = slotSelect?.value ?? driverSlotChoice;
    driverOfferId = personOfferId;
    driverDurationWeeks = durationRaw;
    driverSlotChoice = slotRaw;

    const durationWeeks = parseDurationWeeks(durationRaw);
    if (durationWeeks === null) {
      fail('economy-invalid-week');
      return;
    }
    if (personOfferId === '') {
      fail('economy-person-not-found');
      return;
    }
    let driverIndex: 0 | 1 | undefined;
    if (slotRaw === '0') driverIndex = 0;
    else if (slotRaw === '1') driverIndex = 1;

    const result = hirePerson(economy(), { personOfferId, durationWeeks, driverIndex }, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed('Piloto contratado.');
  };

  const terminate = (contractId: string): void => {
    if (contractId === '') {
      fail('economy-contract-not-found');
      return;
    }
    const result = terminateContract(economy(), contractId, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed(`Contrato encerrado; rescisão de ${formatUsd(result.severanceUsd)}.`);
  };

  const startRnD = (projectId: string): void => {
    if (projectId === '') {
      fail('economy-project-not-found');
      return;
    }
    const result = startRnDProject(economy(), projectId, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed(`Projeto iniciado; duração ${weeksLabel(result.durationWeeks)}.`);
  };

  const cancelRnD = (instanceId: string): void => {
    if (instanceId === '') {
      fail('economy-project-not-found');
      return;
    }
    const result = cancelRnDProject(economy(), instanceId, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed('Projeto cancelado; sem reembolso; slot liberado.');
  };

  const placeOrder = (partDefinitionId: string): void => {
    if (partDefinitionId === '') {
      fail('economy-part-definition-not-found');
      return;
    }
    const result = placeManufacturingOrder(economy(), partDefinitionId, currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    succeed(`Pedido de fabricação registrado; duração ${weeksLabel(result.durationWeeks)}.`);
  };

  const closeWeekScreen = (): void => {
    const result = closeWeek(economy(), currentTick());
    if (!result.ok) {
      fail(result.issue.code);
      return;
    }
    applyEconomy(result.state);
    lastCloseSummary = result.summary;
    succeed(`Semana ${result.summary.closedWeekIndex} fechada; semana atual ${result.state.weekIndex}.`);
  };

  const bind = (): void => {
    container.querySelector<HTMLButtonElement>('#team-close-week')?.addEventListener('click', closeWeekScreen);
    container.querySelector<HTMLButtonElement>('#team-hire-staff')?.addEventListener('click', hireStaff);
    container.querySelector<HTMLButtonElement>('#team-hire-driver')?.addEventListener('click', hireDriver);

    container.querySelector<HTMLSelectElement>('#team-staff-offer')?.addEventListener('change', (event) => {
      staffOfferId = (event.target as HTMLSelectElement).value;
    });
    container.querySelector<HTMLInputElement>('#team-staff-duration')?.addEventListener('change', (event) => {
      staffDurationWeeks = (event.target as HTMLInputElement).value;
    });
    container.querySelector<HTMLSelectElement>('#team-driver-offer')?.addEventListener('change', (event) => {
      driverOfferId = (event.target as HTMLSelectElement).value;
    });
    container.querySelector<HTMLInputElement>('#team-driver-duration')?.addEventListener('change', (event) => {
      driverDurationWeeks = (event.target as HTMLInputElement).value;
    });
    container.querySelector<HTMLSelectElement>('#team-driver-slot')?.addEventListener('change', (event) => {
      driverSlotChoice = (event.target as HTMLSelectElement).value;
    });

    container.querySelectorAll<HTMLButtonElement>('button[data-terminate-contract]').forEach((button) => {
      button.addEventListener('click', () => terminate(button.getAttribute('data-terminate-contract') ?? ''));
    });
    container.querySelectorAll<HTMLButtonElement>('button[data-start-rnd]').forEach((button) => {
      button.addEventListener('click', () => startRnD(button.getAttribute('data-start-rnd') ?? ''));
    });
    container.querySelectorAll<HTMLButtonElement>('button[data-cancel-rnd]').forEach((button) => {
      button.addEventListener('click', () => cancelRnD(button.getAttribute('data-cancel-rnd') ?? ''));
    });
    container.querySelectorAll<HTMLButtonElement>('button[data-place-order]').forEach((button) => {
      button.addEventListener('click', () => placeOrder(button.getAttribute('data-place-order') ?? ''));
    });
  };

  render();
}
