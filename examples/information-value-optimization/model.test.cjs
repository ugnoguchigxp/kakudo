"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const information = require("../shared/information-value.js");
const { NOW, analyze, recordObservation, measurementDraft, validatePlan, draftsFromComparison, measurementValue } = require("./model.js");
const { infrastructure, orderShipping } = require("./scenarios.js");

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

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
