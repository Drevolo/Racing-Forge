/**
 * Racing Forge — núcleo Oficina/Motor 1985 (F1): API pública.
 *
 * Determinística por construção: sem RNG, sem relógio de parede, sem mutação
 * de inputs. Dyno/curvas (F2), economia/P&D (F3) e corrida (F4) NÃO vivem aqui.
 */
export * from './contracts';
export * from './derived';
export * from './catalogue';
export * from './failures';
export * from './validation';
export * from './assembly';
