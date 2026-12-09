/**
 * Tela Campeonato (F5) — progressão de temporada mínima sobre o core F5/F3.
 *
 * Regras desta tela (somente UI; nenhuma regra/fórmula vive aqui):
 * - Consome `src/sim/season` (calendário congelado, standings, progressão,
 *   finalização) e `src/sim/economy` (`closeWeek`, `bookChampionshipEconomy`).
 * - Booking de campeonato: `buildChampionshipBookingInput` →
 *   `bookChampionshipEconomy` → `markChampionshipBooked`; `GameState` atualizado
 *   e `syncTeamBalanceMirror` aplicado após atos de economia.
 * - Corrida completa é simulada na tela Corrida (F4); aplicar resultado
 *   (`applyRaceResult`) + booking da rodada (`bookRaceEconomy` F3 +
 *   `markRoundBooked`) integra economia. Fluxo manual MVP aceitável aqui.
 * - Pontos 9-6-4-3-2-1, sem RNG, sem reabastecimento, sem VTEC. Textos PT-BR.
 * - Sem lógica em `src/sim/*` / `src/core/*`; imports extensionless; tipagem strict.
 *
 * Nota de integração: `src/core/state.ts` (não alterável nesta fase) não expõe
 * `getGameState`/`updateGameState`; esta tela mantém `GameState` em memória
 * (módulo) e expõe `getGameState`/`updateGameState` locais + `syncTeamBalanceMirror`
 * do core. Sem perder nenhuma regra da sim; é só o encanamento de estado da UI.
 */
import { saveGame } from '../../core/save';
import {
  getGameState as getGameStateStore,
  syncTeamBalanceMirror,
  updateGameState as updateGameStateStore,
  type GameState,
} from '../../core/state';

function getState(): GameState {
  return getGameStateStore();
}

function setState(updater: (s: GameState) => GameState): GameState {
  const next = updater(getGameStateStore());
  return updateGameStateStore(() => syncTeamBalanceMirror(next));
}
import {
  bookChampionshipEconomy,
  closeWeek,
  type EconomyIssueCode,
} from '../../sim/economy';
import {
  CHAMPIONSHIP_CALENDAR_SEED_1985_MVP,
  CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP,
  CHAMP_ERA_YEAR,
  CHAMP_MVP_ROUNDS,
  CHAMP_POINTS_TOP6,
  CHAMP_WEEKS_BETWEEN_ROUNDS,
  advanceRoundWeek,
  buildChampionshipBookingInput,
  createSeasonState,
  freezeFinalStandings,
  getDriverStandings,
  getNextRoundContext,
  getTeamStandings,
  markChampionshipBooked,
  type CalendarRoundDefinition,
  type ChampionshipIssueCode,
  type CreateSeasonStateInput,
  type DriverStandingRecord,
  type NextRoundContext,
  type PlayerDriverCreationInput,
  type RoundRecord,
  type SeasonState,
  type SeasonStatus,
  type TeamStandingRecord,
} from '../../sim/season';

// ---------------------------------------------------------------------------
// Estado da tela (GameState em memória; persistência opcional via saveGame)
// ---------------------------------------------------------------------------

let announcementKind: 'ok' | 'error' = 'ok';
let announcementText = '';

function persist(): void {
  try {
    saveGame(getState());
  } catch {
    // Sem localStorage no ambiente; GameState em memǸria permanece vǭlido.
  }
}

function setAnnouncement(kind: 'ok' | 'error', text: string): void {
  announcementKind = kind;
  announcementText = text;
}

function clearAnnouncement(): void {
  announcementKind = 'ok';
  announcementText = '';
}

// ---------------------------------------------------------------------------
// Rótulos PT-BR e formatação (apresentação; nunca recalcula pontos/posições)
// ---------------------------------------------------------------------------

const SEASON_STATUS_LABELS_PTBR: Record<SeasonStatus, string> = {
  'not-started': 'Não iniciada',
  'in-progress': 'Em progresso',
  'awaiting-finalization': 'Aguardando finalização',
  finished: 'Finalizada',
};

type RoundStatus = 'scheduled' | 'result-applied' | 'booked' | 'completed';

const ROUND_STATUS_LABELS_PTBR: Record<RoundStatus, string> = {
  scheduled: 'Agendada',
  'result-applied': 'Resultado aplicado',
  booked: 'Reservada',
  completed: 'Concluída',
};

const CHAMPIONSHIP_ISSUE_LABELS_PTBR: Partial<Record<ChampionshipIssueCode, string>> = {
  'champ-season-already-started': 'A temporada já foi iniciada.',
  'champ-season-not-in-progress': 'A temporada não está em progresso.',
  'champ-calendar-invalid': 'Calendário inválido.',
  'champ-invalid-week': 'Semana inválida.',
  'champ-entrant-mismatch': 'Entrada/equipe divergente.',
  'champ-round-out-of-sequence': 'Rodada fora de sequência.',
  'champ-round-already-applied': 'Rodada já aplicada.',
  'champ-round-not-applied': 'Resultado da rodada ainda não aplicado.',
  'champ-round-not-booked': 'Rodada ainda não reservada.',
  'champ-week-mismatch': 'Semana divergente.',
  'champ-result-not-applicable': 'Resultado não aplicável.',
  'champ-points-mismatch': 'Pontos divergentes.',
  'champ-already-finalized': 'Campeonato já finalizado.',
  'champ-final-not-frozen': 'Classificação final não congelada.',
  'champ-final-position-mismatch': 'Posição final divergente.',
  'champ-not-all-rounds-complete': 'Nem todas as rodadas foram concluídas.',
  'champ-save-incoherent': 'Save incoerente.',
  'champ-save-migration-lossy': 'Migração com perda.',
  'champ-save-version-unsupported': 'Versão não suportada.',
};

const ECONOMY_ISSUE_LABELS_PTBR: Partial<Record<EconomyIssueCode, string>> = {
  'economy-insufficient-funds': 'Saldo insuficiente.',
  'economy-invalid-amount': 'Valor inválido.',
  'economy-invalid-week': 'Semana inválida.',
  'economy-week-mismatch': 'Semana divergente na economia.',
  'economy-points-mismatch': 'Pontos divergentes na economia.',
  'economy-invalid-position': 'Posição inválida.',
  'economy-championship-already-booked': 'Prêmio de campeonato já lançado.',
};

function issueLabel(code: string, map: object): string {
  const value = (map as Record<string, string | undefined>)[code];
  return value ?? `Erro: ${code}`;
}

function escapeHtml(value: string): string {
  const map: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return value.replace(/[&<>"']/g, (ch) => map[ch] ?? ch);
}

function fmtInt(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

function roundStatus(round: RoundRecord): RoundStatus {
  if (round.weekAdvanced) return 'completed';
  if (round.economyBooked) return 'booked';
  if (round.resultApplied) return 'result-applied';
  return 'scheduled';
}

function currentRound(season: SeasonState): RoundRecord | null {
  if (season.status !== 'in-progress') return null;
  return season.rounds[season.nextRoundNumber - 1] ?? null;
}

function totalRounds(season: SeasonState): number {
  return season.calendar.length;
}

function currentRoundNumber(season: SeasonState): number {
  if (season.status === 'not-started') return 0;
  const total = totalRounds(season);
  if (total === 0) return 0;
  return Math.min(season.nextRoundNumber, total);
}

// ---------------------------------------------------------------------------
// Ações de progressão (chamam só APIs existentes; rejeição = estado idêntico)
// ---------------------------------------------------------------------------

function collectPlayerDrivers(state: GameState): PlayerDriverCreationInput[] {
  const drivers: PlayerDriverCreationInput[] = [];
  const ordered = [...state.economy.drivers].sort((a, b) => a.driverIndex - b.driverIndex);
  for (const driver of ordered) {
    drivers.push({
      driverId: driver.id,
      namePtBr: driver.namePtBr,
      teamCarIndex: driver.driverIndex,
    });
    if (drivers.length === 2) break;
  }
  return drivers;
}

function startSeasonFlow(): void {
  const state = getState();
  const season = state.season;
  if (season.status !== 'not-started') {
    setAnnouncement('error', issueLabel('champ-season-already-started', CHAMPIONSHIP_ISSUE_LABELS_PTBR));
    return;
  }

  const playerDrivers = collectPlayerDrivers(state);
  if (playerDrivers.length < 2) {
    setAnnouncement(
      'error',
      'São necessários 2 pilotos contratados (F3) para iniciar a temporada; vagas vazias não criam piloto novo.',
    );
    return;
  }

  const calendar: CalendarRoundDefinition[] = CHAMPIONSHIP_CALENDAR_SEED_1985_MVP.map((round) => ({
    roundNumber: round.roundNumber,
    trackId: round.trackId,
    namePtBr: round.namePtBr,
  }));

  const input: CreateSeasonStateInput = {
    seasonYear: CHAMP_ERA_YEAR,
    calendar,
    aiTeams: CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP.map((team) => ({
      teamId: team.teamId,
      namePtBr: team.namePtBr,
      driverIds: [team.driverIds[0], team.driverIds[1]],
    })),
    playerTeamNamePtBr: state.team.name.trim() === '' ? 'Nova Equipe' : state.team.name,
    playerDrivers,
    seasonStartWeekIndex: state.economy.weekIndex,
  };

  const result = createSeasonState(season, input);
  if (!result.ok) {
    setAnnouncement(
      'error',
      `Não foi possível iniciar a temporada. ${issueLabel(result.issue.code, CHAMPIONSHIP_ISSUE_LABELS_PTBR)} (${result.issue.code})`,
    );
    return;
  }

  setState((s: GameState) => ({ ...s, season: result.state }));
  persist();
  setAnnouncement(
    'ok',
    `Temporada ${CHAMP_ERA_YEAR} iniciada: ${calendar.length} rodadas, ${CHAMPIONSHIP_ENTRANT_CATALOG_SEED_MVP.length} equipes AI ×2 pilotos + 2 pilotos do jogador.`,
  );
}

function closeWeekAvailability(state: GameState): { enabled: boolean; reason: string } {
  const season = state.season;
  if (season.status !== 'in-progress') {
    return { enabled: false, reason: 'Temporada não está em progresso.' };
  }
  const round = currentRound(season);
  if (!round) return { enabled: false, reason: 'Nenhuma rodada pendente.' };
  if (round.weekAdvanced) return { enabled: false, reason: `Rodada ${round.roundNumber} já avançada.` };
  if (!round.resultApplied) {
    return {
      enabled: false,
      reason: `Rodada ${round.roundNumber} sem resultado aplicado; corrida + aplicação ocorrem na tela Corrida (F4).`,
    };
  }
  if (!round.economyBooked) {
    return {
      enabled: false,
      reason: `Rodada ${round.roundNumber} aguarda reserva de economia (bookRaceEconomy + markRoundBooked).`,
    };
  }
  if (state.economy.weekIndex === round.scheduledWeekIndex + CHAMP_WEEKS_BETWEEN_ROUNDS) {
    return { enabled: false, reason: 'Semana já fechada; avance a rodada.' };
  }
  if (state.economy.weekIndex !== round.scheduledWeekIndex) {
    return {
      enabled: false,
      reason: `Semana atual ${state.economy.weekIndex}; rodada agendada para semana ${round.scheduledWeekIndex}.`,
    };
  }
  return { enabled: true, reason: `Fecha a semana ${round.scheduledWeekIndex} e aplica patrocínio/salários/custos F3.` };
}

function advanceRoundAvailability(state: GameState): { enabled: boolean; reason: string } {
  const season = state.season;
  if (season.status !== 'in-progress') {
    return { enabled: false, reason: 'Temporada não está em progresso.' };
  }
  const round = currentRound(season);
  if (!round) return { enabled: false, reason: 'Nenhuma rodada pendente.' };
  if (round.weekAdvanced) return { enabled: false, reason: `Rodada ${round.roundNumber} já avançada.` };
  if (!round.resultApplied) {
    return { enabled: false, reason: `Rodada ${round.roundNumber} sem resultado aplicado.` };
  }
  if (!round.economyBooked) {
    return { enabled: false, reason: `Rodada ${round.roundNumber} aguarda reserva de economia.` };
  }
  const expectedWeek = round.scheduledWeekIndex + CHAMP_WEEKS_BETWEEN_ROUNDS;
  if (state.economy.weekIndex !== expectedWeek) {
    return {
      enabled: false,
      reason:
        state.economy.weekIndex === round.scheduledWeekIndex
          ? 'Semana ainda não fechada; use "Fechar semana".'
          : `Semana atual ${state.economy.weekIndex}; esperada ${expectedWeek}.`,
    };
  }
  const isLast = round.roundNumber >= season.calendar.length;
  return {
    enabled: true,
    reason: isLast
      ? 'Última rodada: avança para aguardar finalização do campeonato.'
      : `Avança para a rodada ${round.roundNumber + 1}.`,
  };
}

function championshipAvailability(state: GameState): { enabled: boolean; reason: string } {
  const season = state.season;
  if (season.status === 'finished' || season.championshipBooked) {
    return { enabled: false, reason: 'Campeonato finalizado; prêmio registrado.' };
  }
  if (season.status !== 'awaiting-finalization') {
    return {
      enabled: false,
      reason:
        season.status === 'not-started'
          ? 'Temporada não iniciada.'
          : `Ainda há rodadas pendentes (rodada ${currentRoundNumber(season)} de ${totalRounds(season)}).`,
    };
  }
  return {
    enabled: true,
    reason:
      'Congela classificação final e lança prêmio de construtores 1–8 (tabela F3); posição 9–10 registra sem prêmio.',
  };
}

function closeWeekFlow(): void {
  const state = getState();
  const round = currentRound(state.season);
  const availability = closeWeekAvailability(state);
  if (!availability.enabled || !round) {
    setAnnouncement('error', availability.reason);
    return;
  }
  const result = closeWeek(state.economy, state.ticks);
  if (!result.ok) {
    setAnnouncement(
      'error',
      `Não foi possível fechar a semana. ${issueLabel(result.issue.code, ECONOMY_ISSUE_LABELS_PTBR)} (${result.issue.code})`,
    );
    return;
  }
  setState((s: GameState) => ({ ...s, economy: result.state }));
  persist();
  setAnnouncement('ok', `Semana ${round.scheduledWeekIndex} fechada; economia atualizada.`);
}

function advanceRoundWeekFlow(): void {
  const state = getState();
  const round = currentRound(state.season);
  const availability = advanceRoundAvailability(state);
  if (!availability.enabled || !round) {
    setAnnouncement('error', availability.reason);
    return;
  }
  const result = advanceRoundWeek(state.season, state.economy.weekIndex);
  if (!result.ok) {
    setAnnouncement(
      'error',
      `Não foi possível avançar a rodada. ${issueLabel(result.issue.code, CHAMPIONSHIP_ISSUE_LABELS_PTBR)} (${result.issue.code})`,
    );
    return;
  }
  setState((s: GameState) => ({ ...s, season: result.state }));
  persist();
  const season = getState().season;
  setAnnouncement(
    'ok',
    season.status === 'awaiting-finalization'
      ? 'Todas as rodadas concluídas; aguardando finalização e prêmio.'
      : `Rodada ${round.roundNumber} concluída; próxima rodada ${season.nextRoundNumber}.`,
  );
}

function championshipFinalizationFlow(): void {
  const state = getState();
  const season = state.season;
  const availability = championshipAvailability(state);
  if (!availability.enabled) {
    setAnnouncement('error', availability.reason);
    return;
  }

  // §7 F5, ordem fixa:
  // 1) freezeFinalStandings
  let workingSeason = season;
  if (!workingSeason.finalStandingsFrozen) {
    const frozen = freezeFinalStandings(workingSeason);
    if (!frozen.ok) {
      setAnnouncement(
        'error',
        `Não foi possível congelar a classificação. ${issueLabel(frozen.issue.code, CHAMPIONSHIP_ISSUE_LABELS_PTBR)} (${frozen.issue.code})`,
      );
      return;
    }
    workingSeason = frozen.state;
  }

  // 2) buildChampionshipBookingInput (leitura pura sobre o congelado)
  const bookingInputResult = buildChampionshipBookingInput(workingSeason);
  if (!bookingInputResult.ok) {
    setAnnouncement(
      'error',
      `Não foi possível montar o booking. ${issueLabel(bookingInputResult.issue.code, CHAMPIONSHIP_ISSUE_LABELS_PTBR)} (${bookingInputResult.issue.code})`,
    );
    return;
  }

  // 3) bookChampionshipEconomy (F3 §10.3; prêmio 1×; posição > 8 = 0)
  const bookedEconomy = bookChampionshipEconomy(state.economy, bookingInputResult.input, state.ticks);
  if (!bookedEconomy.ok) {
    setAnnouncement(
      'error',
      `Não foi possível lançar o prêmio. ${issueLabel(bookedEconomy.issue.code, ECONOMY_ISSUE_LABELS_PTBR)} (${bookedEconomy.issue.code})`,
    );
    return;
  }

  const ledgerSeqs = bookedEconomy.ledgerSeqs;
  // 4) markChampionshipBooked
  const marked = markChampionshipBooked(workingSeason, {
    finalPosition: bookingInputResult.input.finalPosition,
    bookedWeekIndex: bookedEconomy.state.weekIndex,
    firstLedgerSeq: ledgerSeqs.length > 0 ? (ledgerSeqs[0] ?? null) : null,
    lastLedgerSeq: ledgerSeqs.length > 0 ? (ledgerSeqs[ledgerSeqs.length - 1] ?? null) : null,
  });
  if (!marked.ok) {
    setAnnouncement(
      'error',
      `Não foi possível marcar o campeonato. ${issueLabel(marked.issue.code, CHAMPIONSHIP_ISSUE_LABELS_PTBR)} (${marked.issue.code})`,
    );
    return;
  }

  setState((s: GameState) => ({
    ...s,
    season: marked.state,
    economy: bookedEconomy.state,
  }));
  persist();

  const finalPosition = bookingInputResult.input.finalPosition;
  const paidNote =
    finalPosition <= 8
      ? `Prêmio lançado pela tabela F3 (posição ${finalPosition}; pontos ${fmtInt(bookingInputResult.input.totalPoints)}).`
      : `Sem prêmio em $ (posição ${finalPosition} > 8); registro feito, temporada encerrada.`;
  setAnnouncement('ok', `Campeonato finalizado. ${paidNote}`);
}

// ---------------------------------------------------------------------------
// Blocos de render
// ---------------------------------------------------------------------------

function renderScoring(): string {
  const items = CHAMP_POINTS_TOP6.map(
    (points, index) => `
      <li><span>${index + 1}º</span><strong>${points}</strong></li>`,
  ).join('');
  return `
    <section class="panel" aria-labelledby="champ-scoring-h">
      <h3 id="champ-scoring-h">Pontuação (top 6)</h3>
      <ol class="points-list" aria-label="Pontos 9-6-4-3-2-1 para quem termina">
        ${items}
      </ol>
      <p class="hint">Só quem termina pontua; 7º em diante e abandonos = 0. Posições contam pontos, vitórias e countback.</p>
    </section>`;
}

function renderStatus(season: SeasonState, state: GameState): string {
  const total = totalRounds(season);
  return `
    <section class="panel" aria-labelledby="champ-status-h">
      <h3 id="champ-status-h">Status da temporada</h3>
      <div class="stat-row">
        <span class="stat">Ano <strong>${fmtInt(season.seasonYear)}</strong></span>
        <span class="stat">Rodada atual <strong>${fmtInt(currentRoundNumber(season))}</strong></span>
        <span class="stat">Total de rodadas <strong>${fmtInt(season.status === 'not-started' ? CHAMP_MVP_ROUNDS : total)}</strong></span>
        <span class="stat">Status <strong>${escapeHtml(SEASON_STATUS_LABELS_PTBR[season.status])}</strong></span>
      </div>
      <ul class="plain-list">
        <li><span>Semana economia (F3)</span><span class="value">${fmtInt(state.economy.weekIndex)}</span></li>
        <li><span>Equipe</span><span class="value">${escapeHtml(state.team.name)}</span></li>
        <li><span>Saldo</span><span class="value">US$ ${fmtInt(state.economy.cashBalanceUsd)}</span></li>
        <li><span>Classificação congelada</span><span class="value">${season.finalStandingsFrozen ? 'sim' : 'não'}</span></li>
        <li><span>Posição final equipe jogador</span><span class="value">${fmtInt(season.finalPlayerPosition)}</span></li>
        <li><span>Pontos finais equipe jogador</span><span class="value">${fmtInt(season.finalPlayerPoints)}</span></li>
        <li><span>Prêmio/marcação de campeonato</span><span class="value">${season.championshipBooked ? 'registrada' : 'não'}</span></li>
      </ul>
      ${
        season.status === 'not-started'
          ? `<p class="hint">Calendário-semente: ${CHAMP_MVP_ROUNDS} rodadas; ao iniciar, congela calendário + registro + agenda determinística.</p>`
          : ''
      }
    </section>`;
}

function renderStartPanel(season: SeasonState): string {
  if (season.status !== 'not-started') return '';
  return `
    <section class="panel" aria-labelledby="champ-start-h">
      <h3 id="champ-start-h">Iniciar temporada</h3>
      <p>
        Cria a temporada determinística ${CHAMP_ERA_YEAR}: <strong>${CHAMP_MVP_ROUNDS} rodadas</strong>
        da semente do contrato, <strong>9 equipes AI ×2 pilotos</strong> + <strong>2 pilotos do jogador</strong>
        (elenco F3 vigente), agenda semanal congelada e standings zerados.
      </p>
      <button type="button" id="champ-start" class="garage-primary">Iniciar temporada</button>
      <p class="hint">Sem RNG; mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado.</p>
    </section>`;
}

function renderNextRound(season: SeasonState, state: GameState): string {
  const nextRound: NextRoundContext | null = getNextRoundContext(season);
  let body: string;
  if (nextRound) {
    const roundRecord = season.rounds[nextRound.roundNumber - 1];
    const namePtBr = roundRecord ? roundRecord.namePtBr : '';
    const weekOk = nextRound.raceConfigWeekIndex === state.economy.weekIndex;
    const roundFlags = roundRecord
      ? `
        <li><span>Resultado aplicado</span><span class="value">${roundRecord.resultApplied ? 'sim' : 'não'}</span></li>
        <li><span>Economia reservada</span><span class="value">${roundRecord.economyBooked ? 'sim' : 'não'}</span></li>
        <li><span>Semana avançada</span><span class="value">${roundRecord.weekAdvanced ? 'sim' : 'não'}</span></li>`
      : '';
    body = `
      <ul class="plain-list">
        <li><span>Rodada</span><span class="value">${fmtInt(nextRound.roundNumber)} de ${fmtInt(totalRounds(season))}</span></li>
        <li><span>Etapa</span><span class="value">${escapeHtml(namePtBr)}</span></li>
        <li><span>Pista (trackId)</span><span class="value"><code>${escapeHtml(nextRound.trackId)}</code></span></li>
        <li><span>Semana agendada</span><span class="value">${fmtInt(nextRound.scheduledWeekIndex)}</span></li>
        <li><span>RaceConfig.weekIndex</span><span class="value">${fmtInt(nextRound.raceConfigWeekIndex)}</span></li>
        <li><span>Semana economia atual</span><span class="value">${fmtInt(state.economy.weekIndex)}</span></li>
        <li><span>Semana bate</span><span class="value">${weekOk ? 'sim' : 'não'}</span></li>
        ${roundFlags}
      </ul>
      <p class="hint">
        ${weekOk ? 'Pode correr na tela Corrida (F4).' : 'Rodada só pode ser criada/aplicada quando economia.weekIndex == semana agendada.'}
      </p>`;
  } else if (season.status === 'not-started') {
    body = '<p class="hint">Temporada não iniciada; nenhuma próxima rodada.</p>';
  } else if (season.status === 'awaiting-finalization') {
    body = '<p class="hint">Todas as rodadas concluídas; aguardando finalização do campeonato.</p>';
  } else {
    body = '<p class="hint">Campeonato finalizado; nenhuma rodada pendente.</p>';
  }
  return `
    <section class="panel" aria-labelledby="champ-next-h">
      <h3 id="champ-next-h">Próxima rodada</h3>
      ${body}
    </section>`;
}

function renderProgression(state: GameState): string {
  const season = state.season;
  if (season.status === 'not-started') return '';
  const closeWeekAv = closeWeekAvailability(state);
  const advanceAv = advanceRoundAvailability(state);
  const championshipAv = championshipAvailability(state);
  const inProgress = season.status === 'in-progress';
  const round = currentRound(season);

  const disabledAttr = (enabled: boolean): string => (enabled ? '' : ' disabled');
  const ariaDisabled = (enabled: boolean): string => `aria-disabled="${enabled ? 'false' : 'true'}"`;

  return `
    <section class="panel" aria-labelledby="champ-progression-h">
      <h3 id="champ-progression-h">Ações de progressão</h3>

      <p class="notice">
        <strong>Corrida completa é simulada na tela Corrida (F4).</strong>
        Aplicar resultado (<code>applyRaceResult</code>) + booking da rodada
        (<code>bookRaceEconomy</code> + <code>markRoundBooked</code>) integra
        economia F3; nesta tela: fechar semana / avançar rodada quando aplicável,
        finalizar campeonato e book de prêmio. Fluxo manual MVP.
      </p>

      ${
        inProgress && round
          ? `
        <h4 class="garage-subhead">Rodada ${fmtInt(round.roundNumber)} — etapa atual</h4>
        <ul class="plain-list">
          <li><span>Status da rodada</span><span class="value">${escapeHtml(ROUND_STATUS_LABELS_PTBR[roundStatus(round)])}</span></li>
          <li><span>Semana agendada</span><span class="value">${fmtInt(round.scheduledWeekIndex)}</span></li>
        </ul>`
          : ''
      }

      <div class="garage-toolbar">
        ${
          inProgress
            ? `
          <button type="button" id="champ-close-week"${disabledAttr(closeWeekAv.enabled)} ${ariaDisabled(closeWeekAv.enabled)}>
            Fechar semana
          </button>
          <button type="button" id="champ-advance"${disabledAttr(advanceAv.enabled)} ${ariaDisabled(advanceAv.enabled)}>
            Avançar rodada / semana
          </button>`
            : ''
        }
        <button
          type="button"
          id="champ-finalize"
          class="garage-primary"
          ${disabledAttr(championshipAv.enabled)} ${ariaDisabled(championshipAv.enabled)}
        >
          Finalizar campeonato e lançar prêmio
        </button>
      </div>

      ${
        inProgress
          ? `
        <p class="hint"><strong>Fechar semana:</strong> ${escapeHtml(closeWeekAv.reason)}</p>
        <p class="hint"><strong>Avançar rodada / semana:</strong> ${escapeHtml(advanceAv.reason)}</p>`
          : ''
      }
      <p class="hint"><strong>Finalizar campeonato e lançar prêmio:</strong> ${escapeHtml(championshipAv.reason)}</p>
    </section>`;
}

function renderCalendar(season: SeasonState): string {
  const started = season.status !== 'not-started';
  const nextRoundNumber = season.status === 'in-progress' ? season.nextRoundNumber : -1;

  let rowsHtml: string;
  if (started && season.rounds.length > 0) {
    rowsHtml = season.rounds
      .map((round) => {
        const status = roundStatus(round);
        const isNext = round.roundNumber === nextRoundNumber;
        return `
          <tr${isNext ? ' aria-current="step"' : ''}>
            <td>${fmtInt(round.roundNumber)}${isNext ? ' <span class="tag">atual</span>' : ''}</td>
            <td>${escapeHtml(round.namePtBr)}</td>
            <td><code>${escapeHtml(round.trackId)}</code></td>
            <td>${fmtInt(round.scheduledWeekIndex)}</td>
            <td>${escapeHtml(ROUND_STATUS_LABELS_PTBR[status])}</td>
          </tr>`;
      })
      .join('');
  } else {
    // Prévia da semente do contrato (nada congelado ainda); calendário real
    // é congelado no `createSeasonState`.
    rowsHtml = CHAMPIONSHIP_CALENDAR_SEED_1985_MVP.map(
      (round) => `
        <tr>
          <td>${fmtInt(round.roundNumber)}</td>
          <td>${escapeHtml(round.namePtBr)}</td>
          <td><code>${escapeHtml(round.trackId)}</code></td>
          <td>—</td>
          <td>${started ? '—' : 'Prévia (não congelada)'}</td>
        </tr>`,
    ).join('');
  }

  return `
    <section class="panel" aria-labelledby="champ-calendar-h">
      <h3 id="champ-calendar-h">Calendário${started ? '' : ' (prévia da semente)'}</h3>
      <table>
        <caption class="hint">${fmtInt(started ? season.calendar.length : CHAMPIONSHIP_CALENDAR_SEED_1985_MVP.length)} rodadas; semana agendada derivada (+${CHAMP_WEEKS_BETWEEN_ROUNDS} semana/rodada).</caption>
        <thead>
          <tr>
            <th scope="col">Rodada</th>
            <th scope="col">Etapa</th>
            <th scope="col">Pista</th>
            <th scope="col">Semana</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </section>`;
}

function renderDriverStandings(season: SeasonState): string {
  const drivers: DriverStandingRecord[] = getDriverStandings(season);
  const teams: TeamStandingRecord[] = getTeamStandings(season);
  const teamNameById = new Map(teams.map((team) => [team.teamId, team.teamNamePtBr]));

  const body =
    drivers.length === 0
      ? '<tr><td colspan="11">Sem pilotos registrados.</td></tr>'
      : drivers
          .map((driver) => {
            const teamName = teamNameById.get(driver.teamIdLast) ?? driver.teamIdLast;
            const wins = driver.positionCounts[0] ?? 0;
            const counts = driver.positionCounts.map((count, index) => `${index + 1}º:${count}`).join(' ');
            return `
              <tr>
                <td>${fmtInt(driver.championshipPosition)}</td>
                <td>${escapeHtml(driver.driverNamePtBr)}<br /><code>${escapeHtml(driver.driverId)}</code></td>
                <td>${escapeHtml(teamName)}</td>
                <td><strong>${fmtInt(driver.pointsTotal)}</strong></td>
                <td>${fmtInt(wins)}</td>
                <td>${fmtInt(driver.starts)}</td>
                <td>${fmtInt(driver.finishes)}</td>
                <td>${fmtInt(driver.dnfs)}</td>
                <td>${fmtInt(driver.bestFinishPosition)}</td>
                <td>${fmtInt(driver.lastRoundPoints)}</td>
                <td>${escapeHtml(counts)}</td>
              </tr>`;
          })
          .join('');

  return `
    <section class="panel" aria-labelledby="champ-drivers-h">
      <h3 id="champ-drivers-h">Classificação de pilotos</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Pos.</th>
            <th scope="col">Piloto</th>
            <th scope="col">Equipe</th>
            <th scope="col">Pontos</th>
            <th scope="col">Vitórias</th>
            <th scope="col">Largadas</th>
            <th scope="col">Terminados</th>
            <th scope="col">Abandonos</th>
            <th scope="col">Melhor</th>
            <th scope="col">Últ. rodada</th>
            <th scope="col">Posições (1º→6º)</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
      <p class="hint">
        Ordem: pontos → countback 1º→6º → terminados → melhor posição → id (asc); desempate estável, sem sorteio.
      </p>
    </section>`;
}

function renderTeamStandings(season: SeasonState): string {
  const teams: TeamStandingRecord[] = getTeamStandings(season);
  const body =
    teams.length === 0
      ? '<tr><td colspan="11">Sem equipes registradas.</td></tr>'
      : teams
          .map((team) => {
            const wins = team.positionCounts[0] ?? 0;
            const counts = team.positionCounts.map((count, index) => `${index + 1}º:${count}`).join(' ');
            return `
              <tr>
                <td>${fmtInt(team.championshipPosition)}</td>
                <td>${escapeHtml(team.teamNamePtBr)}<br /><code>${escapeHtml(team.teamId)}</code>${team.isPlayerTeam ? ' <span class="tag">jogador</span>' : ''}</td>
                <td><strong>${fmtInt(team.pointsTotal)}</strong></td>
                <td>${fmtInt(wins)}</td>
                <td>${fmtInt(team.starts)}</td>
                <td>${fmtInt(team.finishes)}</td>
                <td>${fmtInt(team.dnfs)}</td>
                <td>${fmtInt(team.bestFinishPosition)}</td>
                <td>${fmtInt(team.lastRoundPoints)}</td>
                <td>${escapeHtml(counts)}</td>
                <td>${team.isPlayerTeam ? 'sim' : 'não'}</td>
              </tr>`;
          })
          .join('');

  return `
    <section class="panel" aria-labelledby="champ-teams-h">
      <h3 id="champ-teams-h">Classificação de equipes</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Pos.</th>
            <th scope="col">Equipe</th>
            <th scope="col">Pontos</th>
            <th scope="col">Vitórias</th>
            <th scope="col">Largadas</th>
            <th scope="col">Terminados</th>
            <th scope="col">Abandonos</th>
            <th scope="col">Melhor</th>
            <th scope="col">Últ. rodada</th>
            <th scope="col">Posições (1º→6º)</th>
            <th scope="col">Jogador</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
      <p class="hint">Counters da equipe somam os 2 carros; pontos creditados permanecem com a equipe da rodada.</p>
    </section>`;
}

function renderRoundHistory(season: SeasonState): string {
  const applied = season.rounds.filter((round) => round.resultSummary !== null);
  if (applied.length === 0) return '';
  const rows = applied
    .map((round) => {
      const summary = round.resultSummary;
      if (!summary) return '';
      const winnerEntry = summary.entries.find((entry) => entry.finishPosition === 1);
      const winnerName = winnerEntry ? winnerEntry.driverNamePtBr : '—';
      return `
        <tr>
          <td>${fmtInt(round.roundNumber)}</td>
          <td>${escapeHtml(round.namePtBr)}</td>
          <td>${summary.outcome === 'timeout' ? 'Timeout' : 'Concluída'}</td>
          <td>${escapeHtml(winnerName)}</td>
          <td>${escapeHtml(ROUND_STATUS_LABELS_PTBR[roundStatus(round)])}</td>
        </tr>`;
    })
    .join('');
  return `
    <section class="panel" aria-labelledby="champ-history-h">
      <h3 id="champ-history-h">Rodadas aplicadas</h3>
      <table>
        <thead>
          <tr><th scope="col">Rodada</th><th scope="col">Etapa</th><th scope="col">Resultado</th><th scope="col">Vencedor</th><th scope="col">Status</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </section>`;
}

function renderAnnouncement(): string {
  if (announcementText === '') return '';
  const cls = announcementKind === 'error' ? 'notice champ-error' : 'notice champ-ok';
  const prefix = announcementKind === 'error' ? 'Erro' : 'OK';
  return `<div class="${cls}" role="${announcementKind === 'error' ? 'alert' : 'status'}" aria-live="polite"><strong>${prefix}:</strong> ${escapeHtml(announcementText)}</div>`;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

function renderScreen(container: HTMLElement): void {
  const state = getState();
  const season = state.season;

  container.innerHTML = `
    <div class="screen-head">
      <p class="eyebrow">Campeonato</p>
      <h2>Temporada ${fmtInt(season.seasonYear)}</h2>
      <p class="lead">
        Calendário, progressão rodada a rodada e classificação de pilotos/equipes
        (pontos 9-6-4-3-2-1; desempates determinísticos; sem RNG; sem reabastecimento;
        corrida completa na tela Corrida F4; economia integrada F3/F5).
      </p>
    </div>

    ${renderAnnouncement()}

    <div class="split">
      ${renderStatus(season, state)}
      ${renderScoring()}
    </div>

    ${renderStartPanel(season)}
    ${renderNextRound(season, state)}
    ${renderProgression(state)}
    ${renderCalendar(season)}

    <div class="split">
      ${renderDriverStandings(season)}
      ${renderTeamStandings(season)}
    </div>

    ${renderRoundHistory(season)}

    <div class="notice">
      <strong>Fluxo canônico por rodada:</strong> corrida F4 → <code>applyRaceResult</code> →
      <code>bookRaceEconomy</code> → <code>markRoundBooked</code> → <code>closeWeek</code> →
      <code>advanceRoundWeek</code>. Finalização: <code>freezeFinalStandings</code> →
      <code>buildChampionshipBookingInput</code> → <code>bookChampionshipEconomy</code> →
      <code>markChampionshipBooked</code>. Sem regras novas; sem recalcular pontos/posições na UI.
    </div>
  `;

  // --- Eventos -------------------------------------------------------------
  container.querySelector<HTMLButtonElement>('#champ-start')?.addEventListener('click', () => {
    clearAnnouncement();
    startSeasonFlow();
    renderScreen(container);
  });

  container.querySelector<HTMLButtonElement>('#champ-close-week')?.addEventListener('click', () => {
    clearAnnouncement();
    closeWeekFlow();
    renderScreen(container);
  });

  container.querySelector<HTMLButtonElement>('#champ-advance')?.addEventListener('click', () => {
    clearAnnouncement();
    advanceRoundWeekFlow();
    renderScreen(container);
  });

  container.querySelector<HTMLButtonElement>('#champ-finalize')?.addEventListener('click', () => {
    clearAnnouncement();
    championshipFinalizationFlow();
    renderScreen(container);
  });
}

export function renderChampionship(container: HTMLElement): void {
  renderScreen(container);
}
