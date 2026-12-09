/**
 * Racing Forge — F5 Campeonato/Progressão 1985: API pública determinística.
 * Sem RNG/relógio; pontos somados de `pointsEarned` (fonte F4); dinheiro só
 * via bookings F3 chamados pelo glue do core, nunca daqui.
 */
export * from './contracts';
export * from './standings';
export * from './progression';
