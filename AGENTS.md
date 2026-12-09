# Racing Forge — Instruções do Projeto

## Plano (fonte de verdade)
- `Racing-Forge-plano-execucao.txt` / `.pdf` na raiz do projeto. Siga o plano; não tome decisões de produto fora dele.

## Produto (travado)
- Nome: **Racing Forge**. Plataforma: Web (Vite + TypeScript + Canvas 2D).
- Era inicial 1985: motor **1.5L turbo** ou **3.0L aspirado** (config/cilindros/cilindrada escolhidos pelo jogador). **Sem reabastecimento**. Pontos 9-6-4-3-2-1. Câmbio manual, eletrônica limitada. Sem licença oficial.
- Modo: **somente gestão/estratégia** (sem dirigir).
- **Regra de ouro (determinismo):** ZERO aleatoriedade em física, desgaste, falhas e batidas. Mesmas entradas + mesmas decisões + mesmos ticks = mesmo resultado. Falha/batida só por LIMITE/CONDIÇÃO atingida, com log: "o que quebrou / por quê / leitura que causou". Sem RNG.
- Ajustes realistas de época (avanço de comando em °, lash, etc.). **Sem VTEC**. **Sem Grok** (indisponível).
- UI/design: **pen.dev** (MCP pencil) para telas/ícones; gráficos dinâmicos (HP/torque/telemetria/timing) em Canvas/SVG no código.

## Divisão de modelos (usar o agente certo)
- `rf-arq` (muse-ember-1.1-free#xhigh): arquitetura/spec da simulação determinística.
- `rf-sim` (muse-ember-1.1-free#high): implementação core `src/sim/*`, `src/core/*`, `src/data/*`.
- `rf-ui` (seaglass-alpha-free#high): UI/Canvas `src/ui/*` seguindo design do pen.dev.
- `rf-scaffold` (deepseek-v4.1-flash-free): boilerplate/config/stubs.
- `rf-formulas` (subq-savant-1.4-free#high, beta): propostas de fórmulas — **SEMPRE revisar antes de integrar**.
- `rf-review` (seaglass-alpha-free#high): revisão de bugs/determinismo/aderência.
- `rf-tests` (deepseek-v4.1-flash-free): testes de repetibilidade/limites/economia/pontos.
- `rf-copy` (mimo-v2.6-flash-free): microtextos PT-BR.
- `rf-vision` (nemotron-3.5-super-vl-free): análise de screenshots/frames do usuário.

## Regras de execução
- Cada agente faz SOMENTE sua função (ver `opencode.jsonc` / `.opencode/agents/*`).
- Paralelo só em tarefas independentes; **nunca dois agentes no mesmo arquivo**.
- Tarefa crítica de simulação: implementar + revisar com outro modelo + teste de determinismo.
- Em dúvida, parar e registrar — não decidir produto fora do plano.