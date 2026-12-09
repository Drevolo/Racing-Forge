/**
 * Shell da aplicação (fase F0 - scaffold).
 *
 * Monta o layout base (cabeçalho, navegação, área de tela, canvas e rodapé),
 * conecta o roteador por hash, o loop de tick fixo e o save/load em
 * localStorage. Não contém lógica de simulação.
 */

import type { ScreenId } from '../core/state';
import {
  SCHEMA_VERSION,
  getGameState,
  resetGameState,
  setGameState,
  updateGameState,
} from '../core/state';
import {
  createRouter,
  navigateTo,
  ROUTES,
  screenFromHash,
} from '../core/router';
import { clearSave, loadGame, saveGame } from '../core/save';
import { FixedTickLoop, TICK_RATE_HZ } from '../core/tick';
import { renderChampionship } from './screens/championship';
import { renderDyno } from './screens/dyno';
import { renderGarage } from './screens/garage';
import { renderHome } from './screens/home';
import { renderRace } from './screens/race';
import { renderTeam } from './screens/team';

const SCREEN_RENDERERS: Record<ScreenId, (container: HTMLElement) => void> = {
  home: renderHome,
  garage: renderGarage,
  dyno: renderDyno,
  team: renderTeam,
  race: renderRace,
  championship: renderChampionship,
};

const SHELL_HTML = `
  <header class="app-header">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">RF</span>
      <div class="brand-text">
        <p class="brand-name">Racing Forge</p>
        <p class="brand-sub">Gestão F1 1985 · MVP</p>
      </div>
    </div>
    <nav id="nav" class="app-nav" aria-label="Telas"></nav>
  </header>

  <main class="app-main">
    <section class="screen-host">
      <div id="screen" class="screen" aria-live="polite"></div>
      <aside class="viewport-panel">
        <div class="panel-title-row">
          <h2 class="panel-title">Visualização</h2>
          <span class="panel-badge">60 Hz</span>
        </div>
        <canvas
          id="viewport"
          class="viewport"
          width="960"
          height="540"
          aria-label="Área de visualização (placeholder)"
        ></canvas>
        <p class="panel-hint">
          O canvas fica reservado para as visualizações da simulação (telemetria,
          gráficos e pistas) nas próximas fases.
        </p>
      </aside>
    </section>
  </main>

  <footer class="app-footer">
    <div class="footer-left">
      <span id="tick-status" class="status-pill">Tick: 0</span>
      <span id="save-status" class="status-note" aria-live="polite"></span>
    </div>
    <div class="footer-actions">
      <button id="btn-save" type="button" class="btn btn-secondary">Salvar</button>
      <button id="btn-load" type="button" class="btn btn-secondary">Carregar</button>
      <button id="btn-new" type="button" class="btn btn-danger">Nova carreira</button>
    </div>
  </footer>
`;

function queryRequired<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Elemento obrigatório não encontrado: ${selector}`);
  }
  return element;
}

export function mountApp(root: HTMLElement): void {
  // Carrega save local no store global (sem ciclo de módulo; state.ts não importa save.ts).
  const existingSave = loadGame();
  if (existingSave) {
    setGameState(existingSave);
  }

  root.innerHTML = SHELL_HTML;

  const nav = queryRequired<HTMLElement>(root, '#nav');
  const screen = queryRequired<HTMLElement>(root, '#screen');
  const tickStatus = queryRequired<HTMLElement>(root, '#tick-status');
  const saveStatus = queryRequired<HTMLElement>(root, '#save-status');

  const saveButton = queryRequired<HTMLButtonElement>(root, '#btn-save');
  const loadButton = queryRequired<HTMLButtonElement>(root, '#btn-load');
  const newButton = queryRequired<HTMLButtonElement>(root, '#btn-new');

  let activeScreen: ScreenId = 'home';

  const setMessage = (message: string): void => {
    saveStatus.textContent = message;
  };

  const updateTickStatus = (): void => {
    tickStatus.textContent = `Tick: ${getGameState().ticks}`;
  };

  const updateNav = (id: ScreenId): void => {
    const buttons = nav.querySelectorAll<HTMLButtonElement>('button[data-screen]');
    buttons.forEach((button) => {
      const isActive = button.dataset.screen === id;
      button.classList.toggle('is-active', isActive);
      button.setAttribute('aria-current', isActive ? 'page' : 'false');
    });
  };

  const renderScreen = (id: ScreenId): void => {
    activeScreen = id;
    screen.replaceChildren();
    SCREEN_RENDERERS[id](screen);
    updateNav(id);
    updateTickStatus();
  };

  for (const route of ROUTES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = route.label;
    button.dataset.screen = route.id;
    button.addEventListener('click', () => navigateTo(route.id));
    nav.appendChild(button);
  }

  saveButton.addEventListener('click', () => {
    const ok = saveGame(getGameState());
    setMessage(ok ? 'Progresso salvo.' : 'Não foi possível salvar neste navegador.');
  });

  loadButton.addEventListener('click', () => {
    const loaded = loadGame();
    if (!loaded) {
      setMessage('Nenhum save válido encontrado.');
      return;
    }
    setGameState(loaded);
    renderScreen(screenFromHash(window.location.hash));
    setMessage('Progresso carregado.');
  });

  newButton.addEventListener('click', () => {
    const confirmed = window.confirm(
      'Iniciar uma nova carreira? O progresso não salvo será perdido.',
    );
    if (!confirmed) return;
    resetGameState();
    clearSave();
    loop.reset();
    renderScreen(activeScreen);
    setMessage('Nova carreira iniciada.');
  });

  const loop = new FixedTickLoop({
    onTick: () => {
      // Stub de runtime: apenas conta ticks fixos. Nenhuma simulação aqui.
      updateGameState((s) => ({ ...s, ticks: s.ticks + 1 }));
      if (getGameState().ticks % 15 === 0) {
        updateTickStatus();
      }
    },
  });

  void TICK_RATE_HZ;
  void SCHEMA_VERSION;

  const disposeRouter = createRouter((id) => {
    renderScreen(id);
  });

  loop.start();

  // Mensagem inicial discreta (não é log da simulação).
  if (loadGame()) {
    setMessage('Save local detectado. Use "Carregar" para continuar.');
  } else {
    setMessage('Nenhum save local. Progresso atual está só na memória.');
  }

  window.addEventListener('beforeunload', () => {
    disposeRouter();
    loop.stop();
  });
}
