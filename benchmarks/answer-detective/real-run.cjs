"use strict";

const { realCatalog } = require("./real-catalog.cjs");
const { play, unknownPatterns } = require("./run.cjs");

function runRealBenchmarks() {
  const counts = {};
  const failures = [];
  for (const [themeId, fixture] of Object.entries(realCatalog)) {
    for (const target of fixture.candidates) {
      for (const searchContext of [false, true]) {
        const mode = searchContext ? "searchEnabled" : "offline";
        const options = { requireImmediate: false };
        const full = play(themeId, fixture, target, [], searchContext, options);
        const patterns = unknownPatterns(full.history.map(({ questionId }) => questionId));
        for (const unknown of patterns) {
          const result = unknown.length ? play(themeId, fixture, target, unknown, searchContext, options) : full;
          const key = `${target.group}/${mode}/${unknown.length}`;
          const count = counts[key] ??= { played: 0, confirmed: 0, held: 0, failed: 0, mostQuestions: 0 };
          count.played++;
          count.mostQuestions = Math.max(count.mostQuestions, result.answers);
          // The full factual answers must distinguish every candidate in the corpus.
          const expected = unknown.length ? result.expected : "confirm";
          if (result.actual === expected) count[result.actual === "confirm" ? "confirmed" : "held"]++;
          else {
            count.failed++;
            failures.push({ target: target.name, mode, unknown, ...result, expected });
          }
        }
      }
    }
  }
  return { counts, failures };
}

if (require.main === module) {
  const { counts, failures } = runRealBenchmarks();
  console.log(JSON.stringify({ counts, failed: failures.length, firstFailures: failures.slice(0, 10) }, null, 2));
  if (failures.length) process.exitCode = 1;
}

module.exports = { runRealBenchmarks };
