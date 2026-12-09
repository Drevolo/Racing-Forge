/**
 * Racing Forge — F2 Dyno: helpers matemáticos determinísticos.
 *
 * Somente operações permitidas pela spec §2/DYN-D4: + - * / min/max/clamp e
 * tabelas lineares por partes. Nenhuma função transcendental é usada aqui nem
 * no modelo (exceto a constante Math.PI, exigida idêntica pelo ECMAScript).
 * Sem RNG, sem relógio.
 */
import type { DynoTablePoint } from './contracts';

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function maxZero(value: number): number {
  return value > 0 ? value : 0;
}

/** Interpolação linear por partes sobre tabela ordenada por x (clampa nas bordas). */
export function interpLinearTable(x: number, table: readonly DynoTablePoint[]): number {
  if (table.length === 0) return 0;
  const first = table[0];
  const last = table[table.length - 1];
  if (x <= first.x) return first.y;
  if (x >= last.x) return last.y;
  for (let i = 1; i < table.length; i++) {
    const b = table[i];
    if (x <= b.x) {
      const a = table[i - 1];
      if (b.x === a.x) return b.y;
      return a.y + (b.y - a.y) * ((x - a.x) / (b.x - a.x));
    }
  }
  return last.y;
}

/** Lag de 1ª ordem por tick: estado += (alvo − estado) · min(1, dt/τ). */
export function lagStep(current: number, target: number, dtSec: number, tauSec: number): number {
  const k = Math.min(1, dtSec / tauSec);
  return current + (target - current) * k;
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Converte ticks inteiros em segundos de exibição (derivação única, spec §0.5). */
export function ticksToSeconds(ticks: number, stepSeconds: number): number {
  return ticks * stepSeconds;
}
