"use strict";

const { evaluate } = require("../../src/kakudo/js/identification/engine.js");

// Each theme has 25 synthetic candidates. The last questions in three themes
// add overlapping evidence so that some skipped replies can be recovered.
const definitions = {
  animals: { label: "動物", seed: [1, 0], questions: [
    "水辺で活動しますか？", "夜に活動しますか？", "群れを作りますか？",
    "季節によって長距離を移動しますか？", "地面に巣穴を作りますか？",
  ], extraMasks: [] },
  people: { label: "人物", seed: [5, 3], questions: [
    "海沿いの町で活動しましたか？", "研究の仕事をしていましたか？", "著書がありますか？",
    "舞台に立ったことがありますか？", "事業を起こしましたか？", "市から功績を表彰されましたか？",
  ], extraMasks: [31] },
  objects: { label: "道具", seed: [7, 2], questions: [
    "手で持って使いますか？", "折りたためますか？", "ふたが付いていますか？",
    "電池で動きますか？", "水洗いできますか？", "屋外で使いますか？", "吊るして保管できますか？",
  ], extraMasks: [21, 10] },
  places: { label: "名所", seed: [9, 7], questions: [
    "海沿いにありますか？", "展望台がありますか？", "公園の中にありますか？",
    "入場の受付がありますか？", "夜間も公開していますか？", "展示室がありますか？",
    "案内人がいますか？", "広場がありますか？",
  ], extraMasks: [31, 13, 22] },
};

function oddBitCount(value) {
  let odd = false;
  for (; value; value &= value - 1) odd = !odd;
  return odd;
}

const fixtures = Object.fromEntries(Object.entries(definitions).map(([themeId, { label, seed: [multiple, offset], questions, extraMasks }]) => {
  const masks = [1, 2, 4, 8, 16, ...extraMasks];
  const attributes = questions.map((text, index) => ({ id: `fixture${index + 1}`, text }));
  const candidates = Array.from({ length: 25 }, (_, index) => {
    const pattern = (multiple * index + offset) % 32;
    const number = String(index + 1).padStart(2, "0");
    return {
      id: `${themeId}-${number}`,
      name: `検証${label}${number}`,
      builtIn: true,
      facts: Object.fromEntries(attributes.map(({ id }, questionIndex) => [id, oddBitCount(pattern & masks[questionIndex])])),
    };
  });
  return [themeId, { label, attributes, candidates, measures: [], examples: candidates.slice(0, 2).map(({ name }) => name) }];
}));

function unknownPatterns(questionIds) {
  const choices = [[]];
  for (const [index, id] of questionIds.entries()) {
    choices.push([id]);
    for (const other of questionIds.slice(index + 1)) choices.push([id, other]);
  }
  return choices;
}

function matches(candidate, answers) {
  return answers.every(({ questionId, answer }) => candidate.facts[questionId] === (answer === "yes"));
}

function play(themeId, fixture, target, unknown, searchContext, { requireImmediate = true } = {}) {
  const { attributes, candidates, measures } = fixture;
  const expected = candidates.filter((candidate) => attributes.every(({ id }) => (
    unknown.includes(id) || candidate.facts[id] === target.facts[id]
  ))).length === 1 ? "confirm" : "hold";
  const options = { searchContext, adaptive: searchContext, classify: themeId === "people", continueLocally: true };
  const actions = [];
  for (;;) {
    const snapshot = evaluate(attributes, candidates, actions, measures, options);
    const certain = actions.filter(({ answer }) => answer !== "unknown");
    const compatible = candidates.filter((candidate) => matches(candidate, certain));
    const outcome = { expected, answers: actions.length, compatible: compatible.length, weight: snapshot.ranked[0]?.probability, history: actions };
    if (snapshot.guess) {
      const { id } = snapshot.guess.candidate;
      const finish = [...actions, { type: "guess", candidateId: id, answer: "yes" }];
      const cleared = evaluate(attributes, candidates, finish, measures, options).confirmed?.candidate.id === target.id;
      const outcomeName = id !== target.id ? "wrong" : compatible.length > 1 ? "early" : cleared ? "confirm" : "uncleared";
      return { ...outcome, actual: outcomeName, proposed: id };
    }
    if (requireImmediate && compatible.length === 1 && certain.length >= 3) return { ...outcome, actual: "stalled" };
    const questionId = snapshot.question?.id;
    if (!Object.hasOwn(target.facts, questionId)) return { ...outcome, actual: "hold" };
    if (actions.some((action) => action.questionId === questionId)) return { ...outcome, actual: "repeated" };
    actions.push({ type: "answer", questionId, answer: unknown.includes(questionId) ? "unknown" : target.facts[questionId] ? "yes" : "no" });
  }
}

function runBenchmarks() {
  const counts = {};
  const failures = [];
  for (const [themeId, fixture] of Object.entries(fixtures)) {
    const patterns = unknownPatterns(fixture.attributes.map(({ id }) => id));
    for (const candidate of fixture.candidates) {
      for (const unknown of patterns) {
        for (const searchContext of [false, true]) {
          const mode = searchContext ? "searchEnabled" : "offline";
          const key = `${mode}/${unknown.length}`;
          const count = counts[key] ??= { expectedConfirm: 0, expectedHold: 0, confirmed: 0, held: 0, failed: 0 };
          const result = play(themeId, fixture, candidate, unknown, searchContext);
          count[result.expected === "confirm" ? "expectedConfirm" : "expectedHold"]++;
          if (result.actual === result.expected) count[result.actual === "confirm" ? "confirmed" : "held"]++;
          else {
            count.failed++;
            failures.push({ themeId, target: candidate.id, mode, unknown, ...result });
          }
        }
      }
    }
  }
  return { candidates: Object.values(fixtures).reduce((sum, fixture) => sum + fixture.candidates.length, 0), counts, failures };
}

if (require.main === module) {
  const result = runBenchmarks();
  const { failures, ...summary } = result;
  console.log(JSON.stringify({ ...summary, failed: failures.length, firstFailures: failures.slice(0, 8) }, null, 2));
  if (failures.length) process.exitCode = 1;
}

module.exports = { fixtures, play, runBenchmarks, unknownPatterns };
