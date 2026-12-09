/**
 * Roteamento simples por hash (#/tela).
 *
 * Não usa framework. A URL é a fonte de verdade da tela ativa, o que
 * permite recarregar a página mantendo a tela e voltar pelo histórico.
 */

import type { ScreenId } from './state';

export interface RouteDefinition {
  id: ScreenId;
  label: string;
  hash: string;
}

export const ROUTES: readonly RouteDefinition[] = [
  { id: 'home', label: 'HQ', hash: '#/hq' },
  { id: 'garage', label: 'Oficina', hash: '#/oficina' },
  { id: 'dyno', label: 'Dyno', hash: '#/dyno' },
  { id: 'team', label: 'Equipe & Financeiro', hash: '#/equipe' },
  { id: 'race', label: 'Corrida', hash: '#/corrida' },
  { id: 'championship', label: 'Campeonato', hash: '#/campeonato' },
];

const DEFAULT_SCREEN: ScreenId = 'home';

function normalizeHash(hash: string): string {
  return hash.replace(/^#\/?/, '').toLowerCase();
}

export function routeFor(id: ScreenId): RouteDefinition {
  const route = ROUTES.find((candidate) => candidate.id === id);
  if (!route) {
    throw new Error(`Rota desconhecida: ${id}`);
  }
  return route;
}

/** Converte o hash da URL em uma tela conhecida (fallback: HQ). */
export function screenFromHash(hash: string): ScreenId {
  const normalized = normalizeHash(hash);
  const match = ROUTES.find(
    (route) => normalizeHash(route.hash) === normalized,
  );
  return match ? match.id : DEFAULT_SCREEN;
}

export function navigateTo(id: ScreenId): void {
  const target = routeFor(id).hash;
  if (window.location.hash !== target) {
    window.location.hash = target;
  }
}

/**
 * Inicia o roteador e chama `onChange` imediatamente com a rota atual.
 * Retorna uma função para remover o listener.
 */
export function createRouter(onChange: (id: ScreenId) => void): () => void {
  const handler = (): void => {
    onChange(screenFromHash(window.location.hash));
  };

  window.addEventListener('hashchange', handler);

  if (!window.location.hash) {
    window.history.replaceState(null, '', routeFor(DEFAULT_SCREEN).hash);
  }

  handler();

  return () => {
    window.removeEventListener('hashchange', handler);
  };
}
