"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const information = require("../../src/kakudo/js/information-value/value.js");
const { NOW, analyze, recordObservation, recordDecision, measurementDraft, validatePlan, draftsFromComparison, draftPlan,
  measurementValue } = require("../../src/kakudo/js/information-value/plan.js");
const { logistics, infrastructure, orderShipping, deliveryCapacity, inspection, integrationMigration } = require("./scenarios.js");
const { migrationWithExtraStudies } = require("./policy-test-fixture.cjs");

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

function observation(studyId, outcomeId, days) {
  return { studyId, outcomeId, days, document: studyId, location: "p.4", measurement: null };
}

test("a new plan can round trip with incomplete costs and only compares fully modelled actions", () => {
  const plan = draftPlan();
  plan.priorBasis = "過去の案件を参照";
  plan.states[0].probability = 0.5;
  plan.states[1].probability = 0.5;
  plan.states[0].costs = [0, 30];
  plan.states[1].costs = [50, null];
  const saved = validatePlan(JSON.parse(JSON.stringify(plan)));
  assert.equal(analyze(saved).policy, null);
  assert.equal(analyze(saved).hasCosts, false);
  assert.equal(saved.states[1].costs[1], null);
  assert.throws(() => recordDecision(saved));

  saved.states[1].costs[1] = 30;
  const ready = analyze(validatePlan(saved));
  assert.equal(ready.policy.kind, "decision");
  assert.equal(ready.policy.action, 0);
  close(ready.policy.total, 25);
});

test("the worked presets replay three recommended studies and their saved decisions", () => {
  for (const [scenario, actionId] of [[deliveryCapacity, "owned"], [inspection, "hybrid"]]) {
    const plan = validatePlan(JSON.parse(JSON.stringify(scenario())));
    let replay = { ...plan, observations: [], decision: null };
    assert.equal(plan.observations.length, 3);
    assert.equal(plan.actions.length, 3);
    for (const record of plan.observations) {
      assert.equal(analyze(replay).policy.study.id, record.studyId);
      replay = recordObservation(replay, record);
    }
    assert.deepEqual(recordDecision(replay).decision, { actionId });
    assert.deepEqual(plan.decision, { actionId });
    let node = analyze(plan).route();
    for (const record of plan.observations) {
      assert.deepEqual(node.record, record);
      assert.ok(node.branches.length > 1);
      node = node.branches.find(branch => branch.outcome.id === record.outcomeId).next;
    }
    assert.equal(plan.actions[node.action].id, actionId);
  }
});

test("conditional planning finds the complementary studies and stops early when load requirements fail", () => {
  const plan = validatePlan(logistics());
  const { policy, recommendation, forecast } = analyze(plan);
  assert.equal(recommendation.study.id, NOW);
  assert.equal(policy.study.id, "load");
  close(policy.total, 735.7125);
  close(forecast("migration").total, 744.3625);
  const [within, outside] = policy.branches;
  close(within.probability, 0.59);
  assert.equal(within.next.study.id, "migration");
  assert.deepEqual(within.next.branches.map(branch => plan.actions[branch.next.action].id), ["B", "A"]);
  close(outside.probability, 0.41);
  assert.equal(plan.actions[outside.next.action].id, "A");
});

test("all three migration checks are worth doing conditionally even though no pair pays off", () => {
  const plan = validatePlan(integrationMigration());
  const { planning, policy } = analyze(plan);
  assert.equal(planning.depth, 3);
  assert.equal(planning.exhaustive, true);
  assert.deepEqual(planning.alternatives.map(route => route.study?.id ?? NOW), ["fields", "sync", "cutover", NOW]);
  close(policy.total, 735.1961609375);
  close(policy.researchCost, 32.3332);
  assert.equal(policy.branches[1].next.action, 0);
  assert.equal(policy.branches[0].next.branches[0].next.study.id, "cutover");
  assert.equal(policy.branches[0].next.branches[0].next.branches[0].next.action, 1);
  for (const study of plan.studies) {
    const studyPair = { ...plan, studies: plan.studies.filter(item => item !== study) };
    assert.equal(analyze(studyPair).policy.kind, "decision");
    const observed = studyPair.studies.reduce((partial, selected) =>
      recordObservation(partial, observation(selected.id, "pass", selected.days)), studyPair);
    assert.equal(analyze(observed).current.action, 0);
  }
  assert.equal(analyze({ ...plan, deadlineDays: 5 }).policy.kind, "decision");
  assert.equal(analyze({ ...plan, budget: 57 }).policy.kind, "decision");

  const saved = validatePlan({ ...plan, decision: { actionId: "keep" } });
  assert.equal(analyze(saved).policy.action, 0);
  assert.equal(analyze(saved).policy.kind, "decision");
});

test("ranked starts agree with exhaustive enumeration with shared sources, wait costs and budgets", () => {
  const plan = integrationMigration();
  plan.studies[1].waitCost = 3;
  plan.studies.push({ ...structuredClone(plan.studies[2]), id: "quick", cost: 17, days: 2,
    likelihoods: plan.studies[2].likelihoods.map(([positive]) => positive > 0.5 ? [0.86, 0.14] : [0.14, 0.86]) });
  const add = values => values.reduce((total, value) => total + value, 0);
  function enumerate(joint, unused, budget, days, start) {
    const mass = add(joint);
    const stop = Math.min(...plan.actions.map((_, action) =>
      add(plan.states.map((state, index) => state.costs[action] * joint[index])) / mass));
    const choices = unused.filter(study => study.cost <= budget && study.days <= days);
    const evaluate = study => study.cost + study.waitCost + add(study.outcomes.map((_, outcome) => {
      const likelihood = joint.map((weight, index) => weight * study.likelihoods[index][outcome]);
      const next = unused.filter(candidate => candidate.group !== study.group);
      return add(likelihood) / mass * enumerate(likelihood, next, budget - study.cost, days - study.days);
    }));
    return start ? evaluate(start) : Math.min(stop, ...choices.map(evaluate));
  }
  const { planning } = analyze(plan);
  const prior = plan.states.map(state => state.probability);
  assert.equal(planning.exhaustive, true);
  for (const route of planning.alternatives) {
    close(route.total, route.study ? enumerate(prior, plan.studies, plan.budget, plan.deadlineDays, route.study) : 800);
    close(route.lowerBound, route.total);
  }
  close(planning.alternatives[0].total, enumerate(prior, plan.studies, plan.budget, plan.deadlineDays));
});

test("97 uninformative studies do not hide the three-step policy in a 100-study plan", () => {
  const plan = validatePlan(migrationWithExtraStudies());
  const { planning, policy, studies } = analyze(plan);
  assert.equal(plan.studies.length, 100);
  assert.equal(planning.uninformativeCount, 97);
  assert.equal(studies.filter(row => row.status === "uninformative").length, 97);
  assert.equal(planning.depth, 3);
  assert.equal(planning.exhaustive, true);
  assert.equal(planning.alternatives.length, 4);
  close(policy.lowerBound, 735.1961609375);
  close(policy.total, 735.1961609375);
  const observed = plan.studies.slice(0, 3).reduce((partial, study) => {
    assert.equal(analyze(partial).policy.study?.id, study.id);
    return recordObservation(partial, observation(study.id, "pass", study.days));
  }, plan);
  assert.deepEqual(recordDecision(observed).decision, { actionId: "migrate" });
});

test("overlapping bounds prohibit stopping when 100 informative candidates limit the search", () => {
  const plan = validatePlan(migrationWithExtraStudies(0.0001));
  const { planning, policy } = analyze(plan);
  const feasible = analyze(integrationMigration()).policy.total;
  assert.equal(planning.uninformativeCount, 0);
  assert.equal(planning.exhaustive, false);
  assert.equal(planning.depth, 2);
  assert.equal(policy.kind, "uncertain");
  assert.equal(planning.alternatives[0].kind, "decision");
  assert.equal(planning.alternatives.length, 101);
  assert.ok(policy.lowerBound <= feasible);
  assert.ok(feasible < policy.total);
  assert.equal(policy.total, 800);
  assert.equal(planning.alternatives.find(route => route.study?.id === "fields").branches[0].next.kind, "uncertain");
  assert.throws(() => recordDecision(plan), /推奨未確定/);
  assert.equal(plan.decision, undefined);
});

test("a large plan can still certify stopping when other routes cannot improve its upper bound", () => {
  const plan = infrastructure();
  plan.studies = Array.from({ length: 100 }, (_, index) => ({
    ...plan.studies[0], id: `study-${index}`, group: `group-${index}`, cost: 150,
  }));
  const { planning, policy } = analyze(plan);
  assert.equal(planning.exhaustive, false);
  assert.equal(planning.depth, 2);
  assert.equal(planning.alternatives.length, 101);
  assert.equal(planning.alternatives[0].kind, "decision");
  assert.equal(policy.kind, "decision");
  close(policy.total, policy.lowerBound);
  assert.deepEqual(recordDecision(plan).decision, { actionId: "A" });
});

test("every continuation fits the remaining budget and deadline and uses independent sources", () => {
  const plan = logistics();
  assert.equal(analyze({ ...plan, budget: 39 }).policy.kind, "decision");
  assert.equal(analyze({ ...plan, deadlineDays: 4 }).policy.kind, "decision");
  const repeatedSource = { ...plan, studies: [plan.studies[0], { ...plan.studies[1], group: plan.studies[0].group }] };
  assert.equal(analyze(repeatedSource).policy.kind, "decision");

  const preview = analyze(plan).forecast("load", 2);
  assert.equal(preview.branches[0].next.kind, "decision");
  const actual = analyze(recordObservation(plan, observation("load", "within", 2)));
  assert.equal(actual.remainingDays, 3);
  assert.equal(actual.remainingBudget, 30);
  assert.equal(actual.policy.kind, "decision");
  assert.equal(actual.route().branches[0].next.action, actual.policy.action);
});

test("the observed branch and final decision survive serialization and preserve the evidence", () => {
  const plan = logistics();
  assert.throws(() => recordDecision(plan), /調査結果を記録/);
  const within = recordObservation(plan, observation("load", "within", 1));
  assert.equal(analyze(within).policy.study.id, "migration");
  assert.throws(() => recordDecision(within), /調査結果を記録/);
  for (const [outcome, actionId] of [["pass", "B"], ["fail", "A"]]) {
    const withPoC = recordObservation(within, observation("migration", outcome, 4));
    assert.equal(recordDecision(withPoC).decision.actionId, actionId);
  }

  const outside = recordObservation(plan, observation("load", "outside", 1));
  const finalized = recordDecision(outside);
  const stored = validatePlan(JSON.parse(JSON.stringify(finalized)));
  assert.equal(stored.decision.actionId, "A");
  assert.equal(analyze(stored).route().record.outcomeId, "outside");
  assert.equal(stored.observations[0].location, "p.4");
  assert.throws(() => recordObservation(stored, observation("migration", "pass", 4)), /決定済み/);
  assert.throws(() => validatePlan({ ...stored, decision: { actionId: "B" } }), /決定と調査計画が一致/);
});

test("infrastructure study matches the hand calculation and now wins a break-even tie", () => {
  const plan = validatePlan(infrastructure());
  const report = analyze(plan);
  const [poc, logs, now] = report.ranked;
  assert.deepEqual([poc.study.id, logs.study.id, now.study.id], ["poc", "logs", NOW]);
  assert.equal(report.current.action, 0);
  close(report.current.currentCost, 800);
  close(report.current.perfectCost, 660);
  close(report.current.evpi, 140);
  close(poc.branches[0].probability, 0.66);
  assert.deepEqual(poc.branches.map(branch => branch.action), [1, 0]);
  close(poc.evsi, 108);
  close(poc.afterCost, 692);
  close(poc.total, 722);
  close(poc.net, 78);

  plan.studies[0].cost = 108;
  plan.studies[1].cost = 100;
  assert.equal(analyze(plan).recommendation.study.id, NOW);
});

test("unobserved and impossible outcomes preserve exact value bounds across more than two actions", () => {
  const problem = information.prepare([[0, 4, 6], [5, 0, 4], [5, 4, 0]], [0.5, 0.25, 0.25]);
  close(problem.currentCost, 2.5);
  const perfect = information.evaluate(problem, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  close(perfect.evsi, problem.evpi);
  assert.deepEqual(perfect.branches.map(branch => branch.action), [0, 1, 2]);
  const uninformative = information.evaluate(problem, [[0.6, 0.4, 0], [0.6, 0.4, 0], [0.6, 0.4, 0]]);
  close(uninformative.evsi, 0);
  assert.equal(uninformative.branches[2].cost, null);
  assert.equal(information.posterior([0.5, 0.25, 0.25], [0, 0, 0]), null);
});

test("unmodelled probabilities stay pending and a late or too costly study cannot win", () => {
  const plan = infrastructure();
  plan.states[0].probability = null;
  assert.equal(analyze(validatePlan(plan)).recommendation, null);
  plan.states[0].probability = 0.7;
  plan.deadlineDays = 1;
  let report = analyze(plan);
  assert.equal(report.studies[0].status, "late");
  assert.equal(report.recommendation.study.id, "logs");
  plan.studies[1].likelihoods[1][1] = 0.7;
  report = analyze(validatePlan(plan));
  assert.equal(report.studies[1].status, "pending");
  assert.equal(report.recommendation.study.id, NOW);
  plan.studies[1].likelihoods[1][1] = 0.8;
  plan.studies[1].waitCost = 80;
  assert.equal(analyze(plan).recommendation.study.id, NOW);
});

test("fractional study durations can reach the deadline exactly", () => {
  const plan = infrastructure();
  plan.deadlineDays = 0.3;
  plan.studies[0].days = 0.1;
  plan.studies[1].days = 0.2;
  const observed = recordObservation(plan, { studyId: "poc", outcomeId: "low",
    document: "計測結果", location: "1行目", days: 0.1, measurement: null });
  assert.equal(analyze(observed).studies[1].status, "ready");
  observed.studies[1].days = 0.2001;
  assert.equal(analyze(observed).studies[1].status, "late");
});

test("the comparison adapter varies only the chosen estimate and leaves probabilities to the user", () => {
  const item = (ledger_id, low, typical, high) => ({ ledger_id, values: { low, typical, high } });
  const plan = (id, adoption, typical, items) => ({
    id, adoption, selected_candidate_ids: [id], cost: { unit: "時間", scenarios: { typical: { total: typical } }, items },
  });
  const [draft] = draftsFromComparison({
    schema_version: 1, design_id: "if-comparison", case_id: "test", title: "配送先を決める",
    comparison: {
      plans: [
        plan("A", "adoptable", "6", [item("E-006", "0.5", "1", "2"), item("E-007", "2", "5", "11")]),
        plan("B", "adoptable", "8", [item("E-006", "0.5", "1", "2"), item("E-008", "5", "7", "9")]),
        plan("C", "partial", "2", [item("E-009", "1", "2", "4")]),
      ],
      next_measurements: [
        { estimate_id: "E-007", unit: "時間", low: "2", typical: "5", high: "11",
          statement: "注文担当側の変換工数", basis: "試作見積", review_decision_ids: ["D-004"],
          crossings: [{ value: "7", below: "A", above: "B", affects_adoption_rank: true }] },
      ],
    },
  }, "comparison.json");
  assert.deepEqual(draft.actions.map(action => action.id), ["A", "B"]);
  assert.deepEqual(draft.states.map(state => state.costs), [[3, 8], [6, 8], [12, 8]]);
  assert.deepEqual(draft.source.estimate.boundaries, [7]);
  assert.deepEqual(draft.source.estimate.decisionIds, ["D-004"]);
  assert.equal(draft.excluded[0].label, "C");
  assert.equal(analyze(draft).recommendation, null);
});

test("the recorded IF result is replayable, changes the choice, and consumes its source once", () => {
  const plan = orderShipping();
  plan.studies.push({ ...structuredClone(plan.studies[0]), id: "same-record" });
  assert.equal(analyze(plan).current.action, 0);
  const observation = { studyId: "prototype", outcomeId: "above", document: "試作記録", location: "記録行8", days: 1,
    measurement: { value: 8, author: "設計担当", date: "2026-12-07" } };
  const observed = recordObservation(plan, observation);
  assert.equal(plan.observations.length, 0);
  const report = analyze(validatePlan(JSON.parse(JSON.stringify(observed))));
  assert.equal(report.current.action, 1);
  assert.equal(report.remainingDays, 3);
  assert.equal(report.studies.find(row => row.study.id === "same-record").status, "overlap");
  assert.deepEqual(report.history.map(row => [row.before, row.after]), [[0, 1]]);
  assert.equal(report.recommendation.study.id, NOW);
  assert.equal(measurementDraft(observed, observation).estimate_id, "E-007");
  assert.throws(() => recordObservation(observed, observation), /登録済み/);
  assert.throws(() => recordObservation(observed, { ...observation, studyId: "interview" }), /登録済み/);
});

test("the measurement draft retains a decimal that cannot round trip through a JavaScript number", () => {
  const plan = orderShipping();
  const value = "8.1234567890123456789";
  const observation = { studyId: "prototype", outcomeId: "above", document: "試作記録", location: "計測値", days: 1,
    measurement: { value: measurementValue(value), author: "設計担当", date: "2026-12-07" } };
  const observed = recordObservation(plan, observation);
  assert.equal(measurementDraft(observed, observation).measurement.value, value);
  assert.equal(measurementValue("8"), 8);
  assert.equal(measurementValue("-1e-325"), null);
});
