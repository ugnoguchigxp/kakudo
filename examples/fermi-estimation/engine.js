const fermiEngine = (() => {
  "use strict";

  const simulation = Object.freeze({ distribution: "triangular", count: 5000, seed: 48151623 });
  const limits = Object.freeze({ methods: 2, assumptions: 12, steps: 12, inputs: 8, lookups: 4 });
  const operators = Object.freeze({
    add: { symbol: "+", apply: (values) => values.reduce((sum, value) => sum + value, 0) },
    subtract: { symbol: "−", apply: ([a, b]) => a - b },
    multiply: { symbol: "×", apply: (values) => values.reduce((product, value) => product * value, 1) },
    divide: { symbol: "÷", apply: ([a, b]) => a / b },
  });

  function requireText(value, field, maxLength = 300) {
    if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
      throw new Error(`${field}を確認してください。`);
    }
  }

  function requireList(list, field, min, max) {
    if (!Array.isArray(list) || list.length < min || list.length > max) {
      throw new Error(`${field}は${min}〜${max}件で指定してください。`);
    }
  }

  function requireNumber(value, field) {
    if (!Number.isFinite(value) || Math.abs(value) > 1e100) {
      throw new Error(`${field}の数値が計算可能な範囲を超えています。`);
    }
    return value;
  }

  function requireNode(node, known) {
    if (!node || typeof node.id !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(node.id)) {
      throw new Error("計算項目のIDが不正です。");
    }
    requireText(node.label, "計算項目の名前", 80);
    if (known.has(node.id)) throw new Error(`「${node.label}」のIDが重複しています。`);
  }

  function unitKey(powers) {
    return JSON.stringify([...powers].filter(([, power]) => power !== 0).sort());
  }

  function describeUnit(powers) {
    const top = [];
    const bottom = [];
    for (const [name, power] of powers) {
      if (power === 0) continue;
      const exponent = Math.abs(power);
      (power > 0 ? top : bottom).push(exponent === 1 ? name : `${name}^${exponent}`);
    }
    const numerator = top.join("*") || "1";
    return bottom.length ? `${numerator}/(${bottom.join("*")})` : numerator;
  }

  function addPower(powers, name, value) {
    powers.set(name, (powers.get(name) ?? 0) + value);
  }

  function parseUnit(unit) {
    requireText(unit, "単位", 40);
    const superscripts = "⁰¹²³⁴⁵⁶⁷⁸⁹";
    const parts = unit.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, (digits) => `^${[...digits].map((digit) => superscripts.indexOf(digit)).join("")}`)
      .normalize("NFKC").replace(/\s/gu, "").split("/");
    const powers = new Map();
    parts.forEach((part, index) => {
      const group = part.replace(/^\(([^()]*)\)$/u, "$1");
      if (group === "1") return;
      for (const term of group.split(/[*·・×]/u)) {
        const match = /^([\p{L}][\p{L}\p{N}_]*)(?:\^([1-9]\d?))?$/u.exec(term);
        if (!match) throw new Error(`「${unit}」の単位の書き方を確認してください。`);
        addPower(powers, match[1], (index === 0 ? 1 : -1) * Number(match[2] ?? 1));
      }
    });
    return powers;
  }

  function operationUnit(step, inputs) {
    if (step.op === "add" || step.op === "subtract") {
      const first = unitKey(inputs[0].powers);
      if (inputs.some(({ powers }) => unitKey(powers) !== first)) {
        throw new Error(`「${step.label}」の足し引きは単位をそろえてください。`);
      }
      return inputs[0].powers;
    }
    const powers = new Map();
    inputs.forEach((input, index) => {
      for (const [name, power] of input.powers) {
        addPower(powers, name, step.op === "divide" && index === 1 ? -power : power);
      }
    });
    return powers;
  }

  function productRange([a, b], [c, d]) {
    const extremes = [a * c, a * d, b * c, b * d];
    return [Math.min(...extremes), Math.max(...extremes)];
  }

  function operationRange(step, inputs) {
    const ranges = inputs.map(({ range }) => range);
    const [[a, b], [c, d]] = ranges;
    switch (step.op) {
      case "add": return [
        operators.add.apply(ranges.map(([low]) => low)),
        operators.add.apply(ranges.map(([, high]) => high)),
      ];
      case "subtract": return [a - d, b - c];
      case "multiply": return ranges.reduce(productRange);
      case "divide":
        if (c <= 0 && d >= 0) {
          throw new Error(`「${step.label}」の分母が取り得る範囲に0があります。`);
        }
        return productRange([a, b], [1 / d, 1 / c]);
    }
  }

  function compileMethod(method, targetUnit) {
    requireText(method?.name, "推定方法の名前", 80);
    requireText(method.description, "推定方法の説明");
    requireList(method.assumptions, "仮定", 1, limits.assumptions);
    requireList(method.steps, "計算ステップ", 1, limits.steps);

    const index = new Map();
    for (const assumption of method.assumptions) {
      requireNode(assumption, index);
      requireText(assumption.note, `「${assumption.label}」の根拠`);
      if (assumption.kind !== "given" && assumption.kind !== "constant" && assumption.kind !== "assumed") {
        throw new Error(`「${assumption.label}」の根拠の区分が不正です。`);
      }
      const { low, base, high } = assumption;
      for (const value of [low, base, high]) requireNumber(value, `「${assumption.label}」`);
      if (low > base || base > high) {
        throw new Error(`「${assumption.label}」は 下限 ≤ 中心 ≤ 上限 で指定してください。`);
      }
      index.set(assumption.id, { label: assumption.label, unit: assumption.unit,
        powers: parseUnit(assumption.unit), range: [low, high], inputs: [] });
    }

    for (const step of method.steps) {
      requireNode(step, index);
      if (typeof step.op !== "string" || !Object.hasOwn(operators, step.op)) {
        throw new Error(`「${step.label}」の演算が不正です。`);
      }
      const maxInputs = step.op === "subtract" || step.op === "divide" ? 2 : limits.inputs;
      requireList(step.inputs, `「${step.label}」の入力`, 2, maxInputs);
      const inputs = step.inputs.map((id) => {
        if (!index.has(id)) {
          const reference = typeof id === "string" ? `「${id.slice(0, 32)}」` : "";
          throw new Error(`「${step.label}」に未定義の入力${reference}があります。仮定か先行ステップのIDを指定してください。`);
        }
        return index.get(id);
      });
      const powers = parseUnit(step.unit);
      const expected = operationUnit(step, inputs);
      if (unitKey(powers) !== unitKey(expected)) {
        throw new Error(`「${step.label}」の式から得られる単位は「${describeUnit(expected)}」です。指定された「${step.unit}」に必要な換算を式に含めてください。`);
      }
      const range = operationRange(step, inputs);
      for (const value of range) requireNumber(value, `「${step.label}」`);
      index.set(step.id, { label: step.label, unit: step.unit, powers, range, inputs: step.inputs });
    }

    const resultId = method.steps.at(-1).id;
    if (unitKey(index.get(resultId).powers) !== unitKey(targetUnit)) {
      throw new Error(`「${method.name}」の結果の単位が推定対象と一致しません。`);
    }
    const used = new Set();
    function visit(id) {
      if (used.has(id)) return;
      used.add(id);
      index.get(id).inputs.forEach(visit);
    }
    visit(resultId);
    if (used.size !== index.size) {
      const unused = [...index].find(([id]) => !used.has(id))[1];
      throw new Error(`「${unused.label}」は結果の計算に使われていません。`);
    }
    return { method, index, resultId };
  }

  function researchKey(text) {
    return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  }

  function collectTargets(methods) {
    const resultNames = new Set(methods.map((method) => researchKey(method.steps.at(-1).label)));
    const found = new Map();
    methods.forEach((method, methodIndex) => {
      for (const assumption of method.assumptions) {
        if (assumption.lookup == null) continue;
        const { metric, geography, period } = assumption.lookup;
        requireText(metric, "調べる統計の項目", 100);
        requireText(geography, "調べる統計の地域", 80);
        requireText(period, "調べる統計の期間", 80);
        if (assumption.kind !== "assumed" || resultNames.has(researchKey(metric))) {
          throw new Error(`「${assumption.label}」の調査対象は推定に使う基礎量にしてください。`);
        }
        const target = { metric, geography, period, unit: assumption.unit };
        const key = JSON.stringify(target);
        if (!found.has(key)) found.set(key, { target, inputs: [] });
        found.get(key).inputs.push({ methodIndex, assumptionId: assumption.id });
      }
    });
    if (found.size > limits.lookups) throw new Error(`調べる統計は${limits.lookups}件までです。`);
    return [...found.values()];
  }

  function compile(plan) {
    requireText(plan?.scope, "推定対象");
    const targetUnit = parseUnit(plan.unit);
    requireList(plan.methods, "推定方法", 1, limits.methods);
    requireList(plan.checks, "確認したいデータ", 0, 4);
    for (const check of plan.checks) requireText(check, "確認したいデータ");
    const methods = plan.methods.map((method) => compileMethod(method, targetUnit));
    return { methods, targets: collectTargets(plan.methods) };
  }

  function compute(method, inputValues) {
    const values = new Map(method.assumptions.map((assumption, i) => [assumption.id, inputValues[i]]));
    for (const step of method.steps) {
      const value = operators[step.op].apply(step.inputs.map((id) => values.get(id)));
      values.set(step.id, requireNumber(value, `「${step.label}」`));
    }
    return values;
  }

  function randomGenerator(seed) {
    // Mulberry32 keeps the same stream across repeated trials and runtimes.
    let state = seed;
    return () => {
      state = (state + 0x6D2B79F5) | 0;
      let value = Math.imul(state ^ (state >>> 15), state | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function triangular({ low, base, high }, probability) {
    if (low === high) return low;
    const width = high - low;
    const split = (base - low) / width;
    return probability < split
      ? low + width * Math.sqrt(probability * split)
      : high - width * Math.sqrt((1 - probability) * (1 - split));
  }

  function quantile(sorted, probability) {
    const offset = (sorted.length - 1) * probability;
    const index = Math.floor(offset);
    return sorted[index] + (sorted[Math.ceil(offset)] - sorted[index]) * (offset - index);
  }

  function distributionOf(method, resultId) {
    const random = randomGenerator(simulation.seed);
    const samples = Array.from({ length: simulation.count }, () => {
      const inputs = method.assumptions.map((assumption) => triangular(assumption, random()));
      return compute(method, inputs).get(resultId);
    }).sort((a, b) => a - b);
    const min = samples[0];
    const max = samples.at(-1);
    const binCount = min === max ? 1 : 32;
    const counts = Array(binCount).fill(0);
    for (const sample of samples) {
      const position = min === max ? 0 : Math.floor((sample - min) / (max - min) * binCount);
      counts[Math.min(position, binCount - 1)] += 1;
    }
    const binWidth = (max - min) / binCount;
    return {
      p10: quantile(samples, 0.10), p50: quantile(samples, 0.50), p90: quantile(samples, 0.90), min, max,
      bins: counts.map((count, i) => ({ midpoint: min + (i + 0.5) * binWidth, count })),
    };
  }

  function evaluateMethod({ method, index, resultId }) {
    const central = method.assumptions.map(({ base }) => base);
    const values = compute(method, central);
    const value = values.get(resultId);
    const trace = method.steps.map(({ id, label, unit, op, inputs }) => ({
      id, label, unit, symbol: operators[op].symbol, value: values.get(id),
      inputs: inputs.map((source) => {
        const { label: inputLabel, unit: inputUnit } = index.get(source);
        return { label: inputLabel, unit: inputUnit, value: values.get(source) };
      }),
    }));
    const sensitivity = method.assumptions.map(({ id, label, low, high }, i) => {
      const inputs = central.slice();
      inputs[i] = low;
      const atLow = compute(method, inputs).get(resultId);
      inputs[i] = high;
      const atHigh = compute(method, inputs).get(resultId);
      return { id, label, atLow, atHigh, span: Math.abs(atHigh - atLow) };
    }).sort((a, b) => b.span - a.span);
    return { name: method.name, value, trace, sensitivity, distribution: distributionOf(method, resultId) };
  }

  function evaluate(plan) {
    const { methods, targets } = compile(plan);
    return { unit: plan.unit, simulation, methods: methods.map(evaluateMethod), targets };
  }

  function researchTargets(plan) {
    return compile(plan).targets;
  }

  function withInputRange(plan, inputs, { low, base, high }) {
    const updated = structuredClone(plan);
    for (const { methodIndex, assumptionId } of inputs) {
      const item = updated.methods[methodIndex].assumptions.find(({ id }) => id === assumptionId);
      Object.assign(item, { low, base, high });
    }
    compile(updated);
    return updated;
  }

  function withObservedValue(plan, inputs, value) {
    return withInputRange(plan, inputs, { low: value, base: value, high: value });
  }

  function comparisonInputs(plan) {
    const [{ method, index, resultId }] = compile(plan).methods;
    const ratios = method.steps.filter(({ op, id, match_periods }) => op === "divide" && id !== resultId && match_periods);
    const eligible = [...method.assumptions.filter(({ kind }) => kind === "assumed"), ...ratios];
    const sources = new Map(method.assumptions.map(({ id }) => [id, [id]]));
    for (const { id, inputs } of method.steps) sources.set(id, [...new Set(inputs.flatMap((input) => sources.get(input)))]);
    const values = compute(method, method.assumptions.map(({ base }) => base));
    return eligible.map(({ id, label, unit }) => {
      const [low, high] = index.get(id).range;
      const ratio = ratios.find((step) => step.id === id);
      const parts = unit.split("/");
      const denominatorUnit = ratio ? index.get(ratio.inputs[1]).unit : parts.length === 2 ? parts[1] : null;
      return { id, label, unit, low, base: values.get(id), high, denominatorUnit, sourceInputs: sources.get(id) };
    });
  }

  function withComparison(plan, id, range) {
    const input = comparisonInputs(plan).find((item) => item.id === id);
    if (!input) throw new Error("比較データで推定できる入力がありません。");
    if (plan.methods[0].assumptions.some((item) => item.id === id)) {
      return withInputRange(plan, [{ methodIndex: 0, assumptionId: id }], range);
    }

    const updated = structuredClone(plan);
    const method = updated.methods[0];
    const steps = new Map(method.steps.map((step) => [step.id, step]));
    const used = new Set();
    function visit(nodeId) {
      if (used.has(nodeId)) return;
      used.add(nodeId);
      if (nodeId !== id) steps.get(nodeId)?.inputs.forEach(visit);
    }
    visit(method.steps.at(-1).id);
    method.steps = method.steps.filter((step) => used.has(step.id) && step.id !== id);
    method.assumptions = method.assumptions.filter((item) => used.has(item.id));
    method.assumptions.push({ id, label: input.label, unit: input.unit, kind: "assumed", note: "他の比較先の実測値から推定。", ...range });
    compile(updated);
    return updated;
  }

  function productUnit(left, right) {
    return describeUnit(operationUnit({ op: "multiply" }, [left, right].map((unit) => ({ powers: parseUnit(unit) }))));
  }

  function sameUnit(left, right) {
    return unitKey(parseUnit(left)) === unitKey(parseUnit(right));
  }

  return { evaluate, researchTargets, withInputRange, withObservedValue, comparisonInputs, withComparison, productUnit, sameUnit,
    simulation, limits, operatorNames: Object.keys(operators) };
})();

if (typeof module !== "undefined") module.exports = fermiEngine;
