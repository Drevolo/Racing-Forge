/**
 * Racing Forge — F3 economia: ledger append-only e helpers puros.
 * Determinístico: sem RNG, sem relógio. Dinheiro sempre inteiro (USD).
 */
import type {
  EconomyIssue,
  EconomyIssueCode,
  EconomyState,
  LedgerCauseCode,
  LedgerEntry,
} from './contracts';

export type EconomyResult<T> =
  | ({ ok: true; state: EconomyState } & T)
  | { ok: false; issue: EconomyIssue; state: EconomyState };

export function issue(code: EconomyIssueCode, messageParams: EconomyIssue['messageParams'] = {}): EconomyIssue {
  return { code, messageParams };
}

export function fail<T>(state: EconomyState, code: EconomyIssueCode, messageParams: EconomyIssue['messageParams'] = {}): EconomyResult<T> {
  return { ok: false, issue: issue(code, messageParams), state };
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function isValidTick(tick: unknown): tick is number {
  return isNonNegativeInteger(tick);
}

/** Clone profundo de dado plano serializável (ordem de arrays preservada). */
export function cloneEconomyState(state: EconomyState): EconomyState {
  return JSON.parse(JSON.stringify(state)) as EconomyState;
}

/** Saldo derivado negativo => insolvente (spec M4). Sem game-over na F3. */
export function isInsolvent(state: EconomyState): boolean {
  return state.cashBalanceUsd < 0;
}

export interface AppendLedgerInput {
  amountUsd: number; // COM sinal, inteiro, != 0
  weekIndex: number;
  tick: number;
  causeCode: LedgerCauseCode;
  refId: string;
  causeParams?: LedgerEntry['causeParams'];
}

/**
 * Acrescenta lançamento ao draft (já clonado pelo chamador). Única porta de
 * escrita do ledger: mantém seq sem buracos, balanceAfter encadeado e saldo.
 * Valor zero não gera lançamento (retorna null) e não consome seq.
 */
export function appendLedgerEntry(draft: EconomyState, input: AppendLedgerInput): LedgerEntry | null {
  if (input.amountUsd === 0) return null;
  if (!Number.isInteger(input.amountUsd)) {
    throw new Error(`economy-invalid-amount: amountUsd=${input.amountUsd}`);
  }
  const seq = draft.nextLedgerSeq;
  draft.nextLedgerSeq = seq + 1;
  draft.cashBalanceUsd += input.amountUsd;
  const entry: LedgerEntry = {
    id: `ledger-${seq}`,
    seq,
    amountUsd: input.amountUsd,
    balanceAfterUsd: draft.cashBalanceUsd,
    weekIndex: input.weekIndex,
    tick: input.tick,
    causeCode: input.causeCode,
    refId: input.refId,
    causeParams: input.causeParams ?? {},
  };
  draft.ledger.push(entry);
  return entry;
}

/** Soma com sinal de todos os lançamentos (inclui o funding inicial seq=1). */
export function ledgerSumUsd(state: EconomyState): number {
  let total = 0;
  for (const e of state.ledger) total += e.amountUsd;
  return total;
}

/**
 * Reconciliação (M3/ECO-T03): saldo = Σ ledger (o seq=1 initial-funding JÁ é a
 * parcela inicial nessa soma — não somar initialBalanceUsd outra vez) e
 * balanceAfter encadeado a partir de 0, seq 1..n sem buracos, toda entrada
 * com causa/refId e valor inteiro != 0.
 */
export function verifyLedger(state: EconomyState): boolean {
  let balance = 0;
  for (let i = 0; i < state.ledger.length; i += 1) {
    const e = state.ledger[i];
    if (e.seq !== i + 1) return false;
    if (e.id !== `ledger-${e.seq}`) return false;
    if (!Number.isInteger(e.amountUsd) || e.amountUsd === 0) return false;
    if (!e.causeCode || !e.refId) return false;
    balance += e.amountUsd;
    if (e.balanceAfterUsd !== balance) return false;
  }
  if (balance !== state.cashBalanceUsd) return false;
  if (state.nextLedgerSeq !== state.ledger.length + 1) return false;
  return true;
}

/** Merge ordenado sem duplicados (arrays de desbloqueio). Entrada não é mutada. */
export function mergeSortedUnique<T extends string>(existing: readonly T[], additions: readonly T[]): T[] {
  const set = new Set<T>(existing);
  for (const a of additions) set.add(a);
  return [...set].sort();
}
