# Racing Forge — F1 Oficina/Motor 1985: especificação determinística

| Campo | Valor |
|---|---|
| Status | **SPEC F1 — somente especificação/contratos.** Nenhuma simulação ou UI é implementada por este documento. |
| Arquivo-irmão | `docs/f1-engine-contracts.ts` (tipos/constantes; sem lógica). rf-sim copia/adapta para `src/sim/*`. |
| Fontes de verdade | `Racing-Forge-plano-execucao.txt` (produto travado), `AGENTS.md`, `src/core/state.ts` (`EngineConfig`), `src/core/tick.ts` (tick fixo 60 Hz). |
| Consumidores | `rf-sim` (validação/montagem em `src/sim/*`, `src/data/*`), `rf-ui` (tela Oficina em `src/ui/*`), `rf-tests` (§11), `rf-copy` (textos PT-BR a partir dos códigos). |
| Fora desta entrega | Dyno completo (F2), economia/P&D (F3), corrida/batida (F4). Ver §12. |

> **Regra de ouro (plano):** ZERO aleatoriedade em física, desgaste, falhas e batidas.
> Mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado. Falha/batida só por
> LIMITE/CONDIÇÃO atingida, com log **"o que quebrou / por quê / leitura que causou / tick/etapa"**.

---

## 1. Escopo do F1 e regras de produto travadas

O F1 entrega a **montagem/ajuste do motor na Oficina**: configuração 1985 escolhida pelo
jogador, catálogo mínimo de peças, montagem por etapas, ajustes de época, validação de
compatibilidade/limites, dano por montagem e estado por peça — tudo pronto para F2 (dyno)
consumir o mesmo contrato.

| Regra travada (plano) | Como o F1 cumpre |
|---|---|
| Era 1985; **1.5L turbo OU 3.0L aspirado** | `EngineLayout = 'turbo-1.5' \| 'na-3.0'`; cilindrada derivada validada contra teto de regulamento (§3.4). |
| Configuração/cilindros/cilindrada definidos pelo jogador | `configuration` (`inline`/`v`), `cylinders`, `boreMm`, `strokeMm` são inputs (§3). |
| **Sem reabastecimento** | Nada neste contrato trata de tanque/abastecimento. Consumo é F2/F4. |
| Pontos 9-6-4-3-2-1 | Não se aplica ao motor (campeonato). Não reutilizar estes tipos para pontos. |
| Câmbio manual, eletrônica limitada | Ignição por mapa base simples (§6.5); sem ECU moderna, sem câmbio automático. |
| **Sem VTEC** / sem válvula variável | Comando de perfil fixo por montagem. VTEC/variável: **fora do F1** (§12). |
| Somente gestão (sem dirigir) | Oficina é decisão de ajuste; nenhum campo de pilotagem/direção. |
| Sem marcas/licença oficial | Materiais e nomes são genéricos (`PartDefinition.namePtBr` sem marca). |
| Determinismo, sem RNG | Invariantes §8 são **obrigatórias** para rf-sim; testes §11 as verificam. |

**Não entra no F1 (registrado para não virar escopo escondido):** curvas HP/torque, telemetria
de dyno, desgaste em operação, batida, custo de peças/P&D, staff, save de corrida, animação.
O F1 deixa os campos dessas fases **tipados e nulos/zerados** (`PartRuntimeState`, `EngineRuntimeState`),
nunca simulados pela metade.

---

## 2. Convenções, unidades e condições de referência

Todas as unidades são **SI**, com sufixo no nome do campo (`Mm`, `Nm`, `BarAbs`, `DegCrank`, `MPerS`).
A UI formata; a sim nunca mistura unidades.

| Grandeza | Unidade / convenção | Observação obrigatória |
|---|---|---|
| Bore, stroke, folgas, lift, espessuras | **mm** | Bore/stroke na spec; folgas medidas/montadas em `clearancesMm`/`measuredClearancesMm`. |
| Cilindrada/volumes | **cm³ (cc)** | Derivada, nunca digitada pelo jogador (§3.4, §7). |
| Torque de aperto | **Nm** | Sempre acompanhado de `threadCondition` (`dry`/`oiled`); o fator de atrito é `TODO_BALANCEAMENTO` (F2), mas o campo existe já no F1. |
| Pressão absoluta (boost, admissão) | **bar abs** (`BarAbs`) | Boost alvo/proteção em bar abs. |
| Pressão manométrica (wastegate) | **bar gauge** (`BarGauge`) | Pressão de abertura da wastegate. Nunca somar/misturar sem conversão explícita (1 bar abs ≈ 0 bar gauge a 1 atm — conversão exata é rf-sim/F2). |
| Pressão de óleo/combustível | **bar** | Referência declarada no nome (`At8000Rpm`). |
| Ângulos de comando: duração, LCA/centerline, avanço/atraso | **graus de virabrequim (° crank)** | **Decisão de contrato:** duração e LCA neste jogo são sempre em ° de virabrequim (o dobro dos valores de ficha em ° de comando). UI deve rotular "° virabrequim". |
| Avanço de ignição | **° APMS** (BTDC) | Positivo = antes do PMS. Referência fixa: valor aos 3000 rpm + inclinação + teto (§6.5). |
| Lash de válvulas | **mm**, medido **a frio a 20 °C** (`ASSEMBLY_REFERENCE_TEMPERATURE_C`) | Campos nomeados `...ColdMm`. Lash a quente é derivado em F2, não é input do F1. |
| Temperaturas | **°C** | Ambiente de montagem 20 °C; limites de peça em °C. |
| Temperatura de mola, pressões de assentamento | **N** (força) | `springSeatPressureN` = força instalada de assentamento. |
| Rotação | **rpm** | Limitador do jogador validado contra o menor `maxRpm` das peças. |
| AFR / lambda | **AFR adimensional**; lambda = AFR / 14,7 (gasolina) | Estoiquiometria 14,7 é constante de combustível do MVP (`race-gasoline-1985`). UI pode exibir lambda derivada, mas o input é AFR. |
| Saúde de peça | **% 0–100** (100 = nova) | `healthPercent`; 0 = falhou. Nunca negativa, nunca >100 (§9.1). |
| Massa | **kg** | Soma determinística na ordem da spec (§7). |
| Tempo de simulação | **tick fixo** (60 Hz) + **segundos de simulação** acumulados por tick | Proibido `Date`/`performance.now()` na sim (§8). |

**Condição de referência de medição (montagem):** motor desligado, ambiente 20 °C, roscas na
condição declarada. Qualquer folga "a quente" exibida pela UI em fases futuras deve dizer isso
explicitamente; no F1 só existem folgas de montagem (a frio/ambiente).

---

## 3. Modelo de dados do motor 1985

### 3.1 `EngineSpec` (intenção do jogador)

Tipo em `f1-engine-contracts.ts`. Campos:

| Campo | Tipo | Regra |
|---|---|---|
| `schemaVersion` | `1` | Literal; save/load rejeita versão desconhecida sem migrar silenciosamente. |
| `id` | string | Determinístico, fornecido pelo core/save (ex.: contador sequencial persistido). **Nunca** RNG/relógio/UUID aleatório dentro da sim. |
| `layout` | `EngineLayout` | `turbo-1.5` ou `na-3.0`. Idêntico ao de `src/core/state.ts`. |
| `configuration` | `inline` \| `v` | Ver matriz §3.2. |
| `cylinders` | number | Ver §3.2. Deve ser inteiro. |
| `boreMm`, `strokeMm` | number (mm) | Faixas §3.3; combinação validada por cilindrada §3.4. |
| `fuelType` | `race-gasoline-1985` | Fixo no MVP (define AFR estequiométrico 14,7). |
| `selectedPartDefinitionIds` | `Partial<Record<PartSlotId,string>>` | Uma definição de catálogo por slot (conjunto uniforme — §4.3). |
| `adjustments` | `AdjustmentSettings` | §6. |

**Compatibilidade com o scaffold existente:** `layout`, `cylinders`, `boreMm`, `strokeMm` têm
**exatamente** os mesmos nomes/tipos de `EngineConfig` em `src/core/state.ts`. rf-sim deve
reutilizar esse `EngineConfig` como o subconjunto persistido atual e estendê-lo para
`EngineSpec` — não renomear nem duplicar com outro vocabulário.

### 3.2 Matriz layout × configuração × cilindros (MVP)

| Layout | Inline permitido | V permitido | Cilindros válidos |
|---|---|---|---|
| `turbo-1.5` | 4, 6 | 6, 8 | 4, 6, 8 |
| `na-3.0` | 6 | 6, 8, 10, 12 | 6, 8, 10, 12 |

Fora do MVP (registrar como **fora do F1**, não inventar): boxer/plano, V4, 5 cilindros,
rotativo, 2 tempos, mais de 12 cilindros. Motivo: o plano libera "configuração/cilindros
definidos pelo jogador **dentro da era**"; a matriz acima é o envelope MVP e qualquer
ampliação exige revisão desta spec + catálogo.

- Bancos (`EngineDerivedMetrics.banks`): inline = 1; V = 2. Cabeçotes: MVP = **1 por banco**.
- Válvulas: **4 por cilindro** (2 admissão + 2 escape), fixo (`ENGINE_VALVES_PER_CYLINDER`).
  2 ou 5 válvulas/cilindro: fora do F1.

### 3.3 Bore/stroke — faixas individuais de catálogo

| Layout | Bore (mm) | Stroke (mm) |
|---|---|---|
| `turbo-1.5` | 74–90 | 38–58 |
| `na-3.0` | 67–92 | 42–72 |

Constantes `BORE_STROKE_RANGES_MM`, marcadas `TODO_BALANCEAMENTO`. Estar fora da faixa
individual gera `BORE_OUT_OF_RANGE`/`STROKE_OUT_OF_RANGE` (erro). Estar dentro das faixas
**não** garante cilindrada válida — ver §3.4.

### 3.4 Cilindrada derivada e classificação

Fórmula exata (§7.1): `displacementPerCylinderCc = π/4 · boreMm² · strokeMm / 1000`;
`displacementCc = perCylinder · cylinders`. O jogador **não digita** a cilindrada.

| Resultado derivado | Classificação | Efeito |
|---|---|---|
| `displacementCc > maxRegulationCc` (1500 / 3000) | **ERROR** `DISPLACEMENT_OVER_REGULATION` | Bloqueia montagem/dyno. Ultrapassar o teto da era é ilegal. |
| `displacementCc < minCompetitiveCc` (1350 / 2700 `TODO_BALANCEAMENTO`) | **WARNING** `DISPLACEMENT_UNDER_COMPETITIVE` | Legal, mas subdimensionado para o MVP. Não bloqueia. |
| Entre piso e teto | OK | — |

### 3.5 Compressão (alvo via peças + ajuste)

A **taxa de compressão geométrica alvo** é input (`compression.targetCompressionRatio`),
escolhida pelo jogador via combinação pistão/junta (campos do ajuste) e limitada pelo
conjunto de peças (câmara do cabeçote, junta, coroa do pistão — §7.3 estima a razão a
partir dos volumes quando os dados de catálogo existirem).

| Layout | Faixa segura | Fora dela (dentro dos hard limits) | Fora dos hard limits |
|---|---|---|---|
| NA (`na-3.0`) | 10,5–12,0 | WARNING risco (detonação sob avanço/AFR pobre/temperatura) | ERROR |
| Turbo (`turbo-1.5`) | 6,8–7,8 (geométrica) | WARNING risco (só é tolerável com boost/AFR/ignição coerentes) | ERROR |

Constantes em `COMPRESSION_RATIO_RANGES` (`TODO_BALANCEAMENTO`). Compressão **efetiva sob
boost** é cálculo de dyno (F2) — o F1 valida apenas a geométrica e a coerência com boost
alvo (§6.6). Se a razão alvo for inalcançável com as peças escolhidas, `COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS` (error).

---

## 4. Peças mínimas do MVP — catálogo, instâncias e atributos

### 4.1 Slots obrigatórios e replicação

| Slot (`PartSlotId`) | Por cilindro? | Bancos (V) | Turbo-only? | Observação |
|---|---|---|---|---|
| `block` | não (peça única) | — | não | Define cilindros/bore nominal de referência. |
| `crankshaft` | não | — | não | `strokeMm`/`crankThrowMm` devem casar com a spec. |
| `main-bearings` | não (jogo/conjunto) | — | não | Quantidade por mancal no catálogo. |
| `rod-bearings` | **sim** | — | não | Uma por cilindro (`cylinderIndex`). |
| `connecting-rods` | **sim** | — (biela por cilindro) | não | Comprimento entra no volume da câmara (§7.3). |
| `pistons` | **sim** | — | não | Diâmetro = bore − folga pistão–cilindro. |
| `piston-rings` | **sim** (jogo/cilindro) | — | não | Abertura do anel de topo validada por bore (§6.2). |
| `wrist-pins` | **sim** | — | não | Pino do pistão. |
| `cylinder-head` | não | **sim** (1/banco) | não | `bankIndex` 0/1 no V; `null` no inline. |
| `head-gasket` | não (jogo/conjunto) | — (conjunto cobre os bancos) | não | Espessura é ajuste (§6). |
| `intake-valves`, `exhaust-valves` | **sim** (2/cilindro) | — | não | Quantidade = 2 por cilindro nas definições. |
| `valve-springs` | **sim** (4/cilindro) | — | não | Pressão de assentamento é ajuste conjunto (§6.4). |
| `valve-retainers-seals` | **sim** | — | não | Retentores/pratos/guias agrupados no MVP. |
| `camshaft` | não | **sim** (1/banco) | não | 1 comando/banco; comandos múltiplos por banco: fora do F1. |
| `cam-drive` | não | — | não | Corrente/correia/engrenagens (nome genérico). |
| `intake-system` | não | — | não (existe nos dois) | Coletor/corpo; no turbo, interliga turbo/intercooler. |
| `fuel-system` | não | — | não | Bomba/injeção de época limitada (§6.5); mapa fino F2. |
| `exhaust-system` | não | — | não (existe nos dois) | Coletor/escape; no turbo alimenta a turbina. |
| `turbocharger` | não | — | **sim** | Compressor + turbina + eixo num slot só no MVP. |
| `intercooler` | não | — | **sim** | Efetividade é atributo de catálogo (0–1, `TODO_BALANCEAMENTO` F2). |
| `wastegate` | não | — | **sim** | Pressão de abertura é ajuste (§6.6). |
| `oil-pump` | não | — | não | Vazão de referência no catálogo. |
| `oil-pan` | não (cárter) | — | não | Capacidade em litros no catálogo. |
| `oil-cooler` | não | — | não | Cooler de óleo. |
| `cooling-system` | não | — | não | Radiador/bomba/termostato; capacidade `TODO_BALANCEAMENTO` F2. |
| `ignition-system` | não | — | não | Distribuidor/bobina/velas de época; avanço é ajuste. |
| `sensors` | não | — | não | Sensores de época: pressão/temp. de óleo, temp. de água, rotação. Sem ECU moderna; "knock" é indicador derivado em F2, não sensor inteligente. |

### 4.2 Atributos por peça

**Comuns a toda instância (`PartInstance`):** `id`, `definitionId`, `slot`, `labelPtBr`,
`cylinderIndex`/`bankIndex`, `quantity`, `material`, `massKg`,
`manufacturingToleranceGrade`, `healthPercent` (100 = nova), `assemblyDamagePercent` (0 no
início), `operatingHours`, `thermalCycles`, `mechanicalCycles`, `condition`,
`installedAtStep`, `installedAtTick`.

**Na Oficina F1:** `operatingHours = thermalCycles = mechanicalCycles = 0`,
`assemblyDamagePercent = 0` até uma etapa aplicar dano (§5, §9), leituras de runtime `null`.
É proibido a UI mostrar pressão/temperatura de operação inventadas antes do F2.

**Específicos (`PartAttributes`, opcionais por slot — ausência = WARNING `PART_ATTRIBUTE_MISSING` quando a validação depender do dado):**

| Grupo | Campos relevantes | Slots |
|---|---|---|
| Geometria/rotativo | `boreMm`, `strokeMm`, `journalDiameterMm`, `rodLengthMm`, `pistonDiameterMm`, `pistonCompressionHeightMm`, `pistonCrownVolumeCc`, `deckClearanceMm`, `headChamberVolumeCcPerCylinder`, `gasketThicknessMm`, `crankThrowMm`, `counterweightMassKg` | block, crankshaft, pistons, rods, head, gasket |
| Válvulas/comando/molas | `valveCountPerCylinder`, `valveHeadDiameterMm`, `valveStemDiameterMm`, `camLiftIntakeMm`, `camLiftExhaustMm`, `camDurationIntake/ExhaustDegCrankAt1Mm`, `springRateNPerMm`, `springSeatPressureN`, `springInstalledLengthMm`, `springCoilBindLengthMm`, `minPistonValveClearanceMm` | valves, springs, camshaft, head |
| Turbo/admissão/escape | `turboMaxSpeedRpm`, `compressorEfficiency01`, `turbineEfficiency01`, `intercoolerEffectiveness01`, `wastegateCrackingPressureBarGaugeCatalogue`, `exhaustMaxTemperatureC` | turbocharger, intercooler, wastegate, exhaust |
| Óleo/arrefecimento/ignição | `oilPumpFlowLPerMinAt8000Rpm`, `oilPanCapacityL`, `radiatorCapacityKw`, `coolantCapacityL`, `ignitionEnergyMj`, `sparkPlugHeatRange` | oil-pump, oil-pan, cooling, ignition |

**Limites físicos declarados na definição (`PartDefinition`):** `maxTemperatureC`,
`maxPressureBarAbs`, `maxRpm`, `maxLoadFactor01` (todos `number | null`; `null` = catálogo
não declarou → validação emite WARNING, nunca assume infinito silenciosamente). Quando um
ajuste exigir além do limite da peça escolhida: `PART_LIMIT_EXCEEDED_BY_ADJUSTMENT` (error).

**Materiais (`PartMaterial`):** `cast-iron`, `aluminium`, `forged-aluminium`, `forged-steel`,
`steel`, `titanium`, `magnesium`, `superalloy`, `composite`, `other`. P&D que desbloqueia
material/fabricação é **F3** — no F1 o material é só taxonomia do catálogo e não concede bônus.

### 4.3 Regras de conjunto (uniformidade)

1. **Conjunto uniforme por cilindro:** todos os cilindros usam a mesma definição de pistão,
   anéis, pino, biela, bronzinas de biela, válvulas, molas e retentores. Pistão misto por
   cilindro: fora do MVP.
2. **Conjunto uniforme por banco:** cabeçote e comando iguais nos dois bancos (V).
3. Peças comuns (block, crankshaft etc.) são instância única mesmo em V.
4. `quantity` da instância = `quantityPerCylinderOrBank` da definição × replicação
   (cilindros ou bancos), conforme §4.1. rf-sim deve deixar essa conta explícita e testada.

### 4.4 Compatibilidade de montagem (resumo; códigos em `ValidationIssueCode`)

| # | Regra | Código se violada |
|---|---|---|
| C1 | Turbo: slots `turbocharger`, `intercooler`, `wastegate` obrigatórios; campos `turbo.*` não-nulos. | `MISSING_PART_SLOT`, `TURBO_FIELDS_MISSING_FOR_TURBO_LAYOUT` |
| C2 | NA: nenhum slot turbo-only instalado; campos `turbo.*` = `null`. | `FORBIDDEN_PART_SLOT_FOR_LAYOUT`, `TURBO_FIELDS_FORBIDDEN_FOR_NA_LAYOUT` |
| C3 | Definição compatível com layout, nº de cilindros e configuração da spec. | `PART_INCOMPATIBLE_*` |
| C4 | `crankshaft.strokeMm`/`crankThrowMm` coerentes com `strokeMm` da spec (tolerância de catálogo `TODO_BALANCEAMENTO`). | `PART_INCOMPATIBLE_CYLINDERS` (ou warning se o catálogo declarar faixa — rf-sim documenta) |
| C5 | `pistons.pistonDiameterMm` ≈ `boreMm − pistonToBoreMm` dentro da tolerância do catálogo. | `PART_INCOMPATIBLE_CYLINDERS` |
| C6 | Cabeçote/câmara + junta + pistão alcançam a compressão alvo (§3.5/§7.3). | `COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS` |
| C7 | `rpmLimitRpm` ≤ menor `maxRpm` entre peças críticas (virabrequim, bielas, comando, turbo). | `PART_LIMIT_EXCEEDED_BY_ADJUSTMENT` |
| C8 | `boostTargetBarAbs` ≤ menor `maxPressureBarAbs` (pistões, junta, cabeçote, turbo) e ≤ proteção. | `PART_LIMIT_EXCEEDED_BY_ADJUSTMENT` |
| C9 | Folgas medidas (quando informadas) dentro das faixas §6.2. | `ADJUSTMENT_OUT_OF_*` / `RING_GAP_TOO_SMALL_FOR_BORE` |

---

## 5. Montagem por etapas

Ordem fixa em `ASSEMBLY_STEPS` (12 etapas). Etapa só conclui com slots exigidos instalados
e ajustes da etapa dentro dos hard limits; fora disso, a etapa **não** é marcada concluída
e o dano aplicável (§9) é registrado.

| Ordem | Etapa | Slots exigidos | Ajustes conferidos | Dano de montagem possível |
|---|---|---|---|---|
| 1 | `01-inspection-prep` | block | bore/stroke da spec | — |
| 2 | `02-crankshaft-main-bearings` | crankshaft, main-bearings | torque capas principais, folga principal, folga axial | `ASSEMBLY_TORQUE_EXTREME` (capas) |
| 3 | `03-piston-rod-subassembly` | rods, pistons, rings, pins, rod-bearings | torque bielas, folga biela, folga pistão, abertura do anel | torque extremo; anel sem abertura (§9) |
| 4 | `04-install-pistons-rods` | — (usa subconjunto da etapa 3) | folga lateral da biela | — |
| 5 | `05-valvetrain-bench` | intake/exhaust valves, springs, retainers-seals | pressão de mola, bind | bind esmagado → dano (§9) |
| 6 | `06-cylinder-head-install` | cylinder-head, head-gasket | torque cabeçote (sequência), espessura da junta, compressão alvo | torque extremo → empeno/junta (§9) |
| 7 | `07-camshaft-timing` | camshaft, cam-drive | lift/duração/LCA, avanço °, lash frio, folga pistão–válvula | contato pistão–válvula se < mínimo (§9) |
| 8 | `08-induction-exhaust-turbo` | intake-system, exhaust-system (+ turbo, intercooler, wastegate se turbo) | boost alvo, wastegate, proteção | — (risco validado aqui; falha em F2) |
| 9 | `09-lubrication` | oil-pump, oil-pan, oil-cooler | pressão de óleo alvo, grau do óleo | — |
| 10 | `10-cooling` | cooling-system | termostato | — |
| 11 | `11-ignition-fuel-sensors` | ignition-system, fuel-system, sensors | avanço, AFR alvo, pressão de combustível, velas | torque de vela extremo |
| 12 | `12-final-checks` | — | conferência geral: torques/folgas finais, compressão estimada | — |

### 5.1 `dano_por_montagem` (`assemblyDamagePercent`)

- Percentual 0–100 por peça, aplicado **uma vez por instalação** quando torque/folga estiver
  fora da faixa hard no ato da etapa, conforme magnitude (fórmula/coeficientes:
  `TODO_BALANCEAMENTO F1→F2`, mas a **existência** do dano e seu log são obrigatórios já no F1).
- O dano de montagem **subtrai** de `healthPercent` (nunca abaixo de 0) e emite `FailureEvent`
  com `context: 'oficina'`, `stepId`, `tick` e `causingReading` (valor fora da faixa + limiar).
- Torque dentro da faixa segura: dano 0. Entre safe e hard: dano 0 na montagem, mas
  **risco registrado** (`ValidationIssue` warning) para acelerar desgaste em F2/F4 (§9).
- Fora do hard: além do dano, a etapa não conclui (`canStartDyno = false`) até corrigir/reconstruir.

### 5.2 Ajuste alterado depois de montar (rework)

`EngineAssemblyState` guarda `appliedTorques[]` (snapshot por junta/etapa) e
`reworkRequiredSteps[]`. Se o jogador mudar um ajuste de uma etapa já concluída, a etapa
entra em `reworkRequiredSteps` e `ValidationResult.canStartDyno = false` até reexecutá-la
(código `REWORK_REQUIRED_AFTER_ADJUSTMENT_CHANGE`). Isso impede "mudar o slider e fingir
que o motor foi remontado". Desmontar para rework **não** apaga horas de dano já aplicadas.

---

## 6. Ajustes de época (inputs do jogador)

Fonte única de valores: `ADJUSTMENT_RANGES` + `COMPRESSION_RATIO_RANGES` + `MINIMUM_LIMITS`
em `f1-engine-contracts.ts` (valores `TODO_BALANCEAMENTO`). Esta seção explica; o contrato
numera. **Em divergência, vale o contrato + revisão conjunta spec/contrato.**

### 6.1 Torques de aperto (Nm)

Juntas: cabeçote, capas principais, capas de biela, capas do comando, polia do virabrequim,
velas. Cada uma com `safe*`/`hard*` por layout quando aplicável (cabeçote/capas/bielas têm
versão NA e turbo; comando/polias/velas são comuns).

- **Segura:** dentro de `[safeMin, safeMax]`.
- **Risco:** fora da segura, dentro de `[hardMin, hardMax]` → WARNING; acelera desgaste (§9).
- **Falha:** fora de `[hardMin, hardMax]` → ERROR; na montagem, dano imediato (§5.1/§9).

`threadCondition` (`dry`/`oiled`) acompanha todos os torques: rf-sim aplica o fator de
atrito correspondente na pré-carga efetiva estimada (coeficiente `TODO_BALANCEAMENTO`).
Exemplo determinístico do plano: torque de biela baixo → folga → batida/queda de pressão
de óleo → bronzina funde (cadeia completa em F2; no F1 ficam o risco e, no extremo, o dano).

### 6.2 Folgas (mm)

Principais, biela, pistão–cilindro, abertura do anel de topo, folga axial, folga lateral da
biela — faixas por layout em `ADJUSTMENT_RANGES`.

- **Abertura do anel de topo** é validada contra o bore: abertura alvo deve estar dentro de
  `topRingEndGapPerBoreMm × boreMm`. Abaixo do mínimo derivado: `RING_GAP_TOO_SMALL_FOR_BORE`
  (ERROR — anel "encosta" ao aquecer e risca o cilindro, §9). Acima: warning de blow-by (F2).
- Folgas medidas em bancada (`measuredClearancesMm`) prevalecem sobre o alvo digitado
  quando existirem; o alvo é o que o jogador **pretende** montar. Ambos são exibidos (§10).

### 6.3 Precedência de limites (importante)

Ordem de rigor, do mais específico ao mais geral — **o limite mais estreito vence**:

1. Limite declarado na **definição da peça escolhida** (ex.: `maxRpm` do virabrequim).
2. Faixa do **ajuste** em `ADJUSTMENT_RANGES` para o layout.
3. **Mínimos unilaterais** (`MINIMUM_LIMITS`: folga pistão–válvula, margem de bind, velocidade
   média do pistão).

Se (1) contradisser (2) (catálogo mais permissivo que a faixa geral), vale (2) — catálogo
nunca afrouxa a regra geral sem revisão de spec.

### 6.4 Comando e válvulas (graus de virabrequim)

Inputs (`camAndValvetrain`): lift admissão/escape (mm), duração admissão/escape a 1 mm de
lift (° crank), LCA de admissão e de escape (° crank após o PMS do respectivo curso),
avanço/atraso do comando (° crank, −12…+12 hard; + adianta os dois centerlines), lash frio
adm/escape (mm), pressão de assentamento da mola (N).

- **Folga pistão–válvula:** mínimo admissão 2,5 mm / escape 3,0 mm (`TODO_BALANCEAMENTO`);
  abaixo de ~1,0 mm = ERROR `PISTON_VALVE_CLEARANCE_RISK`. Se o catálogo não informar a
  folga estimada, WARNING `PART_ATTRIBUTE_MISSING` (não inventar número).
- **Bind da mola:** curso disponível até o espiral fechar deve superar lift + margem
  (`minSpringCoilBindMarginMm`); sem dados → WARNING, nunca OK presumido.
- **Sobreposição (overlap):** `camOverlapDegCrank = null` no MVP (modelo formal fica para o
  dyno, F2 — §7.4). Não exibir overlap calculado por fórmula improvisada.
- Sem VTEC/variável: um único perfil por montagem.

### 6.5 Ignição e mistura (eletrônica limitada de época)

Inputs (`ignitionAndFuel`): avanço aos 3000 rpm (° APMS, referência fixa do mapa base),
inclinação (°/1000 rpm), teto de avanço total (° APMS), atraso por bar de boost acima da
referência (turbo), AFR alvo de pico de potência, pressão de combustível (bar).

- Avanço total estimado em F2: `min(maxAdvance, advanceAt3000 + slope·((rpm−3000)/1000) − retard·boostAcimaDaReferência)`
  — a **forma** é esta; coeficientes/limite de detonação são `TODO_BALANCEAMENTO F2`.
  No F1 valida-se apenas que cada parâmetro está na sua faixa e que teto ≥ valor aos 3000 rpm
  (senão, WARNING de mapa incoerente — código `ADJUSTMENT_OUT_OF_SAFE_RANGE` no caminho do teto).
- AFR pobre (alto) + avanço/boost altos alimentam a regra de detonação (§9), com leitura
  composta registrada no log. AFR muito rico: perda de potência em F2 (no F1, só faixa).

### 6.6 Turbo (somente `turbo-1.5`; NA usa `null`)

| Campo | Unidade | Faixa segura (MVP) | Hard |
|---|---|---|---|
| `boostTargetBarAbs` | bar abs | 1,8–3,8 | 1,2–5,2 |
| `wastegateCrackingPressureBarGauge` | bar man. | 1,0–2,8 | 0,4–3,6 |
| `maxBoostProtectionBarAbs` | bar abs | 2,0–4,5 | 1,5–5,5 |

- Boost alvo é o de **corrida** do MVP; modo de classificação agressivo é F2/F4 (comando de
  corrida "modo motor"), não outro slider na Oficina.
- **Coerência wastegate×boost:** se `boostTarget − wastegate` (com conversão abs/man. de
  rf-sim) ficar muito aquém do boost alvo, WARNING `WASTEGATE_BOOST_MISMATCH` (a wastegate
  abre antes e o boost não se sustenta — efeito completo em F2). Tolerância exata:
  `TODO_BALANCEAMENTO`.
- Proteção deve ser ≥ boost alvo; senão ERROR/WARNING conforme magnitude (rf-sim documenta o
  corte no teste `ENG-T15`).

### 6.7 Óleo, arrefecimento e limitador

- Pressão de óleo alvo a 8000 rpm (bar, por layout), grau do óleo (`OilGrade`, sem marcas),
  abertura do termostato (°C) — faixas em `ADJUSTMENT_RANGES`.
- `rpmLimitRpm` do jogador contra `rpmLimitNa/Turbo` **e** contra o menor `maxRpm` das peças
  (C7) **e** contra a velocidade média do pistão (§7.2).

---

## 7. Métricas derivadas (fórmulas F1 — somente geometria/passivas)

> No F1 derivam-se apenas grandezas geométricas ou somas. **Potência/torque NÃO são
> derivados no F1** — são do dyno (F2). Pré-visualizar HP na Oficina com fórmula improvisada
> é proibido por esta spec.

### 7.1 Cilindrada

```
volumePorCilindroCc = (π/4) · boreMm² · strokeMm / 1000
displacementCc      = volumePorCilindroCc · cylinders
boreStrokeRatio     = boreMm / strokeMm
```

### 7.2 Velocidade média do pistão no limitador

```
meanPistonSpeedMPerS = 2 · (strokeMm/1000) · rpmLimitRpm / 60
```

Acima de 25 m/s: WARNING `MEAN_PISTON_SPEED_HIGH`; acima de 28 m/s: WARNING reforçado
(risco `critical` no resumo) — valores `TODO_BALANCEAMENTO` em `MINIMUM_LIMITS`.

### 7.3 Taxa de compressão estimada (quando houver volumes)

```
VsCc        = volumePorCilindroCc                          (volume varrido)
VgasketCc   = (π/4) · boreMm² · gasketThicknessMm / 1000
VdeckCc     = (π/4) · boreMm² · deckClearanceMm / 1000      (+ abaixo do topo; − acima)
VcCc        = headChamberVolumeCcPerCylinder + VgasketCc + VdeckCc − pistonCrownVolumeCc
              (convenção: pistonCrownVolumeCc > 0 = cova/dished; < 0 = domo/domed)
compressionRatioEstimated = (VsCc + VcCc) / VcCc
```

Se qualquer volume necessário faltar no catálogo: `compressionRatioEstimated = null` e a
validação cai na faixa alvo (§3.5) + WARNING `PART_ATTRIBUTE_MISSING`. A razão alvo do jogador
deve ser alcançável com as peças (C6) dentro de tolerância de catálogo `TODO_BALANCEAMENTO`.

### 7.4 Massa total e overlap

- `totalEngineMassKg`: soma das `massKg` das instâncias instaladas, **na ordem fixa**
  (slot → banco → cilindro → id). Ordem diferente = soma diferente em ponto flutuante (§8).
- `camOverlapDegCrank`: `null` no MVP (ver §6.4).

---

## 8. Invariantes de determinismo (obrigatórias para rf-sim)

| # | Invariante | Como se cumpre |
|---|---|---|
| D1 | **Sem RNG** na sim/validação/montagem. | Proibidos `Math.random`, embaralhamentos, sorteios. IDs vêm de contador persistido (§3.1). |
| D2 | **Sem relógio de parede.** | Proibidos `Date.now`, `performance.now`, `new Date()` no caminho de sim/validação. Tempo é `tick` (60 Hz, `src/core/tick.ts`) + segundos acumulados por tick fixo. |
| D3 | **Tick fixo único.** | Todo passo usa `stepSeconds = 1/60` constante. Nunca `dt` variável de frame. Acumulador de frame só decide *quantos* ticks rodar. |
| D4 | **Validação é função pura** de (`EngineSpec` + catálogo + estado de montagem). | Sem leitura de ambiente, sem globais mutáveis, sem ordem de inserção de `Map`/`Object` como fonte de decisão. |
| D5 | **Ordem de iteração fixa.** | Peças/issues/eventos percorridos em ordem ordenada (slot, banco, cilindro, id; issues: severidade→código→caminho). Somas (§7.4) nessa ordem. |
| D6 | **Snapshot no ato.** | Torque/folga aplicados gravam snapshot (`appliedTorques`, `measuredClearancesMm`) com o `tick`. Mudança posterior exige rework (§5.2). |
| D7 | **Mesma save = mesmo futuro.** | Carregar um save e reexecutar a mesma sequência de decisões/ticks produz estado byte-equivalente nos campos de sim (testado em `ENG-T01/T02`). |
| D8 | **Sem ponto flutuante "criativo".** | Operações em ordem fixa; comparações de limiar com `>=`/`>` documentadas por regra (§9); epsilon só se declarado em constante (`conditionComparisonEpsilonSec = 0` no MVP). |
| D9 | **Saúde monotônica.** | `healthPercent` nunca aumenta sozinha; só `assemblyDamage` a reduz na Oficina; reparo/substituição é ação explícita do jogador (trocar peça), nunca regeneração oculta. |
| D10 | **Log completo.** | Todo dano/falha emite `FailureEvent` com leitura causadora, limiar, regra, tick e etapa/contexto (§9.3). Evento sem leitura é bug de sim. |
| D11 | **Texto fora da sim.** | A sim emite códigos + parâmetros; PT-BR final é de `rf-copy`. Nenhuma decisão usa texto traduzido. |
| D12 | **Falha = limiar × duração.** | Condição contínua só vira falha após `FAILURE_CONDITION_DURATIONS_SEC` acumulados (temporizador por regra no estado). Sem "chance por tick". |

Violação de D1–D12 é bug bloqueante (revisão `rf-review` + testes `rf-tests`).

---

## 9. Modelo de falha/risco determinístico

### 9.1 Como o estado evolui (esqueleto; coeficientes são F2)

Na Oficina F1, a única mutação de vida é o **dano de montagem** (§5.1). O desgaste em
operação (dyno/corrida) usa, a partir de F2, a forma funcional:

```
wearRatePorTick = baseRegra · f(carga, rpm, temperatura, vibração, lubrificação, atritoRosca, tempoForaDeSpec)
health(t+1)     = max(0, health(t) − wearRatePorTick)     // por tick fixo, ordem D5
```

com `tempoForaDeSpec` medido em ticks/segundos de sim nos temporizadores de regra (§9.2).
Os coeficientes são `TODO_BALANCEAMENTO` e mudam **só** com revisão desta spec + testes
golden novos. O F1 já tipa tudo que essa fórmula consome (`PartRuntimeState`, temporizadores).

**Quebra (definição):** `healthPercent <= 0` **OU** temporizador de regra ≥ duração mínima
com a condição ainda ativa (§9.2) **OU** condição imediata (duração 0: torque extremo na
montagem, contato pistão–válvula).

### 9.2 Regras de falha/risco (limiar × duração × leitura × efeito)

Leituras em itálico são inputs/valores já existentes no F1; as demais são leituras de
F2/F4 tipadas nos contratos. Limiares dinâmicos completos (ex.: pressão mínima de óleo em
função de rpm) são `TODO_BALANCEAMENTO F2` — os IDs, durações e efeitos abaixo são o contrato.

| Regra (`FailureRuleId`) | Condição/limiar (determinístico) | Duração mín. | Leitura causadora no log | Efeito principal |
|---|---|---|---|---|
| `ASSEMBLY_TORQUE_EXTREME` | Torque no ato da etapa fora de `[hardMin, hardMax]` da junta | 0 (imediato) | `targetNm` aplicado vs. faixa hard | dano de montagem na(s) peça(s) da junta; etapa não conclui |
| `HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP` | Torque do cabeçote fora da hard range (ou espessura de junta fora) | 0 na montagem; em op. F2 | Nm / mm | `head-gasket-blowout`, `coolant-leak`, perda de potência |
| `ROD_BOLT_LOOSE_GENERATES_BEARING_DAMAGE` | Torque de biela abaixo do hard mínimo → folga/vibração anormal em F2 | 0 (risco F1; dano em F2) | Nm de biela | `bearing-damage`, `vibration-increase`, `power-loss` |
| `OIL_PRESSURE_LOW_BEARING_STARVATION` | Pressão de óleo abaixo do mínimo (função de rpm em F2) | 2,0 s `TODO` | bar de óleo + rpm | `bearing-damage` → `engine-seizure` |
| `OVERSPEED_VALVE_AND_ROD_DAMAGE` | rpm acima do limitador/`maxRpm` da peça mais fraca | 0,5 s `TODO` | rpm vs. `maxRpm` | `valve-damage`, `bearing-damage` |
| `VALVE_FLOAT_SPRING_INSUFFICIENT` | Pressão de mola abaixo do mínimo p/ rpm/lift, ou bind atingido | 1,0 s `TODO` | N de mola / mm de bind | `valve-damage`, `power-loss` |
| `DETONATION_PISTON_RING_DAMAGE` | Indicador de detonação ≥ 1 (avanço×boost×CR×AFR×temp. — F2) | 1,0 s `TODO` | indicador + avanço/AFR/boost | `piston-damage`, `power-loss`, superaquecimento |
| `OVERHEAT_HEAD_GASKET_FAILURE` | Água/óleo acima do crítico de peça (`maxTemperatureC`) | 10,0 s `TODO` | °C vs. limite | `head-gasket-blowout`, `overheating`, `engine-stopped` |
| `RING_BUTT_SEIZURE` | Abertura do anel < mínimo derivado do bore ao aquecer | 3,0 s `TODO` | abertura mm vs. mínimo×bore | `piston-damage` (risco de cilindro), `power-loss` |
| `PISTON_BORE_SCORING` | Folga pistão–cilindro abaixo do mínimo a quente / superaquecimento local | 5,0 s `TODO` | folga mm / °C | `piston-damage`, `power-loss` |
| `TURBO_OVERBOOST_OR_OVERSPEED` | Boost acima da proteção/limite de peça ou rotação do turbo acima do máximo | 1,0 s `TODO` | bar abs / rpm do turbo | `turbo-damage`, `power-loss`, `engine-stopped` |
| `PISTON_VALVE_CONTACT` | Folga pistão–válvula < `pistonValveContactMm` | 0 | folga mm | `valve-damage`, `piston-damage` (contato determinístico) |

Exemplos do plano, cobertos: biela frouxa (§6.1), mistura pobre + avanço/boost
(detonação), potência sem arrefecimento (junta/superaquecimento).

### 9.3 Formato obrigatório do log de causa

Todo evento (`FailureEvent`/`CauseLogEntry`) carrega: **o que quebrou** (`whatBroke` + `partId`/`slot`),
**por quê** (`ruleId`), **leitura que causou** (`causingReading`: métrica, valor, unidade, limiar,
comparador) e **tick/etapa** (`tick` + `stepId` ou `context`). Exemplo de leitura para o jogador
(texto final de `rf-copy`, estrutura da sim):

> `Bronzina de biela do cilindro 3 fundiu — pressão de óleo 1,2 bar (mínimo 3,0 bar a 8000 rpm)
> sustentada por 2,0 s contínuos. Tick 48210, contexto dyno.`

Evento de Oficina (exemplo): torque de biela 28 Nm aplicado na etapa `03-piston-rod-subassembly`
(faixa hard 32–78 Nm) → dano de montagem registrado na bronzina de biela, etapa não concluída.

---

## 10. Saídas para Oficina/UI (o que `rf-ui` exibe — sem inventar sim)

A UI consome `EngineAssemblyState` + `ValidationResult`. Textos PT-BR finais: `rf-copy`
(códigos estáveis em `ValidationIssueCode`/`FailureRuleId`).

### 10.1 Resumo do motor (cabeçalho)

| Exibir | Fonte |
|---|---|
| Layout (1.5 turbo / 3.0 aspirado), configuração, cilindros | `EngineSpec` |
| Cilindrada derivada (cc e L) + selo OK/WARNING/ERROR vs. regulamento | `EngineDerivedMetrics.displacementCc` + issue `DISPLACEMENT_*` |
| Bore × stroke (mm), razão bore/stroke | `EngineSpec` + derivados |
| Compressão alvo e **estimada** (ou "—" se faltar volume) | `adjustments.compression` + `compressionRatioEstimated` |
| Limitador (rpm) + velocidade média do pistão no limitador | `rpmLimitRpm` + derivado (§7.2) |
| Boost alvo/proteção (só turbo) | `adjustments.turbo` |
| Massa total do motor montado (ou parcial "—") | `totalEngineMassKg` |
| **Estado geral de risco** (OK/atenção/risco/crítico) | `ValidationResult.risk.overall` |
| Botão Dyno **desabilitado** se `!canStartDyno` (com motivo pelos issues) | `ValidationResult` |

### 10.2 Por etapa e por peça

- **Checklist das 12 etapas** (`ASSEMBLY_STEPS`): concluída / atual / pendente / **rework exigido**; só avança na ordem.
- **Card por slot/peça:** nome, material, massa, saúde (% com barra), `assemblyDamagePercent`,
  condição, horas/ciclos (`0` na Oficina — exibir "0 h" ou "novo", nunca inventar), folgas
  alvo × medidas, limites da peça quando declarados.
- **Sem leituras de operação antes do dyno:** temperatura/pressão/vibração de runtime = `null` →
  UI mostra `—` / "não operado". É proibido desenhar telemetria falsa na Oficina.
- **Compatibilidade:** selo por slot (compatível/incompatível/faltante) a partir de
  `missingSlots`/`incompatibleSlots` + issues do slot.

### 10.3 Alertas por limite

- Lista de `ValidationResult.issues` **na ordem obrigatória** (error → warning → info; código;
  caminho), agrupada por `system`, desabilitando sempre que aplicável o slider causador.
- Sliders de ajuste mostram a **faixa segura sobre as constantes** (`ADJUSTMENT_RANGES`) —
  a UI não redesenha faixas próprias nem arredonda limites de forma que mude a classificação.
- Logs de causa (dano de montagem e, em F2/F4, falhas) em ordem de `tick`, sempre expansíveis
  com a leitura causadora (§9.3).

---

## 11. Notas para `rf-tests` (casos obrigatórios)

Padrão: asserções por **código de issue/regra e valores numéricos**, nunca por texto PT-BR.
`TODO_BALANCEAMENTO` exige testes golden atualizados no mesmo PR da calibração.

| ID | Caso | Esperado (determinístico) |
|---|---|---|
| ENG-T01 | Repetibilidade: mesma `EngineSpec`+decisões, validar/montar 2× do zero | `ValidationResult` e estado finais idênticos campo a campo |
| ENG-T02 | Save/load no meio da montagem, continuar com mesma sequência | Idêntico a não salvar (D7) |
| ENG-T03 | Cilindrada derivada: bore/stroke/cilindros conhecidos | `displacementCc` confere com §7.1 (tolerância zero além do float) |
| ENG-T04 | Cilindrada 1 cc acima do teto (1500/3000) | ERROR `DISPLACEMENT_OVER_REGULATION`, `valid=false` |
| ENG-T05 | Cilindrada abaixo do piso competitivo | WARNING, continua válido |
| ENG-T06 | Matriz §3.2: 5 cilindros; V4; boxer (se a UI oferecer) | ERROR de contagem/configuração |
| ENG-T07 | Torque de biela **abaixo do hard mínimo** na etapa 3 | Dano de montagem > 0, evento `ASSEMBLY_TORQUE_EXTREME` com leitura, etapa não conclui |
| ENG-T08 | Torque de biela **entre safe e hard** | WARNING de risco, dano de montagem 0, válido |
| ENG-T09 | Torque de cabeçote acima do hard máximo | ERROR + dano `HEAD_GASKET_...` na montagem |
| ENG-T10 | Folga principal abaixo do mínimo / acima do máximo | WARNING/ERROR conforme hard; health intacta sem dano de torque |
| ENG-T11 | Abertura do anel pequena demais para o bore escolhido | ERROR `RING_GAP_TOO_SMALL_FOR_BORE` |
| ENG-T12 | Avanço do comando nos limites ±12° (hard) e além | ±12 aceito (com warning fora de ±6); além = ERROR |
| ENG-T13 | Lash frio fora da faixa segura | WARNING; abaixo do hard mínimo = ERROR |
| ENG-T14 | Pressão de mola baixa demais p/ o limitador + lift altos | WARNING/ERROR `VALVE_SPRING_COIL_BIND_RISK` ou faixa (conforme dados de bind) |
| ENG-T15 | Turbo: boost alvo > proteção; wastegate muito abaixo do alvo | ERROR/WARNING `WASTEGATE_BOOST_MISMATCH` conforme §6.6 |
| ENG-T16 | NA com slot/campos de turbo | ERROR `FORBIDDEN_...` + `TURBO_FIELDS_FORBIDDEN...` |
| ENG-T17 | Turbo sem intercooler | ERROR `MISSING_PART_SLOT` |
| ENG-T18 | Peça de 6 cilindros num motor de 8 (e vice-versa) | ERROR `PART_INCOMPATIBLE_CYLINDERS`, slot em `incompatibleSlots` |
| ENG-T19 | `rpmLimitRpm` acima do `maxRpm` da peça mais fraca | ERROR `PART_LIMIT_EXCEEDED_BY_ADJUSTMENT` |
| ENG-T20 | Compressão alvo inalcançável com câmara/junta/pistão | ERROR `COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS` (ou WARNING se volume faltar) |
| ENG-T21 | Mudar torque após concluir a etapa | Etapa em `reworkRequiredSteps`, `canStartDyno=false`, dano anterior preservado |
| ENG-T22 | Ordem de issues e de soma de massa | Ordenação §6/§7.4 estável entre execuções (D5) |
| ENG-T23 | Saúde nunca sobe sozinha; dano nunca deixa health < 0 | Invariante D9 em sequência aleatória-de-teste? **Não** — sequência fixa escrita no teste |
| ENG-T24 | Todo `FailureEvent` tem leitura causadora, regra, tick e etapa/contexto | Varredura estrutural (D10) |

Casos F2 futuros (só registrar, não implementar no F1): avanço excessivo → detonação;
boost acima do limite → falha do turbo; óleo baixo sustentado → bronzina; superaquecimento
sustentado → junta. Os IDs/limiares já estão contratados (§9.2) para esses testes não
precisarem de novo desenho.

---

## 12. Fora do F1 (explicitamente registrado)

| Item | Fase dona | Por que está fora |
|---|---|---|
| Curvas HP/torque, pull/sustentado, mapas seguros vs. agressivos | F2 dyno | Exige modelo termodinâmico/dinâmico que o F1 só prepara (tipos/leitura). |
| Desgaste em operação, temporizadores de falha contínua, detonação calculada | F2/F4 | §9.2 contrata regras; coeficientes e integração são do dyno/corrida. |
| Batida determinística, corrida, ritmo/boost em corrida, pontos | F4 | Plano: corrida é a última fase do MVP; motor F1 é pré-requisito, não parte dela. |
| Preço/tempo de fabricação, P&D, materiais desbloqueáveis, staff | F3 | Catálogo F1 tem só taxonomia/limites; economia não entra na Oficina do F1. |
| Chassi, aero, freios, suspensão, câmbio | F3+ | Plano §2: módulos de carro são fase própria. |
| Reabastecimento, tanque, estratégia de pit | F4 (sem reabastecer) | Regra travada: sem reabastecimento durante a corrida. |
| VTEC / comando variável, ECU moderna, híbrido, ERS | — | Não é tecnologia de F1 1985 (plano). Não adicionar nem como "upgrade". |
| Boxer, 5 cilindros, >12 cilindros, 2/5 válvulas por cilindro, DOHC duplo por banco | — (revisão de spec) | Envelope MVP §3.2/§4.1; ampliar exige nova spec de catálogo/validação. |
| Pistões/válvulas mistos por cilindro, rebuild parcial por cilindro | — (revisão) | Uniformidade §4.3 é simplificação deliberada do MVP. |
| Dirigir o carro, multiplayer, 3D, licença oficial/marcas reais | — | Produto travado: só gestão, nomes genéricos. |

---

## 13. Handoff (checklist de integração)

1. **rf-sim:** copiar `f1-engine-contracts.ts` para `src/sim/` (sem lógica no arquivo de
   contrato), implementar validação pura (D4) + montagem/etapas + dano §5.1; popular
   `src/data/parts.json` a partir de `PartDefinition` (valores `TODO_BALANCEAMENTO` marcados).
2. **rf-ui:** Oficina consome só §10; faixas dos sliders vêm das constantes, nunca de CSS/texto.
3. **rf-tests:** §11 na íntegra antes de considerar o F1 pronto; repetibilidade (T01/T02) é gate.
4. **rf-review:** verificar D1–D12, log de causa e ausência de HP/torque inventado no F1.
5. **Calibração:** qualquer mudança em faixa/limiar toca **spec + contrato + golden tests**
   no mesmo passo. Valor `TODO_BALANCEAMENTO` alterado sem isso é rejeitado na revisão.

*Fim da spec F1. Decisões de produto fora do plano devem parar e voltar ao orquestrador.*
