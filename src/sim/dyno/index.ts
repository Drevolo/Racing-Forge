/**
 * Racing Forge — núcleo Dinamômetro 1985 (F2): API pública.
 *
 * Determinística por construção (spec F2 §11/DYN-D1…D11): zero RNG, zero relógio
 * de parede, tick fixo 60 Hz, durações de falha em ticks inteiros (M1).
 */
export * from './contracts';
export * from './math';
export * from './model';
export * from './run';
