"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { evaluate, researchTargets, withObservedValue } = require("../../src/kakudo/js/estimation/fermi.js");
const { createApp } = require("./serve.cjs");

const origin = "http://127.0.0.1:4178";

function libraryPlan() {
  return {
    scope: "市立図書館で1年に貸し出す本の数。", unit: "冊/年", checks: ["住民あたり貸出実績"],
    methods: [{
      name: "人口から推定", description: "住民の数に1人あたりの年間貸出冊数を掛ける。",
      assumptions: [
        { id: "residents", label: "市内人口", unit: "人", kind: "assumed", low: 8000, base: 10000, high: 12000,
          note: "市の規模から仮置き", lookup: { metric: "住民基本台帳の人口", geography: "仮想市", period: "2025年" } },
        { id: "books", label: "住民1人あたりの貸出", unit: "冊/(人*年)", kind: "assumed", low: 2, base: 4, high: 7,
          note: "利用しない住民も含む平均", lookup: null },
      ],
      steps: [{ id: "loans", label: "年間図書貸出数", unit: "冊/年", op: "multiply", inputs: ["residents", "books"] }],
    }],
  };
}

function routeRequest(path, body, site = origin) {
  return new Request(origin + path, {
    method: "POST", body: JSON.stringify(body), headers: { Origin: site, "Content-Type": "application/json" },
  });
}

function modelResponse(value, queries = []) {
  return { finalResponse: JSON.stringify(value), queries };
}

test("中央の試算、式の入力、独立な三角分布、感度を同じ計画から再現する", () => {
  const plan = libraryPlan();
  const result = evaluate(plan);
  const [method] = result.methods;
  assert.equal(method.value, 40000);
  assert.deepEqual(method.trace[0].inputs.map(({ value }) => value), [10000, 4]);
  assert.deepEqual(method.sensitivity.map(({ id, atLow, atHigh }) => [id, atLow, atHigh]), [
    ["books", 20000, 70000], ["residents", 32000, 48000],
  ]);
  const { p10, p50, p90, bins } = method.distribution;
  assert.ok(p10 > 16000 && p10 < p50 && p50 < p90 && p90 < 84000);
  assert.equal(bins.reduce((sum, { count }) => sum + count, 0), 5000);
  assert.deepEqual(evaluate(plan), result);
});

test("別の問いでも計画の式を実行し、先行ステップの値と複合単位を引き継ぐ", () => {
  const { methods } = evaluate({
    scope: "車両が定められた走行距離を走り終えた後の残量。", unit: "kWh", checks: [],
    methods: [{
      name: "電力量を差し引く", description: "走行に使うエネルギーを出発時の残量から引く。",
      assumptions: [
        { id: "initial", label: "出発時の残量", unit: "kWh", kind: "given", low: 50, base: 50, high: 50, note: "与件" },
        { id: "distance", label: "距離", unit: "km", kind: "given", low: 120, base: 120, high: 120, note: "与件" },
        { id: "per_km", label: "距離あたりの消費電力", unit: "kWh/km", kind: "given", low: 0.2, base: 0.2, high: 0.2, note: "与件" },
      ],
      steps: [
        { id: "use", label: "走行時の使用量", unit: "kWh", op: "multiply", inputs: ["distance", "per_km"] },
        { id: "remaining", label: "残量", unit: "kWh", op: "subtract", inputs: ["initial", "use"] },
      ],
    }],
  });
  assert.deepEqual(methods[0].trace.map(({ value }) => value), [24, 26]);
  assert.equal(methods[0].distribution.p10, 26);
  assert.equal(methods[0].distribution.p90, 26);
});

test("順序、単位、範囲と分母の検査を通らない計画は実行しない", () => {
  const wrongUnit = libraryPlan();
  wrongUnit.methods[0].steps[0].unit = "人";
  assert.throws(() => evaluate(wrongUnit), /単位/);
  const wrongId = libraryPlan();
  wrongId.methods[0].steps[0].inputs[0] = "loans";
  assert.throws(() => evaluate(wrongId), /未定義/);
  const badRange = libraryPlan();
  badRange.methods[0].assumptions[0].low = 10001;
  assert.throws(() => evaluate(badRange), /下限/);
  const zero = libraryPlan();
  zero.unit = "人^2*年/冊";
  zero.methods[0].assumptions[1].low = 0;
  Object.assign(zero.methods[0].steps[0], { op: "divide", unit: zero.unit });
  assert.throws(() => evaluate(zero), /分母.*0/);
});

test("容積の比から個数を求めるには1個あたりの単位を式に含める", () => {
  const plan = {
    scope: "容器を小片で満たす個数。", unit: "個", checks: [], methods: [{
      name: "容積で見積もる", description: "全容積を小片1個あたりの容積で割る。",
      assumptions: [
        { id: "space", label: "全容積", unit: "m³", kind: "given", low: 10, base: 10, high: 10, note: "与件" },
        { id: "piece", label: "小片の容積", unit: "m^3", kind: "given", low: 0.25, base: 0.25, high: 0.25, note: "与件" },
        { id: "one", label: "基準の個数", unit: "個", kind: "given", low: 1, base: 1, high: 1, note: "換算" },
      ],
      steps: [
        { id: "each", label: "1個あたりの容積", unit: "m^3/個", op: "divide", inputs: ["piece", "one"] },
        { id: "count", label: "必要な個数", unit: "個", op: "divide", inputs: ["space", "each"] },
      ],
    }],
  };
  assert.equal(evaluate(plan).methods[0].value, 40);
  plan.methods[0].steps[1].inputs[1] = "piece";
  assert.throws(() => evaluate(plan), /単位は「1」/);
});

test("調査対象は使われる入力値だけに限定し、方法間の同じ項目をまとめる", () => {
  const plan = libraryPlan();
  plan.methods.push(structuredClone(plan.methods[0]));
  const [lookup] = researchTargets(plan);
  assert.equal(researchTargets(plan).length, 1);
  assert.deepEqual(lookup.inputs, [{ methodIndex: 0, assumptionId: "residents" }, { methodIndex: 1, assumptionId: "residents" }]);
  plan.methods[0].assumptions[0].lookup.metric = "年間図書貸出数";
  assert.throws(() => researchTargets(plan), /基礎量/);
});

test("計画の作成と検査は検索なしで行い、検査された入力統計を試算に反映する", async () => {
  const calls = [];
  const plan = libraryPlan();
  const observation = { value: 10931, unit: "人", geography: "仮想市", period: "2025-10-01",
    source_title: "人口統計表", source_url: "https://example.org/statistics/2025", source_row: "市内人口 10,931人" };
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    calls.push({ input, search });
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    if (!search) return modelResponse(plan);
    return modelResponse({ observation, rejection_reason: null }, ["仮想市 台帳 2025 人口"]);
  } });
  const question = "仮想市の図書館では1年間に何冊の本が借りられる？";
  const reply = await handle(routeRequest("/api/plan", { question }));
  assert.equal(reply.status, 200);
  const generated = await reply.json();
  assert.equal(evaluate(generated.plan).methods[0].value, 40000);
  assert.deepEqual(calls, [{ input: { question }, search: false }, { input: { question, plan }, search: false }]);

  const research = await handle(routeRequest("/api/research", { plan: generated.plan, approval: generated.approval }));
  assert.equal(research.status, 200);
  assert.deepEqual(calls[2], { input: { ...plan.methods[0].assumptions[0].lookup, unit: "人" }, search: true });
  const { findings } = await research.json();
  assert.deepEqual(findings[0].observation, observation);
  assert.deepEqual(findings[0].queries, ["仮想市 台帳 2025 人口"]);
  const withSource = withObservedValue(generated.plan, findings[0].inputs, observation.value);
  assert.equal(evaluate(withSource).methods[0].value, 43724);
  assert.equal(evaluate(generated.plan).methods[0].value, 40000);

  const changed = structuredClone(generated.plan);
  changed.methods[0].assumptions[0].lookup.metric = "前年度の実際の貸出数";
  assert.equal((await handle(routeRequest("/api/research", { plan: changed, approval: generated.approval }))).status, 400);
  assert.equal(calls.length, 3);
});

test("統計の対象地域が違う場合は値を採用せず、元の仮定を維持する", async () => {
  const plan = libraryPlan();
  plan.methods[0].assumptions[0].lookup.geography = "仮想市A";
  let geography = "仮想市B";
  const handle = createApp({ run: async ({ search, outputSchema }) => {
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    if (!search) return modelResponse(plan);
    const observation = { value: 90000, unit: "人", geography, period: "2025年",
      source_title: "合成人口統計", source_url: "https://example.org/statistics", source_row: "人口 90,000人" };
    return modelResponse({ observation, rejection_reason: null }, ["住民基本台帳の人口"]);
  } });
  const planned = await handle(routeRequest("/api/plan", { question: "仮想市Aの年間図書貸出数は？" }));
  const approved = await planned.json();
  const research = async () => (await (await handle(routeRequest("/api/research", approved))).json()).findings[0];

  const rejected = await research();
  assert.equal(rejected.observation, null);
  assert.match(rejected.note, /仮想市A.*仮想市B/);
  assert.equal(evaluate(approved.plan).methods[0].value, 40000);

  geography = "　仮想市Ａ　";
  const matched = await research();
  assert.equal(matched.observation.value, 90000);
  assert.equal(matched.note, "");
  assert.equal(evaluate(withObservedValue(approved.plan, matched.inputs, 90000)).methods[0].value, 360000);
});

test("無効な計画は一度だけ組み直せ、計画中の検索や検索記録のない出典を採用しない", async () => {
  let attempts = 0;
  let searches = 0;
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    if (search) {
      searches += 1;
      return modelResponse({ observation: { unit: "人", value: 10000 } });
    }
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    attempts += 1;
    const plan = libraryPlan();
    if (attempts === 1) plan.methods[0].steps[0].unit = "人";
    else {
      assert.match(input.validation_error, /単位/);
      assert.equal(input.previous_plan.methods[0].steps[0].unit, "人");
    }
    return modelResponse(plan);
  } });
  const reply = await handle(routeRequest("/api/plan", { question: "市の貸出冊数？" }));
  assert.equal(reply.status, 200);
  const { plan, approval } = await reply.json();
  assert.equal(attempts, 2);
  const search = await handle(routeRequest("/api/research", { plan, approval }));
  assert.equal((await search.json()).findings[0].observation, null);
  assert.equal(searches, 2);
  const searchedDirectly = createApp({ run: async () => modelResponse(libraryPlan(), ["回答を検索"]) });
  assert.equal((await searchedDirectly(routeRequest("/api/plan", { question: "貸出冊数？" }))).status, 502);
});

test("検索記録がない統計だけを再調査し、一次資料で取得した値を採用する", async () => {
  const plan = libraryPlan();
  const [method] = plan.methods;
  method.assumptions[0].lookup.metric = "国勢調査の市人口";
  const observation = { value: 10931, unit: "人", geography: "仮想市", period: "2025年",
    source_title: "人口統計表", source_url: "https://example.org/statistics/2025", source_row: "市内人口 10,931人" };
  const searches = [];
  const handle = createApp({ run: async ({ input, search, outputSchema, reasoningEffort }) => {
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    if (!search) return modelResponse(plan);
    searches.push(input);
    if (searches.length === 1) return modelResponse({ observation: { ...observation, value: 15000 }, rejection_reason: null });
    assert.equal(reasoningEffort, "medium");
    return modelResponse({ observation, rejection_reason: null }, ["仮想市 2025年 国勢調査の市人口"]);
  } });
  const approved = await (await handle(routeRequest("/api/plan", { question: "仮想市の図書館の年間貸出冊数を推定する" }))).json();
  const { findings } = await (await handle(routeRequest("/api/research", approved))).json();
  const target = { ...method.assumptions[0].lookup, unit: "人" };
  assert.deepEqual(searches, [target, target]);
  assert.deepEqual(findings[0].observation, observation);
});

test("対象組織の定員に補正率を掛ける計画は検査で差し戻す", async () => {
  const circular = {
    scope: "市警察の警察官の現員。", unit: "人", checks: [], methods: [{
      name: "定員から推定", description: "警察官の定員に充足率を掛ける。",
      assumptions: [
        { id: "authorized", label: "市警察官の定員", unit: "人", kind: "assumed", low: 8500, base: 9500, high: 10500,
          note: "大都市の規模から仮置き", lookup: { metric: "市警察の定員", geography: "対象市", period: "直近" } },
        { id: "filled", label: "充足率", unit: "1", kind: "assumed", low: 0.85, base: 0.93, high: 1,
          note: "欠員を考慮", lookup: null },
      ],
      steps: [{ id: "officers", label: "警察官の現員", unit: "人", op: "multiply", inputs: ["authorized", "filled"] }],
    }],
  };
  const issue = "市警察官の定員は答えに近いので、市の人口と比較地域の比率から計算してください。";
  const inputs = [];
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    assert.equal(search, false);
    if (outputSchema.properties.issue) {
      assert.deepEqual(input.plan, circular);
      return modelResponse({ issue: { method_index: 0, assumption_id: "authorized", explanation: issue }, lookups: [] });
    }
    inputs.push(input);
    return modelResponse(circular);
  } });
  assert.equal(evaluate(circular).methods[0].value, 8835);
  const question = "対象市の警察官は何人？";
  const result = await handle(routeRequest("/api/plan", { question }));
  assert.equal(result.status, 502);
  assert.match((await result.json()).error, /市の人口と比較地域の比率/);
  assert.deepEqual(inputs, [{ question }, { question, previous_plan: circular,
    validation_error: `「市警察官の定員」を答えから独立した入力に置き換えてください。${issue}` }]);
  assert.equal((await handle(routeRequest("/api/research", { plan: circular }))).status, 400);
});

test("独立した式に足りない基礎統計の調査項目を検査時に補う", async () => {
  const plan = libraryPlan();
  const populationLookup = plan.methods[0].assumptions[0].lookup;
  plan.methods[0].assumptions[0].lookup = null;
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    assert.equal(search, false);
    if (outputSchema.properties.issue) {
      assert.deepEqual(input.plan, plan);
      return modelResponse({ issue: null, lookups: [{ method_index: 0, assumption_id: "residents", lookup: populationLookup }] });
    }
    return modelResponse(plan);
  } });
  const reply = await handle(routeRequest("/api/plan", { question: "市の貸出冊数？" }));
  assert.equal(reply.status, 200);
  const reviewed = await reply.json();
  assert.deepEqual(researchTargets(reviewed.plan)[0].target, { ...populationLookup, unit: "人" });
  assert.deepEqual(reviewed.plan.methods[0].steps, plan.methods[0].steps);
});

test("問いにない統計値を定数扱いせず調査対象に戻す", async () => {
  const plan = libraryPlan();
  const resident = plan.methods[0].assumptions[0];
  const lookup = resident.lookup;
  Object.assign(resident, { kind: "given", given_text: "2025年", low: 10000, base: 10000, high: 10000, lookup: null });
  const handle = createApp({ run: async ({ input, outputSchema }) => {
    if (outputSchema.properties.issue) {
      assert.deepEqual(input.unsupported_givens, [{ method_index: 0, assumption_id: "residents" }]);
      assert.equal(input.plan.methods[0].assumptions[0].kind, "assumed");
      return modelResponse({ issue: null, lookups: [{ method_index: 0, assumption_id: "residents", lookup }] });
    }
    return modelResponse(plan);
  } });
  for (const quote of ["2025年", "三年分"]) {
    resident.given_text = quote;
    const reply = await handle(routeRequest("/api/plan", { question: `${quote}の市の貸出冊数？` }));
    assert.equal(reply.status, 200);
    const result = await reply.json();
    assert.equal(result.plan.methods[0].assumptions[0].kind, "assumed");
    assert.deepEqual(researchTargets(result.plan)[0].target, { ...lookup, unit: "人" });
  }
});

test("漢数字と桁区切りで書かれた与件を、問いに指定された値で固定する", async () => {
  const plan = libraryPlan();
  const [resident] = plan.methods[0].assumptions;
  const handle = createApp({ run: async ({ input, outputSchema }) => {
    if (outputSchema.properties.issue) {
      assert.equal(input.unsupported_givens, undefined);
      return modelResponse({ issue: null, lookups: [] });
    }
    return modelResponse(plan);
  } });
  for (const [quote, size] of [["三千二百人", 3200], ["1万2千人", 12000], ["1,234,500人", 1234500]]) {
    Object.assign(resident, { kind: "given", given_text: quote, low: size - 1, base: size, high: size + 1, lookup: null });
    const response = await handle(routeRequest("/api/plan", { question: `人口${quote}の市の貸出冊数？` }));
    const { plan: reviewed, error } = await response.json();
    assert.equal(response.status, 200, `${quote}: ${error}`);
    const { kind, low, base, high } = reviewed.methods[0].assumptions[0];
    assert.deepEqual([kind, low, base, high], ["given", size, size, size]);
  }
});

test("取得できなかった統計は理由を再計画に渡し、同じ調査を繰り返さない", async () => {
  const unavailable = [{ target: researchTargets(libraryPlan())[0].target, note: "台帳の集計が公開されていなかった。" }];
  const calls = [];
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    assert.equal(search, false);
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    calls.push(input);
    const plan = libraryPlan();
    if (input.validation_error) plan.methods[0].assumptions[0].lookup.metric = "国勢調査の常住人口";
    return modelResponse(plan);
  } });
  const question = "市の貸出冊数？";
  const reply = await handle(routeRequest("/api/plan", { question, unavailable }));
  assert.equal(reply.status, 200);
  const outcome = await reply.json();
  assert.equal(researchTargets(outcome.plan)[0].target.metric, "国勢調査の常住人口");
  assert.deepEqual(calls[0], { question, unavailable_statistics: unavailable });
  assert.match(calls[1].validation_error, /得られなかった統計/);
});

test("定義の違う資料や対象年の異なる基礎統計で比率を作らない", async () => {
  const plan = libraryPlan();
  plan.unit = "冊/(人*年)";
  const method = plan.methods[0];
  method.assumptions[0].lookup.period = "直近公表値";
  Object.assign(method.assumptions[1], { label: "市内貸出冊数", unit: "冊/年",
    lookup: { metric: "市内の図書貸出冊数", geography: "仮想市", period: "直近公表値" } });
  Object.assign(method.steps[0], { label: "住民当たりの年間貸出冊数", op: "divide", unit: plan.unit,
    inputs: ["books", "residents"], match_periods: true });

  let wrongDefinition = true;
  let canMatchYear = false;
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    if (!search) return modelResponse(plan);
    const loans = input.unit === "冊/年";
    const year = loans || (canMatchYear && input.period === "2024年") ? "2024年" : "2022年";
    const observation = { value: loans ? 25000 : 11500, unit: input.unit, geography: "仮想市", period: year,
      source_title: "公開統計表", source_url: "https://example.org/statistics", source_row: "発表資料の数値" };
    return modelResponse({ observation, rejection_reason: loans && wrongDefinition ? "貸出冊数ではなく蔵書数でした。" : null }, [input.metric]);
  } });
  const reply = await handle(routeRequest("/api/plan", { question: "住民あたりの年間貸出冊数？" }));
  assert.equal(reply.status, 200);
  const approved = await reply.json();
  const first = await (await handle(routeRequest("/api/research", approved))).json();
  assert.ok(first.findings[0].observation);
  assert.equal(first.findings[1].observation, null);
  assert.match(first.findings[1].note, /蔵書数/);

  wrongDefinition = false;
  const second = await (await handle(routeRequest("/api/research", approved))).json();
  assert.ok(second.findings.every(({ observation, note }) => observation === null && note.includes("対象年をそろえられません")));

  canMatchYear = true;
  const third = await (await handle(routeRequest("/api/research", approved))).json();
  assert.ok(third.findings.every(({ observation }) => observation?.period === "2024年"));
  assert.equal(third.findings[0].target.period, "2024年");
});

test("公表率を1人あたりに換算し、同じ年が資料に複数回現れても採用できる", async () => {
  const plan = libraryPlan();
  const method = plan.methods[0];
  plan.unit = "人";
  method.assumptions[0].lookup = null;
  Object.assign(method.assumptions[1], { label: "比較集団の参加率", unit: "人/人", low: 0.001, base: 0.002, high: 0.003,
    lookup: { metric: "住民あたりの参加者", geography: "比較地域", period: "2018年" } });
  Object.assign(method.steps[0], { label: "想定参加者", unit: "人" });
  const handle = createApp({ run: async ({ input, search, outputSchema }) => {
    if (outputSchema.properties.issue) return modelResponse({ issue: null, lookups: [] });
    if (!search) return modelResponse(plan);
    const observation = { value: 241, unit: "人/100,000人", geography: "比較地域", period: "2018年（2018年6月時点）",
      source_title: "公開統計", source_url: "https://example.org/statistics", source_row: "住民100,000人あたり241人" };
    return modelResponse({ observation, rejection_reason: null }, [input.metric]);
  } });
  const reply = await handle(routeRequest("/api/plan", { question: "市内の参加者は何人？" }));
  assert.equal(reply.status, 200);
  const approved = await reply.json();
  const { findings } = await (await handle(routeRequest("/api/research", approved))).json();
  assert.equal(findings[0].observation.value, 0.00241);
  assert.equal(findings[0].observation.unit, "人/人");
  assert.match(findings[0].observation.source_row, /100,000人あたり241人/);
});

test("同一画面からの妥当な入力を受け付け、ブラウザからアプリの資材を取得できる", async () => {
  let invoked = false;
  const handle = createApp({ run: async () => { invoked = true; } });
  assert.equal((await handle(routeRequest("/api/plan", { question: "貸出冊数？" }, "https://example.org"))).status, 403);
  assert.equal((await handle(routeRequest("/api/plan", { question: " " }))).status, 400);
  assert.equal((await handle(routeRequest("/api/research", { plan: {} }))).status, 400);
  assert.equal(invoked, false);
  const index = await handle(new Request(origin + "/fermi-estimation/index.html"));
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /<textarea id="question"[^>]*><\/textarea>/);
  assert.match(html, /<script defer src="\.\.\/shared\/calculation-help\.js"><\/script>/);
  assert.match(html, /<calculation-help>\s*<template>\s*<p id="help-summary">/);
  assert.match(html, /id="learning-evidence"/);
  assert.doesNotMatch(html, /id="learning-data"/);
  for (const path of ["/shared/calculation-help.js", "/shared/calculation-help.css", "/shared/demo-layout.css", "/fermi-estimation/estimate-state.js"]) {
    assert.equal((await handle(new Request(origin + path))).status, 200);
  }
  assert.equal((await handle(new Request(origin + "/fermi-estimation/serve.cjs"))).status, 404);
});

test("承認済みの基礎統計から比較先を計画し、対象を伏せた検索で前年・出典なしの行を除外して検証する", async () => {
  const plan = libraryPlan();
  plan.unit = "冊";
  const [method] = plan.methods;
  method.steps[0].unit = "冊";
  method.assumptions[1].unit = "冊/人";
  method.assumptions[1].lookup = { metric: "住民1人あたりの年間貸出冊数", geography: "比較集団", period: "2025年" };
  const groups = Array.from({ length: 18 }, (_, i) => ({ name: `比較市${i}`, region: "別の州" }));
  const providedTarget = { name: "仮想市", region: "対象の州" };
  const lookups = [];
  let checkedPlan;
  const handle = createApp({ run: async ({ input, search }) => {
    if (!search && input.question && !input.plan) return modelResponse(plan);
    if (!search && input.plan) return modelResponse({ issue: null, lookups: [] });
    if (!search && input.feature_choices) {
      checkedPlan = input;
      return modelResponse({ comparison: { input_id: "books", feature_id: "residents", target_names: ["仮想市"],
        target_regions: ["対象の州"], feature_metric: "住民数", measurement_metric: "市立図書館の年間貸出冊数",
        divide_by_feature: false, source_hint: "公共図書館データ", groups: [providedTarget, ...groups] }, note: "" });
    }
    if (search && input.metric) {
      if (input.geography === "比較集団") return modelResponse({ observation: null, rejection_reason: "公開比率はありません。" }, ["比較集団 2025 貸出率"]);
      return modelResponse({ observation: { value: 14500, unit: "人", geography: "仮想市", period: "2025年",
        source_title: "人口統計", source_url: "https://example.org/population", source_row: "仮想市 14500人" }, rejection_reason: null }, ["仮想市 2025 人口"]);
    }
    assert.ok(search && input.groups);
    lookups.push(input);
    const rows = input.groups.map(({ group_id, name }) => {
      const feature = 1000 + group_id * 1500;
      const measurement = feature * (2 + group_id);
      return { group_id, feature, measurement, year: group_id === 0 ? 2024 : 2025, citations: group_id === 1 ? [] : [
        { field: "both", title: "公開統計", url: "https://example.org/libraries", row: `${name} 住民数 ${feature} 年間貸出冊数 ${measurement}` },
      ] };
    });
    return modelResponse({ rows, note: "" }, ["別の州 公共図書館データ 2025"]);
  } });
  const approved = await (await handle(routeRequest("/api/plan", { question: "仮想市の市立図書館の貸出冊数？" }))).json();
  const evidence = await (await handle(routeRequest("/api/research", approved))).json();
  assert.equal((await handle(routeRequest("/api/comparisons", { ...approved, ...evidence, findings: [] }))).status, 400);
  assert.equal(lookups.length, 0);
  const response = await handle(routeRequest("/api/comparisons", { ...approved, ...evidence }));
  assert.equal(response.status, 200);
  const { comparison, adjustment, comparisonProof } = await response.json();
  assert.equal(checkedPlan.feature_choices[0].value, 14500);
  assert.equal(comparison.groups.length, 18);
  assert.equal(comparison.rows.length, 16);
  assert.equal(comparison.rows[0].value, 4);
  assert.equal(comparison.feature.observation.value, 14500);
  assert.ok(comparison.report.totalErrors);
  const training = comparison.rows.filter(({ group }) => !comparison.report.testGroups.includes(group.toLowerCase()));
  const pooled = (rows) => rows.reduce((sum, row) => sum + row.measurement, 0) / rows.reduce((sum, row) => sum + row.feature, 0);
  assert.equal(comparison.referenceRange.base, comparison.report.mean);
  assert.ok(Math.abs(comparison.referenceRange.base - pooled(training)) < 1e-12);
  assert.notEqual(comparison.referenceRange.base, pooled(comparison.rows));
  assert.ok(lookups.every((input) => input.divide_by_feature && input.measurement_unit === "冊"));
  assert.ok(comparison.report.testGroups.every((name) => !name.includes("仮想市")));
  assert.ok(lookups.every((input) => !JSON.stringify(input).includes("仮想市") && !JSON.stringify(input).includes("対象の州")));
  const changed = { ...adjustment, range: { low: 1, base: 2, high: 3 } };
  assert.equal((await handle(routeRequest("/api/estimate", { ...approved, ...evidence, adjustment: changed, comparisonProof }))).status, 400);
  const finalized = await handle(routeRequest("/api/estimate", { ...approved, ...evidence, adjustment, comparisonProof }));
  assert.equal(finalized.status, 200);
  const { estimate } = await finalized.json();
  assert.equal(estimate.methods[0].value, 14500 * adjustment.range.base);
});

test("州別表の初回取得が7都市で止まった場合は、対象州を除いた予備の州から集めて検証する", async () => {
  const plan = libraryPlan();
  plan.scope = "対象市（California）の2019年の市警察の常勤宣誓警察官数";
  plan.unit = "人";
  const [method] = plan.methods;
  method.steps[0].unit = "人";
  method.assumptions[0].lookup = { metric: "住民人口", geography: "対象市", period: "2019年" };
  method.assumptions.splice(1, 1,
    { id: "reference_officers", label: "比較市の警察官数", unit: "人", kind: "assumed", low: 600, base: 800, high: 1000,
      note: "比較市の公表統計", lookup: { metric: "警察官数", geography: "比較市", period: "2019年" } },
    { id: "reference_population", label: "比較市の人口", unit: "人", kind: "assumed", low: 300000, base: 400000, high: 500000,
      note: "比較市の公表統計", lookup: { metric: "住民人口", geography: "比較市", period: "2019年" } });
  method.steps.unshift({ id: "books", label: "比較市の警察官人口比", op: "divide", unit: "1", match_periods: true,
    inputs: ["reference_officers", "reference_population"] });
  const readStates = [];
  const fetchedStates = [];
  const expected = new Map([["Texas", 2], ["Arizona", 3], ["Oregon", 2], ["New York", 8]]);
  const handle = createApp({ readComparisonTable: async (source) => {
    const state = [...expected.keys()].find((name) => source.endsWith(`/${name.toLowerCase().replaceAll(" ", "-")}.xls`));
    assert.ok(state);
    fetchedStates.push(state);
    const offset = [...expected.keys()].indexOf(state) * 10;
    const rows = Array.from({ length: expected.get(state) }, (_, index) => {
      const population = 17000 * (offset + index + 1);
      const officers = 40 + (offset + index) * 29;
      return `<tr><th>架空市${index + offset}</th><td>${population.toLocaleString("en-US")}</td><td>${officers + 12}</td><td>${officers}</td><td>12</td></tr>`;
    });
    return `<table><thead><tr><th>City</th><th>Population</th><th>Total law<br>enforcement<br>employees</th><th>Total <br>officers</th><th>Total civilians</th></tr></thead><tbody>
      <tr><th>対象市</th><td>999,999</td><td>21</td><td>20</td><td>1</td></tr>
      <tr><th>検算エラー</th><td>999,999</td><td>21</td><td>10</td><td>1</td></tr>
      ${rows.join("")}</tbody></table>`;
  }, run: async ({ input, search }) => {
    if (!search && input.question && !input.plan) return modelResponse(plan);
    if (!search && input.plan) return modelResponse({ issue: null, lookups: [] });
    if (!search && input.feature_choices) {
      assert.equal(input.table_sources[0]?.id, "fbi-ucr-2019-table-78");
      assert.deepEqual(input.input_choices.find(({ id }) => id === "books").eligible_feature_ids, ["residents"]);
      return modelResponse({ comparison: { input_id: "books", feature_id: "residents", target_names: ["対象市"],
        target_regions: ["California"], feature_metric: "管轄人口", measurement_metric: "常勤宣誓警察官数",
        divide_by_feature: false, source_hint: "FBI UCR Table 78", groups: [],
        table: { source_id: "fbi-ucr-2019-table-78", target_region: "California", regions: ["Texas", "Arizona", "Oregon", "New York", "Illinois", "California"] } }, note: "" });
    }
    if (search && input.metric) {
      if (input.geography === "対象市") assert.equal(input.metric, "住民人口");
      const value = input.geography === "対象市" ? 450000 : input.metric === "住民人口" ? 400000 : 800;
      return modelResponse({ observation: { value, unit: "人", geography: input.geography, period: "2019年",
        source_title: "公開統計", source_url: "https://example.org/statistics", source_row: `${input.geography} ${value}人` }, rejection_reason: null }, [`${input.geography} 2019 ${input.metric}`]);
    }
    assert.ok(search && (expected.has(input.region) || input.region === "Illinois"));
    assert.doesNotMatch(JSON.stringify(input), /対象市|California/u);
    assert.match(input.source_url, /^https:\/\/ucr\.fbi\.gov\/.+table-78-state-cuts\/[a-z-]+\.xls$/u);
    readStates.push(input.region);
    return modelResponse({ source_url: input.source_url, note: "",
      rows: [{ city: "転記値の混入を検出", population: 9000000, employees: 900, officers: 899, civilians: 1 }] },
    [input.region === "Illinois" ? "2019 FBI Table 78 California" : `2019 FBI Table 78 ${input.region}`]);
  } });
  const approved = await (await handle(routeRequest("/api/plan", { question: "対象市の常勤宣誓警察官数を推定してください。" }))).json();
  const evidence = await (await handle(routeRequest("/api/research", approved))).json();
  const { comparison } = await (await handle(routeRequest("/api/comparisons", { ...approved, ...evidence }))).json();
  assert.deepEqual(readStates, ["Texas", "Arizona", "Oregon", "New York", "Illinois"]);
  assert.deepEqual(fetchedStates, readStates.slice(0, -1));
  assert.ok(comparison.queries.includes("2019 FBI Table 78 California"));
  assert.equal(comparison.rows.length, 15);
  assert.equal(comparison.sources.length, 4);
  assert.equal(comparison.feature.observation.geography, "対象市");
  assert.equal(comparison.feature.observation.value, 450000);
  assert.equal(comparison.rows.at(-1).feature, 17000);
  assert.equal(comparison.report.testGroups.length, 4);
  assert.ok(Number.isFinite(comparison.report.totalErrors.mae));
  assert.ok(comparison.rows.every(({ citations }) => citations[0].url.startsWith("https://ucr.fbi.gov/")));
});

test("フェルミ推定の上部メニューから魔法瓶の魔人を開き、同じオリジンで知識検索を使える", async () => {
  const handle = createApp();
  const menu = await handle(new Request(origin + "/fermi-estimation/index.html"));
  assert.match(await menu.text(), /data-demo="fermi-estimation"/);
  const screen = await handle(new Request(origin + "/answer-detective/index.html"));
  assert.equal(screen.status, 200);
  assert.match(await screen.text(), /<title>魔法瓶の魔人/);
  const illustration = await handle(new Request(origin + "/answer-detective/genie.png"));
  assert.equal(illustration.status, 200);
  assert.equal(illustration.headers.get("content-type"), "image/png");
  const status = await handle(new Request(origin + "/api/knowledge/status"));
  const { sdk, ...configuration } = await status.json();
  assert.ok(["installed", "missing"].includes(sdk));
  assert.deepEqual(configuration, { model: "gpt-6-luna", extendedClues: true, adaptiveQuestions: true });
  assert.equal((await handle(routeRequest("/api/knowledge/search", {}, "https://example.org"))).status, 403);
  assert.equal((await handle(routeRequest("/api/knowledge/search", {}))).status, 400);
});
