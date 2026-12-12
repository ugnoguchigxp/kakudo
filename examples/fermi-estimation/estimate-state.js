((engine) => {
  "use strict";

  const fields = [["low", "下限"], ["base", "中心"], ["high", "上限"]];

  function inputKey(methodIndex, id) {
    return methodIndex + "/" + id;
  }

  function stringValues(assumption) {
    return Object.fromEntries(fields.map(([name]) => [name, String(assumption[name])]));
  }

  function evidenceCounts(state, methodIndex) {
    const { assumptions } = (state.learnedPlan ?? state.plan).methods[methodIndex];
    const learned = Boolean(state.learnedPlan && methodIndex === 0);
    const wasLearned = ({ id }) => learned && id === state.comparison.input.id;
    const sourced = (item) => !wasLearned(item) && state.sources.has(inputKey(methodIndex, item.id));
    return {
      observed: assumptions.filter(sourced).length,
      learned,
      missing: assumptions.filter((item) => item.lookup && !sourced(item) && !wasLearned(item)).length,
    };
  }

  function setBasePlan(state, plan) {
    const result = engine.evaluate(plan);
    if (state.comparison?.report && plan !== state.plan) state.comparison = { ...state.comparison, stale: true };
    Object.assign(state, { plan, result, learnedPlan: undefined, comparisonMode: undefined });
  }

  function adoptObservation(state, inputs, observation) {
    const plan = engine.withObservedValue(state.plan, inputs, observation.value);
    if (state.result) setBasePlan(state, plan);
    else state.plan = plan;
    for (const { methodIndex, assumptionId } of inputs) {
      state.sources.set(inputKey(methodIndex, assumptionId), observation);
      const draft = state.drafts.get(methodIndex);
      if (draft) {
        const assumptions = plan.methods[methodIndex].assumptions;
        const index = assumptions.findIndex(({ id }) => id === assumptionId);
        draft[index] = stringValues(assumptions[index]);
      }
    }
  }

  function adoptFindings(state, findings) {
    const errors = [];
    for (const { target, inputs, observation } of findings) {
      if (!observation) continue;
      try {
        adoptObservation(state, inputs, observation);
      } catch (error) {
        errors.push(`「${target.metric}」を反映できませんでした。${error.message}`);
      }
    }
    return errors;
  }

  function comparisonAdjustment(comparison) {
    const range = comparison.report?.range ?? comparison.referenceRange;
    return range ? { id: comparison.input.id, range } : null;
  }

  function applyComparison(state, comparison) {
    const adjustment = comparisonAdjustment(comparison);
    if (!adjustment) return;
    const learnedPlan = engine.withComparison(state.plan, adjustment.id, adjustment.range);
    const result = engine.evaluate(learnedPlan);
    Object.assign(state, { comparison, learnedPlan, result, comparisonMode: comparison.report?.range ? "model" : "reference" });
  }

  function saveDraft(state, methodIndex, draft) {
    const plan = structuredClone(state.plan);
    const changed = new Set();
    for (const [index, assumption] of plan.methods[methodIndex].assumptions.entries()) {
      for (const [name, caption] of fields) {
        if (!draft[index][name].trim()) throw new Error("「" + assumption.label + "」の" + caption + "を入力してください。");
        const value = Number(draft[index][name]);
        if (value !== assumption[name]) changed.add(assumption.id);
        assumption[name] = value;
      }
    }
    setBasePlan(state, plan);
    for (const id of changed) state.sources.delete(inputKey(methodIndex, id));
    state.drafts.delete(methodIndex);
  }

  function resetMethod(state, methodIndex) {
    const plan = structuredClone(state.plan);
    const assumptions = state.initialPlan.methods[methodIndex].assumptions;
    plan.methods[methodIndex].assumptions = structuredClone(assumptions);
    setBasePlan(state, plan);
    for (const { id } of assumptions) state.sources.delete(inputKey(methodIndex, id));
    state.drafts.delete(methodIndex);
  }

  const state = { fields, inputKey, stringValues, evidenceCounts, setBasePlan, adoptObservation, adoptFindings,
    comparisonAdjustment, applyComparison, saveDraft, resetMethod };
  if (typeof module === "object" && module.exports) module.exports = state;
  else globalThis.fermiEstimateState = state;
})(typeof module === "object" && module.exports ? require("../../src/kakudo/js/estimation/fermi.js") : globalThis.Kakudo.estimation.fermi);
