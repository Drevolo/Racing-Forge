# Racing Forge — F5 Campeonato / Progressão / Save 1985: especificação determinística

| Campo | Valor |
|---|---|
| Status | **SPEC F5 (escopo reduzido desta entrega) — somente especificação/contratos.** Campeonato, progressão entre corridas e save de carreira. Nenhuma implementação, UI ou simulação é feita por este documento. |
| Arquivo-irmão | `docs/f5-championship-contracts.ts` (tipos/constantes/catálogos-semente; sem lógica). rf-sim copia/adapta para `src/sim/season/contracts.ts` (ajustando imports para `../race/contracts`, `../economy/contracts`, `../../core/state`). |
| Fontes de verdade | `Racing-Forge-plano-execucao.txt` (F5 Campeonato & Polimento; §2 "Campeonato"; F4 Corrida; F3 Economia), `AGENTS.md`, `docs/f4-race-spec.md` + `docs/f4-race-contracts.ts` (`RaceResult`, `RaceResultEntry`, `economyBookingDraft`), `docs/f3-economy-spec.md` + `docs/f3-economy-contracts.ts` (`closeWeek` C1–C7, `bookRaceEconomy` §10.2, `bookChampionshipEconomy` §10.3, `ChampionshipEconomyBookingInput`, prêmio §6.1), `src/core/state.ts` (`SCHEMA_VERSION = 2`, `POINTS_TOP6`, `SeasonInfo` atual), `src/core/save.ts` (envelope/`SAVE_KEY`), `src/data/season.json` (placeholder v1, `rounds: []`). |
| Consumidores | `rf-sim` (`src/sim/season/*`: standings/progressão; `src/core/state.ts`/`save.ts`: schema v3/migração; glue de orquestração em `src/core/*`), `rf-ui` (tela Campeonato consumindo standings/round records), `rf-tests` (§9), `rf-copy` (PT-BR a partir dos códigos). |
| Fora desta entrega | UI/canvas, tutorial, SFX, acessibilidade, balanceamento de constantes de catálogo (rf-formulas beta, sempre revisado). Ver §11. |

> **Regra de ouro (plano):** ZERO aleatoriedade em campeonato, progressão e save.
> Mesmas entradas + mesmas decisões + mesma sequência de semanas/ticks = mesmos pontos,
> mesma classificação e mesmo estado salvo. Nenhum sorteio em calendário, grid de
> entrada, desempate ou prêmio.

---

## 0. Decisões de contrato (antes das regras — valem para toda a F5)

| # | Decisão | Por quê / consequência |
|---|---|---|
| M1 | **Pontos são inteiros e só de quem termina.** `pointsEarned` da F4 já vem pronto por entrada (`RACE_POINTS_TOP6[finishPosition−1]` se terminou em 1–6, senão 0; DNF = 0 mesmo com bom progresso). A F5 **soma** esses valores; ela nunca recalcula pontos a partir de `classificationPosition`. A única conferência da F5 é de integridade (§5.2): `pointsEarned` deve bater com a tabela a partir de `finishPosition`, senão rejeita o apply inteiro. | Uma fonte de pontos (F4); erro de classificação não vira ponto silencioso no campeonato. |
| M2 | **Standings são counters persistidos, derivados do histórico.** `SeasonState.driverStandings`/`teamStandings` são acumuladores atualizados **uma vez por apply**; o histórico lite por rodada (`RoundResultSummary`) é a fonte de auditoria. Invariante testável: `standings == recompute(history)` a qualquer instante (§6.3). | Save/load no meio da temporada e recomputação dão o mesmo resultado; bug de acúmulo é detectável. |
| M3 | **Semana é a unidade de agenda; tick é só carimbo.** Rodada `r` tem `scheduledWeekIndex = seasonStartWeekIndex + (r−1) × CHAMP_WEEKS_BETWEEN_ROUNDS` (MVP: 1 semana entre rodadas). A corrida da rodada `r` só pode ser criada/aplicada com `economy.weekIndex == scheduledWeekIndex(r)` — o `RaceConfig.weekIndex` da F4 e o `weekIndex` do draft de booking F3 já carregam esse valor. Fechar a semana (`closeWeek` F3) é ato separado, **depois** do booking. | Cadência corrida→booking→fechamento é fixa e reproduzível; pular semana sem correr é impossível por gate (§4.3), não por convenção de UI. |
| M4 | **Ordem de integração por rodada é fixa e atômica por etapa:** (1) corrida F4 produz `RaceResult`; (2) `applyRaceResult` (F5, puro) valida e acumula pontos/histórico; (3) `bookRaceEconomy` (F3) lança taxa/consumíveis/prêmio/patrocínio/dano; (4) `markRoundBooked` (F5) carimba o flag; (5) `closeWeek` (F3) fecha a semana da rodada; (6) `advanceRoundWeek` (F5) move a progressão. Se (3) falha, (2) já aplicado **não** é desfeito: a rodada fica `resultApplied && !economyBooked` e só o retry de (3)+(4) destrava o avanço. | Dinheiro continua tendo fonte única (F3) e pontos, fonte única (apply); nenhum passo paga ou pontua duas vezes (guardas de idempotência dos dois lados). |
| M5 | **Entrantes AI congelados; piloto do jogador substituível.** As 9 equipes AI e seus 18 pilotos são catálogo congelado em `SeasonState.entrantRegistry` na criação. Pilotos do jogador são os_ids F3 vigentes na criação; **trocar piloto no meio da temporada** (terminar + contratar na F3) registra o novo `driverId` na primeira aparição (standings dele começam em 0; pontos do substituído ficam com ele em pilotos e já creditados permanecem na equipe em construtores). Driver AI fora do registro ⇒ apply rejeitado. | Espelha a realidade de troca de piloto sem RNG de mercado e sem reescrever passado. |
| M6 | **Save de carreira é `GameState` inteiro em schema v3**, com `SeasonState` substituindo o `SeasonInfo` do scaffold. Sessão de corrida em andamento (`RaceSessionState` F4) e `EngineAssemblyState` (F1) são campos do `GameState` v3 **se/quando** rf-sim os embutir (integração F1/F4, fora desta spec); a F5 define só o envelope, a validação de coerência da parte de campeonato e a migração v2→v3 (§8). | "Carreira completa" = tudo que decide o futuro; nada é reconstruído por catálogo ao carregar. |
| M7 | **Calendário é dado, não código.** `CalendarRoundDefinition[]` (rodada, `trackId`, nome genérico) é congelado no `SeasonState` na criação, a partir de `src/data/season.json` (rf-sim bumpa o dado para v2 com a semente do contrato). A F5 valida forma/faixas; existência das pistas em `tracks.json` é gate do rf-sim ao montar a corrida (G4 da F4), não da F5. | Mesma temporada salva + mesmo catálogo = mesmo futuro; trocar `tracks.json` depois não reescreve o calendário já criado. |

---

## 1. Escopo F5 e regras travadas

A F5 **desta entrega** entrega a **especificação** de: calendário 1985 genérico,
progressão rodada a rodada integrando F4 (resultado) e F3 (booking + `closeWeek`),
pontuação 9-6-4-3-2-1 acumulada, classificação de pilotos e de equipes
(construtores) com desempates determinísticos, prêmio de campeonato via booking F3,
e save/load versionado de carreira completa com migração mínima v2→v3.

| Regra travada (plano) | Como a F5 cumpre |
|---|---|
| Era 1985; **1.5L turbo OU 3.0L aspirado** | Campeonato não escolhe motor; o layout vive no snapshot F4 de cada corrida. Nenhum campo F5 referencia layout. |
| **Sem reabastecimento** | Nenhum campo/ato F5 repõe combustível; o `fuelRemainingL` da F4 é só histórico de corrida. |
| Pontos **9-6-4-3-2-1** (top 6) | `CHAMP_POINTS_TOP6` ≡ `POINTS_TOP6` ≡ `RACE_POINTS_TOP6` ≡ `ECONOMY_POINTS_TOP6`. Só `finishPosition ∈ 1..6` pontua (§3). |
| Somente gestão (sem dirigir) | Progressão é decisão de botão (correr rodada, fechar semana, finalizar); nenhum campo de pilotagem. |
| Câmbio manual, eletrônica limitada | Nenhum item F5 muda essa abstração (é F4/t snapshot). |
| **Sem VTEC** | Nada no campeonato altera perfil de comando/carros entre rodadas. |
| Nomes genéricos, sem licença | Calendário/equipes/pilotos AI usam nomes fictícios PT-BR da semente do contrato. |
| Determinismo, sem RNG | Invariantes §10; gates atômicos (validação antes de qualquer mutação; rejeição = estado idêntico). |
| Prêmio de campeonato (plano F3 §6.1) | Posição final de **equipes** 1–8 → `CHAMPIONSHIP_PRIZE_USD_BY_POSITION` (F3), lançado **uma vez** por `bookChampionshipEconomy` (§7). Pontos de piloto não geram prêmio em $. |

**Não entra na F5 desta entrega (registrado, §11):** UI da tela Campeonato,
tutorial, SFX, acessibilidade, polimento/balanceamento fino (o plano chama a fase
de "F5 — Campeonato & Polimento"; polimento é de rf-ui/rf-copy/orquestrador),
descarte de piores resultados, qualificação/grid, segunda temporada/carryover.

---

## 2. Tempo, unidades e calendário

### 2.1 Unidades

| Grandeza | Unidade/convenção | Faixa |
|---|---|---|
| Pontos (`points*`) | inteiro (tabela 9-6-4-3-2-1) | ≥ 0; por rodada ∈ {9,6,4,3,2,1,0} |
| Rodada (`roundNumber`) | inteiro 1-based | 1..N (N = tamanho do calendário) |
| Semana (`*WeekIndex`) | inteiro (F3 `weekIndex`) | ≥ 0 |
| Contadores de posição (`positionCounts[6]`) | inteiro | índice 0 = vitórias (1º) … índice 5 = sextos lugares |
| Dinheiro | **só na F3** (`*Usd`); a F5 nunca carrega valor monetário | — |

Valores fora do tipo/faixa são rejeitados na borda com issue (§10), nunca
arredondados ou "reparados" silenciosamente.

### 2.2 Calendário (`CalendarRoundDefinition[]`)

- Tamanho `N` inteiro **1..24** (`CHAMP_MIN_ROUNDS`/`CHAMP_MAX_ROUNDS`); catálogo
  MVP 1985 = **16 rodadas** (`CHAMP_MVP_ROUNDS`, semente `CHAMPIONSHIP_CALENDAR_SEED_1985_MVP`).
  Testes usam calendários pequenos via `createSeasonState` (ex.: 3 rodadas) — o MVP
  de produto é 16.
- `roundNumber` contíguo 1..N, na ordem do array (array fora de ordem = dado
  inválido, `CHAMP_CALENDAR_INVALID` — rf-sim não ordena silenciosamente).
- `trackId` não-vazio, estável; unicidade de `trackId` **não** é exigida (repetir
  pista em duas rodadas é dado legítimo).
- `namePtBr` genérico, sem marca.
- **Sem campo de semana no calendário:** a semana é derivada (§2.3). Intervalo
  irregular entre rodadas (feriado, viagem) exigiria campo novo — fora do MVP (§11).

### 2.3 Agenda semanal (derivada, congelada por rodada)

```
scheduledWeekIndex(r) = seasonStartWeekIndex + (r - 1) * CHAMP_WEEKS_BETWEEN_ROUNDS   // MVP: +1
```

- `seasonStartWeekIndex` = `economy.weekIndex` no ato de `createSeasonState`
  (congelado; o MVP de produto cria a temporada na semana 0, mas a criação em
  semana posterior é legal e só desloca a agenda).
- Cada `RoundRecord` guarda seu `scheduledWeekIndex` já resolvido na criação —
  leitura posterior nunca recalcula a partir de constante que possa mudar.
- Linha do tempo canônica de uma temporada de N rodadas:
  `semana S` (corrida 1) → booking → fecha `S` → `S+1` (corrida 2) → … →
  `S+N−1` (corrida N) → booking → fecha `S+N−1` → `S+N` (finalização).

---

## 3. Pontuação e classificação (standings)

### 3.1 Acúmulo por rodada

Para cada entrada da classificação F4, no apply (§5):

- `pointsEarned` (validado, §5.2) soma em `driverStandings[driverId].pointsTotal`
  e em `teamStandings[teamId].pointsTotal` — equipe **daquela rodada** (§5.3).
- `finishPosition ∈ 1..6` ⇒ `positionCounts[finishPosition−1] += 1` nos dois standings.
- `finished == true` ⇒ `finishes += 1`; senão (DNF: `retired`/`crashed`/timeout)
  ⇒ `dnfs += 1`. `starts += 1` para todo carro que largou (toda entrada classificada).
- `bestFinishPosition` = mínimo histórico de `finishPosition` não-nulo (`null` se nunca terminou).
- `teamIdLast`/`teamNamePtBr` do piloto = equipe da última aparição (troca de
  equipe do jogador atualiza a exibição; counters anteriores não migram).

Ordem de processamento dentro do apply: entradas em ordem de
`classificationPosition` asc (a ordem do array `classification` da F4 já é essa;
a F5 itera nessa ordem, nunca em ordem de `carIndex` para acumular — somas de
inteiros são comutativas, mas a ordem fica fixa para auditoria de log).

### 3.2 Ordem das classificações (total, sem empate residual)

**Pilotos** — chave lexicográfica, nesta ordem:
1. `pointsTotal` desc;
2. `positionCounts[0]` desc (vitórias), depois `[1]`, `[2]`, `[3]`, `[4]`, `[5]` desc (**countback** 1º→6º);
3. `finishes` desc;
4. `bestFinishPosition` asc (`null` = pior que qualquer número);
5. `driverId` asc (comparação `<` de strings JS, por code unit) — desempate final **estável**, nunca sorteio.

**Equipes** — mesma cadeia sobre os counters da equipe, desempate final por `teamId` asc.

`championshipPosition` (1..N, permutação sem repetição) é **recomputada para
todos** ao fim de cada apply e guardada em cada registro (é o que a UI exibe e o
que o booking final consome). Antes da primeira rodada, as posições são as da
cadeia acima sobre counters zerados (ordem de IDs) — determinística, sem rodada fantasma.

> **Sem descarte de resultados.** Todos os pontos de todas as rodadas contam
> (o histórico de 1985 real descartava piores resultados — fora do plano/MVP,
> §11). Se um dia entrar, é campo novo em `DriverStandingRecord` + recompute
> novo, com revisão de spec; nunca um filtro silencioso no somatório.

### 3.3 Prêmio de campeonato ≠ pontos

`finalPosition` do booking final é a `championshipPosition` final da **equipe do
jogador** (1–8 pagam pela tabela F3; 9–10 = 0 sem lançamento). Pontos de piloto
não viram prêmio. A F5 entrega `ChampionshipEconomyBookingInput`
{`seasonYear`, `finalPosition`, `totalPoints`} (§7); valores USD são da F3.

---

## 4. Máquina de estados e progressão

### 4.1 `SeasonState.status`

| Status | Significado | Sai para |
|---|---|---|
| `not-started` | estado vazio criado com o save (sem calendário congelado ainda) | `in-progress` via `createSeasonState` |
| `in-progress` | temporada rodando; `nextRoundNumber` ∈ 1..N | `awaiting-finalization` quando a última rodada avança a semana |
| `awaiting-finalization` | todas as rodadas completas; posições finais a congelar e prêmio a lançar | `finished` via `markChampionshipBooked` |
| `finished` | temporada encerrada e prêmio lançado (ou posição > 8 ⇒ lançado 0, ainda assim `finished` com booking registrado na F3) | — (segunda temporada: fora do MVP, §11) |

`finalStandingsFrozen: boolean` separa "congelar" de "lançar o prêmio" dentro de
`awaiting-finalization`: `freezeFinalStandings` (§7) congela
`finalPlayerPosition`/`finalPlayerPoints` a partir dos standings; depois disso
nenhum apply é possível (não há rodada pendente) e o booking consome o congelado.

### 4.2 `RoundRecord` (flags, não enum único)

Por rodada, persistido: `resultApplied`, `economyBooked`, `weekAdvanced`
(booleans) + `resultSummary | null`. A UI deriva o rótulo
(`scheduled` / `result-applied` / `booked` / `completed`) dessas flags — derivação
de exibição de rf-ui, não estado novo. Invariante: `weekAdvanced ⇒ economyBooked
⇒ resultApplied`; `resultSummary ≠ null ⇔ resultApplied`.

### 4.3 Sequência canônica por rodada (orquestração de rf-sim)

```
1. rf-sim monta RaceConfig F4 com round = nextRoundNumber,
   weekIndex = scheduledWeekIndex(nextRoundNumber)          // gate: == economy.weekIndex
2. corrida F4 roda (sessão pode ser salva à parte, §8.3)
   - abortada pelo operador ('aborted-operator', sem RaceResult):
       rodada intocada — pode correr de novo na mesma semana (§5.4)
   - 'completed' | 'timeout': produz RaceResult
3. applyRaceResult(season, result)        → pontos + histórico + standings (F5 puro)
4. bookRaceEconomy(economy, result.economyBookingDraft, tick)   (F3, idempotente)
5. markRoundBooked(season, round)         → economyBooked = true
6. closeWeek(economy, tick)               → weekIndex = scheduledWeekIndex(r) + 1
7. advanceRoundWeek(season, economy.weekIndex)  → weekAdvanced = true;
   nextRoundNumber++  OU  status = 'awaiting-finalization' (se r == N)
```

Gates que impedem "pular" etapas:
- Correr a rodada fora da semana agendada (passo 1 com `economy.weekIndex ≠
  scheduledWeekIndex`) = `CHAMP_WEEK_MISMATCH` antes do tick 0 da corrida.
  Fechar a semana sem correr apenas torna a rodada **atrasada para sempre**
  (não há remarcação no MVP) — a UI deve desabilitar "fechar semana" enquanto a
  semana corrente tiver rodada `scheduled` não aplicada. (Alternativa futura:
  reagendamento determinístico por offset — fora do MVP, §11.)
- `markRoundBooked` sem `resultApplied` = `CHAMP_ROUND_NOT_APPLIED`.
- `advanceRoundWeek` sem `economyBooked` = `CHAMP_ROUND_NOT_BOOKED`; com
  `weekIndex` diferente de `scheduledWeekIndex(r)+1` = `CHAMP_WEEK_MISMATCH`.
- Apply de rodada ≠ `nextRoundNumber` = `CHAMP_ROUND_OUT_OF_SEQUENCE`;
  apply repetido = `CHAMP_ROUND_ALREADY_APPLIED` (zero mudança).

### 4.4 Criação da temporada

`createSeasonState(input)` exige, nesta ordem de gates:
`status == 'not-started'` (senão `CHAMP_SEASON_ALREADY_STARTED`) →
calendário válido (§2.2, `CHAMP_CALENDAR_INVALID`) →
registro de entrantes válido (§5.3: exatamente 9 equipes AI × 2 pilotos, IDs
únicos, nomes não-vazios — `CHAMP_ENTRANT_MISMATCH`) →
`seasonStartWeekIndex` inteiro ≥ 0 (`CHAMP_INVALID_WEEK`).
Efeito: congela calendário/registro/agenda, cria `RoundRecord[]` zerados,
inicializa standings de todos os registrados (AI + pilotos do jogador presentes
na criação) com posições derivadas (§3.2), `status = 'in-progress'`,
`nextRoundNumber = 1`.

---

## 5. Integração com o `RaceResult` (F4) — o apply

### 5.1 Entrada e identificação

`applyRaceResult(season, result: RaceResult)` consome o resultado **completo**
da F4. A identidade de cada carro vem de `result.configSnapshot.entries[carIndex]`
(frozen na corrida): `driverId`, `driverNamePtBr`, `teamNamePtBr`,
`teamCarIndex`, `controller`. O `RaceResultEntry` traz `carIndex`,
`teamCarIndex`, `finishPosition`, `pointsEarned`, `finished`, `status`. A F5
nunca pede nome/equipe à classificação — lê do snapshot da própria corrida.

### 5.2 Validações (ordem fixa; qualquer falha = rejeição total, zero mutação)

| # | Gate | Código |
|---|---|---|
| A1 | `season.status == 'in-progress'` | `CHAMP_SEASON_NOT_IN_PROGRESS` |
| A2 | `result.round == season.nextRoundNumber` e `result.seasonYear == season.seasonYear` | `CHAMP_ROUND_OUT_OF_SEQUENCE` |
| A3 | `result.outcome ∈ {'completed','timeout'}` (tipo F4 já garante; abortado nem chega aqui — §5.4) | `CHAMP_RESULT_NOT_APPLICABLE` |
| A4 | `result.configSnapshot.weekIndex == rounds[r].scheduledWeekIndex` | `CHAMP_WEEK_MISMATCH` |
| A5 | `rounds[r].resultApplied == false` | `CHAMP_ROUND_ALREADY_APPLIED` |
| A6 | `classification` tem exatamente 20 entradas, `carIndex` 0..19 únicos | `CHAMP_ENTRANT_MISMATCH` |
| A7 | para cada entrada: exatamente 2 com `teamCarIndex ≠ null` (0 e 1) e 18 AI; `driverId` de AI ∈ registro congelado; `driverId` de jogador não-nulo | `CHAMP_ENTRANT_MISMATCH` |
| A8 | para cada entrada: `pointsEarned == (finishPosition ∈ 1..6 ? CHAMP_POINTS_TOP6[finishPosition−1] : 0)` e `finished == (finishPosition ≠ null)` | `CHAMP_POINTS_MISMATCH` |

### 5.3 Resolução de equipes (congelada por rodada)

- Carro do jogador (`teamCarIndex` 0/1) ⇒ `teamId = CHAMP_PLAYER_TEAM_ID`
  (`'player-team'`), nome = `teamNamePtBr` da entrada da corrida.
- Carro AI ⇒ `teamId = entrantRegistry.aiDriverTeamById[driverId]` (congelado na
  criação; o `teamNamePtBr` da entrada é só exibição da rodada).
- Piloto do jogador com `driverId` novo (substituição pós-criação, M5): registra
  em `playerDriverRegistrations` (append ordenado pela ordem de aparição:
  `classificationPosition` asc dentro do apply) e cria seu `DriverStandingRecord`
  zerado **antes** de acumular a rodada.

O `RoundResultSummary.entries[]` guarda `teamId` **resolvido** por entrada —
é ele que o recompute (§6.3) usa; nunca re-resolve equipe por nome.

### 5.4 Abort e timeout

- **`aborted-operator`**: não existe `RaceResult`; `applyRaceResult` não é
  chamado e a rodada permanece `scheduled` (pode re-correr na mesma semana,
  com outro `RaceConfig.id`). Nenhum ponto/booking fantasma.
- **`timeout`**: existe `RaceResult` com quem terminou classificado e o resto
  DNF; aplica e reserva normalmente (pontos só de quem terminou, A8).

### 5.5 O que o apply NÃO faz

Não lança dinheiro (F3), não aplica `updatedPlayerEngineParts` ao assembly F1
(rf-sim aplica ao receber o resultado — integração F4 §10, registada aqui para
não se perder), não fecha semana, não avança rodada. Retorna o `SeasonState`
novo + o `RoundResultSummary` gravado (para rf-ui/log).

---

## 6. Histórico e recompute

### 6.1 `RoundResultSummary` (lite, persistido)

Por rodada aplicada: `raceId` (= `result.id`), `outcome`, `trackId`,
`startTickGlobal`, `endTickExclusive`, `totalTicksExecuted`, `winnerCarIndex`,
`entries[]` (ordem de `classificationPosition`: `carIndex`, `driverId`,
`teamId`, `classificationPosition`, `finishPosition | null`, `finished`,
`status`, `retirementRuleId`, `pointsEarned`), e os snapshots lite de standings
após a rodada (`driverStandingsAfter`/`teamStandingsAfter`:
`{id, position, points}` na ordem da classificação derivada).

**Não** persiste `samples`, `events` nem `configSnapshot` inteiro no save de
carreira (tamanho; a corrida é reproduzível por re-simulação a partir de
config+comandos enquanto rf-sim os mantiver fora do save de carreira — §8.3).
O lite basta para recompute e para a tela de campeonato.

### 6.2 Resolução de nomes no histórico

`entries[]` guarda também `driverNamePtBr`/`teamNamePtBr` **da corrida**
(snapshot), para a tela histórica não depender de catálogo vivo.

### 6.3 Recompute (função pura de leitura/validação)

`recomputeStandings(history: RoundResultSummary[])` refaz counters e posições
começando do zero, iterando rodadas na ordem do array e entradas na ordem
gravada. Usos: validação de save (§8.2), testes (§9), e qualquer "reconstruir
standings" legítimo. Divergência entre persistido e recomputado = save inválido
(`CHAMP_SAVE_INCOHERENT`), nunca reparo silencioso.

---

## 7. Finalização e prêmio de campeonato

Sequência (após o passo 7 da §4.3 da última rodada):

```
1. freezeFinalStandings(season)     // F5 puro
   exige: status 'awaiting-finalization', todas as rodadas weekAdvanced,
          !finalStandingsFrozen
   efeito: finalStandingsFrozen = true;
           finalPlayerPosition = teamStandings[player-team].championshipPosition
           finalPlayerPoints   = teamStandings[player-team].pointsTotal
2. input = buildChampionshipBookingInput(season)   // leitura pura
           exige finalStandingsFrozen; devolve {seasonYear, finalPosition, totalPoints}
3. bookChampionshipEconomy(economy, input, tick)   // F3 §10.3 (prêmio 1–8 + objetivo
                                                    // 'championship-position-at-or-better')
4. markChampionshipBooked(season, {finalPosition, bookedWeekIndex, firstLedgerSeq, lastLedgerSeq})
   exige: finalStandingsFrozen && !championshipBooked && finalPosition confere com o congelado
   efeito: championshipBooked = true; status = 'finished'
```

- Congelar duas vezes = `CHAMP_ALREADY_FINALIZED`; marcar booked sem congelar =
  `CHAMP_FINAL_NOT_FROZEN`; `finalPosition` divergente no passo 4 =
  `CHAMP_FINAL_POSITION_MISMATCH`.
- O guarda anti-duplo-pagamento real é da F3 (`CHAMPIONSHIP_ALREADY_BOOKED`);
  o da F5 é de estado. Os dois juntos: repetir a sequência inteira falha no
  passo 1, sem tocar o ledger.
- Posição final 9–10: booking lança 0 (sem entrada) na F3, mas o passo 4 ainda
  marca `finished` — temporada encerrada, não "pendente para sempre".

---

## 8. Save / load de carreira (schema v3)

### 8.1 Formato

`rf-sim` bumpa `SCHEMA_VERSION` 2 → **3** em `src/core/state.ts` (comentário
existente já prevê o bump a cada mudança de formato). `SAVE_KEY` passa a
`racing-forge:save:v3` automaticamente (template existente). O envelope não muda
de forma: `{schemaVersion: 3, savedAt (metadado, fora da sim), state: GameState}`.

`GameState` v3 (mudanças vs. v2 — o resto é herança F1/F3 já integrada):
- `season: SeasonState` **substitui** `season: SeasonInfo` (o scaffold
  `round`/`points` morre; fonte de rodada/pontos passa a ser `SeasonState`).
- `economy: EconomyState` (já existe, F3) — **sem** mudança de forma nesta fase.
- `engineAssembly: EngineAssemblyState | null` e `raceSession: RaceSessionState | null`:
  campos de integração F1/F4 — a F5 **especifica que devem existir** para a
  carreira ser completa (M6) e serem dado plano serializável; quem os embute é
  rf-sim nas integrações F1/F4 (se já existirem quando a F5 for implementada,
  não duplicar).

Serialização: JSON de dados planos (arrays ordenados, `Record` por id, sem
`Set`/`Map`/`Date` no estado). O `savedAt` do envelope é o único relógio
permitido e não participa de nenhuma conta (§0 da F4/F3 herdado).

### 8.2 Validação no load (além do `schemaVersion`)

`loadGame` atual só checa envelope raso. Para a carreira ser confiável, rf-sim
deve validar `SeasonState` com `validateSeasonState` (leitura pura) antes de
aceitar: calendário contíguo e `rounds[]` do mesmo tamanho; `scheduledWeekIndex`
aritmético (§2.3); flags coerentes (§4.2) e `nextRoundNumber` coerente com as
flags; standings == recompute(history) (§6.3); posições = permutação 1..N na
ordem da cadeia (§3.2); `finalPlayer*` presentes ⇔ `finalStandingsFrozen`.
Qualquer falha ⇒ load rejeitado (`null`, mesmo molde atual) — **sem** reparo,
sem defaults injetados, sem "carregar metade".

### 8.3 O que viaja / o que não viaja

| Viaja no save de carreira | Não viaja (decisão) |
|---|---|
| `SeasonState` inteiro (calendário congelado, registro, rounds+histórico lite, standings, flags finais) | `RaceResult` completo (samples/events/configSnapshot) de rodadas passadas — só o lite (§6.1) |
| `EconomyState` inteiro (ledger incluso — é a auditoria) | Catálogos vivos (`season.json`, `tracks.json`): o congelado no estado é a verdade |
| `ticks` global, `team`, `engine` config | — |
| `raceSession` **se** houver sessão em andamento (F4 §10: serializável e retomável idêntico — teste RACE-T02 é da F4; a F5 só exige que, presente, ele viaje inteiro) | — |

Salvar **durante** uma corrida com `raceSession = null` (descartando a sessão)
é perda de progresso do jogador, não corrupção: decisão de produto da UI; a
spec só fixa que sessão presente é persistida por inteiro ou não é salva.

### 8.4 Migração mínima v2 → v3

Saves v1 já são rejeitados hoje (chave versionada + checagem de
`schemaVersion`); isso não muda. Para v2 (F3 embutida, `SeasonInfo` scaffold):

- Conversão **somente sem perda**: `state.season.round == 0 && state.season.points == 0`
  (o scaffold nunca foi escrito por sim alguma — só inicializado em 0) ⇒
  `SeasonState` novo em `not-started`, com `seasonStartWeekIndex = null` (a
  agenda nasce no `createSeasonState`, na semana que estiver vigente — nunca
  retroativa). Demais campos de v2 são copiados intactos.
- `round ≠ 0 || points ≠ 0` ⇒ migração **rejeitada** (`CHAMP_SAVE_MIGRATION_LOSSY`):
  não há histórico para reconstruir standings, e inventar pontos seria quebrar
  o determinismo. Load retorna `null` (novo jogo).
- `season.year ≠ 1985` ou `schemaVersion ≠ 2` na entrada ⇒ rejeitada
  (`CHAMP_SAVE_VERSION_UNSUPPORTED`).
- O conversor lê a chave legada `racing-forge:save:v2` explicitamente (a
  `SAVE_KEY` corrente aponta para v3); migrado com sucesso, rf-sim grava o save
  v3 e pode apagar o v2. Falha de escrita não invalida a migração em memória.

Tipos da migração no contrato: `LegacyV2SaveProjection` (só os campos lidos) e
`SaveMigrationResult`. Algoritmo é deste §8.4; código é de rf-sim em
`src/core/save.ts`.

---

## 9. Casos para rf-tests (obrigatórios; asserções por código/valor, nunca PT-BR)

Pré-condição comum: fixture com calendário de 3 rodadas, 9 equipes AI + jogador
(registro mínimo), pilotos com `driverId` conhecidos, `seasonStartWeekIndex = 0`.
Toda constante `TODO_BALANCEAMENTO` alterada exige golden novo no mesmo passo.

| ID | Caso | Esperado (determinístico) |
|---|---|---|
| CHAMP-T01 | Repetibilidade: criar temporada + 3 rodadas completas (corrida fixture → apply → booking stub/F3 → mark → closeWeek → advance) 2× do zero | `SeasonState` final idêntico campo a campo (standings, histórico, flags) |
| CHAMP-T02 | Pontos da rodada 1: fixture com ordem de chegada conhecida (terminados 1º–7º + 1 DNF em 5º por progresso) | pontos por piloto/equipe batem com 9-6-4-3-2-1 **só dos terminados**; DNF com `pointsEarned=0`; `positionCounts` corretos |
| CHAMP-T03 | Desempate: dois pilotos empatados em pontos, um com vitória e outro com três 2ºs; e par empatado em tudo até `finishes` | ordem pela cadeia §3.2 (vitória vence o countback); último par desempata por `driverId` asc; posições são permutação 1..20 |
| CHAMP-T04 | Construtores: pontos dos 2 carros somam na equipe certa; troca de piloto do jogador no meio (novo `driverId` na rodada 2) | equipe soma os dois; novo piloto começa em 0 e pontua para a equipe; pontos do substituído ficam com ele em pilotos e já creditados ficam na equipe |
| CHAMP-T05 | Idempotência: aplicar o mesmo `RaceResult` 2×; marcar booked 2× | 2º apply `CHAMP_ROUND_ALREADY_APPLIED`, 2º mark rejeitado, estado byte-idêntico após cada rejeição |
| CHAMP-T06 | Fora de sequência: aplicar resultado da rodada 2 com `nextRoundNumber = 1`; corrida com `weekIndex` errado no snapshot | `CHAMP_ROUND_OUT_OF_SEQUENCE` / `CHAMP_WEEK_MISMATCH`; zero mutação nos dois |
| CHAMP-T07 | Integridade de pontos: fixture com `pointsEarned` adulterado (DNF com 4) | `CHAMP_POINTS_MISMATCH`, standings e histórico intocados |
| CHAMP-T08 | Gates de progressão: `markRoundBooked` antes do apply; `advanceRoundWeek` antes do booking; `advanceRoundWeek` com semana errada | `CHAMP_ROUND_NOT_APPLIED` / `CHAMP_ROUND_NOT_BOOKED` / `CHAMP_WEEK_MISMATCH`, nesta ordem de tentativa |
| CHAMP-T09 | Abort: rodada abortada (sem `RaceResult`) e re-corrida na mesma semana | rodada segue `scheduled` após o abort; re-corrida aplica normal; nenhum ponto duplicado |
| CHAMP-T10 | Finalização: completar as 3 rodadas, avançar a última semana | `status = 'awaiting-finalization'`; `freezeFinalStandings` congela posição/pontos da equipe do jogador; booking input confere; `markChampionshipBooked` ⇒ `finished`; repetir freeze ⇒ `CHAMP_ALREADY_FINALIZED`; repetir mark ⇒ rejeitado, ledger F3 intacto |
| CHAMP-T11 | Save/load no meio: salvar após a rodada 2 (booked, semana avançada), carregar e completar a 3 vs. contínuo | idêntico (CHAMP-D9), incluindo posições e o congelado final |
| CHAMP-T12 | Recompute: após cada rodada, `recomputeStandings(history)` vs. standings persistidos | iguais campo a campo nas 3 rodadas (inclusive com troca de piloto, T04) |
| CHAMP-T13 | Validação de save corrompido: adulterar `pointsTotal` num `SeasonState` serializado e carregar | `validateSeasonState` reporta incoerência (`CHAMP_SAVE_INCOHERENT`); load rejeitado, sem reparo |
| CHAMP-T14 | Migração v2→v3: (a) fixture v2 com `round=0, points=0`; (b) v2 com `points=25`; (c) `schemaVersion=1` | (a) migra para `not-started` com economia intacta; (b) `CHAMP_SAVE_MIGRATION_LOSSY`, load `null`; (c) rejeitado sem conversão |
| CHAMP-T15 | Registro AI: `RaceResult` fixture com `driverId` AI desconhecido no snapshot | `CHAMP_ENTRANT_MISMATCH`, zero mutação |
| CHAMP-T16 | Temporada mínima: calendário de 1 rodada ponta a ponta (criar → correr → finalizar) | finaliza e paga conforme posição da equipe; `nextRoundNumber = 2` com `status='awaiting-finalization'` **antes** do freeze |

---

## 10. Invariantes de determinismo e issues

| # | Invariante | Como se cumpre |
|---|---|---|
| CHAMP-D1 | Zero RNG/parede | sem `Math.random`/`Date`/`performance.now` no caminho de campeonato/save (exceto `savedAt` do envelope) |
| CHAMP-D2 | Pontos inteiros, tabela única | `CHAMP_POINTS_TOP6`; conferência A8 antes de somar; recompute usa só o histórico |
| CHAMP-D3 | Ordem fixa | entradas por `classificationPosition`; standings recomputados pela cadeia §3.2 com desempate final por id; `record` por `driverId`/`teamId`, nunca por ordem de objeto |
| CHAMP-D4 | Atomicidade de gate | validação A1–A8 completa **antes** de qualquer mutação; rejeição = estado idêntico (incl. contadores de registro) |
| CHAMP-D5 | Idempotência dos dois lados | apply/mark/freeze rejeitam repetição; booking F3 rejeita repetir (rodada e campeonato) |
| CHAMP-D6 | Agenda derivada e congelada | `scheduledWeekIndex` gravado por rodada na criação; constantes de cadência não retroagem sobre saves existentes |
| CHAMP-D7 | Registro congelado | equipes/pilotos AI e calendário não mudam após a criação; catálogo vivo só entra no `createSeasonState` |
| CHAMP-D8 | Histórico é a auditoria | standings == recompute(history) sempre (T12); divergência = save inválido, não ajuste |
| CHAMP-D9 | Mesma save = mesmo futuro | estado plano serializável; save/load entre quaisquer duas etapas da §4.3/§7 + mesma sequência ⇒ futuro idêntico (T11) |
| CHAMP-D10 | Texto fora da sim | emite códigos/valores; PT-BR final é de rf-copy |

**Issues** (`ChampionshipIssueCode`, união fechada no contrato; todas `error` —
são gates): temporada já iniciada / não em progresso, calendário inválido,
semana inválida, rodada fora de sequência / já aplicada / não aplicada / não
reservada, semana divergente, resultado não aplicável, entrante divergente,
pontos divergentes, final já congelada / não congelada / posição divergente,
save incoerente / migração com perda / versão não suportada. Primeira falha na
ordem declarada da operação (§4.4, §5.2, §7) é a reportada — rf-sim não emite
"melhor esforço" nem exceções.

---

## 11. Fora da F5 (explicitamente registrado)

| Item | Fase dona | Motivo |
|---|---|---|
| Tela Campeonato, tabelas visuais, gráficos | rf-ui (design pen.dev) | Esta spec entrega estado/códigos; consumo em §4–§7. |
| Tutorial, SFX, acessibilidade, polimento/balanceamento fino de constantes e da semente de calendário | rf-ui / rf-copy / orquestrador (+ rf-formulas beta revisado) | São o restante do título "F5 — Campeonato & Polimento" do plano, fora desta entrega de spec de simulação. |
| Descarte de piores resultados (best-N de 1985) | — (revisão de spec) | Plano trava só a tabela 9-6-4-3-2-1; descarte exigiria regra nova (§3.2). |
| Ponto de volta mais rápida / pontos por pole | — (revisão de spec) | Fora da tabela travada do plano. |
| Treino/qualificação que define o grid | F4-futuro (spec própria) | `gridPosition` é input congelado da F4; a F5 só agenda a rodada. |
| Reagendamento de rodada atrasada, rodadas canceladas, calendário irregular (offset por rodada) | — (revisão de spec) | MVP: cadência fixa de 1 semana (§2.3); campo de offset é decisão futura. |
| Troca de piloto/equipe AI no meio da temporada, transferência entre equipes | — (revisão de spec) | Registro AI congelado (M5); só o jogador troca piloto. |
| Segunda temporada / carryover (ano seguinte, novo calendário, empréstimo de pontos) | — (revisão de spec) | `SeasonState` é de **uma** temporada; `finished` é terminal no MVP. |
| Moral de piloto/equipe, evolução de atributos entre rodadas | F4/F5 (spec própria) | F3 §4.2 já adiou; atributos são parâmetros fixos do contrato. |
| Prêmio em $ calculado aqui | F3 | F5 entrega posição/pontos; USD é da F3 (§3.3). |
| Aplicar `updatedPlayerEngineParts` e montar `RaceConfig` | rf-sim (integração F1/F4) | A F5 consome o `RaceResult` pronto (§5.5). |
| VTEC/variável, ECU moderna, híbrido/ERS, reabastecimento, dirigir, multiplayer, 3D, marcas reais | — | Fora da era/produto travados (plano). |

---

## 12. Handoff (checklist de integração)

1. **rf-sim:** copiar `f5-championship-contracts.ts` para `src/sim/season/contracts.ts`
   (ajustar imports); implementar §3–§7 como funções puras (molde F3 §10.5):
   `createSeasonState`, `applyRaceResult`, `markRoundBooked`, `advanceRoundWeek`,
   `freezeFinalStandings`, `buildChampionshipBookingInput`,
   `markChampionshipBooked`, leituras `getDriverStandings`/`getTeamStandings`/
   `getNextRoundContext`, `recomputeStandings`, `validateSeasonState`;
   popular `src/data/season.json` v2 a partir da semente e criar as pistas
   referenciadas em `src/data/tracks.json`; orquestrar a sequência §4.3/§7 no
   glue do core (chamando F3 `bookRaceEconomy`/`closeWeek`/`bookChampionshipEconomy`
   uma vez cada, nas ordens fixas).
2. **rf-sim (core/save):** `SCHEMA_VERSION` 2→3, `season: SeasonState` no lugar de
   `SeasonInfo`, migração v2→v3 (§8.4) e validação no load (§8.2) em
   `src/core/save.ts`; embutir `engineAssembly`/`raceSession` se ainda não
   existirem (integrações F1/F4).
3. **rf-ui:** tela Campeonato só consome standings/round records/flags;
   ações desabilitadas quando o gate correspondente falha (motivo pelo
   `ChampionshipIssueCode`); nunca recalcular pontos/posições fora da sim.
4. **rf-tests:** §9 na íntegra antes de considerar a F5 pronta; T01/T05/T11/T12
   são gate (repetibilidade, idempotência, save/load, recompute).
5. **rf-review:** verificar CHAMP-D1…D10, fonte única de pontos (F4) e de dinheiro
   (F3), ausência de descarte de resultados e de RNG em desempate/registro.
6. **rf-formulas (beta):** recalibração de constantes/sementes só com revisão do
   orquestrador + spec/contrato/goldens no mesmo passo.

*Fim da spec F5. Decisões de produto fora do plano devem parar e voltar ao orquestrador.*
