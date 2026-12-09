/**
 * Racing Forge — testes determinísticos do núcleo Oficina/Motor 1985 (F1).
 * Alvo: `src/sim/engine/*` (validação pura, montagem por etapas, dano de montagem,
 * log de causa e temporizadores de condição contínua).
 *
 * Regra de ouro testada aqui: ZERO RNG e ZERO relógio de parede; mesma entrada
 * (EngineSpec + decisões + ticks) = mesmo resultado, campo a campo / byte a byte.
 * Asserções são feitas por CÓDIGO de issue/regra e por VALORES (nunca por texto PT-BR).
 *
 * COMO RODAR (Node v24, sem dependências de teste):
 *   npx -y tsx --test tests/engine.test.ts
 *
 * (tsx é usado apenas para resolver os imports TS extensionless do projeto;
 *  `node:test` + `node:assert/strict` são os runners/asserções.)
 *
 * TODO_BALANCEAMENTO: os valores numéricos de coeficientes (ex.: dano de montagem)
 * são verificados por existência/limites e por repetibilidade, não por constante
 * exata — recalibrar em F2 exige atualizar os golden tests no mesmo PR (spec §11).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ADJUSTMENT_RANGES,
  ASSEMBLY_STEPS,
  ENGINE_PART_CATALOGUE,
  advanceFailureConditions,
  buildEngineAssembly,
  completeAssemblyStep,
  continueAssembly,
  createDefaultEngineSpec,
  createEngineAssemblyState,
  validateEngineSpec,
  type ConditionEvaluationInput,
  type EngineAssemblyState,
  type EngineLayout,
  type EngineSpec,
  type FailureEvent,
  type FailureRuleId,
  type ValidationIssue,
  type ValidationResult,
} from '../src/sim/engine/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LAYOUTS: readonly EngineLayout[] = ['na-3.0', 'turbo-1.5'];

function specWith(
  layout: EngineLayout,
  mutate: (spec: EngineSpec) => void,
  id = `test-${layout}`,
): EngineSpec {
  const spec = createDefaultEngineSpec(layout, id);
  mutate(spec);
  return spec;
}

function codesOf(result: ValidationResult): string[] {
  return result.issues.map((i) => i.code);
}

function issuesWithCode(result: ValidationResult, code: string): ValidationIssue[] {
  return result.issues.filter((i) => i.code === code);
}

function hasIssue(result: ValidationResult, code: string, path: string | null = null): boolean {
  return result.issues.some((i) => i.code === code && (path === null || i.adjustmentPath === path));
}

/** Slots com dano de montagem > 0, em ordem alfabética (comparação estável no teste). */
function damagedSlots(state: EngineAssemblyState): string[] {
  return [...new Set(state.parts.filter((p) => p.assemblyDamagePercent > 0).map((p) => p.slot))].sort();
}

function partsOfSlot(state: EngineAssemblyState, slot: string) {
  return state.parts.filter((p) => p.slot === slot);
}

/** Snapshot serializável (JSON) de um estado — usado para comparar repetições. */
function serialize(value: unknown): string {
  return JSON.stringify(value);
}

/** Executa as `count` primeiras etapas em sequência a partir do tick do estado. */
function runFirstSteps(state: EngineAssemblyState, count: number): EngineAssemblyState {
  let current = state;
  let tick = state.tick;
  for (const step of ASSEMBLY_STEPS.slice(0, count)) {
    const result = completeAssemblyStep(current, step.id, { tick });
    current = result.state;
    tick += 1;
  }
  return current;
}

function assertEventHasCauseLog(event: FailureEvent): void {
  // spec §9.3 / D10: o que quebrou, por quê, leitura que causou, tick/etapa.
  assert.ok(event.ruleId.length > 0, 'evento deve ter ruleId');
  assert.equal(event.why, event.ruleId);
  assert.ok(event.whatBroke.length > 0, 'evento deve dizer o que quebrou');
  assert.ok(Number.isInteger(event.tick) && event.tick >= 0, 'evento deve ter tick fixo');
  assert.ok(event.causingReading.metric.length > 0, 'leitura causadora sem métrica');
  assert.ok(Number.isFinite(event.causingReading.value), 'leitura causadora sem valor');
  assert.ok(Number.isFinite(event.causingReading.threshold), 'leitura causadora sem limiar');
  assert.ok(event.causingReading.unit.length > 0, 'leitura causadora sem unidade');
  assert.ok(
    ['>', '>=', '<', '<=', '==', 'range-exit'].includes(event.causingReading.comparator),
    'comparador inválido',
  );
  assert.ok(Array.isArray(event.secondaryReadings));
  assert.ok(Array.isArray(event.effects) && event.effects.length > 0, 'evento sem efeitos');
}

// ---------------------------------------------------------------------------
// ENG-T01 — repetibilidade da validação (mesma entrada = mesmo resultado)
// ---------------------------------------------------------------------------

test('ENG-T01: validação repetida do mesmo EngineSpec é idêntica campo a campo', () => {
  for (const layout of LAYOUTS) {
    const spec = createDefaultEngineSpec(layout, `eng-t01-${layout}`);
    const first = validateEngineSpec(spec);
    const second = validateEngineSpec(spec);
    assert.deepEqual(second, first, `validação não repetível para ${layout}`);
    assert.equal(serialize(second), serialize(first));

    // Baseline de sanidade: o spec padrão do catálogo MVP é válido e sem issues.
    assert.equal(first.valid, true, `${layout}: default deveria ser válido`);
    assert.deepEqual(first.issues, []);
  }
});

test('ENG-T01/D1-D2: montagem + validação não usam RNG nem relógio de parede', () => {
  const originalRandom = Math.random;
  const originalNow = Date.now;
  const poison = (): never => {
    throw new Error('RNG/relógio de parede proibido no caminho de simulação (spec §8)');
  };
  let state: EngineAssemblyState | null = null;
  let result: ValidationResult | null = null;
  try {
    Math.random = poison;
    Date.now = poison;
    for (const layout of LAYOUTS) {
      const spec = createDefaultEngineSpec(layout, `eng-t01-clock-${layout}`);
      const build = buildEngineAssembly(spec);
      state = build.state;
      result = validateEngineSpec(spec, { assemblyState: build.state, installedParts: build.state.parts, tick: build.state.tick });
    }
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }
  assert.ok(state != null && result != null);
  assert.equal(state!.completedSteps.length, ASSEMBLY_STEPS.length);
  assert.equal(result!.valid, true);
});

// ---------------------------------------------------------------------------
// ENG-T01/T02 — repetibilidade da montagem e save/load no meio
// ---------------------------------------------------------------------------

test('ENG-T01: montar 2× do zero produz estado e eventos idênticos byte a byte', () => {
  for (const layout of LAYOUTS) {
    const spec = createDefaultEngineSpec(layout, `eng-t01-build-${layout}`);
    const a = buildEngineAssembly(spec);
    const b = buildEngineAssembly(spec);

    assert.equal(serialize(b.state), serialize(a.state), `estado divergiu em ${layout}`);
    assert.equal(serialize(b.events), serialize(a.events), `eventos divergiram em ${layout}`);

    // Invariantes observáveis: todas as etapas concluídas, sem dano, IDs ordenados.
    assert.equal(a.state.completedSteps.length, ASSEMBLY_STEPS.length);
    assert.equal(a.events.length, 0);
    assert.ok(a.state.parts.every((p) => p.healthPercent === 100 && p.assemblyDamagePercent === 0));
    const ids = a.state.parts.map((p) => p.id);
    assert.deepEqual(ids, [...ids].sort(), 'ids de peça devem estar em ordem canônica');
    assert.equal(a.state.lastValidation?.valid, true);
    assert.equal(a.state.lastValidation?.canStartDyno, true);
  }
});

test('ENG-T02: save/load no meio da montagem continua idêntico a não salvar (D7)', () => {
  for (const layout of LAYOUTS) {
    const spec = createDefaultEngineSpec(layout, `eng-t02-${layout}`);
    const initial = createEngineAssemblyState(spec);
    const midway = runFirstSteps(initial, 3);
    assert.equal(midway.completedSteps.length, 3);

    // "Save/load": serializa e reconstrói o estado (nenhum campo dinâmico/aleatório).
    const loaded = JSON.parse(serialize(midway)) as EngineAssemblyState;
    assert.equal(serialize(loaded), serialize(midway));

    const resumedFromLive = continueAssembly(midway, { startTick: midway.tick });
    const resumedFromSave = continueAssembly(loaded, { startTick: loaded.tick });

    assert.equal(
      serialize(resumedFromSave.state),
      serialize(resumedFromLive.state),
      `save/load divergiu de não salvar em ${layout}`,
    );
    assert.equal(serialize(resumedFromSave.events), serialize(resumedFromLive.events));
    assert.equal(resumedFromSave.state.completedSteps.length, ASSEMBLY_STEPS.length);
    assert.equal(resumedFromSave.state.lastValidation?.canStartDyno, true);
  }
});

// ---------------------------------------------------------------------------
// ENG-T07 — torque de biela abaixo do hard mínimo: dano + causa, etapa não conclui
// ---------------------------------------------------------------------------

test('ENG-T07: torque de biela abaixo do hard mínimo gera dano determinístico com causa e bloqueia a etapa', () => {
  const rodRange = ADJUSTMENT_RANGES.rodCapsNaNm; // hard 32–78 Nm (NA)
  const outOfHardNm = rodRange.hardMin - 12; // 20 Nm
  const spec = specWith('na-3.0', (s) => {
    s.adjustments.fasteners.rodCapsNm = outOfHardNm;
  }, 'eng-t07');

  const first = buildEngineAssembly(spec);
  const second = buildEngineAssembly(spec);
  assert.equal(serialize(second.state), serialize(first.state));
  assert.equal(serialize(second.events), serialize(first.events));

  // Etapa 3 (subconjunto pistão–biela) NÃO conclui; 1 e 2 concluem.
  assert.ok(first.state.completedSteps.includes('01-inspection-prep'));
  assert.ok(first.state.completedSteps.includes('02-crankshaft-main-bearings'));
  assert.ok(!first.state.completedSteps.includes('03-piston-rod-subassembly'));

  assert.equal(first.events.length, 1);
  const event = first.events[0];
  assert.equal(event.ruleId, 'ASSEMBLY_TORQUE_EXTREME');
  assert.equal(event.context, 'oficina');
  assert.equal(event.stepId, '03-piston-rod-subassembly');
  assert.equal(event.tick, 2); // etapas 1, 2 e 3 nos ticks 0, 1, 2
  assert.equal(event.conditionDurationSec, 0, 'torque extremo é imediato (duração 0)');
  assert.equal(event.causingReading.metric, 'fasteners.rodCapsNm');
  assert.equal(event.causingReading.value, outOfHardNm);
  assert.equal(event.causingReading.threshold, rodRange.hardMin);
  assert.equal(event.causingReading.comparator, '<');
  assert.ok(event.effects.includes('bearing-damage'));
  assertEventHasCauseLog(event);

  // Dano aplicado exatamente às peças da junta (bielas + bronzinas de biela).
  assert.deepEqual(damagedSlots(first.state), ['connecting-rods', 'rod-bearings']);
  for (const slot of ['connecting-rods', 'rod-bearings']) {
    for (const part of partsOfSlot(first.state, slot)) {
      assert.ok(part.assemblyDamagePercent > 0, `${slot}: dano deveria ser > 0`);
      assert.ok(part.assemblyDamagePercent <= 60, `${slot}: dano acima do teto contratual`);
      assert.ok(part.healthPercent < 100 && part.healthPercent >= 0, `${slot}: saúde fora de [0,100)`);
      assert.ok(Math.abs(part.healthPercent - (100 - part.assemblyDamagePercent)) < 1e-9);
      assert.equal(part.condition, 'damaged');
    }
  }
  // Todas as demais peças permanecem intactas (dano não vaza de slot).
  assert.ok(first.state.parts.filter((p) => !['connecting-rods', 'rod-bearings'].includes(p.slot)).every((p) => p.healthPercent === 100));

  // Validação da montagem: erro de faixa hard no caminho exato + dyno bloqueado.
  const validation = first.state.lastValidation;
  assert.ok(validation != null);
  assert.equal(validation!.valid, false);
  assert.equal(validation!.canStartDyno, false);
  assert.ok(hasIssue(validation!, 'ADJUSTMENT_OUT_OF_HARD_RANGE', 'fasteners.rodCapsNm'));
  const issue = issuesWithCode(validation!, 'ADJUSTMENT_OUT_OF_HARD_RANGE')
    .find((i) => i.adjustmentPath === 'fasteners.rodCapsNm');
  assert.ok(issue != null);
  assert.equal(issue!.severity, 'error');
  assert.equal(issue!.value, outOfHardNm);
});

// ---------------------------------------------------------------------------
// ENG-T08 — zona de risco (safe..hard): warning, dano zero, montagem válida
// ---------------------------------------------------------------------------

test('ENG-T08: torque de biela entre safe e hard gera warning de risco, sem dano nem falha', () => {
  const rodRange = ADJUSTMENT_RANGES.rodCapsNaNm;
  const riskyNm = (rodRange.safeMax + rodRange.hardMax) / 2; // 69 Nm: >safeMax, <=hardMax
  const spec = specWith('na-3.0', (s) => {
    s.adjustments.fasteners.rodCapsNm = riskyNm;
  }, 'eng-t08');

  const build = buildEngineAssembly(spec);
  assert.equal(build.events.length, 0, 'zona de risco não emite falha de montagem');
  assert.equal(build.state.completedSteps.length, ASSEMBLY_STEPS.length);
  assert.deepEqual(damagedSlots(build.state), []);
  assert.ok(build.state.parts.every((p) => p.healthPercent === 100));

  const validation = build.state.lastValidation!;
  assert.equal(validation.valid, true);
  assert.equal(validation.canStartDyno, true);
  const warning = validation.issues.find(
    (i) => i.code === 'ADJUSTMENT_OUT_OF_SAFE_RANGE' && i.adjustmentPath === 'fasteners.rodCapsNm',
  );
  assert.ok(warning != null, 'deveria haver warning de faixa segura para o torque de biela');
  assert.equal(warning!.severity, 'warning');
  assert.equal(warning!.value, riskyNm);
});

// ---------------------------------------------------------------------------
// ENG-T09 — torque de cabeçote acima do hard máximo: falha de junta com causa
// ---------------------------------------------------------------------------

test('ENG-T09: torque de cabeçote acima do hard máximo gera dano de cabeçote/junta e evento com causa', () => {
  const headRange = ADJUSTMENT_RANGES.headBoltsNaNm; // hard 70–145 Nm (NA)
  const overNm = headRange.hardMax + 55; // 200 Nm
  const spec = specWith('na-3.0', (s) => {
    s.adjustments.fasteners.headBoltsNm = overNm;
  }, 'eng-t09');

  const first = buildEngineAssembly(spec);
  const second = buildEngineAssembly(spec);
  assert.equal(serialize(second.state), serialize(first.state));
  assert.equal(serialize(second.events), serialize(first.events));

  // Etapas 1..5 concluem; a 6 (cabeçote + junta) não.
  assert.deepEqual(
    first.state.completedSteps,
    ASSEMBLY_STEPS.slice(0, 5).map((s) => s.id),
  );
  assert.equal(first.events.length, 1);
  const event = first.events[0];
  assert.equal(event.ruleId, 'HEAD_GASKET_OVERCLAMP_OR_UNDERCLAMP');
  assert.equal(event.stepId, '06-cylinder-head-install');
  assert.equal(event.tick, 5);
  assert.equal(event.causingReading.metric, 'fasteners.headBoltsNm');
  assert.equal(event.causingReading.value, overNm);
  assert.equal(event.causingReading.threshold, headRange.hardMax);
  assert.equal(event.causingReading.comparator, '>');
  assert.ok(event.effects.includes('head-gasket-blowout'));
  assertEventHasCauseLog(event);

  assert.deepEqual(damagedSlots(first.state), ['cylinder-head', 'head-gasket']);
  for (const slot of ['cylinder-head', 'head-gasket']) {
    for (const part of partsOfSlot(first.state, slot)) {
      assert.ok(part.assemblyDamagePercent > 0);
      assert.ok(part.healthPercent >= 0 && part.healthPercent < 100);
    }
  }

  const validation = first.state.lastValidation!;
  assert.equal(validation.valid, false);
  assert.equal(validation.canStartDyno, false);
  assert.ok(hasIssue(validation, 'ADJUSTMENT_OUT_OF_HARD_RANGE', 'fasteners.headBoltsNm'));
});

// ---------------------------------------------------------------------------
// Falha imediata por condição atingida na Oficina (contato pistão–válvula)
// ---------------------------------------------------------------------------

test('Falha imediata (contato pistão–válvula): dano com causa e etapa 07 não conclui', () => {
  // Catálogo de teste: cabeçote com folga pistão–válvula abaixo do limiar de contato.
  const catalogue = ENGINE_PART_CATALOGUE.map((def) =>
    def.slot === 'cylinder-head'
      ? { ...def, attributes: { ...def.attributes, minPistonValveClearanceMm: 0.6 } }
      : def,
  );
  const spec = createDefaultEngineSpec('na-3.0', 'f1-piston-valve-contact');

  const first = buildEngineAssembly(spec, { catalogue });
  const second = buildEngineAssembly(spec, { catalogue });
  assert.equal(serialize(second.state), serialize(first.state));
  assert.equal(serialize(second.events), serialize(first.events));

  // Etapas 1..6 concluem; a 7 (comando/timing) não.
  assert.deepEqual(first.state.completedSteps, ASSEMBLY_STEPS.slice(0, 6).map((s) => s.id));
  assert.equal(first.events.length, 1);
  const event = first.events[0];
  assert.equal(event.ruleId, 'PISTON_VALVE_CONTACT');
  assert.equal(event.stepId, '07-camshaft-timing');
  assert.equal(event.tick, 6);
  assert.equal(event.conditionDurationSec, 0, 'contato é imediato');
  assert.equal(event.causingReading.metric, 'pistonToValveClearanceMm');
  assert.equal(event.causingReading.value, 0.6);
  assert.equal(event.causingReading.threshold, 1.0);
  assert.equal(event.causingReading.comparator, '<');
  assertEventHasCauseLog(event);

  assert.deepEqual(damagedSlots(first.state), ['cylinder-head', 'exhaust-valves', 'intake-valves']);
  for (const slot of ['cylinder-head', 'exhaust-valves', 'intake-valves']) {
    for (const part of partsOfSlot(first.state, slot)) {
      assert.ok(part.assemblyDamagePercent > 0);
      assert.ok(part.healthPercent >= 0 && part.healthPercent < 100);
    }
  }
  const validation = first.state.lastValidation!;
  assert.equal(validation.valid, false);
  assert.equal(validation.canStartDyno, false);
  assert.ok(hasIssue(validation, 'PISTON_VALVE_CLEARANCE_RISK'));
});

// ---------------------------------------------------------------------------
// Validação bloqueante — configuração inválida é erro determinístico
// ---------------------------------------------------------------------------

test('Validação: NA com campos de turbo retorna erro bloqueante determinístico', () => {
  const spec = specWith('na-3.0', (s) => {
    s.adjustments.turbo = {
      boostTargetBarAbs: 3.2,
      wastegateCrackingPressureBarGauge: 2.2,
      maxBoostProtectionBarAbs: 4.0,
    };
  }, 'val-turbo-on-na');

  const a = validateEngineSpec(spec);
  const b = validateEngineSpec(spec);
  assert.equal(serialize(b), serialize(a));

  assert.equal(a.valid, false);
  assert.equal(a.canStartDyno, false);
  const issue = issuesWithCode(a, 'TURBO_FIELDS_FORBIDDEN_FOR_NA_LAYOUT');
  assert.equal(issue.length, 1);
  assert.equal(issue[0].severity, 'error');
  assert.equal(issue[0].system, 'turbo');
});

test('Validação: NA com peça turbo-only instalada é erro bloqueante determinístico', () => {
  const spec = specWith('na-3.0', (s) => {
    s.selectedPartDefinitionIds.turbocharger = 'turbocharger-race';
  }, 'val-turbo-part-on-na');

  const a = validateEngineSpec(spec);
  const b = validateEngineSpec(spec);
  assert.equal(serialize(b), serialize(a));

  assert.equal(a.valid, false);
  const issue = issuesWithCode(a, 'FORBIDDEN_PART_SLOT_FOR_LAYOUT');
  assert.equal(issue.length, 1);
  assert.equal(issue[0].severity, 'error');
  assert.equal(issue[0].slot, 'turbocharger');
});

test('Validação: turbo sem intercooler retorna MISSING_PART_SLOT determinístico', () => {
  const spec = specWith('turbo-1.5', (s) => {
    delete s.selectedPartDefinitionIds.intercooler;
  }, 'val-turbo-no-ic');

  const a = validateEngineSpec(spec);
  const b = validateEngineSpec(spec);
  assert.equal(serialize(b), serialize(a));

  assert.equal(a.valid, false);
  assert.equal(a.canStartDyno, false);
  const issue = issuesWithCode(a, 'MISSING_PART_SLOT');
  assert.equal(issue.length, 1);
  assert.equal(issue[0].slot, 'intercooler');
  assert.ok(a.missingSlots.includes('intercooler'));
});

test('Validação: cilindrada acima do teto do regulamento é ERROR bloqueante', () => {
  // NA V12 92 x 72: ~5741 cc > 3000 cc (teto da era).
  const spec = specWith('na-3.0', (s) => {
    s.configuration = 'v';
    s.cylinders = 12;
    s.boreMm = 92;
    s.strokeMm = 72;
  }, 'val-over-regulation');

  const result = validateEngineSpec(spec);
  const expectedCc = (Math.PI / 4) * 92 * 92 * 72 / 1000 * 12;
  assert.equal(result.derived.displacementCc, expectedCc);
  assert.ok(result.derived.displacementCc > 3000);

  assert.equal(result.valid, false);
  const issue = issuesWithCode(result, 'DISPLACEMENT_OVER_REGULATION');
  assert.equal(issue.length, 1);
  assert.equal(issue[0].severity, 'error');
  assert.equal(issue[0].value, result.derived.displacementCc);
  // Repetível.
  assert.equal(serialize(validateEngineSpec(spec)), serialize(result));
});

test('Validação: bore fora da faixa do layout é ERROR bloqueante', () => {
  const spec = specWith('na-3.0', (s) => {
    s.boreMm = 60; // faixa NA: 67–92 mm
  }, 'val-bore');

  const result = validateEngineSpec(spec);
  assert.equal(result.valid, false);
  const issue = issuesWithCode(result, 'BORE_OUT_OF_RANGE');
  assert.equal(issue.length, 1);
  assert.equal(issue[0].severity, 'error');
  assert.equal(issue[0].value, 60);
  assert.equal(serialize(validateEngineSpec(spec)), serialize(result));
});

test('ENG-T06: contagem de cilindros fora da matriz (5) é ERROR bloqueante', () => {
  const spec = specWith('na-3.0', (s) => {
    s.cylinders = 5;
  }, 'val-cyl-5');

  const result = validateEngineSpec(spec);
  assert.equal(result.valid, false);
  assert.ok(hasIssue(result, 'CYLINDER_COUNT_NOT_ALLOWED', 'cylinders'));
  assert.equal(serialize(validateEngineSpec(spec)), serialize(result));
});

// ---------------------------------------------------------------------------
// ENG-T03 — cilindrada derivada confere com a fórmula (tolerância zero)
// ---------------------------------------------------------------------------

test('ENG-T03: cilindrada derivada confere exatamente com π/4·bore²·stroke·cilindros', () => {
  for (const layout of LAYOUTS) {
    const spec = createDefaultEngineSpec(layout, `eng-t03-${layout}`);
    const result = validateEngineSpec(spec);
    const perCylinder = (Math.PI / 4) * spec.boreMm * spec.boreMm * spec.strokeMm / 1000;
    const total = perCylinder * spec.cylinders;
    assert.equal(result.derived.displacementPerCylinderCc, perCylinder, layout);
    assert.equal(result.derived.displacementCc, total, layout);
    assert.equal(result.derived.boreStrokeRatio, spec.boreMm / spec.strokeMm, layout);
    assert.equal(result.derived.banks, 1, layout);
    assert.equal(result.derived.camOverlapDegCrank, null);
  }
});

// ---------------------------------------------------------------------------
// ENG-T22 / D5 — ordem de issues e soma de massa estáveis entre execuções
// ---------------------------------------------------------------------------

test('ENG-T22/D5: ordenação de issues (severidade→código→caminho) é estável e repetível', () => {
  const spec = specWith('na-3.0', (s) => {
    s.boreMm = 60; // ERROR de faixa de bore
    s.adjustments.fasteners.rodCapsNm = 20; // ERROR fora do hard
    s.adjustments.clearances.mainBearingMm = 0.08; // WARNING fora do safe (hard 0.015–0.11)
    delete s.selectedPartDefinitionIds.sensors; // ERROR slot obrigatório ausente
  }, 'eng-t22');

  const a = validateEngineSpec(spec);
  const b = validateEngineSpec(spec);
  assert.equal(serialize(b), serialize(a), 'ordem/valores de issues divergiram');

  const rank: Record<string, number> = { error: 0, warning: 1, info: 2 };
  for (let i = 1; i < a.issues.length; i++) {
    const prev = a.issues[i - 1];
    const cur = a.issues[i];
    const sevDelta = rank[prev.severity] - rank[cur.severity];
    assert.ok(sevDelta <= 0, `severidade fora de ordem no índice ${i}`);
    if (sevDelta === 0 && prev.code !== cur.code) {
      assert.ok(prev.code < cur.code, `código fora de ordem no índice ${i}`);
    }
  }
  assert.equal(a.derived.totalEngineMassKg, b.derived.totalEngineMassKg);
  assert.ok(a.issues.some((i) => i.severity === 'error'));
  assert.ok(a.issues.some((i) => i.severity === 'warning'));
});

// ---------------------------------------------------------------------------
// Temporizadores de condição (D12) — falha só quando a condição é atingida e
// sustentada; nenhuma "chance por tick" (base do dyno/corrida F2/F4).
// ---------------------------------------------------------------------------

test('Falha por condição: timer só dispara após a duração contratual, uma única vez, e reseta ao cessar', () => {
  const ruleId: FailureRuleId = 'OIL_PRESSURE_LOW_BEARING_STARVATION'; // contrato: 2,0 s
  const requiredSec = 2.0;
  const dtSec = 1 / 60;
  const nominalTicks = Math.round(requiredSec / dtSec); // 120 ticks = 2,0 s nominais

  /*
   * ACHADO (reportado ao orquestrador; comportamento determinístico, não RNG):
   * a soma reiterada de 1/60 em ponto flutuante vale 1,9999999999999978 após 120
   * ticks — logo o comparador exato (>= 2,0, epsilon de contrato = 0) só cruza no
   * 121º tick. O evento sai 1 tick (16,7 ms) depois do tempo nominal.
   * O teste trava o comportamento observado para que qualquer correção
   * (contador inteiro de ticks ou epsilon declarado) exija atualizar este golden.
   */
  const observedTicksToFailure = nominalTicks + 1; // 121 ticks

  const condition: ConditionEvaluationInput = {
    ruleId,
    active: true,
    partId: 'engine:p0001',
    slot: 'rod-bearings',
    whatBroke: 'bronzina-de-biela',
    causingReading: {
      metric: 'oilPressureBar',
      value: 1.2,
      unit: 'bar',
      threshold: 3.0,
      comparator: '<',
    },
    effects: ['bearing-damage'],
    healthAfterPercent: null,
  };

  let timers: Partial<Record<FailureRuleId, number>> = {};
  const emitted: FailureEvent[] = [];
  let failureTick = -1;
  for (let tick = 0; tick < observedTicksToFailure + 50; tick++) {
    const step = advanceFailureConditions(timers, [condition], {
      tick,
      dtSec,
      context: 'dyno',
      sequenceBase: emitted.length,
    });
    timers = step.timersSec;
    // Incremento determinístico de dt por tick enquanto a condição está ativa.
    if (tick < observedTicksToFailure) {
      assert.ok(
        Math.abs((timers[ruleId] ?? 0) - (tick + 1) * dtSec) < 1e-9,
        `timer não acumulou dt no tick ${tick}`,
      );
    }
    if (step.events.length > 0) {
      emitted.push(...step.events);
      if (failureTick < 0) failureTick = tick;
    }
  }

  assert.equal(emitted.length, 1, 'condição contínua deve emitir UM evento, não um por tick');
  assert.equal(
    failureTick,
    observedTicksToFailure - 1,
    'evento deve ocorrer no primeiro tick em que o acumulador cruza a duração',
  );
  assert.ok(failureTick >= nominalTicks, 'não pode falhar antes do tempo nominal');
  assert.equal(emitted[0].ruleId, ruleId);
  assert.equal(emitted[0].context, 'dyno');
  assert.equal(emitted[0].conditionDurationSec, requiredSec);
  assertEventHasCauseLog(emitted[0]);
  assert.equal(condition.causingReading.value, 1.2);

  // Cessar a condição zera o acumulador (sem "progresso congelado").
  const reset = advanceFailureConditions(timers, [{ ...condition, active: false }], {
    tick: observedTicksToFailure + 50,
    dtSec,
    context: 'dyno',
  });
  assert.equal(reset.timersSec[ruleId], 0);
  assert.deepEqual(reset.events, []);
});

test('Falha por condição: regra de duração 0 dispara no 1º tick ativo e não reemite enquanto ativa', () => {
  const ruleId: FailureRuleId = 'PISTON_VALVE_CONTACT'; // contrato: imediato (0 s)
  const condition: ConditionEvaluationInput = {
    ruleId,
    active: true,
    partId: 'engine:p0001',
    slot: 'cylinder-head',
    whatBroke: 'valvulas-cabecote',
    causingReading: {
      metric: 'pistonToValveClearanceMm',
      value: 0.6,
      unit: 'mm',
      threshold: 1.0,
      comparator: '<',
    },
    effects: ['valve-damage', 'piston-damage'],
    healthAfterPercent: null,
  };

  let timers: Partial<Record<FailureRuleId, number>> = {};
  const emitted: FailureEvent[] = [];
  for (let tick = 0; tick < 10; tick++) {
    const step = advanceFailureConditions(timers, [condition], {
      tick,
      dtSec: 1 / 60,
      context: 'oficina',
      sequenceBase: emitted.length,
    });
    timers = step.timersSec;
    emitted.push(...step.events);
  }

  assert.equal(emitted.length, 1, 'falha imediata deve emitir exatamente 1 evento');
  assert.equal(emitted[0].tick, 0);
  assert.equal(emitted[0].conditionDurationSec, 0);
  assertEventHasCauseLog(emitted[0]);
});
