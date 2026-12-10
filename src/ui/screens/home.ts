import { getGameState } from '../../core/state';

/** Tela HQ (quartel-general). */
export function renderHome(container: HTMLElement): void {
  const state = getGameState();
  const team = state.team.name.trim() || 'Nova Equipe';

  container.innerHTML = `
    <div class="screen-head">
      <p class="eyebrow">Temporada 1985</p>
      <h2>Quartel-general</h2>
      <p class="lead">Centro de comando da ${escapeHtml(team)}. Gerencie o carro, a equipe e a temporada.</p>
    </div>

    <div class="card-grid">
      ${card('Oficina', 'Montagem do motor peça por peça e ajustes de época.', '#/oficina', 'Abrir oficina')}
      ${card('Dinamômetro', 'Curvas de potência e torque, térmica, pressão e diagnóstico de causa.', '#/dyno', 'Abrir dyno')}
      ${card('Equipe &amp; Financeiro', 'Staff, pilotos, orçamento, custos e receitas da temporada.', '#/equipe', 'Abrir equipe')}
      ${card('P&amp;D e Fabricação', 'Projetos, desbloqueios e fabricação com custo e prazo definidos.', '#/equipe', 'Abrir equipe')}
      ${card('Corrida', 'Gestão por voltas: ritmo, modo de motor e pit — sem reabastecimento.', '#/corrida', 'Abrir corrida')}
      ${card('Campeonato', 'Calendário, progressão de temporada e pontuação 9-6-4-3-2-1.', '#/campeonato', 'Abrir campeonato')}
    </div>
  `;
}

function card(title: string, desc: string, href: string, link: string): string {
  return `<article class="card">
        <h3>${title}</h3>
        <p>${desc}</p>
        <a class="card-link" href="${href}">${link}</a>
      </article>`;
}

function escapeHtml(value: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (ch) => map[ch] ?? ch);
}
