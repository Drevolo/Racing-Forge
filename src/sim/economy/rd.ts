/**
 * Racing Forge — F3 economia: P&D (projetos, slots, duração congelada).
 * Sem RNG. Custo upfront; bônus de staff congelado no início (M5);
 * conclusão/desbloqueio ocorre em closeWeek C4 (week.ts).
 */
import {
  RND_PROJECT_CATALOG_MVP,
  MAX_ACTIVE_RND_PROJECTS,
  type EconomyState,
  type RnDProjectAvailability,
  type RnDProjectDefinition,
  type RnDProjectInstance,
} from './contracts';
import { rndTimeBonusBpForCategory } from './staff';
import {
  appendLedgerEntry,
  cloneEconomyState,
  fail,
  isPositiveInteger,
  isValidTick,
  type EconomyResult,
} from './ledger';

export type RnDCatalogue = readonly RnDProjectDefinition[];

export function getRnDProjectDefinition(projectId: string, catalogue: RnDCatalogue = RND_PROJECT_CATALOG_MVP): RnDProjectDefinition | null {
  return catalogue.find((p) => p.id === projectId) ?? null;
}

export function hasCompletedProject(state: EconomyState, projectId: string): boolean {
  return state.rndInstances.some((i) => i.projectId === projectId && i.status === 'completed');
}

/** Duração efetiva congelada (spec §7.4): round único, mínimo 1 semana. */
export function effectiveRnDDurationWeeks(state: EconomyState, def: RnDProjectDefinition): number {
  const bonusBp = rndTimeBonusBpForCategory(state, def.category);
  return Math.max(1, Math.round((def.baseDurationWeeks * (10000 - bonusBp)) / 10000));
}

/** Disponibilidade derivada (spec §7.2). Projeto desconhecido => 'locked'. */
export function getRnDProjectAvailability(
  state: EconomyState,
  projectId: string,
  catalogue: RnDCatalogue = RND_PROJECT_CATALOG_MVP,
): RnDProjectAvailability {
  const def = getRnDProjectDefinition(projectId, catalogue);
  if (!def) return 'locked';
  const instances = state.rndInstances.filter((i) => i.projectId === projectId);
  if (instances.some((i) => i.status === 'completed')) return 'completed';
  if (instances.some((i) => i.status === 'in-progress')) return 'in-progress';
  const prereqsOk = def.requiredProjectIds.every((id) => hasCompletedProject(state, id));
  const capsOk = def.requiredCapabilityIds.every((c) => state.unlockedCapabilityIds.includes(c));
  return prereqsOk && capsOk ? 'available' : 'locked';
}

export type StartRnDResult = EconomyResult<{ instanceId: string; projectId: string; durationWeeks: number }>;

export function startRnDProject(
  state: EconomyState,
  projectId: string,
  tick: number,
  catalogue: RnDCatalogue = RND_PROJECT_CATALOG_MVP,
): StartRnDResult {
  if (!isValidTick(tick)) {
    return fail(state, 'economy-invalid-week', { field: 'tick', value: String(tick) });
  }
  const def = getRnDProjectDefinition(projectId, catalogue);
  if (!def) {
    return fail(state, 'economy-project-not-found', { projectId });
  }
  const instances = state.rndInstances.filter((i) => i.projectId === projectId);
  if (instances.some((i) => i.status === 'completed')) {
    return fail(state, 'economy-project-already-completed', { projectId });
  }
  if (instances.some((i) => i.status === 'in-progress')) {
    return fail(state, 'economy-project-already-in-progress', { projectId });
  }
  const missingProjects = def.requiredProjectIds.filter((id) => !hasCompletedProject(state, id));
  if (missingProjects.length > 0) {
    return fail(state, 'economy-project-prerequisite-not-met', {
      projectId,
      missingProjectIds: missingProjects.join(','),
    });
  }
  const missingCaps = def.requiredCapabilityIds.filter((c) => !state.unlockedCapabilityIds.includes(c));
  if (missingCaps.length > 0) {
    return fail(state, 'economy-project-prerequisite-not-met', {
      projectId,
      missingCapabilityIds: missingCaps.join(','),
    });
  }
  if (!isPositiveInteger(def.costUsd) || !isPositiveInteger(def.baseDurationWeeks)) {
    return fail(state, 'economy-invalid-amount', { projectId, costUsd: String(def.costUsd), baseDurationWeeks: String(def.baseDurationWeeks) });
  }
  const activeCount = state.rndInstances.filter((i) => i.status === 'in-progress').length;
  if (activeCount >= MAX_ACTIVE_RND_PROJECTS) {
    return fail(state, 'economy-rnd-slot-unavailable', { projectId, maxActiveRnDProjects: MAX_ACTIVE_RND_PROJECTS });
  }
  if (state.cashBalanceUsd < def.costUsd) {
    return fail(state, 'economy-insufficient-funds', { projectId, requiredUsd: def.costUsd, cashBalanceUsd: state.cashBalanceUsd });
  }

  const draft = cloneEconomyState(state);
  const seq = draft.nextRnDInstanceSeq;
  draft.nextRnDInstanceSeq = seq + 1;
  const instanceId = `rnd-${seq}`;
  const durationWeeks = effectiveRnDDurationWeeks(state, def);
  const instance: RnDProjectInstance = {
    id: instanceId,
    projectId: def.id,
    status: 'in-progress',
    costUsd: def.costUsd,
    durationWeeks,
    weeksRemaining: durationWeeks,
    startedSeq: seq,
    startedWeekIndex: draft.weekIndex,
    completedWeekIndex: null,
  };
  draft.rndInstances.push(instance);
  appendLedgerEntry(draft, {
    amountUsd: -def.costUsd,
    weekIndex: draft.weekIndex,
    tick,
    causeCode: 'rnd-project-start',
    refId: instanceId,
    causeParams: { projectId: def.id, durationWeeks },
  });
  return { ok: true, state: draft, instanceId, projectId: def.id, durationWeeks };
}

export type CancelRnDResult = EconomyResult<{ instanceId: string }>;

/** Cancela sem reembolso e libera o slot no ato (spec §7.3). */
export function cancelRnDProject(state: EconomyState, instanceId: string, _tick: number): CancelRnDResult {
  const instance = state.rndInstances.find((i) => i.id === instanceId);
  if (!instance) {
    return fail(state, 'economy-project-not-found', { instanceId });
  }
  if (instance.status === 'completed') {
    return fail(state, 'economy-project-already-completed', { instanceId, projectId: instance.projectId });
  }
  if (instance.status !== 'in-progress') {
    return fail(state, 'economy-project-not-found', { instanceId, status: instance.status });
  }
  const draft = cloneEconomyState(state);
  const target = draft.rndInstances.find((i) => i.id === instanceId) as RnDProjectInstance;
  target.status = 'cancelled';
  return { ok: true, state: draft, instanceId };
}
