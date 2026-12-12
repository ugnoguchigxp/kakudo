"use strict";

const samples = require("./system-examples.js");

function asList(map) {
  return Object.entries(map ?? {}).map(([question, option]) => ({ question, option }));
}

function spread(row) {
  return { ...row, quote: "", distribution: row.kind === "triangular" ? "triangular" : "bounds" };
}

function proposal(bundle) {
  const answered = bundle.answers ?? {};
  const conditions = bundle.conditions
    .filter(row => Object.entries(row.when).every(([key, value]) => answered[key] == null || answered[key] === value))
    .map(row => ({ ...row, when: asList(Object.fromEntries(Object.entries(row.when).filter(([key]) => answered[key] == null))) }));
  const active = new Set(conditions.map(row => row.id));
  const model = test => test.coverageModel ? {
    parameters: Object.entries(test.coverageModel.parameters).map(([label, values]) => ({ label, values })),
    strength: String(test.coverageModel.strength), forbidden: [],
  } : null;
  return {
    insufficient: "", title: bundle.project.title, scope: bundle.project.scope, outside: bundle.project.outside,
    requirements: bundle.requirements, inputs: bundle.inputs.map(spread), derived: bundle.derived ?? [],
    tasks: bundle.tasks.map(task => ({ ...task, when: asList(task.when) })),
    questions: bundle.questions.filter(row => !answered[row.id]).map(question => ({ ...question,
      options: question.options.map(option => ({ ...option,
        changes: Object.entries(option.values ?? {}).map(([input, row]) => ({ ...spread(row), input })) })) })),
    exclusions: [], conditions, factors: bundle.factors.filter(row => row.conditions.every(id => active.has(id))),
    tests: bundle.tests.map(test => ({ ...test, when: asList(test.when), coverageModel: model(test),
      mandatory: test.mandatory.map(row => ({ ...row, assignment: Object.entries(row.assignment ?? {})
        .map(([parameter, value]) => ({ parameter, value })) })) })),
    environments: bundle.pricing.environments,
  };
}

function modelFixture(bundle = samples.approval()) {
  return { finalResponse: JSON.stringify(proposal(bundle)), queries: [], usage: { input_tokens: 900, output_tokens: 200, cached_input_tokens: 50 } };
}

module.exports = { modelFixture, proposal };
