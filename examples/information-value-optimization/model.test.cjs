"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const information = require("../shared/information-value.js");
const { NOW, analyze, recordObservation, measurementDraft, validatePlan } = require("./model.js");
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
