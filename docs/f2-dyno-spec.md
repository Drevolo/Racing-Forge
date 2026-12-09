# Racing Forge — F2 Dinamômetro 1985: especificação determinística

| Campo | Valor |
|---|---|
| Status | **SPEC F2 — somente especificação/contratos.** Nenhuma simulação ou UI é implementada por este documento. |
| Arquivo-irmão | `docs/f2-dyno-contracts.ts` (tipos/constantes/tabelas; sem lógica). rf-sim copia/adapta para `src/sim/dyno/*` (ajustando o caminho do import de tipos F1). |
| Fontes de verdade | `Racing-Forge-plano-execucao.txt` (F2 Dyno, §2/§4), `AGENTS.md`, `docs/f1-engine-spec.md` + `docs/f1-engine-contracts.ts`, implementação F1 em `src/sim/engine/*` (API existente). |
| Consumidores | `rf-sim` (loop do dyno em `src/sim/dyno/*`), `rf-ui` (tela Dyno/gráficos em `src/ui/*`), `rf-tests` (§13), `rf-copy` (PT-BR a partir dos códigos), `rf-review` (gate de determinismo). |
| Fora desta entrega | Economia/P&D/corrida (F3/F4), UI, código de sim. Ver §14. |

> **Regra de ouro (plano):** ZERO aleatoriedade em física, desgaste, falhas e batidas.
> Mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado. Falha só por
> LIMITE/CONDIÇÃO atingida, com log **"o que quebrou / por quê / leitura que causou / tick/etapa"**.

---

## 0. Decisão M1 (ambiguidade de temporizadores) — contadores inteiros de ticks

**Problema.** A API F1 existente, `advanceFailureConditions` (`src/sim/engine/failures.ts`),
acumula durações de condição em **segundos float** (`timer += dtSec`, com
`dtSec = 1/60`, que não é exato em binário). Somar `1/60` repetidamente pode cruzar
um limiar como `2.0 s` um tick antes/depois do nominal `120 ticks`, conforme a ordem
de operações. É determinístico numa mesma sequência de operações, mas é **frágil**:
qualquer refatoração (ex.: `ticks*dt` em vez de soma) muda o tick da falha e quebra
goldens sem mudar intenção.

**Decisão (vale para todo o F2):**

1. **Fonte de verdade do dyno é inteiro:** `conditionActiveTicks: Partial<Record<DynoFailureRuleId, number>>`
   — ticks consecutivos com a condição ativa (incrementa 1/tick ativo, zera no 1º tick inativo).
2. **Durações são declaradas em ticks inteiros** em `DYNO_FAILURE_DURATIONS_TICKS`
   (contrato). Todos os valores herdados de `FAILURE_CONDITION_DURATIONS_SEC` (F1) são
   múltiplos de 0,5 s, portanto múltiplos exatos de 60 Hz: `0 s→0`, `0.5 s→30`,
   `1.0 s→60`, `2.0 s→120`, `3.0 s→180`, `5.0 s→300`, `10.0 s→600`. Os ticks são
   escritos **literalmente** no contrato (sem multiplicar float em runtime).
3. **Cruzamento:** o evento dispara no tick em que `prev < requiredTicks <= activeTicks`
   (duração 0: dispara no primeiro tick ativo). Sem epsilon (herda
   `conditionComparisonEpsilonSec = 0`).
4. **`advanceFailureConditions` (float, F1) NÃO é o loop do dyno.** rf-sim deve adicionar
   uma variante por ticks (`advanceFailureConditionsByTicks`, nome sugerido) com a mesma
   semântica, ou internalizar contadores no step do dyno usando `createFailureEvent`.
   Não alterar silenciosamente a função F1 (quebra goldens ENG-*); se um dia ela migrar,
   é com migração conjunta spec+contrato+goldens.
5. **Conversão para o legado:** ao persistir em `EngineRuntimeState.conditionTimersSec`
   (float, F1), o valor é **uma multiplicação** `activeTicks * DYNO_STEP_SECONDS`
   (nunca soma acumulada); ao recarregar, `round(sec * 60)`. `FailureEvent.conditionDurationSec`
   emitido pelo dyno = `activeTicksNoDisparo * DYNO_STEP_SECONDS` (derivação exibida, não acumulada)
   e o campo novo `conditionActiveTicks` carrega o inteiro exato.
6. **Durações configuráveis em segundos (UI) viram ticks uma única vez**, no ato de
   montar a config: `ticks = Math.round(seconds * 60)`, com validação inteira
   (`Number.isInteger`) a partir daí. A config persistida guarda **ticks**, não segundos.

> Consequência prática: o tick de qualquer falha F2 é função de contagens inteiras —
> imune a ordem de somas float de temporizador, a save/load e a refatorações de
> arredondamento. Floats de física (temperaturas etc.) continuam existindo (§11, DYN-D5),
> mas **nenhum limiar de falha depende de soma repetida de `1/60`**.

---

## 1. Escopo F2 e regras travadas

O F2 entrega a **especificação do dinamômetro**: três modos de teste determinísticos
(pull de RPM, sustentado, confiabilidade) sobre um `EngineAssemblyState` válido do F1,
produzindo curvas HP/torque e leituras (térmica, pressão, AFR, vibração, consumo),
desgaste acumulado real nas peças e falha por limite com log de causa.

| Regra travada (plano) | Como o F2 cumpre |
|---|---|
| Era 1985; **1.5L turbo OU 3.0L aspirado** | Consome `EngineSpec.layout`/`configuration`/cilindros/bore/stroke do F1 sem alteração; NA nunca simula boost (§6.3). |
| **Sem reabastecimento** | Dyno mede **taxa** e consumo acumulado do teste a partir de suprimento de bancada; não há tanque nem reposição em corrida neste contrato (§7.4). Estimativa de autonomia é F4. |
| Pontos 9-6-4-3-2-1 | Não se aplica ao dyno (campeonato). |
| Câmbio manual, eletrônica limitada | Mapa de ignição/AFR é o mapa base de época do F1 (§6.5); sem ECU adaptativa/feedback eletrônico. |
| **Sem VTEC** / comando variável | Perfil de comando fixo por montagem em todo o teste; `camAdvanceDegCrank` constante (§6.4). |
| Somente gestão (sem dirigir) | O jogador escolhe modo/config/mapa-de-teste; a execução é simulada por ticks. |
| Sem marcas/licença oficial | Leituras/códigos genéricos; PT-BR é de `rf-copy`. |
| Determinismo, zero RNG | Invariantes §11 obrigatórias; testes §13 são gate. |

**Não entra no F2 (registrado, §14):** custo/tempo de teste (economia F3), corrida,
batida, P&D, telas/gráficos (rf-ui), animações.

---

## 2. Convenções, unidades e tempo

Unidades SI com sufixo no campo (herda F1 §2). O que muda/entra no F2:

| Grandeza | Unidade / convenção |
|---|---|
| Rotação comando/atual, velocidade do turbo | **rpm** |
| Torque | **Nm** |
| Potência | **kW primário; HP derivado** por `DYNO_HP_PER_KW = 1.3410220896` (1 hp = 745,699872 W). Toda comparação/teste usa kW; HP é exibição/curva para o jogador. |
| BMEP (pressão média efetiva) | **bar** (freio = bruta − atrito) |
| Boost/admissão | **bar abs** (`BarAbs`); wastegate em **bar gauge** no ajuste, convertida uma vez por `+ DYNO_ATMOSPHERIC_BAR` (1,0) |
| AFR | adimensional (lambda = AFR/14,7, gasolina 1985 — constante F1) |
| Avanço de ignição | **° APMS (BTDC)** |
| Temperaturas | **°C** (óleo, água, EGT, carga) |
| Pressão de óleo | **bar** |
| Vibração | **mm/s RMS** |
| Consumo | taxa **L/h**; acumulado do teste **L** |
| Knock | `knockIndicator01` adimensional, 0 nominal, ≥ 1,0 = limiar de falha F1 |
| Saúde/desgaste | `%` 0–100; taxas em **%/hora de simulação** |
| Tempo | **tick inteiro 60 Hz** (`DYNO_TICK_HZ`, igual a `TICK_RATE_HZ` do core). Segundos só derivados para exibição: `ticks/60`. |

**Dois relógios (fixos, sem ambiguidade):**
- `elapsedTicks`: índice 0-based do tick **dentro do teste** (0 = primeiro tick executado).
- `globalTick = startTick + elapsedTicks`, onde `startTick = assembly.tick` no início.
- Ao finalizar: `assembly.tick = startTick + totalTicksExecuted`.
- `FailureEvent.tick` e amostras usam `globalTick`; agregados guardam ambos (§9).

**Matemática permitida no modelo:** apenas `+ − * /`, `min/max/clamp` e comparação,
em ordem fixa (§11 DYN-D4). **Proibido** `Math.exp/log/pow/sin/cos/sqrt` e qualquer
função transcendental: fatores pós-`pow` fracionário (eficiência térmica vs CR,
densidade vs temperatura) são **tabelas lineares por partes** do contrato (§6), o que
também torna a calibração auditável. `Math.round` só nas conversões únicas do §0.6.

---

## 3. Entradas: snapshot congelado + gates de início

### 3.1 Snapshot imutável do teste

`createDynoSession(assembly, config, catalogue)` **congela** no ato (cópia profunda,
ordem canônica F1): `EngineSpec` (incl. `adjustments`), derivados F1
(`displacementCc`, `compressionRatioEstimated`), instâncias de peças (health,
atributos, limites) e catálogo resolvido por id. Mudar ajuste/peça **durante** o teste
é impossível por construção (o step não lê o estado externo); mudança depois exige
novo teste — e, se for ajuste de montagem, passa pelo rework do F1 (§10).

Precedência de valores físicos (do mais específico ao geral, espelha F1 §6.3):

1. Atributo da **instância** montada (`PartInstance.attributes`).
2. Atributo da **definição** do catálogo selecionada.
3. Fallback `DYNO_FALLBACK_*` do contrato (`TODO_BALANCEAMENTO`), **registrado** em
   `DynoResult.warnings` com código `DYNO_ATTR_FALLBACK_USED` (slot/campo/valor).
   Fallback nunca é silencioso; nunca bloqueia um teste que o F1 já liberou, exceto
   os gates abaixo.

Limites físicos efetivos derivados do snapshot (nunca dos sliders):

| Limite efetivo | Fonte |
|---|---|
| `minCriticalMaxRpm` | menor `maxRpm` não-nulo entre crankshaft, main/rod-bearings, rods, pistons, rings, wrist-pins, heads, valves, springs, camshaft, cam-drive, oil-pump, ignition (slots rotativos; lista em `DYNO_CRITICAL_RPM_SLOTS`) |
| `criticalBoostBarAbs` | menor entre: proteção do mapa efetivo; `maxPressureBarAbs` de pistons/head-gasket/cylinder-head/turbocharger/intercooler/wastegate/intake-system/exhaust-system (não-nulos) |
| `criticalCoolantC` | `min(FAILURE_CONDITION_THRESHOLDS.overheatCoolantCriticalC (130), cooling-system.maxTemperatureC se declarado)` |
| `criticalOilTempC` | `FAILURE_CONDITION_THRESHOLDS.oilTemperatureCriticalC` (145) |
| `criticalEgtC` | `exhaust-system.maxTemperatureC` (ou atributo `exhaustMaxTemperatureC`), fallback por layout 850 NA / 950 turbo |
| `maxTurboSpeedRpm` | atributo `turboMaxSpeedRpm` do turbocharger |

### 3.2 Gates de início (antes do tick 0; rejeição não gera desgaste nem amostras)

Ordem fixa de avaliação; qualquer `error` ⇒ `DynoConfigValidation.ok = false`:

| # | Gate | Código |
|---|---|---|
| G1 | `assembly.lastValidation` revalidado no `startTick` (rf-sim reexecuta `validateEngineSpec` ou exige `validatedAtTick == assembly.tick`): `valid && canStartDyno` (12 etapas, sem rework, zero issues error). **Stale não vale.** | `DYNO_NOT_CAN_START` |
| G2 | Nenhuma peça **crítica** com `healthPercent <= 0` ou `condition == 'failed'` (veredito F2 adicional: o F1 não bloqueia dyno por saúde; o dyno bloqueia) | `DYNO_ENGINE_FAILED_PART` |
| G3 | Config dentro das faixas duras `DYNO_CONFIG_RANGES` (tudo inteiro onde é ticks/rpm contagem; ver §4) | `DYNO_CONFIG_OUT_OF_RANGE` |
| G4 | Campos por modo presentes/coerentes (união discriminada §4.1; ex. pullStart < pullEnd) | `DYNO_MODE_RANGE_INVERTED`, `DYNO_PULL_RANGE_INVERTED` |
| G5 | Turbo: mapa efetivo com boost/wastegate/proteção numéricos; NA: overrides de turbo proibidos e campos turbo do mapa = `null` | `DYNO_TURBO_OVERRIDE_ON_NA`, `DYNO_TURBO_MAP_MISSING` |
| G6 | Overrides de mapa dentro da sanidade absoluta `DYNO_MAP_OVERRIDE_RANGES` (§5) | `DYNO_MAP_OUT_OF_RANGE` |
| G7 | `totalPlannedTicks <= DYNO_MAX_TOTAL_TICKS` (calculado pela fórmula do modo, §4.3) | `DYNO_TOTAL_TICKS_EXCEEDED` |

**Não é gate:** tentar uma rotação/boost acima do limite de peça. Isso é exatamente o
que o dyno existe para descobrir — vira condição de falha em runtime (§8), com o
mapa usado registrado no resultado. Gate só barra erro de digitação fora da sanidade.

### 3.3 Condições iniciais térmicas

`startCondition: 'cold' | 'warm'` (config): cold = todas as temperaturas em
`DYNO_AMBIENT_C` (20 °C, herdado de `ASSEMBLY_REFERENCE_TEMPERATURE_C`); warm =
óleo/água em `DYNO_WARM_START_*_C` (TODO: 78/80), EGT em 350 °C, carga em 35 °C.
`thermalCycles`: +1 por teste iniciado a frio que sair do ambiente; +1 por ciclo do
modo confiabilidade que cruzar `DYNO_THERMAL_CYCLE_SWING_C` (definido em §4.2c).

---

## 4. Modos de teste (máquina determinística por ticks)

### 4.1 Configuração (`DynoTestConfig`, união discriminada por `mode`)

Campos comuns (`DynoCommonConfig`): `schemaVersion: 1`, `id` (determinístico, do
core/save — nunca RNG/relógio), `startCondition`, `warmupTicks`, `warmupRpm`,
`cooldownTicks`, `idleRpm`, `engineLoad01` (0–1, throttle/carga de bancada),
`dynoFan01` (0–1,5, vazão do ventilador de bancada), `sampleStrideTicks` (1–60),
`mapOverrides` (§5). Por modo:

| Modo (`DynoMode`) | Campos próprios | Valores típicos (defaults no contrato) |
|---|---|---|
| `pull` | `pullStartRpm`, `pullEndRpm`, `sweepRateRpmPerSec` | 3000 → limitador do mapa; 300 rpm/s |
| `sustained` | `holdRpm`, `rampTicks`, `holdDurationTicks` | 9000 rpm, rampa 180 ticks (3 s), 1800 ticks (30 s) |
| `reliability` | `cycles`, `cyclePullStartRpm`, `cyclePullEndRpm`, `sweepRateRpmPerSec`, `holdRpm`, `holdTicksPerCycle`, `idleTicksPerCycle` | 12 ciclos; pull 3500→limitador; hold 300 ticks (5 s); idle 300 ticks (5 s) |

Faixas duras em `DYNO_CONFIG_RANGES` (TODO_BALANCEAMENTO): rpm de teste
1500–14000; `sweepRateRpmPerSec` 50–2000; `idleRpm` 800–4000; `warmupRpm` 2000–5000;
`engineLoad01` 0–1; contagens em ticks ≥ 0 (warmup/cooldown podem ser 0);
`holdDurationTicks` ≥ 60; `cycles` 1–200; segmentos de ciclo ≥ 60 ticks.

**Passo de RPM do pull (decisão):** contínuo por tick, **calculado do índice**, nunca
acumulado: `rpmCmd(t) = pullStartRpm + sweepRateRpmPerSec * t_seg * DYNO_STEP_SECONDS`,
onde `t_seg` é o tick inteiro dentro do segmento. (Acumular `rpm += rate*dt` somaria
float 60×/s com erro crescente e divergiria após save/load; multiplicar do índice é
exato e idempotente.)

### 4.2 Fases e rotação comandada

Fases (`DynoPhase`): `warmup → <conteúdo do modo> → cooldown → fim`.
A fase é **função pura de `elapsedTicks`** (segmentos pré-computados inteiros no
snapshot); o step não mantém relógio float de fase.

a) **`pull`:** warmup em `warmupRpm` → sweep `pullStartRpm → pullEndRpm` pela fórmula
acima (último tick do segmento clampado em `pullEndRpm`) → cooldown em `idleRpm`.
b) **`sustained`:** warmup → rampa linear `idleRpm → holdRpm` em `rampTicks`
(`cmd = idle + (hold−idle)·(t_seg+1)/rampTicks`, divisão inteira→float única por tick)
→ hold constante → cooldown.
c) **`reliability`:** warmup → repetir `cycles` vezes: pull do ciclo → hold em
`holdRpm` (`holdTicksPerCycle`) → idle (`idleTicksPerCycle`) → cooldown final.
Sem jitter/variação entre ciclos: ciclo N é byte-idêntico ao ciclo 1 se o estado
térmico/health fosse igual (não é — desgaste/temperatura acumulam, e é isso que o
modo mede). `thermalCycles += 1` por ciclo cuja visita ao idle tenha
`coolantTempC` caído ≥ `DYNO_THERMAL_CYCLE_SWING_C` (40 °C TODO) desde o pico do ciclo.

**Rotação atual** (`rpmActual`, estado float com lag): primeiro passo de cada tick,
`rpmActual += (rpmCmd − rpmActual) · min(1, DYNO_STEP_SECONDS/DYNO_RPM_LAG_TAU_SEC)`
(TODO: τ = 0,35 s — inércia virabrequim+freio de bancada). Começa em `idleRpm`.
Todas as leituras físicas usam `rpmActual` (nunca o comando). O limitador do mapa
efetivo **não** corta a rotação da bancada (o freio impõe o perfil); ele entra como
limiar de overspeed (§8) — numa bancada, forçar além do limitador é o teste destrutivo.

### 4.3 Duração total planejada (inteira, calculada no snapshot)

```
pullTicks(modo pull)        = ceil((pullEndRpm − pullStartRpm) / (sweepRateRpmPerSec · dt))
sweepTicks(ciclo)           = idem com rpm do ciclo
totalPlannedTicks           = warmupTicks + conteúdo + cooldownTicks
  conteúdo pull             = pullTicks
  conteúdo sustained        = rampTicks + holdDurationTicks
  conteúdo reliability      = cycles · (sweepTicks + holdTicksPerCycle + idleTicksPerCycle)
```
`ceil` sobre um quociente float único (determinístico, calculado uma vez — não por tick).
Amostra final sempre existe na última fase executada (§9).

### 4.4 Início/fim/abort

| Transição | Condição | Resultado |
|---|---|---|
| início | gates §3.2 OK ao consumir o tick 0 | `outcome` pendente; `engineRuntime.status = 'running'` |
| fim natural | `elapsedTicks` alcança `totalPlannedTicks` sem evento de falha | `completed` |
| falha | qualquer `DynoFailureEvent` no tick (condição cruzada ou health ≤ 0) | `failed`, aborta **após** amostra+desgaste do tick; nenhum tick seguinte |
| abort do operador | flag externa entre ticks (API step §10; `runDynoTest` síncrono não tem abort) | `aborted-operator`, sem evento de falha, desgaste até o tick já executado permanece |
| rejeição | gate §3.2 falha no snapshot | sem sessão; `DynoConfigValidation` com issues; zero ticks |

Não existe "abort preventivo" automático além da falha: limite cruzado **é** a falha
(o banco corta porque algo quebrou, e o log diz o quê). Botões de UI "parar" = abort
do operador.

---

## 5. Mapa de teste (overrides) vs. ajuste de montagem

O dyno testa **um mapa**, que por padrão é o da Oficina. `DynoMapOverrides` (todos
opcionais) permite experimentar sem remontar — é o "mapa seguro × agressivo" do plano:

| Campo do override | Aplica sobre | Sanidade (`DYNO_MAP_OVERRIDE_RANGES`, TODO) |
|---|---|---|
| `peakPowerAfrTarget` | `ignitionAndFuel.peakPowerAfrTarget` | 9,8–15,0 |
| `advanceOffsetDegBtdc` | soma a `advanceDegBtdcAt3000Rpm` (−15…+15°) | −15 a +15 |
| `maxAdvanceDegBtdc` | teto do mapa | 10–44 |
| `retardPerBarAboveReferenceBoost` | turbo | 0–10 °/bar |
| `boostTargetBarAbs`, `wastegateCrackingPressureBarGauge`, `maxBoostProtectionBarAbs` | turbo (proibidos no NA) | 1,0–6,0 / 0–4,0 / 1,2–6,0 bar |
| `rpmLimitRpm` | limitador efetivo do teste | 8000–14000 |

**Precedência:** override > ajuste da Oficina; nada é escrito de volta em
`EngineSpec` (sem rework por testar mapa — §10). O mapa efetivo completo
(`DynoEffectiveMap`) é **ecoado no resultado**, inclusive as fontes, de modo que um
resultado seja reproduzível só por (snapshot do motor + config + startTick).

---

## 6. Modelo físico MVP (determinístico, coerente com 1985)

Pipeline obrigatório por tick (§11 fixa a ordem). Todos os coeficientes são
`TODO_BALANCEAMENTO` no contrato; rf-formulas pode propor recalibração, que só vale
com revisão desta spec + novos goldens (§13). Sanidade-alvo com defaults seguros
(ordem de grandeza, não asserção): NA 3.0 ≈ 480–580 hp de pico; 1.5T a ~3,2 bar abs
≈ 750–950 hp. Sem VTEC: torque usa **um** perfil de comando o teste inteiro.

### 6.1 Boost e carga (turbo) / pressão de admissão (NA)

NA: `intakeAbs = DYNO_ATMOSPHERIC_BAR · (0,25 + 0,75·engineLoad01)` (coletor sob
throttle parcial tem depressão). Turbo: a **wastegate é o único controle de boost**
do MVP (eletrônica de época limitada); demanda de regime
`boostCeilingAbs = min(boostTarget, wastegateAbs + DYNO_WASTEGATE_CREEP_BAR,
menor maxPressureBarAbs aplicável)`. A **proteção não entra no teto**: ela é o
*limiar/limitador* avaliado como condição de falha (§8 regra 1, via
`criticalBoostBarAbs` §3.1) — excedê-la sustentadamente é o overboost que danifica.
Mapa agressivo (alvo/wastegate altos) sobe o regime para cima da proteção e falha;
mapa coerente (alvo ≈ wastegate < proteção) estabiliza abaixo e não falha. Comando de carga:
`boostCmdAbs = atm + (boostCeilingAbs − atm)·engineLoad01`; estado sobe/desce com lag
τ = `DYNO_BOOST_LAG_TAU_SEC` (0,45 s): `boost += (cmd−boost)·min(1, dt/τ)`.
`turboSpeedRpm` é algébrica do tick (não estado): `(boost−atm)·DYNO_TURBO_SPEED_PER_BAR
+ rpmActual·DYNO_TURBO_SPEED_PER_ENGINE_RPM` (TODO 45000 e 7 — turbo default ≈ 180k
a plena carga, coerente com `turboMaxSpeedRpm` do catálogo).

Temperatura de carga: NA, `chargeTemp = 20 + 0,15·max(0, coolant−20)` (TODO).
Turbo: sobe `(boost−atm)·75·(0,72/max(compressorEff,0,40))` °C no compressor
(eficiência do atributo `compressorEfficiency01`, fallback 0,72) e o intercooler
remove a fração `intercoolerEffectiveness01`: `chargeTemp = 20 + rise·(1−eff) +
0,10·max(0, coolant−20)`. Fator de densidade (linear por partes, sem lei de gás real):
`densityFactor = clamp(1/(1 + 0,0032·(chargeTemp−20)), 0,75, 1,05)`.

### 6.2 Avanço de ignição efetivo, AFR efetivo

Avanço (forma F1 §6.5, com mapa efetivo):
`adv = min(maxAdvance, adv3000 + slope·((rpm−3000)/1000) − retard·max(0, boostAbs − DYNO_REFERENCE_BOOST_BAR_ABS))`.
AFR efetivo = alvo do mapa (eletrônica limitada: **sem correção em malha** — AFR não
muda porque esquentou; quem muda é o knock, §6.5). `fuelPressureBar` entra só como
leitura secundária de log (sem modelo de falha próprio no MVP).

### 6.3 BMEP bruta → torque/potência

`displacementL = displacementCc/1000` (derivado F1). `compressaoEfetiva`:
geo = `compressionRatioEstimated ?? targetCompressionRatio` (fonte registrada no
resultado); turbo `effCR = geo·(0,78 + 0,22·boostAbs)`, NA `effCR = geo` (aproximação
linear TODO — sem exponencial politrópica).

```
pressureFactor  = intakeAbs/atm                (NA)  ou  boostAbs/atm  (turbo)
veFactor        = lowRpmFactor · shapeFactor · valveFactor · lashFactor
  shapeFactor: u = (rpm − rpmPeakTorque)/rpmPeakTorque
               1/(1 + 1,25·u² + (u>0 ? 1,6·u³ : 0)), clamp [0,35; 1,08]
  rpmPeakTorque = clamp(6200 + (durationIntake−240)·18 + (liftIntake−9)·240
                        + camAdvanceDegCrank·35, 4500, 10500)        TODO
  lowRpmFactor  = clamp(rpm/3000, 0,55, 1)                            TODO
  valveFactor   = clamp(0,85 + 0,6·(2·(dIntakeValve/bore)² − 0,24), 0,80, 1,12)
  lashFactor    = clamp(1 − 0,35·max(0,lashInt−0,16) − 0,25·max(0,lashExh−0,24)
                          + 0,10·max(0,0,16−lashInt), 0,82, 1,04)    TODO
crFactor        = interpLinear(effCR, DYNO_COMPRESSION_FACTOR_TABLE)  (normalizada em CR≈9 → 1,0)
afrFactor       = interpLinear(afr,  DYNO_AFR_POWER_FACTOR_TABLE)
ignFactor       = interpLinear(adv − mbtDeg, DYNO_IGNITION_FACTOR_TABLE)
  mbtDeg        = clamp(baseLayout(NA 32 / turbo 27) − (effCR−9)·1,2 − max(0,boost−1)·3,5, 8, 40) TODO
grossBmepBar    = DYNO_BASE_GROSS_BMEP_BAR[layout] · pressureFactor · densityFactor
                  · veFactor · crFactor · afrFactor · ignFactor
bmepFrictionBar = 0,35 + 0,10·(rpm/1000) + 0,006·(rpm/1000)² + meanPistonSpeed·0,012   TODO
netBmepBar      = max(0, grossBmepBar − bmepFrictionBar) · healthFactor (§7)
torqueNm        = netBmepBar · displacementL · 7.957747
powerKw         = torqueNm · rpm · 2π/60 / 1000
powerHp         = powerKw · DYNO_HP_PER_KW
```
(7.957747 = 10⁵·10⁻³/(4π) da relação BMEP×cilindrada→torque em 4 tempos; potência
usa π constante — única transcendental admitida, é constante matemática, não função
de estado. `Math.PI` é exigido idêntico entre engines pelo ECMAScript.)

### 6.4 Consumo (taxa de bancada; sem tanque)

`bsfcGPerKWh = DYNO_BASE_BSFC[layout] · (2 − afrFactor)/1 · (1/ignFactor truncado a [0,9;1,1])
· (1 + 0,02·((rpm−8000)/1000)²)` TODO (NA 280, turbo 275).
`fuelRateLPerHour = powerKw · bsfc / DYNO_FUEL_DENSITY_G_PER_L (750)`;
`fuelUsedL += fuelRate · dt` (soma em ordem de tick; é medição, não limiar — §0 não se aplica).

### 6.5 Detonação (`knockIndicator01`)

Índice instantâneo (linear, sem exponencial), depois suavizado com lag τ=0,5 s no estado:

```
knockRaw = max(0, effCR−9)·0,22
         + max(0, boostAbs−2,2)·0,35                      (turbo; NA boost≈1 → 0)
         + max(0, adv−mbtDeg)·0,045
         + max(0, afr − leanKnockAfr[layout])·0,35         (NA 13,8 / turbo 12,8)
         − max(0, richCoolAfr[layout] − afr)·0,06          (NA 12,0 / turbo 12,0)
         + max(0, coolant−95)·0,012 + max(0, chargeTemp−50)·0,004
         + max(0, rpm−9000)·0,00003 − DYNO_KNOCK_FUEL_ALLOWANCE (0,35)
knockIndicator01 = clamp(estadoSuavizado, 0, 2)
```
Limiar de falha: `>= knockIndicatorFailure01` (1,0, F1). Knock **não** reduz torque
no MVP (eletrônica de época não corrige); ele acelera desgaste e, sustentado, falha (§8).

### 6.6 Térmica (óleo / água / EGT)

- **Água (balanço de calor):** `heatToCoolantKw = powerKw·DYNO_COOLANT_HEAT_FRACTION (0,38)`;
  `dissipKw = radiatorCapacityKw · DYNO_BENCH_RADIATOR_MULTIPLIER(4,0) · dynoFan01
  · ((coolant−20)/55) · thermostatBypass(coolant)`, onde
  `thermostatBypass = clamp((coolant − (thermostatOpening−10))/15, 0,25, 1)`.
  `coolant += (heat − diss)·dt / (coolantCapacityL·4,186·2,5)` (massa térmica TODO).
  Radiador fraco / fan 0 → sobe e falha (§8). `radiatorCapacityKw`/`coolantCapacityL`
  do atributo `cooling-system` (fallback 45/10).
- **Óleo (alvo + lag):** `oilTarget = coolant + (10 + powerKw·0,055)
  ·(1 + (1 − oilCoolerHealth01))`, τ = 25 s. (Cooler de óleo é slot obrigatório;
  sua saúde reduz a troca.) Óleo alimenta pressão (abaixo) e desgaste.
- **EGT (alvo + lag):** `egtTarget = clamp(600 + (powerKw/displacementL)·0,55
  + max(0, mbt−adv)·6 + max(0, afr−13)·25 − max(0, 12−afr)·18, 350, 1150)`, τ = 1,2 s.
  Limite = `criticalEgtC` (§3.1). Escape/turbina leem EGT.

### 6.7 Pressão de óleo

```
pumpFactor  = oilPumpFlowAt8000 attr (fallback 85) / 85
reliefCurve = rpm<8000 ? rpm/8000 : 1 + 0,15·(rpm−8000)/8000        (linear por partes)
viscosityF  = clamp(1/(1 + 0,006·max(0, oilTemp−90)), 0,7, 1,15)
clearanceF  = clamp(1 − 2,2·max(0, mainBearingMm−0,050) − 1,8·max(0, rodBearingMm−0,048)
                      + 1,2·max(0, 0,050−mainBearingMm), 0,55, 1,1)   TODO
healthF     = (oil-pump health + main/rod bearings health)/200 clampado [0,3;1]
oilPressure = min(oilPressureTargetAt8000 · reliefCurve · pumpFactor · viscosityF
                  · clearanceF · healthF, DYNO_OIL_RELIEF_MAX_BAR (8,5))
```
Mínimo exigido em função da rotação: tabela `DYNO_OIL_PRESSURE_MIN_TABLE`
(rpm→bar, linear), substituindo a referência única do F1
(`oilPressureMinBarAtIdleReference`) no dyno.

### 6.8 Vibração

```
vibrationMmS = 1,2 + (rpm/1000)·0,55 + max(0, meanPistonSpeed−20)·0,35
  + knockIndicator01·1,5 + (1−healthFactor)·12
  + max(0, safeMinRodTorqueNm − rodCapsNm)·0,18          (biela frouxa = sintoma clássico)
  + (turboInst ? max(0, turboSpeed−150000)/10000 : 0)
```
Limiares §8. `meanPistonSpeed` = fórmula F1 §7.2 com `rpmActual`.

---

## 7. Desgaste, saúde e contadores

### 7.1 Forma (herda F1 §9.1) e categorias

```
wearPercentPerHour(slot) = DYNO_BASE_WEAR_PERCENT_PER_HOUR[slot] · stressMultiplier(slot)
health(t+1)              = max(0, health(t) − wear/3600 · dt)     // ordem canônica F1 D5
```
`stressMultiplier` multiplica **só os fatores aplicáveis à categoria** do slot
(tabela no contrato por slot via base; categorias fixas aqui):

| Categoria | Slots | Fatores |
|---|---|---|
| rotativo | crankshaft, main/rod-bearings, rods, wrist-pins, pistons, rings, oil-pump | load², oilDeficit, vibração, overspeed |
| combustão | cylinder-head, head-gasket, intake/exhaust-valves, valve-springs, retainers | load, knock, tempExcess, EGT (escape) |
| turbo | turbocharger, intercooler, wastegate, exhaust-system, intake-system | boostExcess, EGT, overspeed-turbo |
| ancilar | block, cam-drive, camshaft*, fuel-system, oil-pan, oil-cooler, cooling-system, ignition, sensors | tempExcess leve (*camshaft conta como rotativo p/ overspeed) |

Fatores (todos ≥ 1 quando aplicáveis; definições no contrato como constantes):
`load01 = clamp(intakeAbs/maxIntakeAbsDoTeste, 0, 1)·(0,4+0,6·veFactor)`;
`oilDeficit = clamp((minOil(rpm)−oilP)/minOil(rpm), 0, 1)`;
`knockF = 1 + max(0, knock−0,5)·4` (combustão/rotativo-pistão);
`vibF = 1 + max(0, vib−10)·0,08`; `overspeedF = 1 + max(0, rpm/minCriticalMaxRpm−1)·20`;
`boostExcessF = 1 + max(0, boost/criticalBoost−0,85)·3`;
`tempExcessF(slot) = 1 + max(0, partTemp(slot)−softTemp(slot))·0,03`
(`partTemp` via peso EGT do slot, `DYNO_PART_TEMP_EGT_WEIGHT`; softTemp = 70% do
limite térmico do slot ou defaults da tabela).
Multiplicadores diretos de montagem (zona de risco F1): torque de biela abaixo do
`safeMin` → ×(1 + déficit·0,05) e vibração §6.8; torque de cabeça abaixo do safe →
`tempExcessF` do conjunto cabeça/junta ×1,5; folga pistão–cilindro abaixo do safe →
`tempExcessF` pistões/rings sobe com coolant > 95 (e condição §8).

### 7.2 Health factor do motor (afeta torque)

`healthFactor = clamp(0,85 + 0,15·(minHealthCrítico/100), 0,70, 1)`, onde o mínimo é
sobre slots rotativo+combustão instalados. Motor novo = 1,0 exato. É o único canal
pelo qual saúde volta ao desempenho (sem regeneração: saúde nunca sobe — DYN-D6).

### 7.3 Contadores por peça (todos os ticks, inclusive transitórios)

`operatingHours += dt/3600`; `mechanicalCycles += rpmActual/60·dt` (revoluções);
`thermalCycles` conforme §3.3/§4.2c. `condition` ao finalizar/abortar:
`failed` se health ≤ 0; senão `damaged` se health < `DYNO_DAMAGED_HEALTH_THRESHOLD`
(50, TODO) ou `assemblyDamagePercent ≥ 50`; senão `used` se operou; nunca rebaixa
`failed` preexistente (gate G2 já impede partir de uma).

### 7.4 O que o dyno NÃO faz com consumo

Nenhum tanque é debitado: bancada tem suprimento externo. `fuelUsedL` do teste é
medição para rf-ui/copy ("consumiu X L no teste") e para F4 calibrar autonomia.
Reabastecimento em corrida continua proibido (F4).

---

## 8. Falhas por limite no dyno (condição × ticks × causa)

Avaliação **toda tick**, na **ordem fixa abaixo** (numeração = ordem de emissão de
eventos no mesmo tick). Condição ativa ⇒ contador inteiro +1 (§0); inativa ⇒ zera.
Evento no cruzamento; resultado aborta ao fim do tick (§4.4). Toda condição usa a
leitura **deste tick** (pós-§6). `cause` = `CausingReading` do F1 + `conditionActiveTicks`.

| # | Regra (`FailureRuleId`) | Condição ativa (limiar × comparador) | Duração (ticks) | Leitura causadora principal | Efeitos |
|---|---|---|---|---|---|
| 1 | `TURBO_OVERBOOST_OR_OVERSPEED` | `boostAbs > criticalBoostBarAbs` **ou** `turboSpeed > maxTurboSpeedRpm` (a que cruzar; outra vira secundária) | 60 (1,0 s) | `boostBarAbs`/`turboSpeedRpm` | turbo-damage, power-loss, engine-stopped |
| 2 | `OVERSPEED_VALVE_AND_ROD_DAMAGE` | `rpm > min(rpmLimitEfetivo, minCriticalMaxRpm)` | 30 (0,5 s) | `rpm` vs limiar | valve-damage, bearing-damage |
| 3 | `DETONATION_PISTON_RING_DAMAGE` | `knockIndicator01 >= 1,0` | 60 (1,0 s) | `knockIndicator01` (+adv/aft/boost secundários) | piston-damage, power-loss, overheating |
| 4 | `OIL_PRESSURE_LOW_BEARING_STARVATION` | `oilPressureBar < oilMin(rpm)` (tabela §6.7) | 120 (2,0 s) | `oilPressureBar` (+rpm) | bearing-damage, engine-seizure |
| 5 | `OVERHEAT_HEAD_GASKET_FAILURE` | `coolant >= criticalCoolantC` **ou** `oilTemp >= criticalOilTempC` (maior razão valor/limiar vira causadora) | 600 (10,0 s) | `coolantTemperatureC`/`oilTemperatureC` | head-gasket-blowout, overheating, engine-stopped |
| 6 | `EXHAUST_OVERTEMPERATURE_DAMAGE` **(nova)** | `egt >= criticalEgtC` | 300 (5,0 s) TODO | `exhaustGasTemperatureC` | turbo-damage, power-loss, engine-stopped |
| 7 | `VALVE_FLOAT_SPRING_INSUFFICIENT` | `rpm > springLimitRpm` (`9200 + seatP·7 − max(0, liftSum−23)·250`, clamp 7000–13500, TODO) ou folga de mola ≤ lift (bind, dado F1) | 60 (1,0 s) | `rpm` vs `springLimitRpm` | valve-damage, power-loss |
| 8 | `RING_BUTT_SEIZURE` | abertura anel de topo `< hardMin·bore` **e** `oilTemp > 95` (zona warning+sobe com temp; abaixo do hard o F1 já bloqueou G1) | 180 (3,0 s) | `topRingEndGapMm` vs mínimo | piston-damage, power-loss |
| 9 | `PISTON_BORE_SCORING` | `pistonToBoreMm < safeMin(layout)` **e** `coolant >= 95` | 300 (5,0 s) TODO (F1: 5 s) | `pistonToBoreMm` (+coolant) | piston-damage, power-loss |
| 10 | `ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE` | `rodCapsNm < hardMin` (só alcançável via override? não: ver nota) — no dyno ativa quando `vibration >= DYNO_VIBRATION_CRITICAL_MM_S` **e** torque de biela abaixo do safe | 0 (imediato) | `vibrationMmS` (+rodCapsNm) | bearing-damage, vibration-increase, power-loss |
| 11 | `VIBRATION_EXCESS_DAMAGE` **(nova)** | `vibrationMmS >= DYNO_VIBRATION_CRITICAL_MM_S` (22 TODO) | 180 (3,0 s) TODO | `vibrationMmS` | bearing-damage, vibration-increase, power-loss |
| 12 | `PISTON_VALVE_CONTACT` | folga dinâmica estimada < `pistonValveContactMm` (1,0); dinâmica MVP = estática do catálogo (`minPistonValveClearanceMm`) − max(0, liftIntake−camLiftIntakeDoCatálogo)·0,5 − max(0, camAdvanceDegCrank)·0,05 (avanço aproxima válvula de admissão do pistão); sem dado estático → condição inativa + warning de fallback | 0 | `pistonToValveClearanceMm` | valve-damage, piston-damage |
| 13 | `FATIGUE_HEALTH_EXHAUSTED` **(nova)** | após desgaste do tick: peça crítica com health cruzando para ≤ 0 (uma por peça, ordem canônica) | 0 | `healthPercent` da peça (threshold 0) | por slot (§7 categorias): rotativo→bearing-damage/engine-seizure; combustão→conforme slot; turbo→turbo-damage/engine-stopped |

Notas de integração F1:

- **Regras novas** (`EXHAUST_OVERTEMPERATURE_DAMAGE`, `VIBRATION_EXCESS_DAMAGE`,
  `FATIGUE_HEALTH_EXHAUSTED`) são adições finais à união `FailureRuleId` — rf-sim deve
  estendê-la **junto** com `FAILURE_CONDITION_DURATIONS_SEC` (exaustivo) e qualquer
  `Record<FailureRuleId,…>`; é mudança retrocompatível (quem consome só ganha casos).
  Até essa extensão, `DynoFailureEvent` (contrato F2) carrega os mesmos campos de
  `FailureEvent`/`CauseLogEntry` mais `ruleId/why: DynoFailureRuleId`,
  `conditionActiveTicks`, `dynoElapsedTicks`. `context='dyno'`, `stepId=null`.
- `HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP` e `ASSEMBLY_TORQUE_EXTREME` **não** são
  condições de operação do dyno (duração 0 de montagem; abaixo do hard, G1 bloqueou).
  Zona warning age só via multiplicadores §7 e via regra 5 com limiar rebaixado pela
  razão `valor/limite` — documentado para não inventar regra paralela.
- `whatBroke`: código curto por slot/peça (ex.: `turbocharger`, `bronzina-de-biela-cil-3`
  regra 13) + `partId/slot` quando identificável; senão `partId=null` com slot dominante
  (ex.: regra 3 → `pistons` com menor health entre cilindros? MVP: primeiro slot
  afetado na ordem canônica — determinístico).
- Exemplo de leitura esperada (texto PT-BR é de rf-copy):
  > Turbo falhou — boost 4,31 bar abs (crítico 4,00) sustentado por 60 ticks (1,0 s).
  > Tick global 48210, tick do teste 1200, contexto dyno.

**Warnings (não falham):** agregados por código no resultado (§9) — knock ≥ 0,7;
coolant ≥ warning F1 (115); oilTemp ≥ 130 (TODO); boost ≥ 0,9·crítico; vibração ≥ 14
(TODO); EGT ≥ 0,9·crítico; oilPressure < 1,15·mínimo. Warning nunca aborta.

---

## 9. Saídas: amostras, resultado, curvas

### 9.1 `DynoSample` (uma por tick amostrado)

Emitida **após** o pipeline do tick. `sampleStrideTicks = s`: amostra quando
`elapsedTicks % s == 0`, **mais** sempre o último tick executado e o tick de falha
(forçados). Campos (unidades §2): `globalTick`, `elapsedTicks`, `phase`, `mode`,
`rpmCmdRpm`, `rpm`, `torqueNm`, `powerKw`, `powerHp`, `bmepNetBar`, `bmepFrictionBar`,
`intakePressureBarAbs` (= boost no turbo), `boostBarAbs` (null no NA),
`turboSpeedRpm` (null no NA), `chargeTempC`, `afr`, `ignitionAdvanceDegBtdc`,
`knockIndicator01`, `coolantTemperatureC`, `oilTemperatureC`, `exhaustGasTemperatureC`,
`oilPressureBar`, `vibrationMmS`, `meanPistonSpeedMPerS`, `fuelRateLPerHour`,
`fuelUsedL` (acumulado), `engineLoad01`, `healthFactor01`, `worstPartHealthPercent`
(mínimo entre críticas, pós-desgaste do tick), `worstWearRatePercentPerHour` (maior
taxa do tick). Amostra é dado puro: rf-ui plota sem recalcular nada.

### 9.2 `DynoResult`

| Campo | Conteúdo |
|---|---|
| `id` (= config.id), `mode`, `outcome` | completed / failed / aborted-operator |
| `startTick`, `endTickExclusive`, `totalPlannedTicks`, `totalTicksExecuted` | inteiros |
| `samples`, `events` (`DynoFailureEvent[]`), `primaryFailureEventId` | ordem cronológica por tick |
| `peaks` | **todo tick** (não só amostrados): `peakPower {powerKw, powerHp, rpm, elapsedTicks, globalTick}`, idem `peakTorque {torqueNm,…}`, `maxRpm`, `maxBoostBarAbs`, `maxTurboSpeedRpm`, `maxCoolantC`, `maxOilTempC`, `maxEgtC`, `maxKnock01`, `maxVibrationMmS`, `minOilPressureBar {value, rpm, elapsedTicks}` |
| `fuelUsedL`, `totalRevolutions`, `operatingHoursDelta` | acumulados do teste |
| `healthChanges[]` | por peça em ordem canônica: `{partId, slot, cylinderIndex, bankIndex, healthBeforePercent, healthAfterPercent, wearPercent, operatingHoursDelta, mechanicalCyclesDelta, thermalCyclesDelta}` |
| `updatedParts[]` | `PartInstance[]` finais (aplicar em `assembly.parts`) |
| `finalRuntimeByPartId` | `Record<partId, PartRuntimeState>` final (§10) |
| `warnings[]` | agregados §8 + fallbacks §3.1: `{code, slot, metric, firstElapsedTicks, firstGlobalTick, maxValue, unit, threshold}` |
| `effectiveMap`, `compressionRatioUsed`, `compressionRatioSource`, `displacementCc` | mapa/snapshot usados (reprodutibilidade) |

**Curvas:** `samples` da fase pull já são a curva (HP×rpm, torque×rpm das leituras
`powerHp/torqueNm` vs `rpm` **atual**). rf-ui pode dizimar para desenho; a sim não
dizima peaks nem amostras além do stride configurado. Sem suavização/“correção” de
curva em lugar nenhum: ponto fora do esperado é bug de modelo, não ruído a filtrar.

---

## 10. Integração com o F1 (assembly, rework, save/load)

1. **Ack de entrada:** sessão exige G1–G7 (§3.2). `lastValidation` velho não serve.
2. **Durante:** `engineRuntime.status='running'`; `conditionTimersSec` sincronizado
   dos contadores inteiros (§0.5) a cada tick exposto (API step) — fonte de verdade
   continua o contador inteiro da sessão.
3. **Ao terminar (qualquer outcome exceto rejeição):** aplica em cópia pura do
   `EngineAssemblyState`: `parts ← updatedParts`; `runtimeByPartId` ← final;
   `engineRuntime.rpm/boost`, temps e `vibrationMmS/knockIndicator01` ← última amostra
   (motor desligado após o teste: `rpm/boost = null`, temps/health retidos);
   `status = 'failed'` se outcome failed, senão `'assembled'`;
   `failureEvents ← [...antigos, ...events]` (contexto dyno);
   `tick ← endTickExclusive`. `lastValidation` **não** é recalculado aqui (mudar
   saúde não invalida montagem; se uma peça falhou, G2 barra o próximo dyno).
4. **runtimeByPartId final:** `temperatureC` por slot: óle/rotativos ← oilTemp;
   cabeça/junta/pistões/anéis/válvulas ← mix coolant/EGT pelo peso
   `DYNO_PART_TEMP_EGT_WEIGHT`; turbo/escape ← EGT; ancilares ← coolant.
   `pressureBarAbs`: circuito de óleo ← oilPressure; turbo/admissão ← boost/intake;
   demais ← null. `loadFactor01`: categoria do slot §7.1 com o fator do tick final.
   `vibrationMmS`: valor do motor (todos) — MVP. `wearPercentPerHourLastTick`: taxa do
   último tick da peça.
5. **Rework:** overrides de mapa e execução do dyno **não** tocam
   `reworkRequiredSteps` nem `appliedTorques`. Mudança de ajuste de montagem continua
   pelo caminho F1 existente (`applySpecChange` → rework → `canStartDyno=false`).
6. **Save/load:** `DynoSessionState` é dado plano serializável (config, contadores,
   estados float, amostras, partes de trabalho). float via JSON round-trip de JS
   preserva o valor; retomar e continuar é idêntico a não salvar (teste DYNO-T02).
   Sessões em andamento não são obrigatórias no save do MVP (pode-se persistir só
   resultados finais) — mas **se** forem persistidas, devem satisfazer o teste.

**API proposta para rf-sim** (nomes sugeridos; contrato no arquivo-irmão):

```
validateDynoConfig(assembly, config, catalogueById) → DynoConfigValidation
createDynoSession(assembly, config, catalogueById)
    → { ok: true, session } | { ok: false, validation }
stepDynoSession(session, { abortRequested? }) → { session', sample?, events, done, outcome? }  // 1 tick, puro
finalizeDynoSession(session) → { assemblyAfter, result }                                        // outcome já definido
runDynoTest(assembly, config, catalogueById) → { assemblyAfter, result } | { validation }       // loop síncrono do step (cap §3 G7)
```
`runDynoTest` síncrono é para testes e botões “rodar e ver”; animação na UI usa o
step por frame do loop 60 Hz existente (tick do core chama stepDynoSession 1×).

---

## 11. Invariantes de determinismo do dyno (obrigatórias)

| # | Invariante | Como se cumpre |
|---|---|---|
| DYN-D1 | Zero RNG/parede | sem `Math.random`, `Date`, `performance.now`; id da sessão vem do chamador |
| DYN-D2 | Tick fixo 60 Hz | `dt = DYNO_STEP_SECONDS` constante; o relógio real só decide quantos steps rodar |
| DYN-D3 | Durações/fases inteiras | §0 e §4: contadores e segmentos em ticks; segundos só na borda |
| DYN-D4 | Matemática restrita e ordenada | só `+−*/min/max/clamp`, tabelas lineares; ordem do pipeline §6 fixa; somas/coleta de peças na ordem canônica F1 |
| DYN-D5 | Sem acumular o que pode ser multiplicado | rpmCmd (§4.1), timers (§0), horas derivadas de contagem onde possível; floats de estado físico só avançam pela fórmula do tick, sempre |
| DYN-D6 | Saúde monotônica | health só cai (§7); `healthFactor` nunca > 1; reparo é ação F1 explícita (trocar peça) |
| DYN-D7 | Snapshot fechado | step não lê assembly/catálogo externos nem relógio; tudo que afeta o tick está na sessão |
| DYN-D8 | Log completo | todo evento com regra, leitura causadora, limiar/comparador, ticks (teste+global), peça/slot (§8) |
| DYN-D9 | Amostra = verdade | UI/teste leem samples/peaks; proibido recalcular curva fora da sim |
| DYN-D10 | Texto fora da sim | sim emite códigos/valores; PT-BR é rf-copy |
| DYN-D11 | Mesma sessão retomada = mesma sessão | save/load de `DynoSessionState` no meio → continuação idêntica (DYNO-T02) |

---

## 12. Saídas para rf-ui (só o consumo; design é do pen.dev/rf-ui)

- Curvas HP×rpm e torque×rpm: `samples` (fase pull) — eixo X = `rpm` atual.
- Séries temporais: `samples` vs `elapsedTicks` (temps, boost, AFR, knock, vibração,
  pressão de óleo, consumo acumulado).
- Resultado: `peaks` (pico HP/torque e em que rpm), `outcome`, `events` (log de
  causa expansível), `healthChanges` (antes→depois), `warnings` agregados.
- Botão “Iniciar” desabilitado quando `!validateDynoConfig.ok` (motivo por issue).
- rf-ui **não** redesenha faixas/limiares: tudo vem das constantes `DYNO_*`.

---

## 13. Casos para rf-tests (obrigatórios; padrão F1: asserções por código/valor, nunca PT-BR)

Pré-condição comum: assemblies via builder F1 existente (defaults seguros NA e turbo),
`startTick` fixo. `TODO_BALANCEAMENTO` exige golden atualizados no mesmo PR da calibração.

| ID | Caso | Esperado |
|---|---|---|
| DYNO-T01 | Repetibilidade pull: mesmo assembly+config, rodar 2× do zero (NA e turbo) | `DynoResult` e assembly final idênticos campo a campo; amostras profundas iguais |
| DYNO-T02 | Save/load da sessão no tick k (pull), continuar até o fim vs. run contínuo | idêntico (DYN-D11), incluído tick de qualquer evento |
| DYNO-T03 | Pull seguro turbo (defaults) | `completed`; pico HP na ordem de grandeza §6 (faixa larga); `maxBoost < criticalBoost`; knock < 1; curvas monotônicas em rpm por construção do sweep (rpm atual não-decrescente na fase pull) |
| DYNO-T04 | Pull seguro NA (defaults) | `completed`, `boostBarAbs/turboSpeedRpm = null` em todas as amostras; pico na faixa §6 |
| DYNO-T05 | Overboost determinístico: pull turbo com override `boostTarget=5,2` + wastegate 3,6 (dentro da sanidade G6) | `failed`, evento `TURBO_OVERBOOST_OR_OVERSPEED` com leitura > limiar, tick global = start+elapsed coerente, `conditionActiveTicks=60`; repetir = mesmo tick |
| DYNO-T06 | Sem overboost se boost alvo ≤ proteção e wastegate coerente | nenhum evento da regra 1 (regime estabiliza ≤ proteção) |
| DYNO-T07 | Detonação: NA com override `advanceOffset=+12` e `peakPowerAfrTarget=14,2` em sustained 9000 | evento `DETONATION_PISTON_RING_DAMAGE` após ≥ 60 ticks de knock ≥ 1; secundárias contêm avanço/AFR |
| DYNO-T08 | Sustentado sobe temperatura e falha por limiar: turbo defaults, `dynoFan01=0`, sustained em hold alto | coolant sobe monotonicamente até cruzar `criticalCoolantC`; evento `OVERHEAT_HEAD_GASKET_FAILURE` com `conditionActiveTicks=600` exatos, tick do cruzamento reproduzível; antes dele, nenhum outro evento abortivo |
| DYNO-T09 | Sustentado c/ fan 1,0 (defaults, hold moderado) completa sem falha térmica | `completed`; temps estabilizam (últimos 10% com variação < limiar golden) |
| DYNO-T10 | Pressão de óleo baixa: clearance de bronzina no limite superior da zona warning + oilPump de catálogo adulterado no setup de teste (fluxo baixo) | `oilPressure < oilMin(rpm)` sustentado → `OIL_PRESSURE_LOW_BEARING_STARVATION` em 120 ticks exatos; leitura = pressão no tick |
| DYNO-T11 | Overspeed: pull com `pullEndRpm` acima de `minCriticalMaxRpm` (dentro da sanidade) | `OVERSPEED_VALVE_AND_ROD_DAMAGE` em 30 ticks; rpm da leitura > limiar |
| DYNO-T12 | Confiabilidade acumula dano: modo `reliability` (defaults seguros, turbo) | `completed` (se healthy) **e** toda peça crítica com `healthAfter < healthBefore`, `operatingHoursDelta > 0`, `mechanicalCyclesDelta > 0`, `thermalCyclesDelta >= 1`; healthChanges ordenados canonicamente |
| DYNO-T13 | Confiabilidade agressiva (override boost alto + hold alto) | falha por regra esperada (overboost/knock/EGT/fatigue) **antes** do fim planejado; ticks executados < planejados; desgaste parcial aplicado |
| DYNO-T14 | Fatigue: setup de teste com peça crítica health=0,4% e sustained severo | evento `FATIGUE_HEALTH_EXHAUSTED`, partId/slot corretos, healthAfter=0, outcome failed |
| DYNO-T15 | Gates: assembly incompleto / rework pendente / peça failed / NA com override de boost / pull invertido / ticks > cap | rejeição com código G correspondente, zero amostras, assembly intacto |
| DYNO-T16 | Amostragem: stride=6 em sustained | amostras em elapsed %6==0 + final forçado; peaks sobre todos os ticks (pico pode ocorrer entre amostras e deve constar) |
| DYNO-T17 | Mapa de teste não altera montagem | após run com overrides, `assemblyAfter.engine.adjustments` igual ao de antes; `reworkRequiredSteps` inalterado |
| DYNO-T18 | Abort do operador no step k | outcome `aborted-operator`, sem eventos novos, desgaste até k aplicado, `assembly.tick = start+k` |
| DYNO-T19 | Contadores inteiros (M1): condição ativa por exatamente `requiredTicks−1`, um tick inativo, reativa | **sem** evento; contador zerou no tick inativo; reativada, dispara só ao completar novo ciclo inteiro |
| DYNO-T20 | Ordem de eventos no mesmo tick | episódio com duas condições cruzando juntas (ex. overboost+knock) emite na ordem §8 (1 antes de 3) com sequencial determinístico |
| DYNO-T21 | Consumo | `fuelUsedL` = Σ taxa·dt dos ticks (reconferível das amostras com stride 1); taxa = 0 com potência 0 |
| DYNO-T22 | Sem VTEC/sem regressão F1 | perfil de comando constante: trocar só `camAdvanceDegCrank` muda pico/rpmPeak de forma monotônica esperada; suite ENG-* continua verde |

---

## 14. Fora do F2 (explicitamente registrado)

| Item | Fase dona | Motivo |
|---|---|---|
| Custo/tempo de teste, desgaste virar custo de reposição | F3 economia | Plano: F2 não entra economia. Dyno entrega só estado. |
| Corrida, ritmo/boost em corrida, batida, pontos, tanque sem reabastecimento | F4 | Consumo aqui é taxa de bancada (§7.4). |
| P&D que altera limites/atributos (materiais, precisão) | F3 | F2 consome atributos/limites como dados; quem os desbloqueia é F3. |
| Telas, gráficos Canvas, textos PT-BR finais | rf-ui / rf-copy | Esta spec só entrega o dado (§12) e códigos. |
| VTEC/variável, ECU moderna, híbrido, combustível flex | — | Fora da era 1985 travada. |
| Dinamômetro assistido por "clima" da sala / altitude | futuro (revisão) | Condições de bancada fixas no MVP (atm = 1,0 bar, ambiente 20 °C). |
| Regime de marcha/câmbio no dyno | futuro (revisão) | Bancada impõe rotação por freio; câmbio 1985 manual é de corrida (F4). |

---

## 15. Handoff

1. **rf-sim:** estender `FailureRuleId` (+3 regras) com durações exaustivas; copiar
   `f2-dyno-contracts.ts` para `src/sim/dyno/contracts.ts` (ajustar import F1);
   implementar §6–§8 com pipeline ordenado e contadores inteiros (§0); variante
   `advanceFailureConditionsByTicks` em vez de reusar a float no loop.
2. **rf-ui:** somente §12 sobre `DynoResult/DynoSample`; nada de fórmula na tela.
3. **rf-tests:** §13 antes de considerar o F2 pronto; T01/T02/T19 são gate.
4. **rf-review:** verificar DYN-D1…D11, log de causa completo, ausência de
   transcendental/RNG/relógio, e que NA nunca produz boost.
5. **Calibração:** qualquer mudança em constante/tabela `TODO_BALANCEAMENTO` toca
   **spec + contrato + goldens** no mesmo passo.

*Fim da spec F2. Decisões de produto fora do plano devem parar e voltar ao orquestrador.*
