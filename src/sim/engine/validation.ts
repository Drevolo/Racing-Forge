/**
 * Racing Forge — F1 Oficina/Motor: validação pura da spec do motor (spec §3–§7).
 *
 * Função pura de (EngineSpec + catálogo + estado de montagem opcional):
 * sem RNG, sem relógio (tick é parâmetro), sem mutação do input, ordenação
 * estável de issues (severidade → código → caminho → slot, spec §6/D5).
 * A sim emite CÓDIGOS + parâmetros; o texto PT-BR final é de rf-copy (D11).
 */
import {
  ADJUSTMENT_RANGES,
  ASSEMBLY_STEPS,
  BORE_STROKE_RANGES_MM,
  COMPRESSION_RATIO_RANGES,
  DISPLACEMENT_LIMITS_CC,
  INLINE_ALLOWED_CYLINDERS,
  MINIMUM_LIMITS,
  NA_ALLOWED_CYLINDERS,
  REQUIRED_SLOTS_NA,
  TURBO_ALLOWED_CYLINDERS,
  TURBO_ONLY_SLOTS,
  V_ALLOWED_CYLINDERS,
  type AdjustmentRange,
  type AssemblyStepId,
  type EngineAssemblyState,
  type EngineSpec,
  type PartDefinition,
  type PartInstance,
  type PartSlotId,
  type RiskLevel,
  type RiskSummary,
  type ValidationIssue,
  type ValidationIssueCode,
  type ValidationResult,
  type ValidationSeverity,
} from './contracts';
import { ENGINE_PART_CATALOGUE, buildCatalogueById } from './catalogue';
import {
  ATMOSPHERIC_PRESSURE_BAR,
  COMPRESSION_ESTIMATION_TOLERANCE,
  deriveEngineMetrics,
  partSlotOrderIndex,
} from './derived';
import { resolvePistonValveClearanceMm, resolveSpringBind } from './failures';

export interface ValidateEngineSpecOptions {
  /** Catálogo a validar contra. Default: catálogo MVP de `src/data/parts.json`. */
  catalogue?: readonly PartDefinition[];
  /** Instâncias montadas (massa/atributos); opcional na validação de intenção. */
  installedParts?: readonly PartInstance[] | null;
  /** Estado de montagem (etapas concluídas/rework p/ `canStartDyno`). */
  assemblyState?: Pick<
    EngineAssemblyState,
    'completedSteps' | 'reworkRequiredSteps' | 'parts' | 'tick'
  > | null;
  /** Tick fixo da validação (default 0; nunca relógio de parede). */
  tick?: number;
}

/** Sistemas (grupos) das issues, em ordem fixa p/ o resumo de risco. */
export const VALIDATION_SYSTEMS = [
  'motor',
  'pecas',
  'torque',
  'folgas',
  'comando',
  'ignicao',
  'turbo',
  'oleo',
  'montagem',
] as const;

const SEVERITY_ORDER: Record<ValidationSeverity, number> = { error: 0, warning: 1, info: 2 };

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function rangeText(r: AdjustmentRange): string {
  return `${r.safeMin}–${r.safeMax} ${r.unit}`;
}

interface IssueDraft {
  code: ValidationIssueCode;
  severity: ValidationSeverity;
  system: string;
  slot: PartSlotId | null;
  adjustmentPath: string | null;
  value: number | string | null;
  unit: string | null;
  safeRange: string | null;
  messageParams: Record<string, number | string>;
}

function sortIssues(issues: IssueDraft[]): ValidationIssue[] {
  const sorted = [...issues].sort((a, b) => {
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sev !== 0) return sev;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const pa = a.adjustmentPath ?? '';
    const pb = b.adjustmentPath ?? '';
    if (pa !== pb) return pa < pb ? -1 : 1;
    const sa = a.slot ? partSlotOrderIndex(a.slot) : -1;
    const sb = b.slot ? partSlotOrderIndex(b.slot) : -1;
    if (sa !== sb) return sa - sb;
    const va = String(a.value ?? '');
    const vb = String(b.value ?? '');
    return va < vb ? -1 : va > vb ? 1 : 0;
  });
  return sorted.map((i) => ({ ...i, messageParams: { ...i.messageParams } }));
}

function riskFromIssues(issues: readonly ValidationIssue[]): RiskSummary {
  const bySystem: Record<string, RiskLevel> = {};
  for (const s of VALIDATION_SYSTEMS) bySystem[s] = 'ok';
  const bump = (system: string, level: RiskLevel): void => {
    const order: Record<RiskLevel, number> = { ok: 0, attention: 1, risk: 2, critical: 3 };
    const cur = bySystem[system] ?? 'ok';
    bySystem[system] = order[level] > order[cur] ? level : cur;
  };
  let overall: RiskLevel = 'ok';
  for (const issue of issues) {
    const level: RiskLevel =
      issue.severity === 'error' ? 'critical' : issue.severity === 'warning' ? 'risk' : 'attention';
    bump(issue.system, level);
    const order: Record<RiskLevel, number> = { ok: 0, attention: 1, risk: 2, critical: 3 };
    if (order[level] > order[overall]) overall = level;
  }
  return { overall, bySystem };
}

/** Slots críticos p/ a checagem de `maxRpm` declarado (spec C7). */
const CRITICAL_RPM_SLOTS: readonly PartSlotId[] = [
  'crankshaft',
  'connecting-rods',
  'camshaft',
  'pistons',
  'valve-springs',
];

/**
 * Valida uma EngineSpec (intenção + catálogo + montagem opcional).
 * Retorna issues ordenadas e `canStartDyno` conforme spec §6 (contrato de saída).
 */
export function validateEngineSpec(
  spec: EngineSpec,
  options: ValidateEngineSpecOptions = {},
): ValidationResult {
  const tick = options.tick ?? options.assemblyState?.tick ?? 0;
  const catalogue = options.catalogue ?? ENGINE_PART_CATALOGUE;
  const catalogueById = buildCatalogueById(catalogue);
  const installedParts = options.installedParts ?? options.assemblyState?.parts ?? null;
  const issues: IssueDraft[] = [];
  const push = (issue: IssueDraft): void => {
    issues.push(issue);
  };

  const turbo = spec.layout === 'turbo-1.5';
  const derived = deriveEngineMetrics(spec, { installedParts, catalogueById });

  // --- §3.2 Matriz layout x configuração x cilindros ---
  const allowedCylinders = turbo ? TURBO_ALLOWED_CYLINDERS : NA_ALLOWED_CYLINDERS;
  if (!Number.isInteger(spec.cylinders) || !allowedCylinders.includes(spec.cylinders as never)) {
    push({
      code: 'CYLINDER_COUNT_NOT_ALLOWED',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: 'cylinders',
      value: spec.cylinders,
      unit: null,
      safeRange: allowedCylinders.join('/'),
      messageParams: { cylinders: spec.cylinders, layout: spec.layout },
    });
  }
  const allowedForConfig =
    spec.configuration === 'inline' ? INLINE_ALLOWED_CYLINDERS : V_ALLOWED_CYLINDERS;
  if (!allowedForConfig.includes(spec.cylinders as never)) {
    push({
      code: 'CONFIGURATION_NOT_ALLOWED',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: 'configuration',
      value: `${spec.configuration}-${spec.cylinders}`,
      unit: null,
      safeRange: allowedForConfig.join('/'),
      messageParams: { configuration: spec.configuration, cylinders: spec.cylinders },
    });
  }

  // --- §3.3 Bore/stroke individuais ---
  const boreStroke = BORE_STROKE_RANGES_MM[spec.layout];
  if (!isFiniteNumber(spec.boreMm) || spec.boreMm < boreStroke.boreMinMm || spec.boreMm > boreStroke.boreMaxMm) {
    push({
      code: 'BORE_OUT_OF_RANGE',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: 'boreMm',
      value: spec.boreMm,
      unit: 'mm',
      safeRange: `${boreStroke.boreMinMm}–${boreStroke.boreMaxMm} mm`,
      messageParams: { boreMm: spec.boreMm, minMm: boreStroke.boreMinMm, maxMm: boreStroke.boreMaxMm },
    });
  }
  if (!isFiniteNumber(spec.strokeMm) || spec.strokeMm < boreStroke.strokeMinMm || spec.strokeMm > boreStroke.strokeMaxMm) {
    push({
      code: 'STROKE_OUT_OF_RANGE',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: 'strokeMm',
      value: spec.strokeMm,
      unit: 'mm',
      safeRange: `${boreStroke.strokeMinMm}–${boreStroke.strokeMaxMm} mm`,
      messageParams: { strokeMm: spec.strokeMm, minMm: boreStroke.strokeMinMm, maxMm: boreStroke.strokeMaxMm },
    });
  }

  // --- §3.4 Cilindrada derivada vs. regulamento ---
  const dispLimits = DISPLACEMENT_LIMITS_CC[spec.layout];
  if (derived.displacementCc > dispLimits.maxRegulationCc) {
    push({
      code: 'DISPLACEMENT_OVER_REGULATION',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: null,
      value: derived.displacementCc,
      unit: 'cc',
      safeRange: `<= ${dispLimits.maxRegulationCc} cc`,
      messageParams: { displacementCc: derived.displacementCc, maxCc: dispLimits.maxRegulationCc },
    });
  } else if (derived.displacementCc < dispLimits.minCompetitiveCc) {
    push({
      code: 'DISPLACEMENT_UNDER_COMPETITIVE',
      severity: 'warning',
      system: 'motor',
      slot: null,
      adjustmentPath: null,
      value: derived.displacementCc,
      unit: 'cc',
      safeRange: `>= ${dispLimits.minCompetitiveCc} cc`,
      messageParams: { displacementCc: derived.displacementCc, minCc: dispLimits.minCompetitiveCc },
    });
  }

  // --- §6 Ajustes: helper de faixa (safe=OK, hard=WARNING, fora=ERROR) ---
  const checkRange = (
    path: string,
    value: number,
    range: AdjustmentRange,
    system: string,
    slot: PartSlotId | null = null,
  ): void => {
    if (!isFiniteNumber(value)) {
      push({
        code: 'ADJUSTMENT_OUT_OF_HARD_RANGE',
        severity: 'error',
        system,
        slot,
        adjustmentPath: path,
        value: String(value),
        unit: range.unit,
        safeRange: rangeText(range),
        messageParams: { path, hardMin: range.hardMin, hardMax: range.hardMax },
      });
      return;
    }
    if (value < range.hardMin || value > range.hardMax) {
      push({
        code: 'ADJUSTMENT_OUT_OF_HARD_RANGE',
        severity: 'error',
        system,
        slot,
        adjustmentPath: path,
        value,
        unit: range.unit,
        safeRange: rangeText(range),
        messageParams: { value, hardMin: range.hardMin, hardMax: range.hardMax, unit: range.unit },
      });
    } else if (value < range.safeMin || value > range.safeMax) {
      push({
        code: 'ADJUSTMENT_OUT_OF_SAFE_RANGE',
        severity: 'warning',
        system,
        slot,
        adjustmentPath: path,
        value,
        unit: range.unit,
        safeRange: rangeText(range),
        messageParams: { value, safeMin: range.safeMin, safeMax: range.safeMax, unit: range.unit },
      });
    }
  };

  const adj = spec.adjustments;
  // Torques
  checkRange('fasteners.headBoltsNm', adj.fasteners.headBoltsNm, turbo ? ADJUSTMENT_RANGES.headBoltsTurboNm : ADJUSTMENT_RANGES.headBoltsNaNm, 'torque');
  checkRange('fasteners.mainCapsNm', adj.fasteners.mainCapsNm, turbo ? ADJUSTMENT_RANGES.mainCapsTurboNm : ADJUSTMENT_RANGES.mainCapsNaNm, 'torque');
  checkRange('fasteners.rodCapsNm', adj.fasteners.rodCapsNm, turbo ? ADJUSTMENT_RANGES.rodCapsTurboNm : ADJUSTMENT_RANGES.rodCapsNaNm, 'torque');
  checkRange('fasteners.camCapsNm', adj.fasteners.camCapsNm, ADJUSTMENT_RANGES.camCapsNm, 'torque');
  checkRange('fasteners.crankPulleyNm', adj.fasteners.crankPulleyNm, ADJUSTMENT_RANGES.crankPulleyNm, 'torque');
  checkRange('fasteners.sparkPlugsNm', adj.fasteners.sparkPlugsNm, ADJUSTMENT_RANGES.sparkPlugsNm, 'torque');
  // Folgas (topRing tem regra especial por bore, abaixo)
  checkRange('clearances.mainBearingMm', adj.clearances.mainBearingMm, turbo ? ADJUSTMENT_RANGES.mainBearingClearanceTurboMm : ADJUSTMENT_RANGES.mainBearingClearanceNaMm, 'folgas');
  checkRange('clearances.rodBearingMm', adj.clearances.rodBearingMm, turbo ? ADJUSTMENT_RANGES.rodBearingClearanceTurboMm : ADJUSTMENT_RANGES.rodBearingClearanceNaMm, 'folgas');
  checkRange('clearances.pistonToBoreMm', adj.clearances.pistonToBoreMm, turbo ? ADJUSTMENT_RANGES.pistonToBoreTurboMm : ADJUSTMENT_RANGES.pistonToBoreNaMm, 'folgas');
  checkRange('clearances.crankEndPlayMm', adj.clearances.crankEndPlayMm, ADJUSTMENT_RANGES.crankEndPlayMm, 'folgas');
  checkRange('clearances.rodSideClearanceMm', adj.clearances.rodSideClearanceMm, ADJUSTMENT_RANGES.rodSideClearanceMm, 'folgas');
  // Abertura do anel de topo vs. bore (spec §6.2)
  const perBore = ADJUSTMENT_RANGES.topRingEndGapPerBoreMm;
  if (isFiniteNumber(adj.clearances.topRingEndGapMm) && isFiniteNumber(spec.boreMm) && spec.boreMm > 0) {
    const perMm = adj.clearances.topRingEndGapMm / spec.boreMm;
    const minGapMm = perBore.hardMin * spec.boreMm;
    if (adj.clearances.topRingEndGapMm < minGapMm) {
      push({
        code: 'RING_GAP_TOO_SMALL_FOR_BORE',
        severity: 'error',
        system: 'folgas',
        slot: 'piston-rings',
        adjustmentPath: 'clearances.topRingEndGapMm',
        value: adj.clearances.topRingEndGapMm,
        unit: 'mm',
        safeRange: `>= ${minGapMm} mm`,
        messageParams: { topRingEndGapMm: adj.clearances.topRingEndGapMm, minGapMm, boreMm: spec.boreMm },
      });
    } else if (perMm < perBore.safeMin || perMm > perBore.safeMax) {
      // Acima do máximo seguro (blow-by, F2) ou abaixo do seguro: warning de faixa.
      if (perMm > perBore.hardMax) {
        push({
          code: 'ADJUSTMENT_OUT_OF_HARD_RANGE',
          severity: 'error',
          system: 'folgas',
          slot: 'piston-rings',
          adjustmentPath: 'clearances.topRingEndGapMm',
          value: adj.clearances.topRingEndGapMm,
          unit: 'mm',
          safeRange: rangeText(perBore),
          messageParams: { value: adj.clearances.topRingEndGapMm, perMm },
        });
      } else {
        push({
          code: 'ADJUSTMENT_OUT_OF_SAFE_RANGE',
          severity: 'warning',
          system: 'folgas',
          slot: 'piston-rings',
          adjustmentPath: 'clearances.topRingEndGapMm',
          value: adj.clearances.topRingEndGapMm,
          unit: 'mm',
          safeRange: rangeText(perBore),
          messageParams: { value: adj.clearances.topRingEndGapMm, perMm },
        });
      }
    }
  } else {
    checkRange('clearances.topRingEndGapMm', adj.clearances.topRingEndGapMm, perBore, 'folgas', 'piston-rings');
  }
  if (installedParts) {
    // Folgas medidas prevalecem quando informadas (spec §6.2): valida contra a mesma faixa.
    const measuredChecks: ReadonlyArray<{ kind: keyof import('./contracts').PartInstance['measuredClearancesMm']; path: string; range: AdjustmentRange }> = [
      { kind: 'main-bearing', path: 'measuredClearancesMm.main-bearing', range: turbo ? ADJUSTMENT_RANGES.mainBearingClearanceTurboMm : ADJUSTMENT_RANGES.mainBearingClearanceNaMm },
      { kind: 'rod-bearing', path: 'measuredClearancesMm.rod-bearing', range: turbo ? ADJUSTMENT_RANGES.rodBearingClearanceTurboMm : ADJUSTMENT_RANGES.rodBearingClearanceNaMm },
      { kind: 'piston-to-bore', path: 'measuredClearancesMm.piston-to-bore', range: turbo ? ADJUSTMENT_RANGES.pistonToBoreTurboMm : ADJUSTMENT_RANGES.pistonToBoreNaMm },
      { kind: 'crank-end-play', path: 'measuredClearancesMm.crank-end-play', range: ADJUSTMENT_RANGES.crankEndPlayMm },
      { kind: 'rod-side-clearance', path: 'measuredClearancesMm.rod-side-clearance', range: ADJUSTMENT_RANGES.rodSideClearanceMm },
    ];
    for (const mc of measuredChecks) {
      // Uma leitura por tipo de folga: a 1ª instância na ordem fornecida pelo estado
      // de montagem (canônica por construção em assembly.ts). Evita issue duplicado
      // por cilindro para a mesma medição.
      const first = installedParts.find((p) => p.measuredClearancesMm[mc.kind] !== undefined);
      if (first) {
        const measured = first.measuredClearancesMm[mc.kind];
        if (measured !== undefined) checkRange(mc.path, measured, mc.range, 'folgas', first.slot);
      }
    }
  }
  // Junta / compressão (§3.5)
  checkRange('compression.headGasketThicknessMm', adj.compression.headGasketThicknessMm, ADJUSTMENT_RANGES.headGasketThicknessMm, 'motor', 'head-gasket');
  const crRange = COMPRESSION_RATIO_RANGES[spec.layout];
  const cr = adj.compression.targetCompressionRatio;
  if (!isFiniteNumber(cr) || cr < crRange.hardMin || cr > crRange.hardMax) {
    push({
      code: 'ADJUSTMENT_OUT_OF_HARD_RANGE',
      severity: 'error',
      system: 'motor',
      slot: null,
      adjustmentPath: 'compression.targetCompressionRatio',
      value: cr,
      unit: ':1',
      safeRange: `${crRange.safeMin}–${crRange.safeMax} :1`,
      messageParams: { value: cr, hardMin: crRange.hardMin, hardMax: crRange.hardMax },
    });
  } else if (cr < crRange.safeMin || cr > crRange.safeMax) {
    push({
      code: 'ADJUSTMENT_OUT_OF_SAFE_RANGE',
      severity: 'warning',
      system: 'motor',
      slot: null,
      adjustmentPath: 'compression.targetCompressionRatio',
      value: cr,
      unit: ':1',
      safeRange: `${crRange.safeMin}–${crRange.safeMax} :1`,
      messageParams: { value: cr, safeMin: crRange.safeMin, safeMax: crRange.safeMax },
    });
  }
  // Comando e válvulas
  const cam = adj.camAndValvetrain;
  checkRange('camAndValvetrain.liftIntakeMm', cam.liftIntakeMm, ADJUSTMENT_RANGES.intakeLiftMm, 'comando');
  checkRange('camAndValvetrain.liftExhaustMm', cam.liftExhaustMm, ADJUSTMENT_RANGES.exhaustLiftMm, 'comando');
  checkRange('camAndValvetrain.durationIntakeDegCrankAt1Mm', cam.durationIntakeDegCrankAt1Mm, ADJUSTMENT_RANGES.intakeDurationDegCrankAt1Mm, 'comando');
  checkRange('camAndValvetrain.durationExhaustDegCrankAt1Mm', cam.durationExhaustDegCrankAt1Mm, ADJUSTMENT_RANGES.exhaustDurationDegCrankAt1Mm, 'comando');
  checkRange('camAndValvetrain.intakeCenterlineDegCrank', cam.intakeCenterlineDegCrank, ADJUSTMENT_RANGES.intakeCenterlineDegCrank, 'comando');
  checkRange('camAndValvetrain.exhaustCenterlineDegCrank', cam.exhaustCenterlineDegCrank, ADJUSTMENT_RANGES.exhaustCenterlineDegCrank, 'comando');
  checkRange('camAndValvetrain.camAdvanceDegCrank', cam.camAdvanceDegCrank, ADJUSTMENT_RANGES.camAdvanceDegCrank, 'comando');
  checkRange('camAndValvetrain.lashIntakeColdMm', cam.lashIntakeColdMm, ADJUSTMENT_RANGES.intakeLashColdMm, 'comando');
  checkRange('camAndValvetrain.lashExhaustColdMm', cam.lashExhaustColdMm, ADJUSTMENT_RANGES.exhaustLashColdMm, 'comando');
  checkRange('camAndValvetrain.springSeatPressureN', cam.springSeatPressureN, ADJUSTMENT_RANGES.springSeatPressureN, 'comando', 'valve-springs');
  // Ignição / combustível
  const ign = adj.ignitionAndFuel;
  checkRange('ignitionAndFuel.advanceDegBtdcAt3000Rpm', ign.advanceDegBtdcAt3000Rpm, turbo ? ADJUSTMENT_RANGES.advanceAt3000RpmTurboDegBtdc : ADJUSTMENT_RANGES.advanceAt3000RpmNaDegBtdc, 'ignicao');
  checkRange('ignitionAndFuel.maxAdvanceDegBtdc', ign.maxAdvanceDegBtdc, turbo ? ADJUSTMENT_RANGES.maxAdvanceTurboDegBtdc : ADJUSTMENT_RANGES.maxAdvanceNaDegBtdc, 'ignicao');
  checkRange('ignitionAndFuel.advanceSlopeDegPer1000Rpm', ign.advanceSlopeDegPer1000Rpm, ADJUSTMENT_RANGES.advanceSlopeDegPer1000Rpm, 'ignicao');
  if (turbo) {
    checkRange('ignitionAndFuel.retardPerBarAboveReferenceBoost', ign.retardPerBarAboveReferenceBoost, ADJUSTMENT_RANGES.retardPerBarBoostDeg, 'ignicao');
  }
  checkRange('ignitionAndFuel.peakPowerAfrTarget', ign.peakPowerAfrTarget, turbo ? ADJUSTMENT_RANGES.peakPowerAfrTurbo : ADJUSTMENT_RANGES.peakPowerAfrNa, 'ignicao');
  checkRange('ignitionAndFuel.fuelPressureBar', ign.fuelPressureBar, ADJUSTMENT_RANGES.fuelPressureBar, 'ignicao');
  if (
    isFiniteNumber(ign.maxAdvanceDegBtdc) &&
    isFiniteNumber(ign.advanceDegBtdcAt3000Rpm) &&
    ign.maxAdvanceDegBtdc < ign.advanceDegBtdcAt3000Rpm
  ) {
    push({
      code: 'ADJUSTMENT_OUT_OF_SAFE_RANGE',
      severity: 'warning',
      system: 'ignicao',
      slot: null,
      adjustmentPath: 'ignitionAndFuel.maxAdvanceDegBtdc',
      value: ign.maxAdvanceDegBtdc,
      unit: ADJUSTMENT_RANGES.maxAdvanceNaDegBtdc.unit,
      safeRange: `>= ${ign.advanceDegBtdcAt3000Rpm} ° APMS`,
      messageParams: { maxAdvanceDegBtdc: ign.maxAdvanceDegBtdc, advanceAt3000: ign.advanceDegBtdcAt3000Rpm },
    });
  }
  // Turbo (§6.6)
  const turb = adj.turbo;
  if (turbo) {
    if (turb.boostTargetBarAbs == null || turb.wastegateCrackingPressureBarGauge == null || turb.maxBoostProtectionBarAbs == null) {
      push({
        code: 'TURBO_FIELDS_MISSING_FOR_TURBO_LAYOUT',
        severity: 'error',
        system: 'turbo',
        slot: 'turbocharger',
        adjustmentPath: 'turbo',
        value: null,
        unit: null,
        safeRange: null,
        messageParams: { layout: spec.layout },
      });
    }
    if (turb.boostTargetBarAbs != null) checkRange('turbo.boostTargetBarAbs', turb.boostTargetBarAbs, ADJUSTMENT_RANGES.boostTargetBarAbs, 'turbo');
    if (turb.wastegateCrackingPressureBarGauge != null) checkRange('turbo.wastegateCrackingPressureBarGauge', turb.wastegateCrackingPressureBarGauge, ADJUSTMENT_RANGES.wastegateCrackingBarGauge, 'turbo', 'wastegate');
    if (turb.maxBoostProtectionBarAbs != null) checkRange('turbo.maxBoostProtectionBarAbs', turb.maxBoostProtectionBarAbs, ADJUSTMENT_RANGES.maxBoostProtectionBarAbs, 'turbo');
    if (turb.boostTargetBarAbs != null && turb.maxBoostProtectionBarAbs != null && turb.maxBoostProtectionBarAbs < turb.boostTargetBarAbs) {
      push({
        code: 'ADJUSTMENT_OUT_OF_HARD_RANGE',
        severity: 'error',
        system: 'turbo',
        slot: null,
        adjustmentPath: 'turbo.maxBoostProtectionBarAbs',
        value: turb.maxBoostProtectionBarAbs,
        unit: 'bar abs',
        safeRange: `>= ${turb.boostTargetBarAbs} bar abs`,
        messageParams: { maxBoostProtectionBarAbs: turb.maxBoostProtectionBarAbs, boostTargetBarAbs: turb.boostTargetBarAbs },
      });
    }
    if (turb.boostTargetBarAbs != null && turb.wastegateCrackingPressureBarGauge != null) {
      const wastegateAbs = turb.wastegateCrackingPressureBarGauge + ATMOSPHERIC_PRESSURE_BAR;
      // Wastegate abre bem antes do alvo (tolerância 0,3 bar — TODO_BALANCEAMENTO).
      if (turb.boostTargetBarAbs < wastegateAbs - 0.3) {
        push({
          code: 'WASTEGATE_BOOST_MISMATCH',
          severity: 'warning',
          system: 'turbo',
          slot: 'wastegate',
          adjustmentPath: 'turbo.wastegateCrackingPressureBarGauge',
          value: turb.wastegateCrackingPressureBarGauge,
          unit: 'bar man.',
          safeRange: null,
          messageParams: { wastegateCrackingPressureBarGauge: turb.wastegateCrackingPressureBarGauge, boostTargetBarAbs: turb.boostTargetBarAbs, wastegateAbs },
        });
      }
    }
  } else {
    if (turb.boostTargetBarAbs != null || turb.wastegateCrackingPressureBarGauge != null || turb.maxBoostProtectionBarAbs != null) {
      push({
        code: 'TURBO_FIELDS_FORBIDDEN_FOR_NA_LAYOUT',
        severity: 'error',
        system: 'turbo',
        slot: 'turbocharger',
        adjustmentPath: 'turbo',
        value: null,
        unit: null,
        safeRange: null,
        messageParams: { layout: spec.layout },
      });
    }
  }
  // Óleo / arrefecimento / limitador (§6.7)
  checkRange('lubricationAndCooling.oilPressureTargetAt8000RpmBar', adj.lubricationAndCooling.oilPressureTargetAt8000RpmBar, turbo ? ADJUSTMENT_RANGES.oilPressureTargetAt8000RpmTurboBar : ADJUSTMENT_RANGES.oilPressureTargetAt8000RpmNaBar, 'oleo');
  checkRange('lubricationAndCooling.thermostatOpeningC', adj.lubricationAndCooling.thermostatOpeningC, ADJUSTMENT_RANGES.thermostatOpeningC, 'oleo');
  checkRange('rpmLimitRpm', adj.rpmLimitRpm, turbo ? ADJUSTMENT_RANGES.rpmLimitTurbo : ADJUSTMENT_RANGES.rpmLimitNa, 'motor');

  // Velocidade média do pistão no limitador (§7.2)
  const mps = derived.meanPistonSpeedAtRpmLimitMPerS;
  if (mps != null && mps > MINIMUM_LIMITS.meanPistonSpeedWarningMPerS) {
    push({
      code: 'MEAN_PISTON_SPEED_HIGH',
      severity: 'warning',
      system: 'motor',
      slot: null,
      adjustmentPath: 'rpmLimitRpm',
      value: mps,
      unit: 'm/s',
      safeRange: `<= ${MINIMUM_LIMITS.meanPistonSpeedWarningMPerS} m/s`,
      messageParams: { meanPistonSpeedMPerS: mps, hardMPerS: MINIMUM_LIMITS.meanPistonSpeedHardMPerS },
    });
  }

  // --- §4 Slots obrigatórios / proibidos / compatibilidade ---
  const requiredSlots: readonly PartSlotId[] = turbo
    ? [...REQUIRED_SLOTS_NA, ...TURBO_ONLY_SLOTS]
    : REQUIRED_SLOTS_NA;
  const missingSlots: PartSlotId[] = [];
  for (const slot of requiredSlots) {
    if (spec.selectedPartDefinitionIds[slot] === undefined) {
      missingSlots.push(slot);
      push({
        code: 'MISSING_PART_SLOT',
        severity: 'error',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: slot,
        unit: null,
        safeRange: null,
        messageParams: { slot },
      });
    }
  }
  const forbiddenSlots: PartSlotId[] = [];
  if (!turbo) {
    for (const slot of TURBO_ONLY_SLOTS) {
      if (spec.selectedPartDefinitionIds[slot] !== undefined) {
        forbiddenSlots.push(slot);
        push({
          code: 'FORBIDDEN_PART_SLOT_FOR_LAYOUT',
          severity: 'error',
          system: 'pecas',
          slot,
          adjustmentPath: null,
          value: slot,
          unit: null,
          safeRange: null,
          messageParams: { slot, layout: spec.layout },
        });
      }
    }
  }
  const incompatibleSlots: PartSlotId[] = [];
  const selectedDef = (slot: PartSlotId): PartDefinition | null => {
    const defId = spec.selectedPartDefinitionIds[slot];
    if (defId === undefined) return null;
    return catalogueById.get(defId) ?? null;
  };
  const markIncompatible = (slot: PartSlotId): void => {
    if (!incompatibleSlots.includes(slot)) incompatibleSlots.push(slot);
  };
  // Ordem canônica de slot (nunca ordem de inserção do objeto de seleção).
  const SLOT_ORDER_FOR_SCAN: readonly PartSlotId[] = [...REQUIRED_SLOTS_NA, ...TURBO_ONLY_SLOTS].sort(
    (a, b) => partSlotOrderIndex(a) - partSlotOrderIndex(b),
  );
  for (const slot of SLOT_ORDER_FOR_SCAN) {
    const defId = spec.selectedPartDefinitionIds[slot];
    if (defId === undefined) continue;
    if (forbiddenSlots.includes(slot)) continue;
    const def = catalogueById.get(defId);
    if (!def) {
      // Id selecionado fora do catálogo fornecido: não assumimos compatibilidade.
      push({
        code: 'PART_ATTRIBUTE_MISSING',
        severity: 'warning',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: defId,
        unit: null,
        safeRange: null,
        messageParams: { slot, definitionId: defId },
      });
      continue;
    }
    if (!def.compatibleLayouts.includes(spec.layout)) {
      markIncompatible(slot);
      push({
        code: 'PART_INCOMPATIBLE_LAYOUT',
        severity: 'error',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: defId,
        unit: null,
        safeRange: def.compatibleLayouts.join('/'),
        messageParams: { slot, definitionId: defId, layout: spec.layout },
      });
    }
    if (!def.compatibleCylinderCounts.includes(spec.cylinders)) {
      markIncompatible(slot);
      push({
        code: 'PART_INCOMPATIBLE_CYLINDERS',
        severity: 'error',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: defId,
        unit: null,
        safeRange: def.compatibleCylinderCounts.join('/'),
        messageParams: { slot, definitionId: defId, cylinders: spec.cylinders },
      });
    }
    if (!def.compatibleConfigurations.includes(spec.configuration)) {
      markIncompatible(slot);
      push({
        code: 'PART_INCOMPATIBLE_CONFIGURATION',
        severity: 'error',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: defId,
        unit: null,
        safeRange: def.compatibleConfigurations.join('/'),
        messageParams: { slot, definitionId: defId, configuration: spec.configuration },
      });
    }
    if (def.slot !== slot) {
      markIncompatible(slot);
      push({
        code: 'PART_INCOMPATIBLE_CYLINDERS',
        severity: 'error',
        system: 'pecas',
        slot,
        adjustmentPath: null,
        value: defId,
        unit: null,
        safeRange: null,
        messageParams: { slot, definitionId: defId, definitionSlot: def.slot },
      });
    }
  }

  // --- C4/C5 Coerência geométrica virabrequim / pistão (tolerâncias TODO_BALANCEAMENTO) ---
  const GEOM_TOLERANCE_MM = 0.1;
  const crankDef = selectedDef('crankshaft');
  if (crankDef) {
    const strokeAttr = crankDef.attributes.strokeMm;
    if (strokeAttr !== undefined && Math.abs(strokeAttr - spec.strokeMm) > GEOM_TOLERANCE_MM) {
      markIncompatible('crankshaft');
      push({
        code: 'PART_INCOMPATIBLE_CYLINDERS',
        severity: 'error',
        system: 'pecas',
        slot: 'crankshaft',
        adjustmentPath: 'strokeMm',
        value: strokeAttr,
        unit: 'mm',
        safeRange: `${spec.strokeMm} mm`,
        messageParams: { strokeMm: strokeAttr, specStrokeMm: spec.strokeMm },
      });
    }
    const throwAttr = crankDef.attributes.crankThrowMm;
    if (throwAttr !== undefined && Math.abs(throwAttr - spec.strokeMm / 2) > GEOM_TOLERANCE_MM) {
      markIncompatible('crankshaft');
      push({
        code: 'PART_INCOMPATIBLE_CYLINDERS',
        severity: 'error',
        system: 'pecas',
        slot: 'crankshaft',
        adjustmentPath: 'strokeMm',
        value: throwAttr,
        unit: 'mm',
        safeRange: `${spec.strokeMm / 2} mm`,
        messageParams: { crankThrowMm: throwAttr, expectedThrowMm: spec.strokeMm / 2 },
      });
    }
  }
  const pistonDef = selectedDef('pistons');
  if (pistonDef && isFiniteNumber(spec.boreMm) && isFiniteNumber(adj.clearances.pistonToBoreMm)) {
    const pistonDia = pistonDef.attributes.pistonDiameterMm;
    if (pistonDia !== undefined) {
      const expected = spec.boreMm - adj.clearances.pistonToBoreMm;
      if (Math.abs(pistonDia - expected) > 0.05) {
        markIncompatible('pistons');
        push({
          code: 'PART_INCOMPATIBLE_CYLINDERS',
          severity: 'error',
          system: 'pecas',
          slot: 'pistons',
          adjustmentPath: 'clearances.pistonToBoreMm',
          value: pistonDia,
          unit: 'mm',
          safeRange: `${expected} mm`,
          messageParams: { pistonDiameterMm: pistonDia, expectedMm: expected },
        });
      }
    }
  }

  // --- Compressão estimada vs. alvo (C6 / §7.3) ---
  const relevantSlotsSelected =
    spec.selectedPartDefinitionIds['pistons'] !== undefined &&
    spec.selectedPartDefinitionIds['cylinder-head'] !== undefined &&
    spec.selectedPartDefinitionIds['head-gasket'] !== undefined;
  if (relevantSlotsSelected) {
    if (derived.compressionRatioEstimated == null) {
      push({
        code: 'PART_ATTRIBUTE_MISSING',
        severity: 'warning',
        system: 'motor',
        slot: 'pistons',
        adjustmentPath: 'compression.targetCompressionRatio',
        value: null,
        unit: null,
        safeRange: null,
        messageParams: { missing: 'compression-volume' },
      });
    } else if (
      isFiniteNumber(cr) &&
      Math.abs(derived.compressionRatioEstimated - cr) > COMPRESSION_ESTIMATION_TOLERANCE
    ) {
      push({
        code: 'COMPRESSION_RATIO_UNREACHABLE_WITH_PARTS',
        severity: 'error',
        system: 'motor',
        slot: 'cylinder-head',
        adjustmentPath: 'compression.targetCompressionRatio',
        value: derived.compressionRatioEstimated,
        unit: ':1',
        safeRange: `${cr} :1`,
        messageParams: {
          compressionRatioEstimated: derived.compressionRatioEstimated,
          targetCompressionRatio: cr,
        },
      });
    }
  }

  // --- Limites declarados das peças vs. ajustes (C7/C8, precedência §6.3) ---
  // maxRpm: limitador do jogador <= menor maxRpm declarado (exceto turbocharger,
  // cujo maxRpm de catálogo seria rotação do eixo, não do motor).
  if (isFiniteNumber(adj.rpmLimitRpm)) {
    // Um único issue contra a peça MAIS FRACA (menor maxRpm; desempate pela ordem de slot).
    let weakest: { slot: PartSlotId; maxRpm: number } | null = null;
    for (const slot of SLOT_ORDER_FOR_SCAN) {
      if (slot === 'turbocharger') continue;
      const def = selectedDef(slot);
      if (!def) continue;
      if (def.maxRpm == null) {
        if (CRITICAL_RPM_SLOTS.includes(slot)) {
          push({
            code: 'PART_ATTRIBUTE_MISSING',
            severity: 'warning',
            system: 'pecas',
            slot,
            adjustmentPath: 'rpmLimitRpm',
            value: null,
            unit: 'rpm',
            safeRange: null,
            messageParams: { slot, missing: 'maxRpm' },
          });
        }
        continue;
      }
      if (!weakest || def.maxRpm < weakest.maxRpm) weakest = { slot, maxRpm: def.maxRpm };
    }
    if (weakest && adj.rpmLimitRpm > weakest.maxRpm) {
      push({
        code: 'PART_LIMIT_EXCEEDED_BY_ADJUSTMENT',
        severity: 'error',
        system: 'pecas',
        slot: weakest.slot,
        adjustmentPath: 'rpmLimitRpm',
        value: adj.rpmLimitRpm,
        unit: 'rpm',
        safeRange: `<= ${weakest.maxRpm} rpm`,
        messageParams: { slot: weakest.slot, rpmLimitRpm: adj.rpmLimitRpm, maxRpm: weakest.maxRpm },
      });
    }
  }
  // maxPressureBarAbs vs. boost alvo (turbo) — SPEC C8: só peças do caminho de
  // pressão de admissão/combustão (pistões, junta, cabeçote, turbo...), nunca
  // sistemas alheios ao boost (ex.: pressão do circuito de arrefecimento).
  const BOOST_PRESSURE_SLOTS: readonly PartSlotId[] = [
    'pistons',
    'head-gasket',
    'cylinder-head',
    'turbocharger',
    'intercooler',
    'wastegate',
    'intake-system',
  ];
  if (turbo && turb.boostTargetBarAbs != null && isFiniteNumber(turb.boostTargetBarAbs)) {
    // Um único issue contra o menor maxPressureBarAbs do caminho de pressão.
    let weakestP: { slot: PartSlotId; maxPressureBarAbs: number } | null = null;
    for (const slot of BOOST_PRESSURE_SLOTS) {
      const def = selectedDef(slot);
      if (!def || def.maxPressureBarAbs == null) continue;
      if (!weakestP || def.maxPressureBarAbs < weakestP.maxPressureBarAbs) {
        weakestP = { slot, maxPressureBarAbs: def.maxPressureBarAbs };
      }
    }
    if (weakestP && turb.boostTargetBarAbs > weakestP.maxPressureBarAbs) {
      push({
        code: 'PART_LIMIT_EXCEEDED_BY_ADJUSTMENT',
        severity: 'error',
        system: 'turbo',
        slot: weakestP.slot,
        adjustmentPath: 'turbo.boostTargetBarAbs',
        value: turb.boostTargetBarAbs,
        unit: 'bar abs',
        safeRange: `<= ${weakestP.maxPressureBarAbs} bar abs`,
        messageParams: { slot: weakestP.slot, boostTargetBarAbs: turb.boostTargetBarAbs, maxPressureBarAbs: weakestP.maxPressureBarAbs },
      });
    }
  }

  // --- Folga pistão–válvula e bind da mola (§6.4) ---
  if (spec.selectedPartDefinitionIds['cylinder-head'] !== undefined || spec.selectedPartDefinitionIds['camshaft'] !== undefined) {
    const clearance = resolvePistonValveClearanceMm(spec, catalogueById, installedParts);
    if (clearance == null) {
      push({
        code: 'PART_ATTRIBUTE_MISSING',
        severity: 'warning',
        system: 'comando',
        slot: 'cylinder-head',
        adjustmentPath: null,
        value: null,
        unit: 'mm',
        safeRange: null,
        messageParams: { missing: 'minPistonValveClearanceMm' },
      });
    } else if (clearance < MINIMUM_LIMITS.pistonValveContactMm) {
      push({
        code: 'PISTON_VALVE_CLEARANCE_RISK',
        severity: 'error',
        system: 'comando',
        slot: 'cylinder-head',
        adjustmentPath: null,
        value: clearance,
        unit: 'mm',
        safeRange: `>= ${MINIMUM_LIMITS.pistonValveContactMm} mm`,
        messageParams: { clearanceMm: clearance, contactMm: MINIMUM_LIMITS.pistonValveContactMm },
      });
    } else if (clearance < MINIMUM_LIMITS.minPistonValveClearanceExhaustMm) {
      push({
        code: 'PISTON_VALVE_CLEARANCE_RISK',
        severity: 'warning',
        system: 'comando',
        slot: 'cylinder-head',
        adjustmentPath: null,
        value: clearance,
        unit: 'mm',
        safeRange: `>= ${MINIMUM_LIMITS.minPistonValveClearanceExhaustMm} mm`,
        messageParams: { clearanceMm: clearance, minExhaustMm: MINIMUM_LIMITS.minPistonValveClearanceExhaustMm },
      });
    }
  }
  if (spec.selectedPartDefinitionIds['valve-springs'] !== undefined) {
    const bind = resolveSpringBind(spec, catalogueById, installedParts);
    if (bind == null) {
      push({
        code: 'PART_ATTRIBUTE_MISSING',
        severity: 'warning',
        system: 'comando',
        slot: 'valve-springs',
        adjustmentPath: null,
        value: null,
        unit: 'mm',
        safeRange: null,
        messageParams: { missing: 'spring-lengths' },
      });
    } else {
      const maxLiftMm = Math.max(cam.liftIntakeMm, cam.liftExhaustMm);
      if (bind.availableTravelMm <= maxLiftMm) {
        push({
          code: 'VALVE_SPRING_COIL_BIND_RISK',
          severity: 'error',
          system: 'comando',
          slot: 'valve-springs',
          adjustmentPath: 'camAndValvetrain.springSeatPressureN',
          value: bind.availableTravelMm,
          unit: 'mm',
          safeRange: `> ${maxLiftMm} mm`,
          messageParams: { availableTravelMm: bind.availableTravelMm, maxLiftMm },
        });
      } else if (bind.availableTravelMm < maxLiftMm + MINIMUM_LIMITS.minSpringCoilBindMarginMm) {
        push({
          code: 'VALVE_SPRING_COIL_BIND_RISK',
          severity: 'warning',
          system: 'comando',
          slot: 'valve-springs',
          adjustmentPath: 'camAndValvetrain.springSeatPressureN',
          value: bind.availableTravelMm,
          unit: 'mm',
          safeRange: `>= ${maxLiftMm + MINIMUM_LIMITS.minSpringCoilBindMarginMm} mm`,
          messageParams: { availableTravelMm: bind.availableTravelMm, maxLiftMm },
        });
      }
    }
  }

  // --- Montagem: etapas / rework (quando o estado é fornecido) ---
  const assembly = options.assemblyState ?? null;
  if (assembly) {
    for (const step of assembly.reworkRequiredSteps) {
      push({
        code: 'REWORK_REQUIRED_AFTER_ADJUSTMENT_CHANGE',
        severity: 'error',
        system: 'montagem',
        slot: null,
        adjustmentPath: null,
        value: step,
        unit: null,
        safeRange: null,
        messageParams: { stepId: step },
      });
    }
  }

  const sortedIssues = sortIssues(issues);
  const valid = !sortedIssues.some((i) => i.severity === 'error');
  const completedSteps: readonly AssemblyStepId[] = assembly ? assembly.completedSteps : [];
  const rework = assembly ? assembly.reworkRequiredSteps : [];
  const allStepsCompleted = ASSEMBLY_STEPS.every((s) => completedSteps.includes(s.id));
  const canStartDyno = valid && assembly != null && allStepsCompleted && rework.length === 0;

  // missingSlots/incompatibleSlots em ordem canônica de slot.
  const bySlotOrder = (a: PartSlotId, b: PartSlotId): number =>
    partSlotOrderIndex(a) - partSlotOrderIndex(b);
  return {
    valid,
    canStartDyno,
    specId: spec.id,
    validatedAtTick: tick,
    derived,
    missingSlots: [...missingSlots].sort(bySlotOrder),
    incompatibleSlots: [...incompatibleSlots].sort(bySlotOrder),
    risk: riskFromIssues(sortedIssues),
    issues: sortedIssues,
  };
}

/** Atalho: valida já com o estado de montagem completo. */
export function validateAssemblyState(
  state: EngineAssemblyState,
  options: Omit<ValidateEngineSpecOptions, 'assemblyState' | 'installedParts'> = {},
): ValidationResult {
  return validateEngineSpec(state.engine, {
    ...options,
    assemblyState: state,
    installedParts: state.parts,
    tick: options.tick ?? state.tick,
  });
}
