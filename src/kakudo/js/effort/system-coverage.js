(function (input) {
  "use strict";

  function referenceCount(bundle, test, proof) {
    const old = bundle.inputs.find(row => row.id === test.cases);
    const shared = bundle.tests.some(other => other.id !== test.id && other.cases === test.cases);
    const setByAnswer = bundle.questions.some(question => question.options.some(option => Object.hasOwn(option.values ?? {}, test.cases)));
    const derived = new Map((bundle.derived ?? []).map(row => [row.id, row.inputs]));
    const reaches = id => id === test.cases || (derived.get(id) ?? []).some(reaches);
    const linked = bundle.tasks.some(task => test.execution.includes(task.id) && task.items.some(row => reaches(row.count)));
    const otherUse = bundle.tasks.some(task => !test.execution.includes(task.id) &&
      task.items.some(row => reaches(row.count) || reaches(row.quantity))) ||
      (bundle.aiUsage?.lines ?? []).some(row => !test.execution.includes(row.task) &&
        [row.count, row.calls, row.runs].some(reaches));
    if (!old || shared || otherUse || setByAnswer || !linked) {
      throw new Error("試験群のケース数を単独の仮定にし、実行作業の件数から参照してください。");
    }
    const count = proof.uniqueCases;
    const complete = proof.verification.status === "complete";
    const remaining = proof.verification.uncovered_count ?? 1;
    const base = complete ? count : Math.max(old.base, count + 1);
    const high = complete ? count : Math.max(base, old.high, count + remaining);
    return { ...old, low: count, base, high, kind: complete ? "fixed" : "bounds",
      basis: "confirmed", source: complete ? "必須ケースと生成ケースを統合し、条件表に対して網羅性を再検査した件数"
        : "確認済みのケース数を下限とし、未確認の設計・検証を上限に含む" };
  }

  function applyCoverage(bundle, testId, proof) {
    input.prepare(bundle);
    const test = bundle.tests.find(row => row.id === testId);
    if (!test?.coverageModel || JSON.stringify(test.coverageModel) !== JSON.stringify(proof?.model)
        || (test.mandatory ?? []).length !== proof.mandatoryCases) {
      throw new Error("検証した条件表・必須ケースと現在の入力が一致しません。");
    }
    const next = structuredClone(bundle);
    next.tests.find(row => row.id === testId).coverage = { ...proof, context: input.coverageContext(bundle, test),
      original: test.coverage?.original ?? bundle.inputs.find(row => row.id === test.cases) };
    if (proof.verification.status !== "unsatisfiable") {
      const ref = referenceCount(bundle, test, proof);
      next.inputs = bundle.inputs.map(row => row.id === ref.id ? ref : row);
    }
    input.prepare(next);
    return next;
  }

  const api = { applyCoverage };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemCoverage = api;
})(typeof module === "object" && module.exports ? require("./system-input.js") : globalThis.Kakudo.effort.systemInput);
