/** Tela HQ (quartel-general) — placeholder estrutural da fase F0. */
export function renderHome(container: HTMLElement): void {
  container.innerHTML = `
    <div class="screen-head">
      <p class="eyebrow">Temporada 1985</p>
      <h2>Quartel-general</h2>
      <p class="lead">
        Centro de comando da equipe. As áreas abaixo serão conectadas aos
        sistemas de jogo nas próximas fases.
      </p>
    </div>

    <div class="card-grid">
      <article class="card">
        <h3>Oficina</h3>
        <p>Montagem do motor peça por peça e ajustes de época.</p>
        <span class="tag">Fase F1</span>
        <a class="card-link" href="#/oficina">Abrir oficina</a>
      </article>

      <article class="card">
        <h3>Dinamômetro</h3>
        <p>Curvas de HP/torque, térmica, pressão e diagnóstico de causa.</p>
        <span class="tag">Fase F2</span>
        <a class="card-link" href="#/dyno">Abrir dyno</a>
      </article>

      <article class="card">
        <h3>Equipe &amp; Financeiro</h3>
        <p>Staff, pilotos, orçamento, custos e receitas da temporada.</p>
        <span class="tag">Fase F3</span>
        <a class="card-link" href="#/equipe">Abrir equipe</a>
      </article>

      <article class="card">
        <h3>P&amp;D e Fabricação</h3>
        <p>Projetos, desbloqueios e fabricação com custo e tempo real (determinístico).</p>
        <span class="tag">Fase F3</span>
        <a class="card-link" href="#/equipe">Abrir equipe</a>
      </article>

      <article class="card">
        <h3>Corrida</h3>
        <p>Gestão por ticks: ritmo, boost/mistura e pit — sem reabastecimento.</p>
        <span class="tag">Fase F4</span>
        <a class="card-link" href="#/corrida">Abrir corrida</a>
      </article>

      <article class="card">
        <h3>Campeonato</h3>
        <p>Calendário, progressão de temporada e pontuação 9-6-4-3-2-1.</p>
        <span class="tag">Fase F5</span>
        <a class="card-link" href="#/campeonato">Abrir campeonato</a>
      </article>
    </div>

        <div class="notice">
      <strong>MVP jogável (F1–F5).</strong> Fluxo recomendado: Oficina → Dyno → Equipe &amp; Financeiro → Campeonato (iniciar temporada) → Corrida (simular e aplicar resultado) → Campeonato (fechar semana / avançar rodada).
      Simulação determinística: sem RNG em física, desgaste, falhas e batidas.
    </div>
  `;
}
