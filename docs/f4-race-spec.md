# Racing Forge — F4 Corrida (gestão) 1985: especificação determinística

| Campo | Valor |
|---|---|
| Status | **SPEC F4 — somente especificação/contratos.** Nenhuma simulação de corrida ou UI é implementada por este documento. |
| Arquivo-irmão | `docs/f4-race-contracts.ts` (tipos/constantes/tabelas; sem lógica). rf-sim copia/adapta para `src/sim/race/*` (ajustando os paths de import F1/F2/F3). |
| Fontes de verdade | `Racing-Forge-plano-execucao.txt` (F4 Corrida, §2 "Corrida (somente gestão)" e "Dano/Batida", §4 F4), `AGENTS.md`, `docs/f1-engine-spec.md` (limiares/durações/eventos), `docs/f2-dyno-spec.md` (modelo físico, §0 contadores inteiros, §8 regras), `docs/f3-economy-spec.md` + `docs/f3-economy-contracts.ts` (booking §10.2, dano §9, `DriverAttributes`, `StaffEffectSnapshot`), `src/core/state.ts` (`POINTS_TOP6`), `src/core/tick.ts` (60 Hz). |
| Consumidores | `rf-sim` (loop de corrida em `src/sim/race/*`; catálogo de pistas/AI em `src/data/*`), `rf-ui` (tela Corrida/timing tower consumindo `RaceSample`/`RaceResult`), `rf-tests` (§12), `rf-copy` (PT-BR a partir dos códigos), F5 (campeonato consome `classification`/`pointsEarned`). |
| Fora desta entrega | Treino/qualificação simulados, chuva, safety-car, campeonato (F5), UI/canvas. Ver §14. |

> **Regra de ouro (plano):** ZERO aleatoriedade em física, desgaste, falhas e batidas.
> Mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado. Falha/batida só por
> LIMITE/CONDIÇÃO atingida, com log **"o que quebrou / por quê / leitura que causou / tick"**.

---

## 0. Decisões de contrato (antes das regras — valem para toda a F4)

| # | Decisão | Por quê / consequência |
|---|---|---|
| M1 | **Tick inteiro é a fonte de verdade** (herda F2 §0). Durações de condição contínua são contadores inteiros de ticks por carro/regra (`conditionActiveTicks`); segundos só derivados (`ticks * RACE_STEP_SECONDS`, uma multiplicação). Cruzamento: `prev < requiredTicks <= activeTicks`. Sem epsilon. | O tick de qualquer falha/batida é função de contagens inteiras — imune a ordem de somas float e a save/load. |
| M2 | **Dois relógios fixos (como no dyno):** `elapsedTicks` 0-based dentro da corrida; `globalTick = startTickGlobal + elapsedTicks`. `RaceCauseEvent.tick` = global; `raceElapsedTicks` = elapsed. Ao finalizar, `endTickExclusive = start + totalTicksExecuted`. | Samples/eventos de sessões diferentes são comparáveis sem ambiguidade rebuild. |
| M3 | **O modelo de velocidade é por ritmo (decomposição), o motor é por carga — sem circularidade.** A velocidade-alvo do tick (§4.2) deriva de pista × carro × piloto × ritmo × estado (pneu/fuel/dano/tráfego). O modelo de motor (§4.4) consome a **razão** entre velocidade atual e referência do setor como proxy de carga para térmica/consumo/knock/desgaste. Potência/queda por saúde **não** realimenta a velocidade-alvo, exceto pelo `healthFactor01`/`damageFactor` constantes do tick (§4.2) — ordem fixa, sem iteração. | Gerência abstrai pilotagem; quebra o ciclo velocidade→potência→velocidade que tornaria o tick implícito/iterativo (potencial não-determinismo entre engines). |
| M4 | **Jogador = peças reais; AI = agregado.** Carros do jogador executam sobre cópia de trabalho das `PartInstance` do `EngineAssemblyState` (desgaste/fadiga por peça iguais ao dyno, finalize devolve `updatedEngineParts`). Carros AI executam sobre saúde agregada (`RACE_AI_ENGINE_BASE_WEAR…` + `componentHealthPercent.engine`). Ambos avaliam **as mesmas regras e limiares** (§6); só muda a fonte da saúde. | Integração F1/F2 real onde ela existe; AI de catálogo não precisa de Oficina simulada. |
| M5 | **Pit é parado na linha, com duração congelada na entrada.** `request-pit` (jogador ou AI) **enfileira**; a entrada ocorre no próximo tick após cruzar a linha (início de volta), e a duração em ticks é calculada **uma vez** nesse ato (composto + reparo + skill da equipe). Durante o pit o carro não avança, não consome, não desgasta — o relógio da corrida corre. | Sem teleporte no meio da volta; duração é snapshot auditável (molde F3 M5). |
| M6 | **Prêmio em $ não é calculado pela F4.** A F4 produz `finishPosition`, `pointsEarned` (tabela `RACE_POINTS_TOP6` = `POINTS_TOP6`) e o `economyBookingDraft` completo nos tipos F3. Taxas, prêmios e objetivos são lançados **só** por `bookRaceEconomy` (F3 §10.2), com guarda de idempotência. | Uma única fonte de dinheiro; rodar a corrida 2× não paga 2× (booking rejeita). |
| M7 | **Clima é constante de pista** (`dry-fixed`, grip 1,0, chuva 0). Nenhum sorteio, nenhuma evolução. | MVP determinístico simples; chuva/aquaplanagem exigem spec própria (§14). |

---

## 1. Escopo F4 e regras travadas

A F4 entrega a **especificação da corrida por ticks**: grid de 20 carros (2 do jogador +
18 AI determinística), avanço por distância/tempo em tick fixo 60 Hz, comandos de gestão
(ritmo, modo de motor boost/mistura, pit de pneu/reparo leve), consumo de combustível
**sem reabastecimento**, desgaste de pneus/freios/motor/agregados, falha mecânica por
limite (regras F1/F2 + específicas de corrida), batida por condição determinística
(risco acumulado + estado crítico), classificação/abandonos com causa, e o handoff
econômico (Booking F3 + rascunhos de dano).

| Regra travada (plano) | Como a F4 cumpre |
|---|---|
| Era 1985; **1.5L turbo OU 3.0L aspirado** | `RaceEngineSnapshot.layout` vem do F1; NA nunca produz `boostBarAbs` (§4.4); offset de boost do modo de motor é ignorado no NA. |
| **Sem reabastecimento** | Nenhum comando/campo repõe combustível; `fuelRemainingL` é monotônico decrescente (RACE-D7) e create/settle não o alteram. O pit (§5) não tem campo de fuel — pedir "reabastecer" é impossível por construção de tipo. |
| Pontos **9-6-4-3-2-1** | `RACE_POINTS_TOP6` ≡ `POINTS_TOP6` (`src/core/state.ts`). Pontos só para **quem termina** em 1–6 (§8.1); F5 soma no campeonato. |
| Somente gestão (sem dirigir) | Comandos são ritmo/modo de motor/pit. Nenhum campo de direção/aceleração direta. |
| Câmbio manual, eletrônica limitada | Sem câmbio automático/ECU: modo de motor é mapa fixo por comando (§4.4); marchas são abstraídas no proxy de carga (sem modelo de câmbio no MVP — §14). |
| **Sem VTEC** | Perfil de comando/motor congelado no snapshot; nada muda por rotação além do mapa F1/F2. |
| Batida **nunca** é sorte | §6: só quando `riskIntegral01 ≥ 1,0` **e** estado crítico, ou freio falhando sob demanda — com leitura causadora, tick e severidade. |
| Falha só por limite | §6.2: tabela completa limiar × ticks × leitura × efeito (motor F2 + corrida). |
| Dano gera custo no orçamento | §8.2: `RaceDamageDraft` por carro do jogador → rf-sim converte em `DamageAssessmentInput` (F3) → booking parcela (6) cria avaliações `pending`. |
| Sem marcas/licença | Pistas, equipes, pilotos e compostos usam nomes genéricos PT-BR de catálogo. |

**Não entra na F4 (registrado, §14):** treino/quali simulados (o grid é **input**), chuva/
aquaplanagem/pneus de chuva, safety-car, contato carro-carro como evento, relargada,
moral/evolução de piloto, standings de campeonato (F5), multiplayer, dirigir.

---

## 2. Convenções, unidades e tempo

Unidades SI com sufixo no campo (herda F1 §2, F2 §2). O que entra/muda na F4:

| Grandeza | Unidade / convenção |
|---|---|
| Distância de corrida / volta / setor / gap | **m** (`progressM`, `lapLengthM`, `gapToLeaderM`) |
| Velocidade | **m/s** (`speedMps`, `referenceSpeedMps`) |
| Tempo de corrida | **tick inteiro 60 Hz** (`elapsedTicks`); segundos só derivados (`ticks/60` ou `ticks * RACE_STEP_SECONDS`) |
| Combustível | **L** (volume); massa derivada `fuelL * 0,75 kg/L` só onde a fórmula pede (§4.2) — densidade de consumo em `RACE_FUEL_DENSITY_G_PER_L` (herdada F2) |
| Temperaturas | **°C** (motor herdado F1/F2; freios em `RACE_THRESHOLDS.brakeTemp*` TODO) |
| Pressão de boost/óleo | **bar abs** / **bar** (herdado F2) |
| Potência | **kW** primário (HP derivado é da UI, constante F2) |
| Saúde | **% 0–100** por peça/agregado/eixo (100 = novo; 0 = falhou) |
| Fatores | adimensionais com sufixo `01`/`Factor`; taxas `%`/`% por hora de simulação` |
| Dinheiro | **USD inteiro** — só nos drafts de booking/consumíveis (§8); a F4 não move o ledger |

**Matemática permitida:** apenas `+ − * /`, `min/max/clamp`, comparação e tabelas lineares
por partes (herdadas do F2: pressão mínima de óleo), em ordem fixa (§4.1). **Proibido**
`Math.exp/log/pow/sqrt/sin/cos` e qualquer transcendental de estado; `Math.PI` só dentro das
fórmulas F1/F2 já herdadas (não aparece em fórmula nova da F4). `Math.round` só nas
conversões únicas declaradas (duração de pit §5.2, duração efetiva F3 já existente).

---

## 3. Entradas

### 3.1 Pista (`RaceTrackDefinition` + `RaceWeatherFixed`)

Catálogo de rf-sim (`src/data/tracks.json`, TODO), genérico. Obrigatório:

- `lapLengthM > 0`, `laps` inteiro 1–200 (faixa de sanidade; fora = `RACE_TRACK_INVALID`).
- Setores ordenados por `index` 0..n−1, `lengthM > 0`, e
  **`Σ lengthM == lapLengthM` exatamente** (soma na ordem dos índices; divergência de
  qualquer magnitude = `RACE_TRACK_SECTORS_SUM_MISMATCH` — dado de catálogo errado não vira
  "quase certo" em runtime).
- Cada setor declara `referenceSpeedMps` (carro de referência, seco, pneu novo, ritmo
  normal), `engineLoad01` 0–1, `gripDemand01` 0–1,35, `brakeStress01` 0–1,
  `tyreWearFactor01 ≥ 0`, `bumpFactor01 ≥ 0`. Fora de faixa = `RACE_TRACK_INVALID`.
- `weather`: somente `RACE_DRY_WEATHER` no MVP (`gripFactor01 = 1`, `rainIntensity01 = 0`).
  Qualquer outro valor é rejeitado no gate (`RACE_TRACK_INVALID`) — não "interpola".

O perfil de desgaste/estresse da pista é **só** isto: os fatores por setor acima +
`surfaceFactor01` global. Mesma pista + mesmo catálogo = mesmo perfil para sempre.

### 3.2 Grid: 20 carros (2 do jogador + 18 AI)

Uma `RaceCarEntryInput` por carro; sessão guarda ordenada por `carIndex` 0..19
(iteração canônica — RACE-D5). Invariantes de entrada:

- Exatamente `RACE_GRID_SIZE = 20` entradas; `carIndex` e `gridPosition` únicos 1..20.
- Exatamente `RACE_PLAYER_CAR_COUNT = 2` com `controller: 'player'` (`teamCarIndex` 0 e 1,
  um de cada) e **18** `controller: 'ai'` (`teamCarIndex: null`, `aiProfile` presente).
- Piloto do jogador **exige** os 5 `DriverAttributes` F3 (inteiros 0–100) — vaga vazia
  (contrato sem piloto, F3 §4.1) rejeita a corrida inteira: `RACE_DRIVER_VACANCY`.
  AI usa os mesmos atributos vindos do catálogo (determinístico, nome genérico).
- Jogador: `engineAssembly` presente e `aiProfile: null`. AI: assembly `null`, perfil presente.
- `startFuelL > 0` e `≤ tankCapacityL`; combustível é o **único** abastecimento (antes da
  largada, decisão de estratégia do jogador/catálogo).

**Largada (abstração MVP, determinística):** `progressM(0) = -(gridPosition-1) *
RACE_GRID_SLOT_SPACING_M` (carro da pole na linha, 20º a −190 m). Todos largam juntos no
tick 0 com `speedMps = 0`; a volta 1 só **completa** ao cruzar `progressM ≥ lapLengthM`.
Não há simulação de largada/embreagem nem de ultrapassagem no grid — o modelo de
velocidade/tráfego (§4.2/§4.3) produz o comportamento a partir do tick 1.

### 3.3 Snapshots congelados por carro

`createRaceSession(config, …)` **congela** cópia profunda de config/pista/entradas. Durante
os ticks o step **não lê** catálogo, assembly ou economia externos (invariante herdada
F2 DYN-D7): tudo que afeta o tick está em `RaceSessionState`.

- `RaceCarSetupSnapshot` (fatores já resolvidos por rf-sim): `massKg`, `paceFactor01` (§3.4),
  `gripFactor01`, `coolingFactor01`, `brakeCoolingFactor01`, `pitCrewSkill01`
  (jogador: `StaffEffectSnapshot.averageMechanicSkillLevel01`; AI: campo do perfil de
  equipe de catálogo).
- `RaceEngineSnapshot` (motor §4.4): resolvido pelo jogador a partir do
  `DynoPhysicsSnapshot` F2 + ajustes F1 (limites efetivos, AFR base, avanço, radiador);
  pela AI a partir do catálogo de equipes (valores TODO de balanceamento em `src/data`).
  NA ⇒ `boostTargetBarAbs/wastegateCrackingBarAbs/criticalBoostBarAbs/maxTurboSpeedRpm = null`
  (gate `RACE_TURBO_SNAPSHOT_MISMATCH`); turbo ⇒ todos numéricos.
- `initialComponentHealthPercent`: chave ausente = 100. Para o jogador, a chave `engine`
  é **ignorada** (saúde de motor deriva das peças copiadas; o agregado reportado em
  samples/resultado é o mínimo crítico §4.6).
- Saúde inicial de pneu/freio do **conjunto de largada**: pneus sempre 100% (conjunto novo
  montado no pit de largada — custo em consumíveis §8.3); freios = agregado inicial.

**Precedência de fontes (do mais específico ao geral, espelha F2 §3.1):** instância/peça >
snapshots resolvidos > constantes `RACE_*` do contrato. Fallback silencioso é proibido:
atributo ausente que a F4 precise = gate de entrada rejeita (não inventa número).

### 3.4 Como rf-sim deriva `paceFactor01` (sugestão normativa, fora do loop)

A F4 **consome** `paceFactor01`; quem o calcula é rf-sim no snapshot, uma vez, com esta
forma (coeficientes `TODO_BALANCEAMENTO` em `src/data`):

```
powerToWeight = peakPowerKw / massKg                       (kW/kg)
powerFactor   = clamp( sqrt(powerToWeight / REFERENCE_KW_PER_KG(0,55)), 0,85, 1,18 )   // TODO
paceFactor01  = clamp( powerFactor * aeroSetupFactor(0,9..1,1) , 0,75, 1,25 )
```

`sqrt` aqui é **derivation fora do tick**, registrada no snapshot (não é função de estado
do pipeline §4 — a proibição §2 vale para o step). Se rf-sim preferir outra derivação
(catalogada), deve documentá-la no PR e travá-la em golden do snapshot; a corrida em si
não muda. Para AI, `paceFactor01` vem do perfil de equipe do catálogo.

### 3.5 Gates de início (`RaceConfigValidation`)

Rejeição **antes do tick 0**: zero desgaste, zero samples, estado externo intacto. Ordem
fixa; qualquer `error` ⇒ `ok = false` (`RaceValidationIssueCode`):

| # | Gate | Código |
|---|---|---|
| G1 | Exatamente 20 entradas; `carIndex` 0..19 e `gridPosition` 1..20 únicos | `RACE_GRID_SIZE_INVALID`, `RACE_DUPLICATE_CAR_INDEX`, `RACE_DUPLICATE_GRID_POSITION` |
| G2 | Exatamente 2 `player` (teamCarIndex {0,1}) + 18 `ai` com perfil; controller×assembly coerente | `RACE_PLAYER_CAR_COUNT_INVALID`, `RACE_AI_PROFILE_MISSING`, `RACE_AI_ASSEMBLY_FORBIDDEN`, `RACE_PLAYER_ASSEMBLY_MISSING` |
| G3 | Pilotos: jogador com os 2 pilotos contratados (F3); todos com atributos inteiros 0–100 | `RACE_DRIVER_VACANCY`, `RACE_DRIVER_ATTRIBUTES_INVALID` |
| G4 | Pista: laps/length faixas, setores ordenados e **soma == lapLengthM**, clima `dry-fixed` | `RACE_TRACK_INVALID`, `RACE_TRACK_SECTORS_SUM_MISMATCH` |
| G5 | Jogador: `engineAssembly` válida p/ corrida (molde dyno G1/G2: validada e sem peça crítica `health ≤ 0`/`failed`). **Não** exige `canStartDyno` fresco se a saúde for ok — rf-sim documenta qual validação usa; stale sem revalidação é rejeitado | `RACE_PLAYER_ENGINE_NOT_RUNNABLE`, `RACE_PLAYER_ENGINE_FAILED_PART` |
| G6 | Snapshots: setup/motor numéricos nas faixas de sanidade; turbo×NA coerente (§3.3) | `RACE_ENGINE_SNAPSHOT_INVALID`, `RACE_TURBO_SNAPSHOT_MISMATCH`, `RACE_CONFIG_OUT_OF_RANGE` |
| G7 | `0 < startFuelL ≤ tankCapacityL` em todos os carros; `sampleStrideTicks` inteiro 1–600 | `RACE_START_FUEL_INVALID`, `RACE_SAMPLE_STRIDE_INVALID` |

**Não é gate:** combustível insuficiente para a distância (é estratégia — o carro quebra
quando o tanque zera, §4.5), pneu que não termina a corrida, boost agressivo. É exatamente
para descobrir isso que a simulação roda.

### 3.6 Estado inicial (tick 0, antes de qualquer step)

Por carro: `status='running'`, `progressM` = offset de grid, `speedMps=0`,
`paceMode/engineMode` = iniciais da entrada, pneus 100% (eixos), freios = agregados
iniciais, temperaturas de motor em `RACE_AMBIENT_C` (20 °C), `rpm = idleRpm`,
`boostBarAbs` = ambiente (1,0) no turbo / `null` no NA, `fuelRemainingL = startFuelL`,
`riskIntegral01 = 0`, contadores zerados, `lapStartElapsedTicks = 0`.
`lastClassificationOrder` = ordem por `progressM` desc (pole primeiro), desempate grid asc.

---

## 4. Modelo de tick determinístico (pipeline obrigatório)

### 4.1 Pipeline P1–P9 (ordem fixa — é parte do contrato)

Um tick da corrida executa **nesta ordem, sem exceção** (@60 Hz, `dt = RACE_STEP_SECONDS`):

| Passo | O que acontece |
|---|---|
| **P1 — comandos + decisões** | Aplica `pendingCommands` em ordem de `seq` asc (valida cada um; rejeitados vão para `rejectedCommands` com tick). Depois, para cada carro `ai` em ordem de `carIndex`, avalia as regras de estratégia (§7) sobre o estado **do início do tick** e atualiza `paceMode`/`engineMode` efetivos. Jogador nunca é tocado pela AI; AI nunca emite `RaceCommand`. |
| **P2 — pit em curso** | Carros `in-pit`: decrementam `pitTicksRemaining`. Ao zerar **neste** tick: aplica a saída (pneu novo/reparo leve §5.3), emite sample de saída no fim do tick, `status='running'` **a partir do próximo tick** (este tick o carro não se move). Carros em pit não participam de P3–P7. |
| **P3 — tráfego + movimento** | Calcula **uma vez** a ordem de classificação e os gaps a partir de `progressM` do início do tick (snapshot p/ todos). Para cada carro `running` em ordem de `carIndex`: computa velocidade-alvo (§4.2/4.3), avança `speedMps` por lag, avança `progressM += speedMps*dt`, detecta cruzamentos de setor/volta/fim (§4.2.1). |
| **P4 — consumo e desgaste** | Para cada carro que se moveu (mesma ordem): fuel (§4.5), pneus (§4.6), freios (§4.6), motor (§4.4/4.6), agregados (§4.6). Leituras deste tick são as únicas usadas em P5/P6. |
| **P5 — risco e batida** | Calcula grip demandado/disponível/margem, atualiza `riskIntegral01` e streaks (§6.1); decide batida (§6) com severidade/dano. Batida aplica dano estrutural **imediatamente** (saúde dos agregados) e marca carro `crashed` **ao fim do tick** (o movimento de P3 já ocorreu). |
| **P6 — falhas por limite** | Avalia, por carro em ordem de `carIndex`, as regras na ordem `RACE_EVENT_RULE_ORDER` (§6.4) com contadores inteiros (M1). Emissão de eventos; fadiga de saúde avaliada **após** P4 na posição dela da ordem. `retired`/`crashed` valem ao fim do tick. Evento de motor com efeito `engine-stopped`/`engine-seizure` ⇒ `retired`. |
| **P7 — entrada de pit** | Carros que **cruzaram a linha neste tick** (flag de P3) e têm `pitPending` (jogador) **ou** satisfazem a regra AI de pit (§7, decidida aqui com o estado pós-P4): entram em pit **a partir do próximo tick** (duração congelada §5.2, evento de sample via status). Quem cruzou a linha **na volta final** cruzando o fim da corrida não entra (comando tardio rejeitado em P1/`RACE_CMD_TOO_LATE_TO_PIT` quando aplicável). |
| **P8 — samples/warnings** | Emite `RaceSample` p/ carros com `elapsedTicks % sampleStride == 0`, **mais** sempre o último tick executado e o tick de qualquer evento `CRASH_*`/falha de aposentadoria (amostra forçada do carro do evento). Recalcula `lastClassificationOrder`. Agrega warnings (§6.5) por código+carro (primeira ocorrência e máximo). |
| **P9 — fim** | Se todos os carros estão terminais (`finished`/`retired`/`crashed`) ⇒ `done`, outcome `completed`. Se `nextElapsedTicks ≥ RACE_MAX_TOTAL_TICKS` ⇒ `done`, outcome `timeout` (restantes viram DNF §8.3). Abort do operador (flag entre ticks) ⇒ `aborted-operator` sem inventar resultado (finalize rejeita sessão abortada sem `RaceResult` de classificação — rf-ui mostra "abortada"). |

**Invariante de pipeline:** nenhum passo lê estado "do futuro" do mesmo tick (ex.: P4 não
usa `paceMode` decidido em P5 — não há P5 que decida ritmo; AI só decide em P1, e pit só
entra em P7 para o tick seguinte). Reordenar passos muda goldens ⇒ é mudança de spec.

### 4.2 Velocidade-alvo e avanço

Derivação por tick, carro `running`, setor `s` corrente (índice por `progressM` §4.2.1):

```
driverPaceFactor = RACE_DRIVER_FACTORS.paceFactorMin
                 + RACE_DRIVER_FACTORS.paceFactorSpan * (driver.pace / 100)          // 0,92..1,08
paceF            = RACE_PACE_FACTORS[paceMode]
tyreSpeedFactor  = RACE_SPEED.wornTyreSpeedFloor
                 + (1 - wornTyreSpeedFloor) * (tyreHealthPercent / 100)               // min(eixos)
fuelFactor       = 1 + RACE_SPEED.fuelWeightBonusMaxFraction
                     * (fuelUsedL / initialFuelL)                                      // tanque cheio→vazio: 1,00→1,025 (initialFuelL > 0 pelo gate G7)
damageFactor     = damageSpeedFloor + (1 - damageSpeedFloor) * (min(chassis, suspension)/100)
trafficFactor    = §4.3 (1,0 sem tráfego)
healthFactor01   = §4.6 (jogador: peças críticas; AI: agregado engine)                  // 0,70..1,0
targetSpeedMps   = sector.referenceSpeedMps
                 * setup.paceFactor01 * driverPaceFactor * paceF.speedFactor
                 * tyreSpeedFactor * fuelFactor * trafficFactor
                 * damageFactor * healthFactor01
if tyreHealthPercent <= 0: targetSpeedMps = min(targetSpeedMps, RACE_BLOWN_TYRE_CRAWL_MPS)
speedMps += (targetSpeedMps - speedMps) * min(1, dt / tau)   // tau acel = .accelTauSec, freando = .decelTauSec
progressM += speedMps * dt
```

Notas obrigatórias:

- `tyreHealthPercent` = `min(frente, traseira)`; `healthFactor01` e `damageFactor` usam os
  valores **do início do tick** (P4 ainda não rodou) — ordem do pipeline, sem exceção.
- Não há marcha/embreagem: o lag de 1ª ordem (§6 do dyno, τ distinto p/ acelerar/frear)
  é toda a dinâmica longitudinal do MVP.
- Ridículo físico de catálogo (velocidade-alvo absurda) é dado errado de `src/data`
  (gate G4 valida faixas), nunca clamp silencioso no step.

#### 4.2.1 Setor, volta e fim

```
lapLen      = track.lapLengthM;  totalDist = lapLen * track.laps
inLap       = ((progressM % lapLen) + lapLen) % lapLen        // 0..lapLen, mesmo com progressM < 0
sectorIndex = menor i tal que inLap < Σ_{0..i} lengthM        // soma pré-computada no snapshot
cruzouLinha = floor(progressM_prev / lapLen) < floor(progressM / lapLen)   // ao avançar
```

Ao cruzar: `lapsCompleted += 1` (uma vez por múltiplo; velocidade*tick ≪ volta no MVP,
mas rf-sim deve usar laço `while` sobre múltiplos para correção geral); tempo da volta =
`(elapsedTicks - lapStartElapsedTicks) * RACE_STEP_SECONDS` — **derivação única por
multiplicação**, nunca soma de `dt` por tick; `lapStartElapsedTicks = elapsedTicks`;
`bestLap*` atualiza se menor (empate: mantém a primeira). Última volta: `lapsCompleted ==
track.laps` ⇒ `finished` com `finishElapsedTicks = elapsedTicks` (e `finishGlobalTick`),
ao fim do tick (P9). Carro `finished` não se move mais (congelado p/ classificação §8.1).
Cruzamento de linha **não** completa volta enquanto `progressM < 0` (floor negativo tratado
pela comparação de pisos acima; `lapsCompleted` nunca negativa).

### 4.3 Tráfego (determinístico, sem contato)

Snapshot de P3 (início do tick): para cada carro, o carro à frente = próximo em
`progressM` descendente (desempate `carIndex`);
`gapAheadM = progressM_frente - progressM`. Se `gapAheadM < RACE_TRAFFIC.gapM` e o da
frente está `running`/`in-pit` (não `finished`/`retired`/`crashed`):
`trafficFactor = 1 - penalty`, com `penalty = speedPenaltyFraction`, reduzida a
`penalty * attackPenaltyFractionOfBase` **sse** `paceMode == 'attack'` **e**
`controlMargin01` (do tick anterior) `> attackMarginMin01`. Sem carro à frente ou gap
maior ⇒ 1,0.

**Não há** colisão carro-carro, dano por toque ou ultrapassagem forçada no MVP (§14).
O tráfego só modula velocidade; é como um ritmo de perseguição emerge sem RNG.

### 4.4 Motor em corrida (carga derivada; limiares F1/F2)

Por carro que se moveu, **depois** de P3 (usa `speedMps` deste tick):

```
sector = setor corrente
speedRatio01 = clamp(speedMps / max(sector.referenceSpeedMps, ε), 0, 1,2)
paceLoadF    = RACE_PACE_FACTORS[paceMode].engineLoadFactor
modeF        = RACE_ENGINE_MODE_FACTORS[engineMode]
engineLoad01 = clamp(sector.engineLoad01 * paceLoadF * speedRatio01
                     * (0,6 + 0,4 * modeF.powerFactor01), 0, 1,15)
rpmCmd       = idleRpm + (rpmLimitRpm - idleRpm) * clamp(speedRatio01 * paceLoadF, 0, 1,05)
rpm         += (rpmCmd - rpm) * min(1, dt / RACE_ENGINE_MODEL.rpmLagTauSec)
powerKw      = clamp(engineLoad01, 0, 1) * peakPowerKw * healthFactor01_início_tick * modeF.powerFactor01
```

Térmica **reusa as formas do dyno** (F2 §6.1/6.5/6.6/6.7/6.8) com o fluxo de ar de corrida
substituindo o ventilador de bancada — rf-sim deve portar as fórmulas, não reinventá-las:

- **Boost (turbo):** `boostCeiling = min(boostTarget + modeF.boostOffsetBarAbs,
  wastegateAbs + DYNO_WASTEGATE_CREEP, criticalBoostBarAbs se aplicável)`,
  `boostCmd = atm + (ceiling - atm) * engineLoad01`, lag τ `boostLagTauSec`. NA:
  `boostBarAbs = null` sempre; admissão = ambiente × throttle (como F2 §6.1).
  Leaf: exceder a **proteção** (`criticalBoostBarAbs`) sustentado é a regra 1 do dyno (§6.2) —
  o teto de regime por desenho fica ≤ proteção; modo agressivo com wastegate alta demais
  (snapshot) é quem fura. Coerência wastegate×boost validada no F1, consumida aqui.
- **Água:** balanço F2 §6.6 com `dynoFan01` substituído por
  `airflow01 = clamp(speedMps / referenceCoolingSpeedMps, airflowMin01, airflowMax01) *
  setup.coolingFactor01`, **sem** o multiplicador de bancada (4,0). Radiador de catálogo
  (`radiatorCapacityKw`, `coolantCapacityL` do snapshot) e termostato do F1 entram igual.
- **Óleo:** alvo+lag (τ 25 s) igual ao dyno; pressão pela curva de alívio F2 §6.7 com
  `clearanceF/healthF` do snapshot/peças; mínimo exigido = `RACE_OIL_PRESSURE_MIN_TABLE`
  (linear por partes herdada). **Óleo nunca é reposto** (consumo de óleo: fora do MVP).
- **EGT:** alvo+lag (τ 1,2 s) igual ao dyno, limite `criticalEgtC` do snapshot.
- **Knock:** cru com os coeficientes `RACE_KNOCK_COEFFICIENTS` (= `DYNO_KNOCK`) sobre
  `effCR`, boost, avanço a 8000 rpm, AFR efetivo (`afrTarget + modeF.afrOffset`),
  coolant/carga, mais `modeF.knockAdd01`; suavizado τ 0,5 s, clamp [0, 2].
  Limiar de falha 1,0 herdado (F1). Knock não reduz potência no MVP (como no dyno).
- **Vibração:** forma F2 §6.8 com rpm/knock/health do tick; limiar crítico herdado (22).

Todas as leituras acima são gravadas em `RaceCarState` e espelhadas no sample (§9.1).
Guarda de layout: snapshot NA com qualquer leitura de turbo não-nula em sample é bug (§11).

### 4.5 Combustível (sem reabastecer — invariante estrutural + teste)

```
bsfc        = RACE_BASE_BSFC_G_PER_KWH[layout]                       // herdado F2
fuelRateL/h = powerKw * bsfc / RACE_FUEL_DENSITY_G_PER_L
              * paceF.fuelFactor * modeF.fuelFactor01                // fatores da tabela, uma vez
fuelUsedL  += fuelRate * dt / 3600  (soma em ordem de tick; é medição auditável)
fuelRemainingL = initialFuelL - fuelUsedL                            // forma derivada, nunca clamp silencioso
```

Decisões obrigatórias:

1. `fuelRemainingL` pode ficar **negativo internamente por ≤ 1 tick** entre P4 e P6; em P6 a
   regra `RACE_FUEL_DEPLETED` (condição `fuelRemainingL <= 0`, duração 0) aposenta o carro
   nesse mesmo tick com a leitura `fuelRemainingL` (valor pós-P4). Nenhum sample ou resultado
   expõe negativo: finalize clampa **exibição** a 0 apenas no campo `fuelRemainingL` do
   resultado, mantendo o acumulado `fuelUsedL` íntegro.
2. **Estimativa de voltas restantes** (warnings e regra AI §7) — fórmula fechada:
   ```
   snapshotFuelPerLapL = Σ_s [ (sector.lengthM / sector.referenceSpeedMps)
                             * peakPowerKw * sector.engineLoad01
                             * bsfc(layout) / RACE_FUEL_DENSITY_G_PER_L ] / 3600
   fuelPerLapEstL      = lapsCompleted >= 1 ? fuelUsedL / lapsCompleted        // medido: ritmo/modo reais entram
                                            : snapshotFuelPerLapL              // volta 1: projeção do snapshot (só config+pista)
   fuelLapsRemainingEst = fuelRemainingL / fuelPerLapEstL     // guard: denominador > 0 por G4/G6 (pista válida, potência > 0)
   ```
   `snapshotFuelPerLapL` é calculado **uma vez** em `createRaceSession` (por carro) e
   guardado; depois disso a estimativa usa o medido. Warning `RACE_WARN_FUEL_LOW` quando
   `fuelLapsRemainingEst < RACE_THRESHOLDS.fuelWarningLapsRemaining`.
3. **Teste estrutural obrigatório** (RACE-T09): varredura de que nenhum campo de comando,
   pit ou resultado altera `fuelRemainingL` fora de P4 — trocar pneu/reparar não move 1 ml.

### 4.6 Desgaste e saúde (pneus, freios, motor, agregados)

**Regra geral:** saúde só diminui (exceto pit §5.3); clamp inferior 0; ordem canônica de
peças F1 (slot→banco→cilindro→id) para o jogador; `healthFactor01` (jogador =
`clamp(0,85 + 0,15*(minHealthCrítico/100), 0,70, 1)`, dyno §7.2; AI = mesma forma sobre o
agregado `engine`) alimenta **só o tick seguinte** (P4 grava, P3 do próximo tick lê).

| Sistema | Taxa (%/h) × fatores (todos ≥ 1 quando aplicáveis; formas herdadas F2 §7) |
|---|---|
| **Pneus por eixo** | `compound.wearPercentPerHour * sector.tyreWearFactor01 * track.surfaceFactor01 * paceF.tyreWearFactor * driverWearF * axleFactor`, com `driverWearF = (1 - aggressionWearBase + aggressionWearCoeff*aggression/100) * (1 - (tyreManagement/100)*tyreManagementWearReductionMaxFraction)`. Frente×1,15 / traseira×0,85 (`RACE_TYRE_AXLE_WEAR_FACTOR`). |
| **Freios (temp.)** | `target = ambient + sector.brakeStress01 * paceF.brakeStressFactor * clamp(speedRatio01,0,1,2) * RACE_BRAKE_MODEL.tempSpanC / setup.brakeCoolingFactor01`; lag τ aquecer 8 s / resfriar 12 s (por eixo com `brakeStress` do eixo: frente = setor, traseira = setor × 0,8 TODO). |
| **Freios (saúde)** | `RACE_COMPONENT_BASE_WEAR[brakes-eixo] * (0,4 + sector.brakeStress01) * paceF.brakeStressFactor * (1 + max(0, temp-warn)/(crit-warn) * tempWearCoeff)`. |
| **Motor — jogador** | Por peça: `DYNO_BASE_WEAR[slot] * stress`, categorias/fatores do dyno §7.1 (`load²`, `oilDeficit`, `knockF`, `vibF`, `overspeedF`, `boostExcessF`, `tempExcessF`) com as constantes `RACE_ENGINE_WEAR`. `operatingHours/mechanicalCycles` sobem como no dyno; `thermalCycles` +1 ao sair do ambiente frio na 1ª vez. |
| **Motor — AI** | `RACE_AI_ENGINE_BASE_WEAR * engineLoad01² * knockF * tempExcessFactor(agg)`. |
| **Caixa** | `RACE_COMPONENT_BASE_WEAR.gearbox * (0,5 + sector.gripDemand01) * paceLoadF`. |
| **Suspensão** | `base.suspension * (0,4 + sector.bumpFactor01) * (tyre zerado ? 3 : 1)`. |
| **Chassis** | Sem desgaste ambiente (0%/h): só perde saúde em batida (§6.2) ou evento estrutural. |

**Pneu zerado:** `tyreHealthPercent ≤ 0` ⇒ evento único `RACE_TYRE_DEPLETED` (P6, duração 0,
leitura = saúde mínima), velocidade capada ao crawl (§4.2), grip no piso (§6.1). **Não
aposenta sozinho** — o carro limpa até os boxes ou o risco (§6) o derruba. Saúde nunca
negativa; desgaste continua "devendo" só em velocidade/grip.

---

## 5. Pit (pneu + reparo leve; sem combustível — sempre)

### 5.1 Pedido e entrada

- **Jogador:** `request-pit` (carro do jogador, `running`, sem pit pendente/em curso, não na
  última volta cruzando o fim) entra em `pitPending` no próximo tick (P1). Vale até o
  próximo cruzamento de linha — **sem expiração por tempo** (se o carro aposentar antes, o
  pedido é descartado silenciosamente com o carro).
- **AI:** nenhum comando; a regra §7 marca `pitPending` na avaliação P7 (abaixo).
- **Entrada (P7):** no tick em que cruza a linha (flag P3), se `pitPending` (jogador) ou a
  regra AI disparou com o estado pós-P4, o carro entra em pit a partir do **próximo tick**:
  `status='in-pit'`, `pitStops += 1`, duração congelada (§5.2). Cruzar a linha da **última**
  volta é chegada, não entrada (P3 marca `finished` antes de P7 olhar o flag).
- Pit **nunca** é instantâneo no meio da volta e **nunca** inclui combustível — o tipo
  `RaceCommand` de pit não tem campo de fuel (impossível por construção).

### 5.2 Duração determinística (congelada na entrada)

```
baseTicks   = RACE_PIT_BASE_TICKS
            + RACE_TYRE_COMPOUNDS[compound].pitChangeTicks
            + (lightRepair && reparo aplicável ? RACE_PIT_LIGHT_REPAIR_TICKS : 0)
crewFactor  = 1 - RACE_PIT_CREW_BONUS_MAX_FRACTION01 * setup.pitCrewSkill01     // 1,00..0,85
durationTicks = max(RACE_PIT_MIN_TICKS, round(baseTicks * crewFactor))
```

`round` uma única vez, no ato da entrada (valores ≥ 0). "Reparo aplicável" = algum agregado
de freio/suspensão/chassi com saúde < 100 no ato da entrada — pedir reparo sem dano não
cobra os ticks (e o pedido do jogador **não** é rejeitado por isso; só não surte efeito).
Mudar staff durante a corrida não altera pit em curso nem o próximo (skill só entra no
snapshot G/entry; mudança de elenco no meio da prova é fora do MVP — F3 age entre corridas).

### 5.3 Saída (P2, tick em que o contador zera)

Aplicado **uma vez**, na ordem: (1) conjunto de pneus novo do composto pedido —
`tyreCompound` ← pedido, saúdes dos eixos = 100, `tyreSetsUsed += 1`; (2) se reparo leve
ativo: `brakes-front/rear += brakesPercent`, `suspension += suspensionPercent`,
`chassis += chassisPercent` (tetos 100, só sobem agregados — motor **nunca** é reparado no
pit); (3) `pitTicksRemaining = 0`, `status='running'` efetivo no tick seguinte, pedido limpo.
O consumo de conjuntos aparece em `consumablesUsd` (§8.3). Carro `crashed`/`retired` nunca
sai do pit (aposentadoria em pit é terminal; não há "reparo de motor no pit" no MVP).

### 5.4 O que o pit NÃO faz (explícito)

Não reabastece, não troca motor/caixa, não zera `riskIntegral` sozinho (ele recai pela
recuperação §6.1 com pneus novos — margem volta a ser ≥ 0 e a integral decai), não apaga
warnings já agregados, não muda modo de ritmo/motor (só comando novo, em P1).

---

## 6. Falhas, batida e warnings

### 6.0 Princípio (plano)

Toda falha/batida é **condição × duração × leitura** (ou integral × limiar p/ controle).
Nenhum evento sai sem `causingReading` (métrica, valor, unidade, limiar, comparador),
`conditionActiveTicks`, tick global + elapsed, volta/setor e `whatBroke`. Sem leitura =
bug bloqueante (teste estrutural RACE-T24).

### 6.1 Batida por perda de controle (condição principal)

Por carro em movimento (P5, após P4), com os valores **deste tick**:

```
aggression01    = driver.aggression / 100
consistency01   = driver.consistency / 100
demandRaw01     = sector.gripDemand01 * RACE_PACE_FACTORS[paceMode].gripDemandFactor
                * (0,85 + RACE_RISK.aggressionDemandCoeff * aggression01)
                * brakeFadeFactor
brakeFadeFactor = 1 + RACE_RISK.brakeFadeDemandCoeff
                      * clamp((brakeTempMax - brakeWarning) / (brakeCritical - brakeWarning), 0, 1)
tyreGripFactor  = clamp(0,45 + 0,55 * (tyreHealthPercent/100), 0,45, 1) * compound.grip01
availableGrip01 = tyreGripFactor * setup.gripFactor01 * weather.gripFactor01
demandedGrip01  = demandRaw01
controlMargin01 = availableGrip01 - demandedGrip01
excess01        = max(0, -controlMargin01)
effectiveExcess = max(0, excess01 - consistency01 * RACE_RISK.consistencyAllowanceMax01)
if controlMargin01 < 0: lossOfControlStreakTicks += 1
else:                   lossOfControlStreakTicks  = 0
if effectiveExcess > 0: riskIntegral01 += effectiveExcess * dt * RACE_RISK.accumulationRatePerSec
elif controlMargin01 >= 0: riskIntegral01 = max(0, riskIntegral01 - RACE_RISK.recoveryPerSec * dt)
riskIntegral01 = clamp(riskIntegral01, 0, 2 * RACE_THRESHOLDS.riskThreshold01)   // teto anti-explosão registrada p/ debug
criticalState   = tyreHealthPercent <= tyreCriticalHealthPercent
               OR brakeTempMax >= brakeTempCriticalC
               OR brakeHealthMin <= 0
               OR demandedGrip01 >= RACE_THRESHOLDS.criticalDemand01
if riskIntegral01 >= RACE_THRESHOLDS.riskThreshold01 AND criticalState:
    → BATIDA (CRASH_LOSS_OF_CONTROL)
```

Notas: (a) `gripDemandFactor` do ritmo está na tabela `RACE_PACE_FACTORS` do contrato
(attack 1,15 / normal 1,0 / save 0,9 / lift-and-coast 0,8, `TODO_BALANCEAMENTO`).
(b) Consistência **não** é sorte: é uma
tolerância determinística (01) subtraída do excesso — piloto consistente sustenta ritmo
acima do grip nominal sem acumular risco, até o excesso real superá-la. (c) A integral é
float de estado avançado por tick em ordem fixa (forma de medição F2 §7.4; o **limiar** cruza
por comparação exata `>=`, sem epsilon).

**Leitura causadora obrigatória:** `controlMargin01` (valor, limiar 0 por construção via
`excess01`), com secundárias `demandedGrip01`, `availableGrip01`, `riskIntegral01`,
`tyreHealthPercent`, `brakeTempMaxC`. `conditionActiveTicks` = `lossOfControlStreakTicks`.

**Exemplo (rf-copy monta a frase):** risco 1,02 após 38 ticks de margem −0,18 com pneu a 12% —
"Perda de controle: demanda 1,21 contra aderência 1,03 (pneu 12%, composto médio) sustentada
por 38 ticks; risco acumulado 1,02 (limiar 1,00). Tick global …, volta 23, setor 2."

### 6.2 Severidade e dano da batida

```
crashEnergy01 = clamp(speedMps / max(sector.referenceSpeedMps * 1,2, ε), 0, 1)
              * (1 + min(excess01, 1))          // excesso aprofunda; teto no clamp final
crashEnergy01 = clamp(crashEnergy01, 0, 1,5)     // >1 só p/ banda heavy (energia física clampada no dano)
severity      = light  se crashEnergy01 <  lightBelow01 (0,45)
                medium se < mediumBelow01 (0,75); heavy caso contrário   // RACE_CRASH_SEVERITY_BANDS
chassisDamage   = crashEnergy01 * RACE_CRASH_DAMAGE_PERCENT.chassisPerEnergy01      // % de saúde
suspensionDamage= crashEnergy01 * suspensionPerEnergy01
brakesDamage    = crashEnergy01 * brakesPerEnergy01    (eixo mais quente)
gearboxDamage   = crashEnergy01 * gearboxPerEnergy01
tyresDamage     = crashEnergy01 * RACE_CRASH_DAMAGE_PERCENT.tyresPerEnergy01  (eixo dianteiro)
→ aplica aos agregados (clamp 0), evento CRASH_* com crashSeverity + efeitos
  [loss-of-control/crash, chassis-damage, race-retirement, (+ os do componente)]
→ chassisHealthAfter <= 0 ⇒ severity do draft = 'total-loss' (§8.2)
```

**Toda batida encerra a participação do carro no MVP** (`status='crashed'`, nunca volta à
pista; reparo leve no pit é para desgaste, não para carro batido — §5.3). Um toque leve de
"rodou e voltou" seria outro evento/tipo (`spin`) — **fora do MVP** (§14), não inventar.

### 6.3 Freios: falha mecânica × batida por demanda

Duas regras distintas, avaliadas em P5/P6 nesta prioridade:

1. **`CRASH_BRAKE_DEMAND` (batida, P5).** Se a regra `RACE_BRAKE_SYSTEM_FAILURE` cruza
   **neste tick** (condição abaixo) **e** a demanda do setor é alta
   (`sector.brakeStress01 ≥ 0,6` TODO e `speedMps ≥ 60% da referência do setor`), o desfecho
   é **batida** (perda de frenagem na zona de freada): severidade/dano de §6.2 com
   `excess01` redefinido como `brakeStress01` do setor p/ a energia. Leitura causadora =
   `brakeTempFrontC` (ou do eixo quente) vs. `brakeTempCriticalC`, secundárias com velocidade
   e `brakeStress01`. Aplica-se **antes** de qualquer outro evento do carro neste tick (§6.4).
2. **`RACE_BRAKE_SYSTEM_FAILURE` (aposentadoria mecânica, P6).** Condição:
   `brakeTempMax ≥ brakeTempCriticalC` por `RACE_SPECIFIC_FAILURE_DURATIONS_TICKS` (300 ticks)
   **ou** saúde de freio de qualquer eixo `≤ 0` (imediato). Fora da zona de batida acima, o
   carro para (`retired`, causa freio) — disco trincado não anda.

`brakeTempMax` = máx(eixos). Temp. crítica é `RACE_THRESHOLDS.brakeTempCriticalC` (950 °C
TODO) — nenhum limiar F1/F2 de disco existe; este é novo da F4 e calibrável.

### 6.4 Falha mecânica por limite (tabela completa de regras)

Avaliação em P6, por carro, **na ordem `RACE_EVENT_RULE_ORDER`**: primeiro as duas de crash
(§6.1/6.3), depois as regras de motor **na ordem do dyno** (F2 §8, numeração herdada),
depois as específicas de corrida. Contadores inteiros por regra/carro (M1); condição usa a
leitura **deste tick** (pós-P4). Cruzamento emite **um** evento e aposenta o carro (salvo
`RACE_TYRE_DEPLETED`, que só avisa). Um carro aposenta **no máximo uma vez**: o primeiro
evento terminal da ordem ganha (`primaryCauseEventId`); eventos simultâneos posteriores do
mesmo carro no mesmo tick ainda são emitidos como secundários, mas não mudam o desfecho.

**Regras de motor (herdadas — condição/limiar/duração/leitura idênticos ao F2 §8):**

| # F2 | Regra | Condição de corrida (leitura deste tick) | Duração (ticks) | Desfecho |
|---|---|---|---|---|
| 1 | `TURBO_OVERBOOST_OR_OVERSPEED` | `boost > criticalBoost` ou `turboSpeed > maxTurbo` | 60 | retired (motor) |
| 2 | `OVERSPEED_VALVE_AND_ROD_DAMAGE` | `rpm > min(rpmLimit, minCriticalMaxRpm)` | 30 | retired |
| 3 | `DETONATION_PISTON_RING_DAMAGE` | `knock ≥ 1,0` | 60 | retired |
| 4 | `OIL_PRESSURE_LOW_BEARING_STARVATION` | `oilPressure < oilMin(rpm)` (tabela F2) | 120 | retired |
| 5 | `OVERHEAT_HEAD_GASKET_FAILURE` | `coolant ≥ criticalCoolant` ou `oilTemp ≥ criticalOil` | 600 | retired |
| 6 | `EXHAUST_OVERTEMPERATURE_DAMAGE` | `egt ≥ criticalEgt` | 300 | retired |
| 7 | `VALVE_FLOAT_SPRING_INSUFFICIENT` | `rpm > springLimitRpm` (snapshot) / bind | 60 | retired |
| 8 | `RING_BUTT_SEIZURE` | abertura anel < mínimo **e** `oilTemp > 95` | 180 | retired |
| 9 | `PISTON_BORE_SCORING` | folga pistão < safeMin **e** `coolant ≥ 95` | 300 | retired |
| 10 | `ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE` | `vibration ≥ crítica` e torque de biela < safe | 0 | retired |
| 11 | `VIBRATION_EXCESS_DAMAGE` | `vibration ≥ 22` | 180 | retired |
| 12 | `PISTON_VALVE_CONTACT` | folga dinâmica < contato (snapshot; sem dado = inativa + warning) | 0 | retired |
| 13 | `FATIGUE_HEALTH_EXHAUSTED` | pós-P4: peça crítica (jogador) ou agregado `engine` (AI) cruza ≤ 0 | 0 | retired |

Condições 8/9/10/12 dependem de dados F1 do snapshot do jogador; para AI (sem peças) são
**inativas por construção** (a condição nunca é verdadeira) — a AI falha por fadiga
agregada, térmica, knock, boost e vibração, que são os canais do modelo §4.4.

**Regras específicas de corrida (novas):**

| Regra | Condição ativa | Duração | Leitura causadora | Desfecho |
|---|---|---|---|---|
| `RACE_BRAKE_SYSTEM_FAILURE` | `brakeTempMax ≥ brakeTempCriticalC` ou saúde-freio ≤ 0 | 300 / 0 | temp. do eixo quente / saúde | retired (ou crash §6.3 se cruzar sob demanda) |
| `RACE_COMPONENT_FATIGUE` | agregado `gearbox`/`suspension`/`chassis` ≤ 0 (pós-P4) | 0 | saúde do agregado | retired |
| `RACE_FUEL_DEPLETED` | `fuelRemainingL ≤ 0` (pós-P4) | 0 | litros restantes | retired |
| `RACE_TYRE_DEPLETED` | saúde min. de pneu cruza para 0 (: evento único) | 0 | saúde mínima % | **continua** (crawl §4.2) |

`whatBroke` por regra: slot/peça F1 quando identificável (jogador); agregado
(`componentId`) ou código curto (`'freio-dianteiro'`, `'motor-agregado-ai'`) nos demais.
Efeitos de aposentadoria incluem sempre `race-retirement` (além dos `FailureEffectCode`).

### 6.5 Warnings (nunca aposentam)

Agregados por código+carro (§9): `RACE_WARN_TYRE_LOW` (pneu ≤ 35%), `BRAKE_TEMP_HIGH`
(≥ 700 °C), `FUEL_LOW` (§4.5), `COOLANT_HIGH` (≥ warning F1 115), `OIL_TEMP_HIGH` (≥ 130),
`KNOCK_HIGH` (≥ 0,7), `BOOST_NEAR_LIMIT` (≥ 0,9·crítico), `RISK_RISING`
(`riskIntegral ≥ 0,5`), `PIT_PENDING`. Warning nunca emite `RaceCauseEvent` nem aposenta.

---

## 7. AI determinística (regras fixas, sem aleatoriedade)

A AI é função pura de (estado do carro no início do tick, `AiStrategyProfile`,
atributos). Avaliada em P1 (ritmo/motor) e P7 (pit), por `carIndex` asc. **Nenhum** sorteio,
nenhum estado entre ticks além do já persistido no carro.

### 7.1 Ritmo e modo de motor (P1) — precedência nesta ordem

```
let pace = profile.basePaceMode;  let eng = profile.baseEngineMode
tier1 (sobrevivência):
  if fuelLapsRemainingEst < profile.fuelSaveMarginLaps: eng = conservative; pace = save
  elif tyreHealth <= profile.conserveTyreThresholdPercent: pace = save
  elif lapsRemainingEst <= profile.attackRushLastLaps AND attackRushLastLaps > 0
       AND tyreHealth > pitTyreHealthThresholdPercent: pace = attack (rush final)
tier2 (térmica/freio):
  if coolant >= coolantWarning ou oilTemp >= oilWarning ou knock >= 0,7: eng = conservative
  if brakeTempMax >= brakeTempWarning: pace = save (mantém tier2 de motor acima)
tier3 (oportunidade):
  if gapAheadM (snapshot início do tick) < profile.overtakeGapM
     AND tyreHealth > 40 AND controlMargin01 (tick anterior) > 0,1
     AND fuelLapsRemainingEst >= fuelSaveMarginLaps: pace = attack
aplica: paceMode = pace; engineMode = eng   (AI em pit: mantém, não decide)
```

As condições comparam com `>=`/`<=`/`>` documentadas acima (sem epsilon). `fuelLaps…`,
`tyreHealth`, `controlMargin01` são os valores **do início do tick** (pós-P4 do anterior).

### 7.2 Pit da AI (P7, no cruzamento da linha)

```
if entrou flag de linha cruzada E não é a volta final:
  if tyreHealth <= profile.pitTyreHealthThresholdPercent:
      pede pit (composto: profile prefere medium se restam >metade, senão hard — regra fixa §7.3)
  elif brakeHealthMin <= profile.pitBrakeHealthThresholdPercent:
      pede pit com lightRepair=true (composto mantém o atual)
  elif saúde suspensão/chassi < 60 E tyreHealth <= conserveThreshold+10:
      pede pit com lightRepair=true (composto: mantém)
```

### 7.3 Escolha de composto da AI (regra fixa)

Restam `≤ 25%` da corrida ⇒ `soft`; `≤ 60%` ⇒ `medium`; senão `hard`. Sem probabilidade,
sem "leitura de pista" inventada. (Perfil pode declarar outro mapa via campos do catálogo
futuro — no MVP esta regra única é o contrato.)

### 7.4 O que a AI nunca faz

Não recebe comandos do jogador, não muda de composto fora do pit, não reabastece, não
"força" além das regras (attack só pelos tiers), não tem variância de volta: volta lenta é
função de estado (pneu/fuel/dano/tráfego), nunca de ruído.

---

## 8. Resultado, classificação e integração econômica

### 8.1 Classificação e pontos

Ordem final (`classificationPosition` 1..20), determinística:

1. **Quem terminou**, por `finishElapsedTicks` asc; empate ⇒ `carIndex` asc.
2. **DNF** (retired/crashed/timeout), por `totalProgressM` desc; empate ⇒ tick de
   aposentadoria asc; empate ⇒ `gridPosition` asc.

`finishPosition` = posição **só entre quem terminou** (1..Nº terminados) ou `null` (DNF) —
é o campo que o booking F3 consome. `pointsEarned =
RACE_POINTS_TOP6[finishPosition-1]` se `1 ≤ finishPosition ≤ 6`, senão `0`. DNF em 5º por
progresso **não** pontua (booking F3 exige `finishPosition ≠ null`).

`raceTimeSec = finishElapsedTicks * RACE_STEP_SECONDS` (uma multiplicação por carro).
`winnerCarIndex` = `classification[0].carIndex` se terminou; senão `null`.

### 8.2 Dano → drafts F3 (jogador apenas)

Para cada carro do **jogador** com evento terminal (falha/batida) ou `total-loss`, a F4
emite **um** `RaceDamageDraft` (demais eventos do carro ficam no log, não em drafts):

- `carIndex`, `sourceEventId` = evento primário, `ruleId`, `causingReading` (cópia).
- `lines[]` (ordem canônica slot→banco→cilindro→id quando peças; senão ordem de
  `RaceComponentId` declarada no contrato), uma por peça/agregado **afetado pelo evento**:
  - falha de motor do jogador: peças com `healthAfter` reduzido pelo evento/fadiga
    (a peça culpada + efeitos do slot, conforme tabela §6.4/`whatBroke`);
  - batida: chassis, suspension, brakes (eixo quente), gearbox, pneu dianteiro;
  - freio/caixa/suspensão: o agregado culpado.
- `severity`: `total-loss` se chassis ≤ 0 em batida (linha `isTotalLossLine`);
  `replacement-required` se alguma linha tem `healthAfter == 0`; senão `repairable`.
- `healthBeforePercent` = saúde no início da corrida (snapshot) — rf-sim captura em
  `createRaceSession` e guarda no resultado; `healthAfter` = saúde final.

A conversão p/ `DamageAssessmentInput` (F3) é de rf-sim na integração: `replacementCostUsd`
da oferta de fabricação por definição (ou `CHASSIS_REPLACEMENT_COST_USD` na perda total),
bandas `DAMAGE_HEALTH_BANDS`. **A F4 não calcula USD de dano** (§0 M6); aposentar por
combustível **não** gera draft (tanque vazio não é dano).

### 8.3 Booking econômico (draft → F3 §10.2)

`RaceResult.economyBookingDraft` sai pronto (tipos F3 importados):

- `cars[]`: os 2 carros do jogador por `teamCarIndex` asc, com `finishPosition`,
  `finished`, `pointsEarned`, `entered=true` e
  `consumablesUsd = tyreSetsUsed * setCost(composto inicial e cada troca — rf-sim soma pelo
  histórico de compostos; campo por conjunto em `RACE_TYRE_COMPOUNDS[compound].setCostUsd`)
  + round(fuelUsedL * RACE_FUEL_COST_USD_PER_L)` (inteiro, uma multiplicação+round no finalize).
- `damageAssessmentInputs`: montados dos `damageDraft` (§8.2) — conversão de custo é do
  rf-sim/F3, fora da F4.
- O orquestrador chama `bookRaceEconomy(state, draft, tick)` **uma vez**; taxa/prêmio/
  patrocínio/objetivos/avaliações `pending` são lançados lá, nesta ordem F3 (1)–(6).

### 8.4 Timeout e abort

`timeout`: resultado com classificação parcial (quem terminou classificado; restantes DNF
por progresso, `retirementRuleId = null`, `primaryCauseEventId = null`). `aborted-operator`:
**sem** `RaceResult` econômico (finalize retorna outcome abortado; booking não é chamado).
Nenhum dos dois inventa pontos além desta regra.

---

## 9. Saídas

### 9.1 `RaceSample` (uma por carro por tick amostrado)

Emitida **após P8** do tick. Stride `s`: `elapsedTicks % s == 0` para todos os carros,
**mais** (forçadas): último tick executado e tick de qualquer evento terminal/crash do
carro. Campos no contrato §13 — unidade nos nomes; `boostBarAbs = null` no NA sempre.
`classificationPosition`/gaps vêm do snapshot de progresso do tick (P8 recalcula com os
valores pós-P3/P4). Amostra é dado puro: rf-ui plota timing tower/gaps/telemetria sem
recalcular nada (proibido recalcular velocidade/gap fora da sim).

### 9.2 `RaceResult`

Campos no contrato §15. Invariantes: `classification` ordenada por
`classificationPosition`; `events` em ordem de emissão (tick, ordem §6.4, carIndex);
`commandLog` = comandos **aceitos** na ordem de aplicação (reproduzir a corrida =
config + commandLog); `updatedPlayerEnginePartsByCarIndex` espelha os
`updatedEngineParts` dos jogadores. Peças finais do jogador: `condition` recalculada como
no dyno (`failed` se health ≤ 0, `damaged` se < 50, senão `used`); contadores
(horas/ciclos) incluem a corrida inteira.

### 9.3 API proposta para rf-sim (nomes; implementação fora desta entrega)

```
validateRaceConfig(config) → RaceConfigValidation
createRaceSession(config) → { ok: true, session } | { ok: false, validation }
enqueueRaceCommand(session, cmd sem seq) → { session', seq } | rejection   // seq do contador persistido
stepRaceSession(session) → { session', samples, events, done, outcome? }   // 1 tick (P1–P9), puro
runRaceSession(config, commandsByElapsedTick?) → { session, result }       // loop síncrono p/ testes/botão "simular"
finalizeRaceSession(session) → { result } | { aborted: true }              // só outcome completed/timeout
```

`runRaceSession` é para testes e simulação instantânea; a UI usa o step pelo loop 60 Hz
existente (`src/core/tick.ts` chama `stepRaceSession` 1× por tick; comandos do jogador
entram via `enqueueRaceCommand` entre ticks e valem no tick seguinte — P1).

### 9.4 O que rf-ui exibe (consumo apenas; design é do pen.dev/rf-ui)

- Timing tower: `classificationPosition`, `gapToLeaderM`/`gapToAheadM`, volta/setor,
  status (pit/pendente/abandonado) das samples.
- Por carro: `tyreHealthPercent`+composto, `brakeTemp*`, `fuelRemainingL`, temps de motor,
  `knockIndicator01`, `riskIntegral01`/`controlMargin01` (mapa de risco), `paceMode`,
  `engineMode` — tudo das samples, faixas/limiares só das constantes `RACE_*`.
- Log de eventos expansível (`RaceCauseEvent` com leitura causadora), warnings agregados.
- Botões de comando desabilitados quando o gate correspondente falha (motivo por
  `RaceCommandRejectionCode`); pit nunca exibe opção de combustível.

---

## 10. Integração com F1/F2/F3 e save/load

- **F1 (Oficina):** consome `EngineAssemblyState` do jogador (cópia de trabalho, saúde
  inicial por peça); ao finalizar, devolve `updatedEngineParts` (rf-sim aplica de volta —
  desgaste de corrida entra no estado da peça como o do dyno). Ajustes de montagem **não**
  mudam durante a corrida (rework é ato de Oficina, §10 F2).
- **F2 (Dyno):** limiares, durações-ticks, tabela de óleo, knock, BSFC e desgaste base são
  **os mesmos números** (reexportados em `RACE_*` §17 do contrato). A corrida **não** roda
  `DynoSession` por trás — ela roda o modelo de carga §4.4 com as mesmas formas/limiares.
  Pico de potência do snapshot é derivado de dyno quando houver resultado válido salvo,
  senão do setup de catálogo (rf-sim documenta a fonte no snapshot).
- **F3 (Economia):** `DriverAttributes`, `pitCrewSkill01` (de `StaffEffectSnapshot`),
  booking §8.3, drafts de dano §8.2. Carro com peça em avaliação `pending` que bloqueia
  corrida: gate G5 de rf-sim (decisão F3 §9.2) — a F4 só lê o veredito.
- **Save/load:** `RaceSessionState` é dado plano serializável (arrays ordenados, `Record`
  por id, contadores). Retomar no tick k e continuar com os mesmos comandos = idêntico a
  não salvar (teste RACE-T02). Sessão em andamento pode ser persistida ou não no MVP —
  **se** for, deve satisfazer o teste. `configSnapshot` + `commandLog` no resultado bastam
  para reproduzir a corrida inteira por re-simulação (auditoria determinística).

---

## 11. Invariantes de determinismo (obrigatórias)

| # | Invariante | Como se cumpre |
|---|---|---|
| RACE-D1 | Zero RNG/parede | sem `Math.random`/`Date`/`performance.now` na sim; ids de config/sessão/comando de contadores do chamador |
| RACE-D2 | Tick fixo 60 Hz | `dt` constante; relógio real só decide quantos steps rodar (`src/core/tick.ts`) |
| RACE-D3 | Durações/fases inteiras | contadores em ticks (M1); segundos só derivados por multiplicação única |
| RACE-D4 | Matemática restrita e ordenada | só `+−*/min/max/clamp` + tabelas lineares herdadas; pipeline P1–P9 fixo |
| RACE-D5 | Ordem de iteração fixa | carros por `carIndex` asc; peças por ordem canônica F1; eventos por (tick, regra §6.4, carIndex); classificação com desempates declarados (§8.1) |
| RACE-D6 | Snapshot fechado | step não lê exterior; tudo que afeta o tick está em `RaceSessionState`/`RaceConfig` |
| RACE-D7 | Sem reabastecimento | `fuelRemainingL` só muda em P4 (decrescente); pit/comandos não têm campo de fuel; teste estrutural (§12 T09) |
| RACE-D8 | Saúde monotônica | health só cai fora do pit; pit só restaura o declarado §5.3 (nunca motor); nunca < 0 nem > 100 |
| RACE-D9 | Log completo | todo evento terminal/crash com regra, leitura causadora, limiar/comparador, ticks, volta/setor, severidade (§6) |
| RACE-D10 | Batida só por condição | integral ≥ limiar + estado crítico OU freio sob demanda (§6.1/6.3); sem probabilidade em caminho nenhum |
| RACE-D11 | Texto fora da sim | sim emite códigos/valores; PT-BR é de `rf-copy` |
| RACE-D12 | Amostra = verdade | UI/testes leem samples/peaks; proibido recalcular tempo/gap/velocidade fora da sim |

---

## 12. Casos para rf-tests (obrigatórios; padrão F1/F2: código/valor, nunca PT-BR)

Pré-condição comum: fixture de 20 carros (2 jogador com assembly F1 válido + 18 AI de
catálogo), pista de teste curta (2–3 voltas, setores conhecidos), `startTickGlobal` fixo.
Toda constante `TODO_BALANCEAMENTO` alterada exige golden novo no mesmo passo.

| ID | Caso | Esperado (determinístico) |
|---|---|---|
| RACE-T01 | Repetibilidade: mesma config + mesma sequência de comandos, rodar 2× do zero | `RaceResult` idêntico campo a campo (classificação, tempos, eventos, samples com stride 1) |
| RACE-T02 | Save/load da sessão no tick k (com pit pendente e comandos enfileirados), continuar vs. contínuo | idêntico (incl. tick de qualquer evento e duração de pit congelada) |
| RACE-T03 | Sem comandos: jogador e AI em `normal/standard` por 3 voltas | todos classificáveis; gaps monótonos por construção; nenhum evento terminal com setup seguro |
| RACE-T04 | Ritmo muda desfecho: mesmo carro `attack` × `save` (2 runs) | attack: tempo de volta menor **e** `fuelUsedL` maior **e** desgaste de pneu maior, todos estritamente ordenados; save inverso |
| RACE-T05 | Modo de motor turbo: `aggressive` com wastegate alta no snapshot × `conservative` | aggressive: pico de boost maior; com snapshot que fura a proteção por 60 ticks ⇒ evento `TURBO_OVERBOOST_OR_OVERSPEED` com `conditionActiveTicks=60` e aposenta; conservative: sem o evento |
| RACE-T06 | NA nunca produz boost | todas as samples com `boostBarAbs=null`; modo aggressive só muda potência/fuel/knock |
| RACE-T07 | Pit básico: jogador pede pit na volta 1 (composto medium) | entra só após cruzar a linha; `pitTicksRemaining` inicial = fórmula §5.2 exata; na saída pneus 100% do composto pedido, `tyreSetsUsed=2`, `pitStops=1`; volta do pit mais lenta que volta limpa do mesmo carro |
| RACE-T08 | Pit nunca reabastece | `fuelRemainingL` no tick de entrada == no tick de saída == strapline de P4 apenas (igualdade exata nos ticks parados: consumo 0 em pit) |
| RACE-T09 | Sem reabastecimento (estrutural) | varredura de tipos/comandos: nenhum `RaceCommand`/pit altera `fuelRemainingL`; sequência longa: `fuelRemainingL` monotônico não-crescente fora de P4 |
| RACE-T10 | Combustível acaba: `startFuelL` mínimo p/ 1 volta numa corrida de 3 | evento `RACE_FUEL_DEPLETED` com leitura `fuelRemainingL ≤ 0`, `retired`, `finishPosition=null`, `pointsEarned=0`; draft de dano **nulo** |
| RACE-T11 | Desgaste de pneu por composto/setor | soft/medium/hard: ordem estrita de perda de saúde após N voltas idênticas; setor com `tyreWearFactor` 2× perde ≈2× (dentro da ordenação de eixos §4.6) |
| RACE-T12 | Aviso e crawl de pneu zerado | setup com pneu forçado a 0% (fixture): evento único `RACE_TYRE_DEPLETED`, carro continua a ≤ `RACE_BLOWN_TYRE_CRAWL_MPS` até o pit/linha; sem segundo evento do mesmo tipo |
| RACE-T13 | Batida determinística por condição | fixture: pneu dégradé + attack + AI agressiva ⇒ `CRASH_LOSS_OF_CONTROL` com `riskIntegral ≥ 1,0`, `tyreHealth ≤ 20%` (ou brake crítico/demanda crítica) na leitura, tick reproduzível 2×; **o mesmo setup com ritmo normal não bate** |
| RACE-T14 | Sem batida por sorte: risco alto sem estado crítico | fixture com margem negativa mas pneu 50%/freio frio/demanda < crítica: `riskIntegral` sobe e **não** há crash; ao degradar, crash ocorre no tick em que o estado crítico vira verdade (leitura mostra os dois) |
| RACE-T15 | Frenagem: freio superaquecido sob demanda alta × baixa | setor `brakeStress ≥ 0,6` em velocidade ⇒ `CRASH_BRAKE_DEMAND` (severidade ≥ light); mesmo calor em setor lento ⇒ `RACE_BRAKE_SYSTEM_FAILURE` retired sem crash |
| RACE-T16 | Severidade/dano de batida | energia alta (setor rápido) ⇒ `heavy` + perda chassis maior que energia baixa (`light`); chassis ≤ 0 ⇒ draft `total-loss` do jogador |
| RACE-T17 | Falha de motor herdada: knock sustentado | fixture com AFR/avanço do snapshot levando knock ≥ 1 por 60 ticks em `aggressive` ⇒ `DETONATION_PISTON_RING_DAMAGE` no tick exato do cruzamento (contadores inteiros, molde DYNO-T19) |
| RACE-T18 | Fadiga do jogador × AI | peça crítica do jogador a 0,3% em corrida severa ⇒ `FATIGUE_HEALTH_EXHAUSTED` com `partId/slot` corretos; AI equivalente ⇒ mesmo ruleId, `componentId='engine'`, `partId=null` |
| RACE-T19 | Ordem de eventos no mesmo tick | episódio com crash + overboost no mesmo tick emite crash primeiro (§6.4) e `primaryCauseEventId` = crash |
| RACE-T20 | Classificação e pontos | corrida de fixture com ordem conhecida e 1 DNF em posição de pontos por progresso: pontos só p/ terminados 1–6 conforme `RACE_POINTS_TOP6`; DNF com `finishPosition=null, pointsEarned=0` (booking F3 confere) |
| RACE-T21 | Tráfego | dois carros com `paceFactor` próximos: o de trás dentro de `gapM` tem `targetSpeed` reduzido exatamente pelo fator §4.3; sem ruído entre voltas iguais de estado |
| RACE-T22 | AI determinística | mesma sessão 2× ⇒ modos/pits da AI idênticos tick a tick; AI com pneu ≤ limiar pede pit **na** linha (nunca no meio da volta) |
| RACE-T23 | Gates de config | grid 19, 3 jogadores, soma de setores ≠ volta, jogador sem piloto, assembly com peça failed, NA com boost no snapshot ⇒ rejeição com o código G correspondente, zero ticks |
| RACE-T24 | Todo evento tem causa | varredura estrutural: todo `RaceCauseEvent` tem `causingReading`, `conditionActiveTicks`, tick/elapsed, `carIndex`, `ruleId`; todo retired/crashed tem `primaryCauseEventId` |
| RACE-T25 | Booking draft | `economyBookingDraft.cars` (2) confere com o resultado (posição/pontos/consumíveis pela fórmula §8.3); `bookRaceEconomy` 1× lança taxa/prêmio; 2ª vez ⇒ `RACE_ALREADY_BOOKED` (F3) sem duplicar |
| RACE-T26 | Contadores inteiros (M1) | condição ativa por `required−1` ticks, 1 tick inativa, reativa ⇒ sem evento; dispara só ao recompletar (espelho DYNO-T19) |

---

## 13. Handoff (checklist de integração)

1. **rf-sim:** copiar `f4-race-contracts.ts` para `src/sim/race/contracts.ts` (ajustar
   imports F1/F2/F3); implementar pipeline P1–P9 (§4.1) + modelos §4.2–4.6 com
   contadores inteiros (M1) e reuso F2 (§10); catálogos `src/data/tracks.json` +
   perfis AI em `src/data/*` (valores TODO marcados); derivação `paceFactor01` (§3.4)
   documentada no PR com golden do snapshot.
2. **rf-ui:** tela Corrida só consome samples/result (§9.4); faixas/limiares vêm das
   constantes `RACE_*`; botão de pit sem opção de combustível; comando desabilitado =
   gate com motivo por `RaceCommandRejectionCode`.
3. **rf-tests:** §12 na íntegra; T01/T02/T09/T13 são gate de determinismo/sem-reabastecer/
   batida-por-condição.
4. **rf-review:** verificar RACE-D1…D12, log de causa completo, NA sem boost, ausência de
   RNG/relógio/transcendental no step, e que prêmio/dano USD só existem via F3.
5. **rf-formulas (beta):** recalibrações (`TODO_BALANCEAMENTO`) só com revisão do
   orquestrador + spec/contrato/goldens no mesmo passo.
6. **Calibração:** qualquer mudança em constante/tabela/tabela-de-fatores desta spec toca
   **spec + contrato + testes** juntos.

---

## 14. Fora do F4 (explicitamente registrado)

| Item | Fase dona | Motivo |
|---|---|---|
| Treino/acerto e qualificação simulados (quem vai para o grid) | F4-futuro (spec própria) ou F5 | O plano cita o fim de semana (treino→grid→corrida), mas a entrega F4 desta spec é a **corrida**: `gridPosition` é input congelado (§3.2). |
| Chuva, aquaplanagem, pneus de chuva, evolução de pista molhada | spec própria (futura) | Clima fixo seco no MVP (M7). O plano cita aquaplanagem como condição de batida — exige modelo de clima/pneu molhado que não existe no MVP. |
| Safety-car, bandeiras, relargada, intervenções de direção de prova | — (revisão de spec) | Condição determinística cabível, mas fora do envelope MVP de gestão simples (ritmo/pit). |
| Contato carro-carro (toque, dano por proximidade) / "rodou e voltou" (spin sem abandono) | — (revisão de spec) | MVP: tráfego só modula velocidade (§4.3); batida encerra a prova (§6.2). |
| Marchas/câmbio modelados, embreagem, arrancada | futuro (revisão) | Proxy de carga §4.4 abstrai; câmbio manual de época entra como detalhe de telemetria, não de gestão. |
| Pontuação de campeonato, calendário, standings | F5 | F4 produz `pointsEarned` por rodada; F5 agrega (§8.1). |
| Moral de piloto/equipe, evolução por temporada, fadiga de staff | F4/F5 (spec própria) | F3 §4.2 já adiou moral/evolução; atributos são parâmetros fixos do contrato. |
| Consumo de óleo, desgaste de câmbio como peças F1, Vida útil de motor entre corridas (overhaul) | F1/F3 (integração) | A corrida devolve saúde/contadores; rebuild é ato de Oficina/economia, não da sim de corrida. |
| VTEC/variável, ECU moderna, híbrido/ERS, reabastecimento, dirigir, multiplayer, 3D, marcas reais | — | Fora da era/produto travados (plano). |

---

*Fim da spec F4. Decisões de produto fora do plano devem parar e voltar ao orquestrador.*
