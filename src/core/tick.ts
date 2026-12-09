/**
 * Loop de tick fixo (fixed timestep).
 *
 * Regra de ouro do projeto: a simulação avança SOMENTE em passos fixos,
 * sem RNG. O relógio do navegador é usado apenas para acumular tempo e
 * decidir quantos ticks executar — nunca influencia o resultado de um tick.
 *
 * Os callbacks recebem sempre o mesmo `stepSeconds`, garantindo que
 * mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado.
 */

export const TICK_RATE_HZ = 60;
export const FIXED_STEP_SECONDS = 1 / TICK_RATE_HZ;

const FIXED_STEP_MS = FIXED_STEP_SECONDS * 1000;

/** Evita "espiral da morte" após a aba ficar suspensa. */
const MAX_FRAME_MS = 250;
const MAX_STEPS_PER_FRAME = 10;

export interface TickLoopOptions {
  /**
   * Executado a cada tick fixo.
   * @param tickIndex índice do tick (0, 1, 2, ...)
   * @param stepSeconds duração fixa do tick, sempre igual
   */
  onTick: (tickIndex: number, stepSeconds: number) => void;
  /** Opcional: executado a cada frame, para renderização/interpolação. */
  onFrame?: (interpolation: number) => void;
}

export class FixedTickLoop {
  private accumulatorMs = 0;
  private lastFrameMs = 0;
  private nextTickIndex = 0;
  private rafId: number | null = null;
  private readonly options: TickLoopOptions;

  constructor(options: TickLoopOptions) {
    this.options = options;
  }

  get ticks(): number {
    return this.nextTickIndex;
  }

  get running(): boolean {
    return this.rafId !== null;
  }

  start(): void {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.accumulatorMs = 0;
    this.rafId = requestAnimationFrame(this.frame);
  }

  stop(): void {
    if (this.rafId === null) return;
    cancelAnimationFrame(this.rafId);
    this.rafId = null;
  }

  /** Zera o acumulador e o contador de ticks (não altera o estado do jogo). */
  reset(): void {
    this.accumulatorMs = 0;
    this.nextTickIndex = 0;
    this.lastFrameMs = performance.now();
  }

  private readonly frame = (nowMs: number): void => {
    this.rafId = requestAnimationFrame(this.frame);

    let elapsedMs = nowMs - this.lastFrameMs;
    this.lastFrameMs = nowMs;

    if (elapsedMs < 0) elapsedMs = 0;
    if (elapsedMs > MAX_FRAME_MS) elapsedMs = MAX_FRAME_MS;

    this.accumulatorMs += elapsedMs;

    let steps = 0;
    while (
      this.accumulatorMs >= FIXED_STEP_MS &&
      steps < MAX_STEPS_PER_FRAME
    ) {
      this.options.onTick(this.nextTickIndex, FIXED_STEP_SECONDS);
      this.nextTickIndex += 1;
      this.accumulatorMs -= FIXED_STEP_MS;
      steps += 1;
    }

    this.options.onFrame?.(this.accumulatorMs / FIXED_STEP_MS);
  };
}
