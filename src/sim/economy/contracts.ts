/**
 * Racing Forge — F3 Economia / Staff / P&D 1985: contratos de dados (referência para rf-sim/rf-ui).
 *
 * FONTES: `Racing-Forge-plano-execucao.txt` (F3) + `docs/f3-economy-spec.md` + contratos F1/F2.
 * ESCOPO: SOMENTE tipos, interfaces e constantes/tabelas de contrato.
 *   - Sem lógica de simulação/economia, sem funções de cálculo, sem UI.
 *   - rf-sim copia este arquivo para `src/sim/economy/contracts.ts` e troca o import
 *     dos tipos F1 abaixo para o caminho relativo correto a partir de src/.
 *   - `TODO_BALANCEAMENTO`: estimativa inicial a calibrar (revisão do orquestrador);
 *     mudar qualquer valor exige spec + contrato + testes golden no mesmo passo.
 *
 * REGRA DE OURO (determinismo): dinheiro é INTEIRO em USD (`*Usd`), percentuais são
 * basis points inteiros (`*Bp`, 10000 = 100%), tempo de economia é a SEMANA inteira
 * (`weekIndex`). Nenhum campo usa RNG, relógio ou float monetário (spec §0 M1/M2).
 * rf-sim deve embutir `EconomyState` em `GameState` incrementando `SCHEMA_VERSION`
 * e tratar `cashBalanceUsd` como fonte única do saldo (spec §0 M8 / §10.4).
 */
import type {
  CausingReading,
  FailureRuleId,
  PartMaterial,
  PartSlotId,
} from '../engine/contracts';

/** Versão do contrato de economia (F3). Incrementar junto com a spec. */
export const ECONOMY_CONTRACT_VERSION = 1;

/** Era inicial travada no plano. */
export const ECONOMY_ERA_YEAR = 1985;

/**
 * Pontuação da era (top 6). DEVE ser idêntica a `POINTS_TOP6` em `src/core/state.ts`.
 * Pontos NÃO são dólares: prêmio usa `RACE_PRIZE_USD_BY_POSITION` (spec §6.1).
 */
export const ECONOMY_POINTS_TOP6 = [9, 6, 4, 3, 2, 1] as const;

// ---------------------------------------------------------------------------
// 1) Fundamentos: dinheiro, semana, ledger
// ---------------------------------------------------------------------------

/** Saldo inicial da equipe (USD inteiro). TODO_BALANCEAMENTO */
export const INITIAL_BALANCE_USD = 2500000;

/** Maior valor de bônus temporal (bp) — tetos aplicados antes de arredondar (spec §7.4/§8.2). */
export const MAX_RND_TIME_BONUS_BP = 2500; // TODO_BALANCEAMENTO (25%)
export const MAX_MANUFACTURING_BONUS_BP = 2000; // TODO_BALANCEAMENTO (20%)

/** Causas fechadas de lançamento no ledger (spec §2.3). Texto PT-BR é de rf-copy. */
export type LedgerCauseCode =
  | 'initial-funding' // crédito de fundação (seq 1; omitido se INITIAL_BALANCE_USD = 0)
  | 'salary-staff-weekly' // C2
  | 'salary-driver-weekly' // C2
  | 'facility-weekly' // C3
  | 'logistics-weekly' // C3
  | 'admin-weekly' // C3
  | 'signing-fee' // contratação (staff ou piloto; refId = contractId)
  | 'severance' // rescisão (refId = contractId)
  | 'rnd-project-start' // upfront (refId = instanceId)
  | 'manufacturing-order' // upfront (refId = orderId)
  | 'race-entry-fee' // booking F4, por carro
  | 'race-consumables' // booking F4, quantia de F4 (spec §5.2)
  | 'race-prize' // booking F4, por carro pontuado/pago
  | 'sponsor-base-weekly' // C1
  | 'sponsor-per-race' // booking F4, por acordo
  | 'sponsor-objective' // booking F4/F5, um por objetivo cumprido
  | 'championship-prize' // booking F5, uma vez por temporada
  | 'repair-damage' // pagamento de DamageAssessment (spec §9.2)
  | 'dyno-test'; // custo de bancada F2 (spec §5.3, opcional)

/**
 * Lançamento imutável do ledger (spec §2.3).
 * `amountUsd` é COM sinal (crédito +, débito −), inteiro e ≠ 0.
 * Invariante: `cashBalanceUsd == Σ amountUsd` (M3). O funding inicial (quando > 0) já entra como `initial-funding` (seq=1) no ledger; não somar `initialBalanceUsd` novamente.
 */
export interface LedgerEntry {
  /** Determinístico: `ledger-${seq}` a partir de `EconomyState.nextLedgerSeq`. */
  id: string;
  /** Estritamente crescente a partir de 1, sem buracos. */
  seq: number;
  amountUsd: number;
  /** Saldo imediatamente após este lançamento. */
  balanceAfterUsd: number;
  /** Semana fechada `W` nos lançamentos de fechamento; semana corrente nos imediatos. */
  weekIndex: number;
  /** Tick global (60 Hz) no ato — carimbo apenas; nunca entra em conta (M2). */
  tick: number;
  causeCode: LedgerCauseCode;
  /** ID da entidade causadora (contrato, projeto, pedido, acordo, booking, avaliação…). */
  refId: string;
  /** Parâmetros estruturados p/ rf-copy (posição, ruleId, leitura…); a sim não usa texto. */
  causeParams: Record<string, number | string | boolean | null>;
}

/** Resumo de um `closeWeek` (spec §2.2 C7). Derivado do ledger, gravado no estado. */
export interface WeekCloseSummary {
  closedWeekIndex: number; // W fechada
  firstLedgerSeq: number | null; // null se nenhum lançamento na semana
  lastLedgerSeq: number | null;
  /** Totais com sinal por causa na semana (somente causas com lançamento). */
  totalByCauseUsd: Partial<Record<LedgerCauseCode, number>>;
}

// ---------------------------------------------------------------------------
// 2) Custos fixos / receitas: tabelas base do MVP (TODO_BALANCEAMENTO)
// ---------------------------------------------------------------------------

/** Componentes fixos semanais (spec §5.1) — debitados em C3, nesta ordem. */
export const WEEKLY_FIXED_COSTS_USD = {
  facilityUsdPerWeek: 9000, // instalação/manutenção da fábrica
  logisticsUsdPerWeek: 6000, // transporte/logística de base
  adminUsdPerWeek: 3000, // administração/seguros/taxa base
} as const;

/** Taxa de entrada por carro inscrito numa rodada (spec §5.2). */
export const RACE_ENTRY_FEE_USD_PER_CAR = 8000; // TODO_BALANCEAMENTO

/**
 * Prêmio por corrida em USD, índice = posição − 1 (top 6).
 * Posição 7+ e DNF (`finishPosition = null`): 0, sem lançamento.
 */
export const RACE_PRIZE_USD_BY_POSITION: readonly number[] = [
  150000, // 1º
  90000, // 2º
  60000, // 3º
  40000, // 4º
  25000, // 5º
  15000, // 6º
] as const; // TODO_BALANCEAMENTO (spec §6.1)

/** Prêmio de campeonato (construtores) em USD, índice = posição final − 1 (1–8). Booking F5. */
export const CHAMPIONSHIP_PRIZE_USD_BY_POSITION: readonly number[] = [
  600000, 400000, 250000, 150000, 100000, 60000, 30000, 15000,
] as const; // TODO_BALANCEAMENTO (spec §6.1/§10.3)

/** Custo de bancada do dyno por hora de simulação (60 Hz × 3600 = 216000 ticks/h). */
export const DYNO_COST_PER_HOUR_USD = 2500; // TODO_BALANCEAMENTO (spec §5.3)
export const DYNO_TICKS_PER_HOUR_AT_60HZ = 216000;

// ---------------------------------------------------------------------------
// 3) Pessoas: papéis, faixas salariais, contratos
// ---------------------------------------------------------------------------

/** Papéis de staff do MVP (spec §3.1). Papéis além destes: fora do F3 (§13). */
export type StaffRole = 'engineering-chief' | 'mechanic' | 'strategist' | 'aerodynamicist';

/** Capacidades simultâneas por papel (spec §3.1). */
export const MAX_ACTIVE_MECHANICS = 4; // TODO_BALANCEAMENTO
/** Papéis únicos: no máximo 1 ativo de cada (engineering-chief, strategist, aerodynamicist). */
export const UNIQUE_STAFF_ROLES: readonly StaffRole[] = [
  'engineering-chief',
  'strategist',
  'aerodynamicist',
] as const;

/** Exatamente 2 vagas de piloto (spec §4.1). */
export const MAX_DRIVERS = 2;

export const STAFF_SKILL_LEVEL_MIN = 1;
export const STAFF_SKILL_LEVEL_MAX = 5;

/** Faixas de sanidade salarial semanal (USD) das ofertas de catálogo. TODO_BALANCEAMENTO */
export const STAFF_WEEKLY_SALARY_RANGES_USD: Readonly<Record<StaffRole, { min: number; max: number }>> = {
  'engineering-chief': { min: 1800, max: 3500 },
  mechanic: { min: 700, max: 1400 },
  strategist: { min: 1200, max: 2500 },
  aerodynamicist: { min: 1500, max: 3000 },
} as const;

/** Faixa de sanidade salarial semanal de piloto (USD). TODO_BALANCEAMENTO */
export const DRIVER_WEEKLY_SALARY_RANGE_USD = { min: 2500, max: 18000 } as const;

/** Semanas de rescisão típicas por tipo de contrato (dado da oferta pode declarar outro). */
export const DEFAULT_SEVERANCE_WEEKS = { staff: 1, driver: 2 } as const; // TODO_BALANCEAMENTO

export type PersonKind = 'staff' | 'driver';

/**
 * Contrato de pessoa (staff ou piloto) — spec §3.4/§4.3.
 * Ativo durante a semana `W` ⇔ `startWeekIndex ≤ W < endWeekIndexExclusive`, status
 * `active` no fechamento. Terminação antes do fechamento suprime o salário da semana.
 */
export interface Contract {
  id: string; // determinístico: contador `nextContractSeq`
  personId: string;
  kind: PersonKind;
  /** Papel (staff) ou índice da vaga 0–1 (piloto, com `driverIndex`). */
  role: StaffRole | null;
  driverIndex: 0 | 1 | null;
  weeklySalaryUsd: number; // inteiro ≥ 0
  signingFeeUsd: number; // inteiro ≥ 0, debitado no ato se > 0
  severanceWeeks: number; // inteiro ≥ 0; rescisão = severanceWeeks × weeklySalaryUsd
  startWeekIndex: number; // inclusivo
  endWeekIndexExclusive: number; // start + durationWeeks
  status: 'active' | 'terminated' | 'expired';
  endedWeekIndex: number | null; // semana da terminação/expiração efetiva, null se active
}

/** Membro de staff (pessoa + papel/nível). Salário vive no contrato, não aqui. */
export interface StaffMember {
  id: string; // determinístico: contador `nextPersonSeq` (compartilhado com pilotos)
  namePtBr: string; // nome fictício genérico de catálogo (spec §1)
  role: StaffRole;
  skillLevel: number; // 1..5
  contractId: string | null; // null = sem contrato ativo (histórico/vaga)
  hiredWeekIndex: number | null;
}

/**
 * Atributos de piloto 0–100 (spec §4.2) — PARÂMETROS para F4; a F3 não aplica efeito
 * de corrida. Imutáveis durante o contrato no MVP.
 */
export interface DriverAttributes {
  pace: number; // ritmo
  consistency: number; // consistência (limiar determinístico de F4, sem rolagem)
  tyreManagement: number; // gestão de pneus
  aggression: number; // agressividade
  technicalFeedback: number; // feedback técnico (acerto em treino, F4)
}

/** Piloto (pessoa + atributos). Moral: fora do MVP F3 (spec §4.2/§13). */
export interface Driver {
  id: string; // determinístico: contador `nextPersonSeq`
  namePtBr: string;
  driverIndex: 0 | 1;
  attributes: DriverAttributes;
  contractId: string | null;
  hiredWeekIndex: number | null;
}

/**
 * Snapshot derivado do elenco ativo p/ consumidores (spec §3.3).
 * `null` = vaga vazia (nível efetivo 0 nos cálculos de bônus).
 */
export interface StaffEffectSnapshot {
  chiefSkillLevel: number | null;
  mechanicCount: number;
  bestMechanicSkillLevel: number | null;
  averageMechanicSkillLevel01: number; // (média dos níveis) / 5; 0 sem mecânico — parâmetro p/ F4 (pit)
  strategistSkillLevel: number | null; // consumido por F4 (spec §3.3)
  aeroSkillLevel: number | null;
  /** Bônus temporal de P&D com o elenco ATUAL (projeção; o congelado no ato é o que vale — M5). */
  rndTimeBonusBp: number;
  /** Bônus temporal de fabricação com o elenco atual (projeção; idem). */
  manufacturingTimeBonusBp: number;
}

// ---------------------------------------------------------------------------
// 4) Patrocinadores
// ---------------------------------------------------------------------------

/** Máximo de acordos ativos simultâneos. TODO_BALANCEAMENTO */
export const MAX_ACTIVE_SPONSOR_DEALS = 2;

/** Objetivos determinísticos de patrocínio (spec §6.2) — união por `kind`. */
export type SponsorObjective =
  | {
      kind: 'finish-position-at-or-better';
      targetPosition: number; // 1..6
      bonusUsd: number;
    }
  | {
      kind: 'points-in-round-at-least';
      targetPoints: number; // ≥ 0; conferido contra POINTS_TOP6 no booking
      bonusUsd: number;
    }
  | {
      kind: 'all-cars-finish';
      bonusUsd: number;
    }
  | {
      kind: 'championship-position-at-or-better'; // só no booking F5
      targetPosition: number; // 1..8
      bonusUsd: number;
    };

/** Acordo de patrocínio. Vigência nos mesmos moldes de `Contract` (spec §6.2). */
export interface SponsorDeal {
  id: string; // determinístico: contador `nextSponsorSeq`
  namePtBr: string; // patrocinador fictício genérico, sem marca real
  weeklyBaseUsd: number; // pago em C1 enquanto ativo
  perRaceUsd: number; // pago por rodada disputada (por equipe), no booking
  objectives: SponsorObjective[];
  startWeekIndex: number;
  endWeekIndexExclusive: number;
  status: 'active' | 'expired' | 'terminated';
  endedWeekIndex: number | null;
}

// ---------------------------------------------------------------------------
// 5) P&D: definições, instâncias, bônus de tempo
// ---------------------------------------------------------------------------

/** Categorias de projeto do MVP (spec §7.1). Sem VTEC/variável — fora da era (§13). */
export type RnDCategory = 'material' | 'part' | 'manufacturing' | 'setup' | 'chassis-aero';

/** Definição de catálogo de projeto (dado de rf-sim; semente MVP abaixo). */
export interface RnDProjectDefinition {
  id: string; // estável de catálogo
  namePtBr: string;
  category: RnDCategory;
  costUsd: number; // inteiro > 0, pago upfront no início
  baseDurationWeeks: number; // inteiro ≥ 1 (antes do bônus de staff)
  requiredProjectIds: readonly string[]; // todos `completed`
  requiredCapabilityIds: readonly string[]; // capacidades já desbloqueadas
  unlockedPartDefinitionIds: readonly string[]; // `PartDefinition.id` (F1) a liberar
  unlockedMaterialIds: readonly PartMaterial[]; // taxonomia F1
  unlockedCapabilityIds: readonly string[]; // ex.: 'precision-machining'
  unlockedCarModuleDefinitionIds: readonly string[]; // módulos futuros; [] no MVP
}

/**
 * Instância persistida de projeto. Ausência de registro = não iniciado.
 * `costUsd`/`durationWeeks` são o snapshot congelado no início (M5/spec §7.2).
 */
export interface RnDProjectInstance {
  id: string; // determinístico: contador `nextRnDInstanceSeq`
  projectId: string; // = RnDProjectDefinition.id
  status: 'in-progress' | 'completed' | 'cancelled';
  costUsd: number;
  durationWeeks: number; // efetiva (congelada)
  weeksRemaining: number; // inteiro ≥ 0; decrementa em C4
  startedSeq: number; // ordem de início (desempate determinístico em C4)
  startedWeekIndex: number;
  completedWeekIndex: number | null;
}

/** Disponibilidade DERIVADA (função pura de rf-sim) — o que a UI exibe (spec §7.2). */
export type RnDProjectAvailability =
  | 'locked' // pré-requisito não concluído
  | 'available' // pode iniciar (nunca iniciado ou último registro cancelado)
  | 'in-progress'
  | 'completed';

/** Máximo de projetos em andamento simultâneos. TODO_BALANCEAMENTO */
export const MAX_ACTIVE_RND_PROJECTS = 2;

/** Bônus de tempo de P&D por nível do chefe (índice = nível − 1), em bp. TODO_BALANCEAMENTO */
export const RND_TIME_BONUS_BP_BY_CHIEF_LEVEL: readonly number[] = [0, 500, 1000, 1500, 2000] as const;

/** Bônus extra (bp) de aerodinâmica nível ≥ 3, só p/ categoria `chassis-aero`. TODO_BALANCEAMENTO */
export const RND_AERO_BONUS_BP = 500;
export const RND_AERO_MIN_SKILL_LEVEL = 3;

/**
 * Catálogo-semente MVP de P&D (spec §7.1) — rf-sim pode mover para `src/data/rnd.json`
 * mantendo IDs/valores. IDs de peça nova são referências a definições que rf-sim deve
 * adicionar a `parts.json`; enquanto ausentes, a fabricação responde o gate correspondente.
 */
export const RND_PROJECT_CATALOG_MVP: readonly RnDProjectDefinition[] = [
  {
    id: 'usinagem-precisao',
    namePtBr: 'Usinagem de precisão',
    category: 'manufacturing',
    costUsd: 70000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 2, // TODO_BALANCEAMENTO
    requiredProjectIds: [],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: [],
    unlockedMaterialIds: [],
    unlockedCapabilityIds: ['precision-machining'],
    unlockedCarModuleDefinitionIds: [],
  },
  {
    id: 'biela-titanio',
    namePtBr: 'Bielas de titânio',
    category: 'material',
    costUsd: 120000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 4, // TODO_BALANCEAMENTO
    requiredProjectIds: [],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: ['connecting-rods-titanium'], // rf-sim: adicionar a parts.json
    unlockedMaterialIds: ['titanium'],
    unlockedCapabilityIds: [],
    unlockedCarModuleDefinitionIds: [],
  },
  {
    id: 'pistao-forjado-leve',
    namePtBr: 'Pistões forjados leves',
    category: 'part',
    costUsd: 90000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 3, // TODO_BALANCEAMENTO
    requiredProjectIds: [],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: ['pistons-forged-light'], // rf-sim: adicionar a parts.json
    unlockedMaterialIds: ['forged-aluminium'],
    unlockedCapabilityIds: [],
    unlockedCarModuleDefinitionIds: [],
  },
  {
    id: 'turbo-eficiente',
    namePtBr: 'Turbocompressor eficiente',
    category: 'part',
    costUsd: 140000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 5, // TODO_BALANCEAMENTO
    requiredProjectIds: ['biela-titanio'],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: ['turbocharger-efficient'], // rf-sim: adicionar a parts.json (só turbo-1.5)
    unlockedMaterialIds: [],
    unlockedCapabilityIds: [],
    unlockedCarModuleDefinitionIds: [],
  },
  {
    id: 'intercooler-maior',
    namePtBr: 'Intercooler maior',
    category: 'part',
    costUsd: 75000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 3, // TODO_BALANCEAMENTO
    requiredProjectIds: [],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: ['intercooler-large'], // rf-sim: adicionar a parts.json (só turbo-1.5)
    unlockedMaterialIds: [],
    unlockedCapabilityIds: [],
    unlockedCarModuleDefinitionIds: [],
  },
  {
    id: 'setup-confiavel',
    namePtBr: 'Filosofia de acerto confiável',
    category: 'setup',
    costUsd: 40000, // TODO_BALANCEAMENTO
    baseDurationWeeks: 2, // TODO_BALANCEAMENTO
    requiredProjectIds: [],
    requiredCapabilityIds: [],
    unlockedPartDefinitionIds: [],
    unlockedMaterialIds: [],
    unlockedCapabilityIds: ['setup-reliable-1985'], // perfil consumido por F4
    unlockedCarModuleDefinitionIds: [],
  },
] as const;

// ---------------------------------------------------------------------------
// 6) Fabricação: ofertas e pedidos
// ---------------------------------------------------------------------------

/**
 * Oferta de fabricação por definição de peça (spec §8.1) — dado de rf-sim
 * (`src/data/parts.json` estendido ou `manufacturing.json`). Não duplica
 * atributos físicos: estes vivem em `PartDefinition` (F1).
 */
export interface PartManufacturingOffer {
  partDefinitionId: string; // = PartDefinition.id existente em parts.json
  slot: PartSlotId;
  manufactureCostUsd: number; // inteiro > 0, pago upfront no pedido
  baseBuildWeeks: number; // inteiro ≥ 1
  requiredCapabilityIds: readonly string[];
  requiredProjectIds: readonly string[];
}

/** Pedido persistido. Duração/custo congelados no ato (M5/spec §8.2). */
export interface ManufacturingOrder {
  id: string; // determinístico: contador `nextManufacturingOrderSeq`
  partDefinitionId: string;
  slot: PartSlotId;
  origin: 'manufactured' | 'purchased'; // mesmo custo/tempo no MVP (spec §1/§8.2)
  status: 'in-progress' | 'completed' | 'cancelled';
  costUsd: number;
  durationWeeks: number; // efetiva (congelada)
  weeksRemaining: number;
  placedSeq: number;
  placedWeekIndex: number;
  completedWeekIndex: number | null;
}

/** Máximo de pedidos em andamento simultâneos. TODO_BALANCEAMENTO */
export const MAX_ACTIVE_MANUFACTURING_ORDERS = 3;

/** Bônus de tempo de fabricação por mecânico e pelo melhor nível (bp). TODO_BALANCEAMENTO */
export const MANUFACTURING_BONUS_PER_MECHANIC_BP = 400;
export const MANUFACTURING_BONUS_PER_BEST_LEVEL_ABOVE_1_BP = 400;

/**
 * Ofertas-semente para as definições F1 existentes em `parts.json` (spec §8.1).
 * rf-sim completa/valida o conjunto no dado; peça sem oferta não é fabricável
 * (`PART_DEFINITION_NOT_FOUND`). Valores TODO_BALANCEAMENTO (1 conjunto = uniformidade F1).
 */
export const MANUFACTURING_OFFERS_SEED: readonly PartManufacturingOffer[] = [
  { partDefinitionId: 'block-na-92', slot: 'block', manufactureCostUsd: 60000, baseBuildWeeks: 3, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'block-turbo-90', slot: 'block', manufactureCostUsd: 65000, baseBuildWeeks: 3, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'crankshaft-na-69', slot: 'crankshaft', manufactureCostUsd: 28000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'crankshaft-turbo-58', slot: 'crankshaft', manufactureCostUsd: 30000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'connecting-rods-race', slot: 'connecting-rods', manufactureCostUsd: 14000, baseBuildWeeks: 1, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'pistons-na-92', slot: 'pistons', manufactureCostUsd: 11000, baseBuildWeeks: 1, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'pistons-turbo-90', slot: 'pistons', manufactureCostUsd: 12000, baseBuildWeeks: 1, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'turbocharger-race', slot: 'turbocharger', manufactureCostUsd: 45000, baseBuildWeeks: 2, requiredCapabilityIds: [], requiredProjectIds: [] },
  { partDefinitionId: 'intercooler-race', slot: 'intercooler', manufactureCostUsd: 9000, baseBuildWeeks: 1, requiredCapabilityIds: [], requiredProjectIds: [] },
] as const; // TODO_BALANCEAMENTO — rf-sim completa as demais definições de parts.json

// ---------------------------------------------------------------------------
// 7) Dano → custo (contabilidade; veredito de saúde/perda total é F1/F2/F4)
// ---------------------------------------------------------------------------

/**
 * Banda saúde→fração do custo de reposição (spec §9.1), limites inclusivos.
 * Arredondamento por LINHA; total = soma das linhas.
 */
export interface DamageHealthBand {
  minHealthPercentAfter: number; // inclusivo
  maxHealthPercentAfter: number; // inclusivo
  /** Fração do custo de reposição, em bp (10000 = reposição integral). */
  fractionBp: number;
  kind: 'repair' | 'replacement';
}

export const DAMAGE_HEALTH_BANDS: readonly DamageHealthBand[] = [
  { minHealthPercentAfter: 70, maxHealthPercentAfter: 99, fractionBp: 1500, kind: 'repair' }, // TODO_BALANCEAMENTO
  { minHealthPercentAfter: 40, maxHealthPercentAfter: 69, fractionBp: 3500, kind: 'repair' }, // TODO_BALANCEAMENTO
  { minHealthPercentAfter: 1, maxHealthPercentAfter: 39, fractionBp: 6000, kind: 'repair' }, // TODO_BALANCEAMENTO
  { minHealthPercentAfter: 0, maxHealthPercentAfter: 0, fractionBp: 10000, kind: 'replacement' }, // TODO_BALANCEAMENTO
] as const;

/** Custo de reposição do conjunto em perda total (veredito de F4). TODO_BALANCEAMENTO */
export const CHASSIS_REPLACEMENT_COST_USD = 450000;

/** Linha de custo de uma avaliação (ordem canônica F1: slot → banco → cilindro → id). */
export interface DamageCostLineItem {
  partId: string | null;
  slot: PartSlotId | null; // null em perda total de conjunto sem slot único
  partDefinitionId: string | null;
  carModuleDefinitionId: string | null; // módulos futuros; null no MVP de motor
  kind: 'repair' | 'replacement';
  healthBeforePercent: number;
  healthAfterPercent: number;
  /** Custo de reposição integral antes da fração (da oferta de fabricação ou constante de chassi). */
  replacementCostUsd: number;
  fractionBp: number; // banda aplicada (10000 na perda total)
  amountUsd: number; // round(replacementCostUsd × fractionBp / 10000)
}

/**
 * Avaliação criada por integração (F1/F2/F4) — spec §9.1. Sem débito ao criar;
 * pagamento explícito (§9.2) é o único caminho que lança `repair-damage`.
 */
export interface DamageAssessment {
  id: string; // determinístico: contador `nextDamageAssessmentSeq`
  sourceContext: 'oficina' | 'dyno' | 'corrida'; // mesmo vocabulário F1 (SimContextId)
  sourceEventId: string | null; // FailureEvent.id, quando houver
  ruleId: FailureRuleId | string | null; // regra de falha (F1/F2) ou código de batida (F4)
  causingReading: CausingReading | null; // cópia da leitura causadora, quando houver (F4 pode não ter)
  severity: 'repairable' | 'replacement-required' | 'total-loss';
  lineItems: DamageCostLineItem[];
  totalUsd: number; // soma das linhas (inteiro)
  status: 'pending' | 'settled' | 'written-off';
  createdWeekIndex: number;
  settledWeekIndex: number | null;
  settledLedgerSeq: number | null;
}

// ---------------------------------------------------------------------------
// 8) Bookings de integração F4/F5 (entradas mínimas; simulação é das fases donas)
// ---------------------------------------------------------------------------

/** Carro de um booking de rodada (spec §10.2). `finishPosition = null` = DNF. */
export interface RaceCarEconomyInput {
  carIndex: 0 | 1;
  driverId: string | null;
  finishPosition: number | null; // 1..N; null = não terminou
  finished: boolean; // deve ser === (finishPosition !== null)
  pointsEarned: number; // deve conferir com ECONOMY_POINTS_TOP6 (ou 0)
  consumablesUsd: number; // quantia de F4 (pneus/combustível de prova); inteiro ≥ 0
  entered: boolean; // false = carro não participou (sem taxa/consumíveis)
}

/** Entrada do booking de corrida. Dano chega como avaliações já calculadas por F4. */
export interface RaceEconomyBookingInput {
  round: number; // rodada do calendário (F5); chave da idempotência junto com seasonYear
  seasonYear: number;
  weekIndex: number; // deve ser o weekIndex corrente (WEEK_MISMATCH)
  cars: RaceCarEconomyInput[]; // ordenados por carIndex na entrada
  damageAssessmentInputs: DamageAssessmentInput[];
}

export type DamageAssessmentInputSeverity = DamageAssessment['severity'];

/** Rascunho de avaliação entregue por F1/F2/F4 (F3 converte em `DamageAssessment`). */
export interface DamageAssessmentInput {
  sourceContext: DamageAssessment['sourceContext'];
  sourceEventId: string | null;
  ruleId: FailureRuleId | string | null;
  causingReading: CausingReading | null;
  severity: DamageAssessmentInputSeverity;
  lineItems: DamageCostLineItem[];
}

/** Resumo gravado de um booking de corrida (idempotência §10.2). */
export interface RaceBookingRecord {
  round: number;
  seasonYear: number;
  weekIndex: number;
  firstLedgerSeq: number | null;
  lastLedgerSeq: number | null;
  damageAssessmentIds: string[]; // avaliações criadas `pending` neste booking
}

/** Entrada do booking de campeonato de F5 (spec §10.3). */
export interface ChampionshipEconomyBookingInput {
  seasonYear: number;
  finalPosition: number; // 1..8 p/ prêmio; acima de 8 = 0
  totalPoints: number;
}

/** Resumo gravado do booking de campeonato (uma vez por temporada). */
export interface ChampionshipBookingRecord {
  seasonYear: number;
  finalPosition: number;
  firstLedgerSeq: number | null;
  lastLedgerSeq: number | null;
}

/** Resumo mínimo de um dyno p/ custo de bancada (spec §5.3) — derivado de `DynoResult` (F2). */
export interface DynoEconomyInput {
  dynoResultId: string;
  totalTicksExecuted: number; // inteiro ≥ 0; 0 em rejeição (custo 0)
}

// ---------------------------------------------------------------------------
// 9) Issues de gate (erros, nunca warnings — spec §11)
// ---------------------------------------------------------------------------

export type EconomyIssueCode =
  | 'economy-insufficient-funds'
  | 'economy-invalid-amount'
  | 'economy-invalid-week'
  | 'economy-invalid-attribute'
  | 'economy-person-not-found'
  | 'economy-contract-not-found'
  | 'economy-duplicate-active-contract'
  | 'economy-role-capacity-exceeded'
  | 'economy-driver-capacity-exceeded'
  | 'economy-project-not-found'
  | 'economy-project-prerequisite-not-met'
  | 'economy-project-already-completed'
  | 'economy-project-already-in-progress'
  | 'economy-rnd-slot-unavailable'
  | 'economy-part-not-unlocked'
  | 'economy-part-definition-not-found'
  | 'economy-manufacturing-slot-unavailable'
  | 'economy-order-not-found'
  | 'economy-damage-assessment-not-found'
  | 'economy-damage-assessment-not-pending'
  | 'economy-sponsor-capacity-exceeded'
  | 'economy-race-already-booked'
  | 'economy-championship-already-booked'
  | 'economy-points-mismatch'
  | 'economy-week-mismatch'
  | 'economy-invalid-position';

export interface EconomyIssue {
  code: EconomyIssueCode;
  /** Parâmetros p/ rf-copy (a sim não fixa texto PT-BR — ECO-D10). */
  messageParams: Record<string, number | string | boolean | null>;
}

// ---------------------------------------------------------------------------
// 10) Estado persistível da economia
// ---------------------------------------------------------------------------

/**
 * Estado completo e serializável da F3 (spec §10.4): dado plano, arrays ordenados,
 * conjuntos como arrays ordenados (nunca Set/Map), contadores persistidos.
 * Carregamento + mesma sequência de atos/semanas ⇒ futuro idêntico (ECO-D9).
 */
export interface EconomyState {
  schemaVersion: 1;
  contractVersion: typeof ECONOMY_CONTRACT_VERSION;
  /** Saldo corrente em USD inteiro (fonte única — M8). Pode ser negativo (insolvente derivado). */
  cashBalanceUsd: number;
  initialBalanceUsd: number;
  /** Semana corrente (0 = fundação). Só avança em `closeWeek`. */
  weekIndex: number;
  /** Contadores determinísticos de ID (próximo valor a usar; só avançam em ato bem-sucedido). */
  nextLedgerSeq: number;
  nextPersonSeq: number;
  nextContractSeq: number;
  nextSponsorSeq: number;
  nextRnDInstanceSeq: number;
  nextManufacturingOrderSeq: number;
  nextDamageAssessmentSeq: number;
  staff: StaffMember[];
  drivers: Driver[];
  contracts: Contract[]; // histórico completo (ativos, terminados, expirados)
  sponsorDeals: SponsorDeal[];
  ledger: LedgerEntry[]; // append-only, ordem de `seq`
  rndInstances: RnDProjectInstance[]; // histórico (incl. cancelados)
  unlockedPartDefinitionIds: string[]; // ordenado, sem duplicados
  unlockedMaterialIds: PartMaterial[]; // ordenado pelo valor, sem duplicados
  unlockedCapabilityIds: string[]; // ordenado, sem duplicados
  unlockedCarModuleDefinitionIds: string[]; // ordenado, sem duplicados ([] no MVP)
  manufacturingOrders: ManufacturingOrder[]; // histórico
  /** Estoque: conjuntos por definição de peça (`PartDefinition.id` → nº de conjuntos). */
  inventoryPartDefinitionIds: Record<string, number>;
  damageAssessments: DamageAssessment[];
  raceBookings: RaceBookingRecord[];
  championshipBookings: ChampionshipBookingRecord[];
  weekCloseHistory: WeekCloseSummary[];
}

// ---------------------------------------------------------------------------
// 11) Catálogos-semente de ofertas (rf-sim — dado determinístico, nomes genéricos)
//     Salários dentro das faixas de sanidade §3.2/§4.2. TODO_BALANCEAMENTO.
// ---------------------------------------------------------------------------

export interface StaffOffer {
  personOfferId: string;
  kind: 'staff';
  namePtBr: string;
  role: StaffRole;
  skillLevel: number; // 1..5
  weeklySalaryUsd: number;
  signingFeeUsd: number;
  severanceWeeks: number;
}

export interface DriverOffer {
  personOfferId: string;
  kind: 'driver';
  namePtBr: string;
  attributes: DriverAttributes; // cada um inteiro 0..100
  weeklySalaryUsd: number;
  signingFeeUsd: number;
  severanceWeeks: number;
}

export type PersonOffer = StaffOffer | DriverOffer;

export const STAFF_OFFER_CATALOGUE: readonly StaffOffer[] = [
  { personOfferId: 'staff-chefe-nivel-2', kind: 'staff', namePtBr: 'Paulo Antunes', role: 'engineering-chief', skillLevel: 2, weeklySalaryUsd: 2100, signingFeeUsd: 3000, severanceWeeks: 1 },
  { personOfferId: 'staff-chefe-nivel-3', kind: 'staff', namePtBr: 'Marina Duarte', role: 'engineering-chief', skillLevel: 3, weeklySalaryUsd: 2600, signingFeeUsd: 5000, severanceWeeks: 1 },
  { personOfferId: 'staff-chefe-nivel-5', kind: 'staff', namePtBr: 'Roberto Sales', role: 'engineering-chief', skillLevel: 5, weeklySalaryUsd: 3400, signingFeeUsd: 12000, severanceWeeks: 1 },
  { personOfferId: 'staff-mecanico-nivel-2', kind: 'staff', namePtBr: 'João Batista Lima', role: 'mechanic', skillLevel: 2, weeklySalaryUsd: 900, signingFeeUsd: 1000, severanceWeeks: 1 },
  { personOfferId: 'staff-mecanico-nivel-3', kind: 'staff', namePtBr: 'Carlos Menezes', role: 'mechanic', skillLevel: 3, weeklySalaryUsd: 1100, signingFeeUsd: 1500, severanceWeeks: 1 },
  { personOfferId: 'staff-mecanico-nivel-5', kind: 'staff', namePtBr: 'Fernando Rocha', role: 'mechanic', skillLevel: 5, weeklySalaryUsd: 1400, signingFeeUsd: 3000, severanceWeeks: 1 },
  { personOfferId: 'staff-estrategista-nivel-2', kind: 'staff', namePtBr: 'Beatriz Nogueira', role: 'strategist', skillLevel: 2, weeklySalaryUsd: 1700, signingFeeUsd: 2500, severanceWeeks: 1 },
  { personOfferId: 'staff-estrategista-nivel-4', kind: 'staff', namePtBr: 'André Vasques', role: 'strategist', skillLevel: 4, weeklySalaryUsd: 2300, signingFeeUsd: 5000, severanceWeeks: 1 },
  { personOfferId: 'staff-aero-nivel-3', kind: 'staff', namePtBr: 'Laura Pinto', role: 'aerodynamicist', skillLevel: 3, weeklySalaryUsd: 2200, signingFeeUsd: 4000, severanceWeeks: 1 },
  { personOfferId: 'staff-aero-nivel-5', kind: 'staff', namePtBr: 'Ricardo Almada', role: 'aerodynamicist', skillLevel: 5, weeklySalaryUsd: 3000, signingFeeUsd: 8000, severanceWeeks: 1 },
] as const;

export const DRIVER_OFFER_CATALOGUE: readonly DriverOffer[] = [
  {
    personOfferId: 'piloto-base-a',
    kind: 'driver',
    namePtBr: 'Thiago Ferreira',
    attributes: { pace: 82, consistency: 78, tyreManagement: 72, aggression: 60, technicalFeedback: 70 },
    weeklySalaryUsd: 8000,
    signingFeeUsd: 20000,
    severanceWeeks: 2,
  },
  {
    personOfferId: 'piloto-base-b',
    kind: 'driver',
    namePtBr: 'Lucas Herrera',
    attributes: { pace: 79, consistency: 84, tyreManagement: 80, aggression: 52, technicalFeedback: 76 },
    weeklySalaryUsd: 7000,
    signingFeeUsd: 15000,
    severanceWeeks: 2,
  },
  {
    personOfferId: 'piloto-experiente',
    kind: 'driver',
    namePtBr: 'Vitor Camargo',
    attributes: { pace: 88, consistency: 86, tyreManagement: 82, aggression: 65, technicalFeedback: 84 },
    weeklySalaryUsd: 16000,
    signingFeeUsd: 60000,
    severanceWeeks: 2,
  },
  {
    personOfferId: 'piloto-agressivo',
    kind: 'driver',
    namePtBr: 'Rafael Duarte',
    attributes: { pace: 90, consistency: 68, tyreManagement: 60, aggression: 88, technicalFeedback: 62 },
    weeklySalaryUsd: 12000,
    signingFeeUsd: 40000,
    severanceWeeks: 2,
  },
] as const;

export const PERSON_OFFER_CATALOGUE: readonly PersonOffer[] = [
  ...STAFF_OFFER_CATALOGUE,
  ...DRIVER_OFFER_CATALOGUE,
] as const;

/** Oferta-semente de patrocínio (dado). Vigência é definida no ato da assinatura. */
export interface SponsorOffer {
  sponsorOfferId: string;
  namePtBr: string;
  weeklyBaseUsd: number;
  perRaceUsd: number;
  objectives: readonly SponsorObjective[];
}

export const SPONSOR_OFFER_CATALOGUE: readonly SponsorOffer[] = [
  {
    sponsorOfferId: 'patrocinio-base-1985',
    namePtBr: 'Horizonte Seguros',
    weeklyBaseUsd: 12000,
    perRaceUsd: 20000,
    objectives: [
      { kind: 'finish-position-at-or-better', targetPosition: 6, bonusUsd: 10000 },
      { kind: 'all-cars-finish', bonusUsd: 5000 },
    ],
  },
  {
    sponsorOfferId: 'patrocinio-premium',
    namePtBr: 'Vetor Energia',
    weeklyBaseUsd: 20000,
    perRaceUsd: 35000,
    objectives: [
      { kind: 'points-in-round-at-least', targetPoints: 9, bonusUsd: 25000 },
      { kind: 'finish-position-at-or-better', targetPosition: 3, bonusUsd: 15000 },
    ],
  },
  {
    sponsorOfferId: 'patrocinio-nicho',
    namePtBr: 'Serra Alimentos',
    weeklyBaseUsd: 6000,
    perRaceUsd: 10000,
    objectives: [{ kind: 'all-cars-finish', bonusUsd: 8000 }],
  },
] as const;

/** Duração típica dos contratos fundadores e do patrocínio fundador (semanas). TODO_BALANCEAMENTO */
export const FOUNDING_CONTRACT_DURATION_WEEKS = 52;
export const FOUNDING_SPONSOR_DURATION_WEEKS = 52;
