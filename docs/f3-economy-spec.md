# Racing Forge — F3 Economia / Staff / P&D 1985: especificação determinística

| Campo | Valor |
|---|---|
| Status | **SPEC F3 — somente especificação/contratos.** Nenhuma economia, P&D, simulação de corrida ou UI é implementada por este documento. |
| Arquivo-irmão | `docs/f3-economy-contracts.ts` (tipos/constantes/tabelas; sem lógica). rf-sim copia/adapta para `src/sim/economy/*` + `src/data/*`, ajustando o import de tipos F1 para o caminho em `src/sim/engine/contracts`. |
| Fontes de verdade | `Racing-Forge-plano-execucao.txt` (F3 Economia/Staff/P&D; §2 linhas de equipe/economia/P&D/dano), `AGENTS.md`, `src/core/state.ts` (`SCHEMA_VERSION`, `TeamInfo.balance`, pontos 9-6-4-3-2-1), `docs/f1-engine-spec.md` + contratos (`PartSlotId`, `PartMaterial`, `PartDefinition`, `FailureEvent`), `docs/f2-dyno-spec.md` (consumo de estado, sem custo). |
| Consumidores | `rf-sim` (ledger/semana/staff/P&D/fabricação em `src/sim/economy/*`; catálogos em `src/data/*`), `rf-ui` (telas Financeiro/Equipe/P&D apenas consumindo estado), `rf-tests` (§12), `rf-copy` (PT-BR a partir dos códigos), F4/F5 (bookings de corrida/campeonato). |
| Fora desta entrega | Simulação de corrida/batida (F4), calendário/classificação/pagamento de campeonato (F5), efeitos físicos de peças/módulos de carro, UI. Ver §13. |

> **Regra de ouro (plano):** ZERO aleatoriedade em economia, P&D, desgaste, falhas e batidas.
> Mesmas entradas + mesmas decisões + mesma sequência de avanço de semana = mesmo resultado,
> mesmo saldo e mesmo ledger. Falha/batida só por LIMITE/CONDIÇÃO (F1/F2/F4), com custo
> derivando **da condição registrada** (§9) — nunca de sorte.

---

## 0. Decisões de contrato (antes das regras — valem para toda a F3)

| # | Decisão | Por quê / consequência |
|---|---|---|
| M1 | **Dinheiro é inteiro em dólares** (`*Usd: number`, sempre inteiro, sem centavos, sem float monetário). Percentuais são **basis points inteiros** (`*Bp`, 10000 = 100%). Fração que aparece numa conta é resolvida **uma vez por lançamento**, com `round` (metade para cima nos valores positivos; magnitudes são sempre ≥ 0 antes do sinal do lançamento). | Soma de ledger é exata e reproduzível byte a byte em qualquer engine JS; proibido acumular centavos float. |
| M2 | **Tempo de economia é a SEMANA inteira discreta** (`weekIndex`, começa em 0). Ticks (60 Hz, F1/F2/F4) **nunca** movem a economia; só a ação discreta `closeWeek` (avançar semana) cobra salários e progride P&D/fabricação. | Mesmas decisões + mesmos ticks + mesma sequência de semanas = mesmo `$`. `Date`/`performance.now()` são proibidos no caminho de economia (só podem existir no `savedAt` de metadado do save, fora da sim — como já ocorre em `src/core/save.ts`). |
| M3 | **Ledger é a fonte de verdade do saldo.** `cashBalanceUsd = Σ LedgerEntry.amountUsd` (com sinal) em qualquer instante; o funding inicial, quando > 0, já entra como lançamento `initial-funding` (seq=1) no ledger (não somar `initialBalanceUsd` novamente). Não existe "saldo" editável fora dele. | Reconciliação testável (ECO-T03); bug de saldo que não fecha com o ledger é bloqueante. |
| M4 | **Ação voluntária é atômica e condicionada a caixa.** Contratar (taxa de assinatura), iniciar P&D, pedir fabricação e pagar reparo só executam se `cashBalanceUsd >= custo` (sem crédito/overdraft no MVP). Rejeição = **zero** mudança de estado (sem lançamento, sem consumir contador de ID, sem slot). Débitos **obrigatórios** (salários, base, taxa de corrida, custo de dyno) sempre executam, podendo deixar o saldo negativo — nesse estado (`isInsolvent`, derivado) toda ação voluntária fica bloqueada, mas **não há falência/game-over na F3** (política de fim de jogo é F5, §13). | Plano: "ficar no vermelho limita fabricação/P&D". Sem bailout aleatório, sem empréstimo inventado. |
| M5 | **Staff presente na data muda a duração; a duração é congelada no ato.** Bônus de tempo de P&D/fabricação é calculado **uma vez** no início/pedido (snapshot) e guardado no registro. Contratar/demitir depois **não** altera projetos em andamento. | Determinismo simples; sem retroatividade ao demitir o chefe no meio do projeto. |
| M6 | **Custo de P&D e de fabricação é pago no ato (upfront)**, integral, por lançamento único. Custo de dano é **avaliado** por F1/F2/F4 (§9) e **pago** por ação explícita do jogador. Staff reduz **tempo**, nunca custo (plano §2). | Sem parcelas, sem dívida de projeto, sem "chance de economizar". |
| M7 | **IDs determinísticos por contador persistido** em `EconomyState` (um contador por tipo de entidade + `nextLedgerSeq`). Formato sugerido: `${prefix}-${seq}`. Proibido RNG/relógio/UUID dentro da economia. | Save/load no meio de qualquer fluxo + repetir a sequência = IDs idênticos. |
| M8 | **`TeamInfo.balance` (scaffold atual) é espelho, não segunda fonte.** rf-sim deve fazer `EconomyState.cashBalanceUsd` a fonte única e manter `team.balance` como cópia de exibição atualizada a cada lançamento — ou remover o campo ao integrar (mudança de schema). Manteros dois valores divergentes é bug (§10.4). | Evita dois saldos que divergem silenciosamente. |

---

## 1. Escopo F3 e regras de produto travadas

A F3 entrega a **especificação** de: moeda/tempo/ledger, staff mínimo (chefe de engenharia,
mecânicos, estrategista, aerodinâmica), 2 pilotos, custos fixos/variáveis, receitas
(prêmios 1985 escalados + patrocinadores), P&D com custo/tempo/pré-requisitos/slots e
fabricação vinculada ao catálogo F1 (`parts.json`/slots). A simulação de **batida** (condição
que gera o dano) é F4; aqui só entram a **contabilidade do custo** e o formato da avaliação de
dano que F4/F1/F2 alimentam (§9).

| Regra travada (plano) | Como a F3 cumpre |
|---|---|
| Era 1985; **1.5L turbo OU 3.0L aspirado** | Economia não escolhe motor; fabricação referencia `PartDefinition.id`/`PartSlotId` do F1, que já validam layout. Nenhum custo muda por layout no MVP (custo é do catálogo da peça). |
| **Sem reabastecimento** | Nenhum custo/lançamento de reabastecimento existe. Combustível de dyno é custo de **bancada** (§5.3), não reposição em corrida. |
| Pontos **9-6-4-3-2-1** | Pontos são do campeonato (F4/F5). Prêmio em `$` é tabela **separada** (§6.1) indexada pela mesma posição 1–6 — nunca reusar `$` como pontos nem vice-versa. |
| Somente gestão (sem dirigir) | Staff/pilotos são parâmetros de gestão; nenhum campo de pilotagem/direção. |
| Câmbio manual, eletrônica limitada | Nenhum item de P&D/economia introduz câmbio automático, ECU moderna ou eletrônica adaptativa. |
| **Sem VTEC** | Nenhum projeto de P&D desbloqueia comando variável/VTEC (§13). |
| Nomes genéricos, sem licença | Pessoas, patrocinadores e projetos usam nomes fictícios genéricos PT-BR (`namePtBr`). Nenhuma marca real em constantes ou catálogos. |
| Determinismo, sem RNG | Invariantes §11 obrigatórias; testes §12 são gate. |
| P&D consome `$` + semanas e desbloqueia fabricação (plano) | §7/§8: custo upfront, duração inteira em semanas, pré-requisitos, slots, desbloqueio verificável pela fabricação. |
| Batida/dano gera custo que impacta o orçamento (plano) | §9: avaliação por condição registrada → custo pago explicitamente → lançamento no ledger com causa. |

**Não entra na F3 (registrado, §13):** corrida/batida (F4), calendário/standings (F5),
efeito físico de módulo de carro (os IDs existem; o efeito é de catálogo/F4), moral como
dinâmica, mercado/negociação de ofertas, empréstimo, inflação, compra de peças de prateleira
(no MVP só **fabricação**; "comprar" do plano usa a mesma tabela de custo/tempo da oferta de
fabricação — rf-sim registra a origem no pedido, §8.1).

---

## 2. Dinheiro e tempo: modelo

### 2.1 Unidades e faixas

| Grandeza | Unidade/convenção | Faixa |
|---|---|---|
| Todo valor monetário (`*Usd`) | **USD inteiro** (`$`) | Salários/custos ≥ 0; saldo (`cashBalanceUsd`, `amountUsd`) pode ser negativo |
| Percentuais/bônus | **basis points inteiros** (`*Bp`; 10000 bp = 100%) | 0–10000 onde aplicável |
| Durações de P&D/fabricação/contrato | **semanas inteiras** (`*Weeks`, `*WeekIndex`) | ≥ 1 onde é duração; `weekIndex` ≥ 0 |
| Nível de staff | inteiro 1–5 (`skillLevel`); 0 só significa "vaga" nos snapshots derivados | — |
| Atributos de piloto | inteiro **0–100** (§4) | Fora = erro de dado (`INVALID_ATTRIBUTE`) |
| Tempo de sim "dentro" da semana | `tick` global do core (60 Hz) apenas carimbando lançamentos | Nunca usado em conta de `$` |

Valores fora do tipo (não-inteiro, `NaN`, infinito, negativo onde a faixa proíbe) são
**rejeitados na borda** por rf-sim com `EconomyIssueCode.INVALID_AMOUNT` /
`INVALID_WEEK` (§11) — nunca arredondados silenciosamente para "passar".

### 2.2 Semana discreta e `closeWeek`

- `weekIndex` começa em **0** (semana da fundação, antes de qualquer corrida). A ação
  `closeWeek` fecha a semana `W = weekIndex` e abre `W+1`. Avançar semana é **decisão do
  jogador** (botão da UI chama a API; a sim só executa); não há avanço automático por ticks
  nem por relógio.
- **Ordem canônica obrigatória do fechamento** (nesta ordem, lançamentos nesta sequência —
  §11 ECO-D5). Dentro de cada passo, pessoas/projetos/pedidos são processados na ordem
  declarada no contrato (contratos na ordem de criação/`seq`; projetos por `startedSeq`;
  pedidos por `placedSeq`; patrocinadores por `signedSeq`):

| Passo | O que acontece pela semana `W` |
|---|---|
| C1 | **Patrocínios base**: para cada acordo ativo em `W` (`startWeekIndex ≤ W < endWeekIndexExclusive`), credita `weeklyBaseUsd` (`sponsor-base-weekly`). |
| C2 | **Salários**: para cada contrato **ativo durante W** (§3.4/§4.3: iniciado em `≤ W`, fim exclusivo `> W`, não terminado antes deste fechamento), debita `weeklySalaryUsd` de staff (`salary-staff-weekly`) e de pilotos (`salary-driver-weekly`), na ordem de criação do contrato. |
| C3 | **Base fixa**: debita os três componentes de `WEEKLY_FIXED_COSTS_USD` (`facility-weekly`, `logistics-weekly`, `admin-weekly`), nesta ordem. |
| C4 | **P&D**: cada projeto em andamento decrementa `weeksRemaining` em 1. Ao zerar → `completed` com `completedWeekIndex = W`, desbloqueios aplicados (valem a partir de `W+1`); sem lançamento (custo já pago). |
| C5 | **Fabricação**: cada pedido em andamento decrementa `weeksRemaining`; ao zerar → `completed` e `+1` conjunto no estoque da definição (§8.3). |
| C6 | **Expirações**: contratos com `endWeekIndexExclusive == W+1` viram `expired`; acordos de patrocínio idem. Sem lançamento. |
| C7 | `weekIndex ← W+1`; grava `WeekCloseSummary{W, seqInicial, seqFinal, totais por categoria}`. |

Não há lançamento de "saldo da semana" nem juros: o resumo é derivado do ledger.

### 2.3 Ledger (`LedgerEntry`)

Append-only, imutável, nunca editado/removido/reordenado. Campos no contrato; invariantes:

1. `seq` estritamente crescente a partir de 1, sem buracos (rejeições não consomem `seq` — M4).
2. `amountUsd` **com sinal** (crédito +, débito −), inteiro, `≠ 0` (custo zero não gera lançamento).
3. `balanceAfterUsd` = saldo imediatamente após o lançamento; invariante M3 vale por construção.
4. `weekIndex` = semana do lançamento (fechamento: a semana fechada `W`; imediatos: a semana corrente).
5. `tick` = tick global no ato (carimbo; não participa de cálculo).
6. Toda entrada carrega **causa rastreável**: `causeCode` (união fechada em `LedgerCauseCode`),
   `refId` (ID da entidade causadora) e `causeParams` estruturados (ex.: posição de chegada,
   `ruleId`+leitura de dano, `weeksRemaining` encerradas) — mesmos moldes de `messageParams` do F1/F2.
   Lançamento sem causa é bug de sim (ECO-T03 varre isso).

Categorias (`LedgerCauseCode`): funding inicial, salários (staff/piloto), base (3),
assinatura, rescisão, P&D (início), fabricação (pedido), taxa de corrida, consumíveis de
corrida (booking F4, §10.2), prêmio de corrida, patrocínio (base/semana, por corrida, objetivo),
prêmio de campeonato (F5), reparo de dano, custo de dyno. Lista exaustiva no contrato.

---

## 3. Staff

### 3.1 Papéis do MVP (mínimo) e capacidades

| Papel (`StaffRole`) | Capacidade ativa | Papel no modelo |
|---|---|---|
| `engineering-chief` — chefe de engenharia | **1** | Bônus de tempo em P&D (§7.4) e fabricação (§8.2) |
| `mechanic` — mecânico | **4** (`MAX_ACTIVE_MECHANICS`) | Bônus de tempo de fabricação; parâmetro de pit para F4 (§3.3) |
| `strategist` — estrategista | **1** | Parâmetro para F4 (§3.3); sem efeito monetário na F3 |
| `aerodynamicist` — aerodinâmica | **1** | Bônus de tempo só em projetos `chassis-aero` (§7.4); parâmetro para módulos de carro |

Papéis além destes (ex.: diretor comercial, chefe de equipe separado) estão **fora do MVP
F3** (§13) — não inventar efeito monetário para eles. Vaga vazia é estado legal: nível efetivo
0 e bônus 0; nada bloqueia a semana por falta de staff (só gates específicos de F4, ex. pit).

### 3.2 Atributos e faixas salariais (dado de oferta)

Cada pessoa tem `skillLevel` inteiro **1–5**. O salário é **dado do contrato** (vem da oferta
escolhida pelo jogador no catálogo de rf-sim), nunca sorteado nem derivado por fórmula da sim.
O contrato traz apenas as **faixas de sanidade** para rf-sim validar ofertas de catálogo
(`STAFF_WEEKLY_SALARY_RANGES_USD`, `TODO_BALANCEAMENTO`): chefe 1800–3500, mecânico
700–1400, estrategista 1200–2500, aerodinâmica 1500–3000 (USD/semana). Ofertas fora da faixa
= erro de dado em `src/data/*`, não decisão em runtime.

### 3.3 Efeitos determinísticos (parâmetros; quem aplica é a fase dona)

`StaffEffectSnapshot` (contrato; função pura de rf-sim sobre o elenco ativo) expõe, sem
inventar física:

| Campo do snapshot | Derivação | Consumidor |
|---|---|---|
| `chiefSkillLevel: number \| null` | nível do chefe ativo, `null` se vaga | P&D/fabricação (§7.4/§8.2) |
| `mechanicCount`, `bestMechanicSkillLevel: number \| null`, `averageMechanicSkillLevel01` (0–1 = média dos níveis / 5) | elenco de mecânicos | Fabricação (§8.2); **F4** usa `averageMechanicSkillLevel01`/`mechanicCount` como parâmetro de tempo de pit — a fórmula de pit é de F4, aqui só o parâmetro |
| `strategistSkillLevel: number \| null` | nível do estrategista | **F4** (qualidade de decisão de ritmo/pneu é decisão da spec F4; a F3 não fixa efeito de corrida) |
| `aeroSkillLevel: number \| null` | nível do aerodinamicista | P&D `chassis-aero` (§7.4); módulos de carro quando existirem |
| `rndTimeBonusBp`, `manufacturingTimeBonusBp` | tabelas §7.4/§8.2 com o elenco **atual** (projeção de UI) | rf-ui exibe "≈ N semanas"; o valor **congelado** no ato é o que vale (M5) |

### 3.4 Contratação, contrato, demissão

- **Contratar** = escolher uma oferta (pessoa de catálogo) + `durationWeeks` + salário da
  oferta. Gates (ordem fixa): pessoa existe e não tem contrato ativo → papel não está na
  capacidade (§3.1) → salário/duração inteiros válidos → caixa ≥ `signingFeeUsd`.
  Efeito: debita `signing-fee` (se > 0), cria `Contract` com
  `startWeekIndex = weekIndex` corrente, `endWeekIndexExclusive = start + durationWeeks`.
  A pessoa entra no elenco **nesta** semana (salário cobrado no fechamento dela, C2).
- **Terminar (demissão/rescisão)** a qualquer momento antes do fechamento: debita **rescisão**
  = `severanceWeeks × weeklySalaryUsd` (campo do contrato; default de oferta = 1 semana de
  staff, 2 de piloto — §4.3), marca o contrato `terminated` com `endedWeekIndex = weekIndex`
  e **não** paga o salário da semana corrente (C2 só paga quem está ativo no fechamento).
  Gates: contrato ativo; caixa ≥ rescisão (rejeição não altera nada — M4). Sem rescisão
  quando `severanceWeeks = 0`.
- **Expirar**: automático em C6 quando `W+1 == endWeekIndexExclusive`. Pessoa sai do elenco
  ativo; histórico de contratos permanece. **Renovar** = novo ato de contratação da mesma
  pessoa (nova assinatura se a oferta assim declarar; sem RNG de "aceite").
- Ofertas em si (quem está no mercado) são **dado de catálogo** de rf-sim (`src/data/staff.json`,
  TODO), determinístico e genérico. A F3 não sorteia candidatos nem simula negociação.

---

## 4. Pilotos (2)

### 4.1 Elenco e vagas

Exatamente **2 vagas** (`driverIndex` 0 e 1; `MAX_DRIVERS = 2`). Vaga vazia é legal na
economia (sem salário); correr com vaga vazia é gate de F4, não da F3. Contratar terceiro
piloto = `DRIVER_CAPACITY_EXCEEDED`. Trocar piloto = terminar (com rescisão) + contratar.

### 4.2 Atributos (parâmetros para F4; efeito aplicado em F4)

Todos inteiros **0–100**, imutáveis durante o contrato (melhora de piloto por temporada é
**fora do MVP/F3** — sem curva de evolução inventada):

| Atributo | Significado de contrato (só parâmetro na F3) |
|---|---|
| `pace` (ritmo) | velocidade base de volta — F4 converte em delta de tempo |
| `consistency` (consistência) | limiar determinístico de exigência: ritmo/agressividade acima do que a consistência suporta entra nas condições de batida/erros de F4 (plano §2 "batida") — **sem rolagem** |
| `tyreManagement` (gestão de pneus) | parâmetro de desgaste de pneus em F4 |
| `aggression` (agressividade) | parâmetro de risco: combinado a desgaste/grip em F4, pode atingir a condição de perda de controle |
| `technicalFeedback` (feedback técnico) | parâmetro p/ acerto em treino (F4): quantos passos de ajuste o feedback sustenta — fórmula de F4 |

**Moral fora do MVP F3** (plano cita moral): nenhum campo de moral entra no contrato;
introduzi-la exigiria dinâmica (resultados→moral→desempenho) que é decisão de F4/F5 com
spec própria (§13). Salário de piloto: faixa de sanidade de catálogo
`DRIVER_WEEKLY_SALARY_RANGE_USD` = 2500–18000 USD/semana (`TODO_BALANCEAMENTO`), dado da
oferta/contrato como o staff.

### 4.3 Contrato de piloto

Mesmo `Contract` do staff (§3.4), com `kind: 'driver'`, `refIndex = driverIndex` e
`severanceWeeks` típico 2. Assinatura (`signingFeeUsd`) idem. Terminar piloto no meio da
temporada segue a mesma regra de rescisão/salário da semana (§3.4) — sem exceção por corrida.

---

## 5. Custos

### 5.1 Fixos semanais (fechamento C2/C3)

| Componente | Constante | Valor MVP |
|---|---|---|
| Salários staff + pilotos | soma dos contratos ativos em `W` | variável pelo elenco |
| Instalação/manutenção da fábrica (`facility-weekly`) | `WEEKLY_FIXED_COSTS_USD.facilityUsdPerWeek` | 9000 |
| Transporte/logística de base (`logistics-weekly`) | `…logisticsUsdPerWeek` | 6000 |
| Administração/seguros/licença base (`admin-weekly`) | `…adminUsdPerWeek` | 3000 |

Todos `TODO_BALANCEAMENTO`. Não há componente fixo "por corrida" além da taxa de entrada (§5.2).

### 5.2 Variáveis por corrida (booking de F4 — §10.2)

- **Taxa de entrada**: `RACE_ENTRY_FEE_USD_PER_CAR` = 8000 por carro inscrito, debitada no
  booking da rodada (obrigatório — pode negativar). Carro não inscrito não paga.
- **Consumíveis de corrida** (pneus/combustível de prova): **quantia fornecida por F4** no
  input de booking (`consumablesUsdPerCar`), debitada como `race-consumables` com causa
  estruturada. A F3 **não** tem tabela de pneus/combustível — isso é modelo de F4.
  Sem reabastecimento: consumível é o jogo de prova, nunca reposição durante a corrida.

### 5.3 Variáveis avulsas

- **Fabricação**: custo da oferta (upfront, §8). **P&D**: custo do projeto (upfront, §7).
- **Reparo/reposição de dano**: avaliação §9 paga por ação (`repair-damage`).
- **Custo de dyno** (integração F2, opcional por teste): se rf-sim ligar o custo, o lançamento
  `dyno-test` usa `ceil(totalTicksExecuted × DYNO_COST_PER_HOUR_USD / 216000)` (216000 ticks =
  1 h a 60 Hz; divisão inteira única, sem float acumulado). `DYNO_COST_PER_HOUR_USD` = 2500
  TODO; inclui combustível/operador de bancada (não há lançamento separado de combustível).
  Teste rejeitado nos gates F2 custa 0 (0 ticks). O débito é **obrigatório** (pós-teste;
  pode negativar) — gate pré-teste por caixa é decisão de rf-sim/UI, não desta spec.

---

## 6. Receitas

### 6.1 Prêmio por corrida (tabela 1985 escalada, MVP)

Indexada por posição final 1–6 (mesma posição dos pontos 9-6-4-3-2-1, **valores em $ outros**):

| Posição | Pontos (F4/F5) | Prêmio USD (`RACE_PRIZE_USD_BY_POSITION[0..5]`) |
|---|---|---|
| 1 | 9 | 150000 |
| 2 | 6 | 90000 |
| 3 | 4 | 60000 |
| 4 | 3 | 40000 |
| 5 | 2 | 25000 |
| 6 | 1 | 15000 |
| 7+ ou DNF (`finishPosition = null`) | 0 | 0 (sem lançamento) |

Todos `TODO_BALANCEAMENTO`. **Prêmio de campeonato** (construtores, posição final 1–8,
`CHAMPIONSHIP_PRIZE_USD_BY_POSITION`): 600000 / 400000 / 250000 / 150000 / 100000 / 60000 /
30000 / 15000 — lançado **uma vez** pelo booking de F5 (§10.3), nunca pela F3 sozinha.

### 6.2 Patrocinadores

`SponsorDeal`: patrocinador fictício, `weeklyBaseUsd` (pago em C1 enquanto ativo),
`perRaceUsd` (pago no booking de cada rodada disputada, por equipe — não por carro), vigência
em semanas (`startWeekIndex`/`endWeekIndexExclusive`, mesmos moldes de contrato), e
`objectives[]` (abaixo). Capacidade: `MAX_ACTIVE_SPONSOR_DEALS = 2` (TODO). Acordos podem
coexistir e somar; cada acordo lança suas próprias entradas (rastreabilidade por `refId`).

**Objetivos determinísticos** (`SponsorObjective`, avaliados no booking da rodada, um
lançamento `sponsor-objective` por objetivo cumprido — §10.2):

| `kind` | Condição de pagamento (sobre os carros da equipe na rodada) | Campos |
|---|---|---|
| `finish-position-at-or-better` | algum carro com `finishPosition ≤ targetPosition` | `targetPosition` 1–6, `bonusUsd` |
| `points-in-round-at-least` | soma de `pointsEarned` dos carros ≥ `targetPoints` | `targetPoints`, `bonusUsd` |
| `all-cars-finish` | todo carro inscrito com `finishPosition ≠ null` | `bonusUsd` |
| `championship-position-at-or-better` | posição final de construtores ≤ alvo (só no booking F5) | `targetPosition`, `bonusUsd` |

Sem objetivo parcial, sem pagamento por "quase": ou a condição inteira valeu no booking, ou 0.

---

## 7. P&D

### 7.1 Definição de projeto (`RnDProjectDefinition` — catálogo de rf-sim)

`id` estável, `namePtBr`, `category`
(`material | part | manufacturing | setup | chassis-aero`), `costUsd` (inteiro > 0),
`baseDurationWeeks` (inteiro ≥ 1), `requiredProjectIds[]` (pré-requisitos — todos
`completed`), `requiredCapabilityIds[]` (capacidades já desbloqueadas, se houver),
desbloqueios: `unlockedPartDefinitionIds[]`, `unlockedMaterialIds[]` (`PartMaterial` F1),
`unlockedCapabilityIds[]`, `unlockedCarModuleDefinitionIds[]` (IDs de módulo futuro;
catálogo MVP de módulos está vazio em `parts.json` — campo existe, lista vazia permitida).

Catálogo-semente MVP no contrato (`RND_PROJECT_CATALOG_MVP`, TODO_BALANCEAMENTO) — rf-sim
pode mover para `src/data/rnd.json`, mantendo IDs/valores. Marcos: `usinagem-precisao`
(70000 $, 2 sem, `manufacturing`) → capacidade `precision-machining`;
`biela-titanio` (120000 $, 4 sem) → peça `connecting-rods-titanium` + material `titanium`;
`pistao-forjado-leve` (90000 $, 3 sem) → `pistons-forged-light`;
`turbo-eficiente` (140000 $, 5 sem, pré-req `biela-titanio`) → `turbocharger-efficient`;
`intercooler-maior` (75000 $, 3 sem) → `intercooler-large`;
`setup-confiavel` (40000 $, 2 sem, `setup`) → perfil `setup-reliable-1985` (efeito em F4).
IDs de peça nova são **referências**: rf-sim deve adicionar as definições correspondentes a
`src/data/parts.json` ao implementar F3; enquanto não existirem, a fabricação responde
`PART_DEFINITION_NOT_FOUND` (§8.1) — nunca desbloqueio "no ar" silencioso.

### 7.2 Estado e disponibilidade

Registro persistido (`RnDProjectInstance`): `status`
(`not-started` nunca é persistido — ausência de registro = não iniciado; persistidos:
`in-progress | completed | cancelled`), `costUsd` e `durationWeeks` **congelados no início**,
`weeksRemaining`, `startedSeq`, `startedWeekIndex`, `completedWeekIndex | null`.
Disponibilidade é **derivada** (função pura): `locked` (pré-requisito não concluído) /
`available` (pré-requisitos ok, não iniciado ou cancelado) / `in-progress` / `completed`
— é isso que a UI exibe como bloqueado/em andamento/concluído.

### 7.3 Slots e gates de início

`MAX_ACTIVE_RND_PROJECTS = 2` (TODO). Iniciar exige, nesta ordem: definição existe →
não `completed` (já concluído não reinicia: `PROJECT_ALREADY_COMPLETED`) → não já
`in-progress` → pré-requisitos `completed` (`PROJECT_PREREQUISITE_NOT_MET`, lista faltante nos
`causeParams`) → capacidades ok → slot livre (`RND_SLOT_UNAVAILABLE`) → caixa ≥ custo
(`INSUFFICIENT_FUNDS`). Efeito: debita custo, congela duração efetiva (§7.4).
**Cancelar**: sem reembolso (custo afundado), slot liberado no ato; reiniciar depois paga de
novo e cria **novo registro** (o cancelado fica no histórico).

### 7.4 Duração efetiva (snapshot no início — M5)

```
bonusBp = chiefBonusBp(chefe atual)                      // tabela por nível 1..5: [0, 500, 1000, 1500, 2000]
        + (categoria == 'chassis-aero' && aeroLevel >= 3 ? AERO_RND_BONUS_BP : 0)   // 500
bonusBp = min(bonusBp, MAX_RND_TIME_BONUS_BP)            // 2500 (teto 25%)
durationWeeks = max(1, round(baseDurationWeeks * (10000 - bonusBp) / 10000))
```

`round` sobre o quociente único (valores ≥ 0). Staff contratado/demitido depois **não**
recalcula o projeto (M5). Custo nunca muda com staff.

### 7.5 Conclusão e desbloqueio

Em C4, ao zerar `weeksRemaining`: `completed`, `completedWeekIndex = W`, e os desbloqueios
são **mesclados ordenadamente** (sem duplicar) em `EconomyState.unlockedPartDefinitionIds /
unlockedMaterialIds / unlockedCapabilityIds / unlockedCarModuleDefinitionIds`, valendo a
partir da semana `W+1`. Não há lançamento de ledger na conclusão (custo foi no início).

---

## 8. Catálogo e fabricação

### 8.1 Oferta de fabricação (`PartManufacturingOffer` — dado de rf-sim)

Contrato define o invólucro: `partDefinitionId` (chave: `PartDefinition.id` de
`parts.json`/F1), `manufactureCostUsd` (> 0), `baseBuildWeeks` (≥ 1),
`requiredCapabilityIds[]`, `requiredProjectIds[]` (alternativa explícita a capacidade, quando
o desbloqueio for por projeto). rf-sim popula as ofertas para as definições existentes
(valores TODO) — a F3 **não** duplica atributos físicos da peça; estes continuam no F1.

### 8.2 Pedido (`ManufacturingOrder`)

Gates, nesta ordem: oferta e definição existem (`PART_DEFINITION_NOT_FOUND`) → definição
desbloqueada (`PART_NOT_UNLOCKED`) → capacidades/pré-requisitos ok → slot livre
(`MAX_ACTIVE_MANUFACTURING_ORDERS = 3`) → caixa ≥ custo. Efeito: debita custo
(`manufacturing-order`), congela `durationWeeks` com bônus de mecânicos **no ato**:

```
bonusBp = min(mecCount * PER_MECHANIC_BP + max(0, bestMechanicLevel - 1) * PER_BEST_LEVEL_BP,
              MAX_MANUFACTURING_BONUS_BP)               // 400 / 400 / teto 2000 (TODO)
durationWeeks = max(1, round(baseBuildWeeks * (10000 - bonusBp) / 10000))
```

(Sem mecânico → bônus 0. Chefe não entra aqui — o bônus é da bancada de mecânicos.)
Cancelar: sem reembolso, sem estoque. Origem compra vs. fabricada: se rf-ui/rf-sim oferecer
"comprar", é o **mesmo** pedido com `origin: 'purchased'` e a mesma tabela — nenhuma economia
paralela (§1).

### 8.3 Estoque e vínculo com F1

Conclusão (C5) ⇒ `inventoryPartDefinitionIds[partDefinitionId] += 1` (1 = **um conjunto**
na uniformidade F1 §4.3: ex. pistões de todos os cilindros; a replicação é conta do F1 na
instalação). Instalar na Oficina **consome** 1 conjunto — essa baixa é ato de integração
F1/rf-sim (§10.1), registrada com o `orderId` que originou o conjunto quando rastreável.
A F3 não monta motor e não altera `health`/atributos de peça alguma.

---

## 9. Dano/falha → custo (contabilidade; simulação é F1/F2/F4)

### 9.1 Avaliação (`DamageAssessment` — criada por integração, não por sorte)

Quem cria é o orquestrador/rf-sim ao receber o desfecho: `FailureEvent` (F1/F2), resultado de
dyno com falha, ou batida de F4. A avaliação carrega a **causa copiada** (`ruleId`,
`causingReading` do F1 quando houver: métrica/valor/unidade/limiar), `healthBeforePercent`/
`healthAfterPercent` por linha, e linhas ordenadas canonicamente (slot → banco → cilindro →
id, mesma ordem F1). `status: 'pending'` até ser paga.

**Conversão saúde → custo por linha** (só contabilidade; `replacementCostUsd` vem da oferta de
fabricação da definição, ou da constante de chassi p/ módulo):

| `healthAfterPercent` da linha | Fração (`DAMAGE_REPAIR_FRACTION_BP`)* | Tipo |
|---|---|---|
| 70–99 | 1500 (15%) | reparo |
| 40–69 | 3500 (35%) | reparo |
| 1–39 | 6000 (60%) | reparo |
| 0 (falhou) | 10000 (100% = reposição) | reposição |

Custo da linha = `round(replacementCostUsd × fractionBp / 10000)`; total = soma das linhas
(arredondar **por linha**, nunca só no total — ECO-T10). *Bands inclusivas como escritas;
os limites de banda são `TODO_BALANCEAMENTO` no contrato.

**Perda total**: avaliação de F4 com `severity: 'total-loss'` (dano estrutural acima do limite
de F4) usa `CHASSIS_REPLACEMENT_COST_USD` = 450000 (TODO) como linha de reposição do conjunto,
em vez das frações. A F3 **não** decide perda total — só converte o veredito.

### 9.2 Pagamento

`payDamageAssessment`: exige `pending` + caixa ≥ `totalUsd` (M4). Efeito: debita
`repair-damage` (`refId` = avaliação, `causeParams` com a causa), status → `settled` com
`settledWeekIndex`/`settledSeq`. **Pagar não restaura saúde por si**: reparo/restauração de
`healthPercent` é ação explícita F1 (trocar peça consome estoque §8.3; reparar é rework do
F1) — a F3 só quita a conta. Sem caixa, a avaliação fica `pending` (bloqueia, por gate de
F4, correr com a peça danificada relevante — decisão de F4, aqui só o estado). `written-off`
(descartar a peça) é ato F1 futuro; a F3 apenas marca a avaliação como encerrada sem
lançamento quando rf-sim assim registrar (§13).

---

## 10. Integração com F1 / F2 / F4 / F5 e save

### 10.1 F1 (Oficina/motor)

Fontes: `PartSlotId`, `PartMaterial`, `PartDefinition.id`, definições de `parts.json`
(incluindo `carModules: []` — módulos de carro ainda são dado futuro; IDs de desbloqueio
existem sem efeito físico). F3 consome **só IDs/custos**; F1 consome de volta apenas o
estoque (§8.3) e os desbloqueios (§7.5) como dados de catálogo. Nenhum campo F1 é renomeado.

### 10.2 F4 (corrida — booking, sem simular corrida)

F4 entrega, por rodada, um `RaceEconomyBookingInput` (contrato §10 do arquivo-irmão):
`round`, `weekIndex` esperado, carros (`carIndex`, `driverId`, `finishPosition | null`,
`finished`, `pointsEarned`, `consumablesUsd`) e avaliações de dano já calculadas por F4.
A F3 processa **nesta ordem**, cada item um lançamento quando > 0:
(1) taxa de entrada por carro inscrito; (2) consumíveis por carro; (3) prêmio por carro
(posição → §6.1; `null`/7+ = 0 sem lançamento); (4) `perRaceUsd` de cada patrocinador ativo;
(5) objetivos de patrocínio (§6.2) por acordo/objetivo; (6) cria `DamageAssessment`s
(`pending`, sem débito). **Guarda de idempotência**: rodada já reservada ⇒
`RACE_ALREADY_BOOKED`, zero mudança (rodar a mesma corrida 2× não paga 2×). Validação:
`pointsEarned` deve conferir com `POINTS_TOP6` atual (`POINTS_MISMATCH`) e
`weekIndex` deve ser o corrente (`WEEK_MISMATCH`) — divergência rejeita o booking inteiro.

### 10.3 F5 (campeonato)

Booking de fim de temporada (`ChampionshipEconomyBookingInput`): posição final de
construtores + pontos totais. Lança prêmio de campeonato (§6.1) uma vez por temporada
(`CHAMPIONSHIP_ALREADY_BOOKED`) e objetivos `championship-position-at-or-better`. Calendário,
standings e quando chamar são de F5; a F3 só contabiliza.

### 10.4 Estado global e save/load

- rf-sim embute `economy: EconomyState` em `GameState` (`src/core/state.ts`) **incrementando
  `SCHEMA_VERSION`** (save antigo é rejeitado pelo stub atual, sem migração silenciosa).
  `TeamInfo.balance` vira espelho de `economy.cashBalanceUsd` (M8) — decidir na integração,
  documentar no PR.
- `EconomyState` é **dado plano serializável**: arrays ordenados, `Record` para estoque,
  conjuntos como **arrays ordenados** (nunca `Set`/`Map` persistidos). Contadores (§2/§7/§8)
  persistidos. Save/load no meio de semana/projeto/pedido + mesma sequência ⇒ futuro idêntico
  (ECO-T02). O ledger viaja inteiro (é a auditoria); `WeekCloseSummary[]` resume cada semana.

### 10.5 API proposta para rf-sim (nomes; implementação fora desta entrega)

```
createEconomyState(init) → EconomyState
closeWeek(state, tick) → { state', summary }
hirePerson(state, { personOfferId, durationWeeks }, tick) → { ok, state', contractId } | { ok:false, issue }
terminateContract(state, contractId, tick) → …
startRnDProject(state, projectId, tick) → …
cancelRnDProject(state, instanceId, tick) → …
placeManufacturingOrder(state, partDefinitionId, tick) → …
cancelManufacturingOrder(state, orderId, tick) → …
bookRaceEconomy(state, input, tick) → { state', ledgerSeqs, damageAssessmentIds }
bookChampionshipEconomy(state, input, tick) → …
createDamageAssessment(state, input) → assessmentId (sem débito)
payDamageAssessment(state, assessmentId, tick) → …
bookDynoTestCost(state, dynoResultSummary, tick) → …   // §5.3, opcional
getStaffEffectSnapshot(state) / getRnDProjectAvailability(state, projectId)  // leituras puras p/ UI
```

Todas puras (retornam estado novo, não mutam o recebido — mesmo molde F2), gates atômicos (M4).

---

## 11. Invariantes de determinismo e gates

| # | Invariante | Como se cumpre |
|---|---|---|
| ECO-D1 | Zero RNG/parede | sem `Math.random`/`Date`/`performance.now` na economia; IDs e `seq` de contadores persistidos (M7) |
| ECO-D2 | Dinheiro inteiro, semana inteira | M1/M2; todo `*Usd`/`*Week*` validado inteiro na borda; arredondamento único por lançamento/linha (§9.1) |
| ECO-D3 | Ledger íntegro | M3 + §2.3 (seq sem buraco, `balanceAfter` encadeado, causa obrigatória); rejeição não escreve nada |
| ECO-D4 | Atomicidade de gate | validação **antes** de qualquer mutação; falha = estado byte-idêntico ao anterior (incl. contadores) |
| ECO-D5 | Ordem de processamento fixa | fechamento C1–C7 (§2.2), booking §10.2 (1)–(6), iterações por `seq` de criação; ordem de chaves de objeto nunca decide nada |
| ECO-D6 | Snapshot de duração | bônus de staff congelado no início/pedido (M5); elenco posterior só afeta atos futuros |
| ECO-D7 | Fronteiras de semana no contrato | ativo em `W` ⇔ `start ≤ W < endExclusive` e não terminado; terminação antes do fechamento suprime o salário da semana (§3.4) — sonda ECO-T05 |
| ECO-D8 | Booking idempotente | rodada/temporada reservada uma única vez (§10.2/§10.3) |
| ECO-D9 | Mesma save = mesmo futuro | estado plano serializável (§10.4); ECO-T02 |
| ECO-D10 | Texto fora da sim | economia emite `causeCode`/`causeParams`/issues; PT-BR final é de rf-copy |

**Issues** (`EconomyIssueCode`, união fechada no contrato; severidade `error` sempre — são
gates, não warnings): fundos insuficientes, pessoa/projeto/peça/contrato/avaliação não
encontrados, capacidade de papel/piloto/piloto-slot ocupada, contrato duplicado, pré-requisito
não cumprido, slots cheios (P&D/fabricação/patrocínio), projeto já concluído/em andamento,
peça não desbloqueada, rodada/temporada já reservada, pontos/semana divergentes do booking,
valores inválidos (não-inteiro/negativo/atributo fora de 0–100). Ordenação de issues quando
mais de um gate falha: a **primeira** na ordem declarada da operação (§3.4/§7.3/§8.2/§10.2) —
rf-sim não emite exceções nem "melhor esforço".

---

## 12. Casos para rf-tests (obrigatórios; asserções por código/valor/`seq`, nunca por PT-BR)

Pré-condição comum: `EconomyState` de fixture via API de rf-sim com elenco/catálogo mínimos
determinísticos; toda constante `TODO_BALANCEAMENTO` alterada exige golden novo no mesmo passo.

| ID | Caso | Esperado |
|---|---|---|
| ECO-T01 | Repetibilidade: mesma sequência de atos + fechamentos 2× do zero | estado final, ledger inteiro (seq/valores/`balanceAfter`) e IDs idênticos campo a campo |
| ECO-T02 | Save/load no meio (semana com projeto+pedido em andamento e ledger parcial), continuar a mesma sequência vs. contínuo | idêntico (ECO-D9), incluindo conclusão na mesma semana |
| ECO-T03 | Fechamento contábil em sequência longa mista | `cashBalanceUsd == initial + Σ amountUsd`; `balanceAfter` encadeado; toda entrada com `causeCode`/`refId`; `seq` sem buracos |
| ECO-T04 | Saldo inicial e funding | criação debita/credita `initialBalanceUsd` como `seq=1` (ou ledger vazio se 0); saldo negativo posterior não gera lançamento de "resgate" |
| ECO-T05 | Fronteiras de contrato: contratar em `W`; terminar em `W` antes de fechar; expirar em C6 | salário de `W` **não** pago ao terminado; pago ao contratado não terminado; `expired` em `W+1==endExclusive` sem salário dali em diante; rescisão = `severanceWeeks × salário` |
| ECO-T06 | Gates de caixa atômicos: contratação/P&D/fabricação/reparo com caixa < custo | rejeitado com `INSUFFICIENT_FUNDS`, **zero** mudança (saldo, ledger, contadores, slots) — repetir e comparar com snapshot |
| ECO-T07 | Capacidades: 2º chefe, 5º mecânico, 3º piloto, 3º P&D, 4ª fabricação, 3º patrocínio | cada excesso rejeitado com o código de capacidade correspondente, sem débito |
| ECO-T08 | Prêmios: booking com posições 1–7 e um DNF (2 carros: 1º e DNF; rodada de 2 carros) | créditos 150000 e 0 (sem lançamento p/ DNF), taxa de entrada ×2, ordem (1)–(6) nos `seq` |
| ECO-T09 | Booking inválido: `pointsEarned` que não confere com `POINTS_TOP6`; `weekIndex` velho; mesma rodada 2× | `POINTS_MISMATCH` / `WEEK_MISMATCH` / `RACE_ALREADY_BOOKED`; estado intacto nas 3 rejeições |
| ECO-T10 | Dano por bandas: linhas com healthAfter 85 / 55 / 20 / 0 sobre reposições conhecidas | custos 15% / 35% / 60% / 100% **por linha** arredondados; total = soma; causa copia `ruleId`+leitura; perda total usa `CHASSIS_REPLACEMENT_COST_USD` |
| ECO-T11 | Pagamento de dano: pagar 2× e pagar sem caixa | 1º ok debita e `settled`; 2º `DAMAGE_ASSESSMENT_NOT_PENDING`; sem caixa `INSUFFICIENT_FUNDS` e segue `pending` |
| ECO-T12 | Patrocínio: base semanal C1, `perRaceUsd`, objetivos cumprido/não cumprido (posição, pontos, todos terminam) | lançamentos separados por acordo/objetivo; objetivo não cumprido = 0 lançamentos; expirado não recebe base |
| ECO-T13 | P&D: pré-requisito ausente → início rejeitado; com pré-req, chefe nível 5 reduz duração pelo teto; concluir desbloqueia e fabricação passa o gate | duração congelada = fórmula §7.4; desbloqueio visível só em `W+1`; antes disso fabricação dá `PART_NOT_UNLOCKED` |
| ECO-T14 | P&D: cancelar no meio e reiniciar | sem reembolso, slot libera, novo custo integral, progresso do cancelado não vaza; demitir chefe no meio **não** muda `weeksRemaining` inicial |
| ECO-T15 | Fabricação: mecânicos nível 5 ×4 batem o teto de bônus; concluir soma estoque; cancelar não soma nem reembolsa | duração = fórmula §8.2; `inventory` +1 só na conclusão (C5) |
| ECO-T16 | Custo de dyno (§5.3) com ticks conhecidos (0 / 216000 / 216001) | 0 / `DYNO_COST_PER_HOUR_USD` / teto da divisão inteira exata; rejeição F2 (0 ticks) |
| ECO-T17 | Campeonato (F5 booking): posição 1 e objetivo de campeonato | prêmio 600000 uma vez; 2º booking `CHAMPIONSHIP_ALREADY_BOOKED` |

---

## 13. Fora da F3 (explicitamente registrado)

| Item | Fase dona | Motivo |
|---|---|---|
| Corrida, ritmo/boost/pit, batida **como evento**, desgaste em prova | F4 | F3 só contabiliza o booking (§10.2) e o custo do dano (§9). |
| Calendário, standings, quando pagar prêmio de campeonato no fluxo | F5 | §10.3 define só o lançamento contábil. |
| Efeito físico de módulo de carro (downforce, arrasto, peso) e de peças novas de P&D | F3-dados/F4 | Desbloqueio gera **IDs**; atributos/efeitos vivem no catálogo F1/F4. Sem fórmula de desempenho aqui. |
| Dinâmica de moral, evolução de piloto/staff, fadiga de equipe | F4/F5 (spec própria) | Exigiria modelo novo fora do plano F3; contratos não têm campo de moral (§4.2). |
| Negociação, leilão de pilotos, ofertas aleatórias, troca entre equipes | — (revisão de spec) | Mercado MVP é catálogo fixo de ofertas; nada de RNG. |
| Empréstimo, crédito, juros, inflação, câmbio | — (revisão de spec) | MVP só caixa + regra M4 (vermelho bloqueia voluntário). |
| Compra de peças de fornecedor (canal separado) | — | Único canal MVP é fabricação §8 (`origin: 'purchased'` é rótulo, não canal econômico novo). |
| VTEC/variável, ECU moderna, híbrido/ERS, reabastecimento | — | Fora da era 1985 travada. |
| Dirigir, multiplayer, 3D, marcas reais | — | Produto travado: só gestão, nomes genéricos. |
| Telas Financeiro/Equipe/P&D, gráficos, textos PT-BR finais | rf-ui / rf-copy | Esta spec entrega estado/códigos (§10.5 leituras puras). |
| `written-off` de peça danificada como fluxo de UI/depreciação | F1 (futuro) | §9.2 só reserva o estado; sem regra econômica nova. |

---

## 14. Handoff (checklist de integração)

1. **rf-sim:** copiar `f3-economy-contracts.ts` para `src/sim/economy/contracts.ts` (ajustar
   import F1); implementar §2–§10 com pipeline C1–C7, gates ECO-D4 e funções puras §10.5;
   popular `src/data/staff.json`, `src/data/rnd.json`, ofertas de fabricação e as definições
   de peça desbloqueáveis em `parts.json` (valores TODO marcados); embutir no `GameState`
   com bump de `SCHEMA_VERSION` e resolver o espelho M8.
2. **rf-ui:** telas só consomem `EconomyState`/leituras §10.5; faixas/tabelas vêm das
   constantes, nunca de CSS/texto; ação desabilitada quando o gate correspondente falha
   (motivo pelo `EconomyIssueCode`).
3. **rf-tests:** §12 na íntegra antes de considerar a F3 pronta; T01/T03/T06 são gate
   (repetibilidade, fechamento contábil, atomicidade).
4. **rf-review:** verificar ECO-D1…D10, ausência de RNG/relógio/float monetário, causa em
   todo lançamento e nenhuma tabela de pontos/prêmio misturada.
5. **rf-formulas (beta):** pode propor recalibração de qualquer `TODO_BALANCEAMENTO` —
   **sempre** com revisão do orquestrador + spec/contrato/goldens no mesmo passo.
6. **Calibração:** qualquer mudança em constante/tabela desta spec toca
   **spec + contrato + testes** juntos.

*Fim da spec F3. Decisões de produto fora do plano devem parar e voltar ao orquestrador.*
