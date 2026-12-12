"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { evaluate, readProfile, reviewProfile, responseCurve, PROFILE_VERSION, MAX_WORKERS } = require("../../src/kakudo/js/performance/slo.js");

const conditions = { arrivalRps: 80, workers: 1, serviceMs: 10, targetMs: 200 };

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}; got ${actual}`);
}

test("M/M/1 の応答時間と負荷・処理時間の逆算が解析解と一致する", () => {
  const result = evaluate(conditions);
  close(result.p95Ms, Math.log(20) / (100 - 80) * 1000);
  close(result.sloLimitRps, 100 - Math.log(20) / 0.2);
  close(result.serviceLimitMs, 1000 / (80 + Math.log(20) / 0.2));
  close(result.onTimeRatio, 1 - Math.exp(-(100 - 80) * 0.2));
  close(result.utilization, 0.8);
  assert.equal(result.capacityRps, 100);
  assert.equal(result.status, "within");
  assert.equal(evaluate({ ...conditions, arrivalRps: result.sloLimitRps }).status, "within");
  assert.equal(evaluate({ ...conditions, arrivalRps: result.sloLimitRps + 0.001 }).status, "exceeds");
});

test("M/M/2 で Erlang C と同率の畳み込みを含む分布から p95 を求める", () => {
  const result = evaluate({ workers: 2, arrivalRps: 100, serviceMs: 10, targetMs: 50 });
  // Offered load 1 yields Erlang C = 1/3 and identical exponential rates for a positive wait and service.
  close(result.onTimeRatio, 1 - Math.exp(-5) * (1 + 5 / 3));
  const scaledP95 = result.p95Ms / 10;
  close(Math.exp(-scaledP95) * (1 + scaledP95 / 3), 0.05);
  const boundary = evaluate({ ...result, arrivalRps: result.sloLimitRps });
  close(boundary.p95Ms, 50);
  close(evaluate({ ...result, serviceMs: result.serviceLimitMs }).p95Ms, 50);
});

test("飽和と目標に届かない低負荷を区別し、境界の負荷ゼロを保つ", () => {
  const saturated = evaluate({ ...conditions, arrivalRps: 100 });
  assert.equal(saturated.status, "saturated");
  assert.equal(saturated.p95Ms, null);
  assert.equal(saturated.onTimeRatio, null);
  assert.ok(saturated.sloLimitRps > 0);

  const noLoad = evaluate({ ...conditions, arrivalRps: 0, targetMs: 25 });
  assert.equal(noLoad.status, "unattainable");
  assert.equal(noLoad.sloLimitRps, null);
  close(noLoad.p95Ms, Math.log(20) * 10);
  const justFits = evaluate({ ...conditions, arrivalRps: 0, targetMs: noLoad.p95Ms });
  assert.equal(justFits.status, "within");
  assert.equal(justFits.sloLimitRps, 0);
});

test("並列数が大きい場合も曲線が有限で増加し、計算不能な入力を拒否する", () => {
  const result = evaluate({ ...conditions, workers: MAX_WORKERS, arrivalRps: 25500 });
  assert.ok(Number.isFinite(result.p95Ms));
  const curve = responseCurve(result);
  assert.ok(curve.every((point, index) => Number.isFinite(point.p95Ms)
    && (index === 0 || point.p95Ms >= curve[index - 1].p95Ms)));
  assert.throws(() => evaluate({ ...conditions, workers: 1.5 }), /整数/);
  assert.throws(() => evaluate({ ...conditions, arrivalRps: -1 }), /0以上/);
  assert.throws(() => evaluate({ ...conditions, serviceMs: 0 }), /平均処理時間/);
  assert.throws(() => evaluate({ ...conditions, targetMs: NaN }), /目標/);
});

test("Workload Profile の代表値と範囲を秒からミリ秒へ変換し、欠損を保持する", () => {
  assert.deepEqual(readProfile({ schema_version: PROFILE_VERSION, name: "注文API", peakRps: 80,
    elapsedSecondsPerRequest: { type: "triangular", low: 0.008, base: 0.010, high: 0.012 } }),
  { name: "注文API", peakRps: 80, service: { low: 8, base: 10, high: 12 } });
  assert.deepEqual(readProfile({ schema_version: PROFILE_VERSION, peakRps: 0, cpuSecondsPerRequest: 0.01 }),
    { name: "", peakRps: 0, service: null });
  assert.equal(readProfile({ schema_version: PROFILE_VERSION, elapsedSecondsPerRequest: 0 }).service, null);
  assert.deepEqual(readProfile({ schema_version: PROFILE_VERSION, elapsedSecondsPerRequest: 0.035 }).service,
    { low: 35, base: 35, high: 35 });
  assert.throws(() => readProfile({ schema_version: "other" }), /workload-profile/);
  assert.throws(() => readProfile({ schema_version: PROFILE_VERSION, peakRps: "80" }), /peakRps/);
  assert.throws(() => readProfile({ schema_version: PROFILE_VERSION,
    elapsedSecondsPerRequest: { low: 0, base: 0.02, high: 0.01 } }), /elapsedSecondsPerRequest/);
});

test("SLO評価は実行されるHTTP処理と解析範囲から保留を判断する", () => {
  const profile = { schema_version: PROFILE_VERSION, deployment_service: "一覧API", api_count: 2,
    project: { source: "src" }, scan_coverage: { status: "complete" },
    simulation: { api_mix: [{ share: 1 }, { share: 0 }], input_basis: { note: "入力100件" } } };
  const single = reviewProfile(profile);
  assert.deepEqual(single.directories, ["src"]);
  assert.deepEqual(single.conditions, []);
  assert.deepEqual(single.pending, []);
  const mixed = reviewProfile({ ...profile, simulation: { ...profile.simulation,
    operations: [{ trigger: "http", frequency: { high: 1 } }] } });
  assert.match(mixed.pending.join(" "), /複数のHTTP処理.*応答時間分布/);
  const partial = reviewProfile({ ...profile, scan_coverage: { ...profile.scan_coverage, inventory_incomplete: true } });
  assert.match(partial.pending.join(" "), /解析が完了していない/);
  assert.match(reviewProfile({ schema_version: PROFILE_VERSION }).conditions.join(" "), /配置対象のサービス.*ソース解析範囲.*計測条件/);
});

const histogram = (input_items, ms, count) => ({ input_items, bins: [{ ms, count }], measurements: [{ source: "APM", conditions: "ワーカー1台" }] });

test("API構成比を混ぜたp95が観測件数の偏りを受けず、待ち行列にも反映される", () => {
  const raw = { schema_version: PROFILE_VERSION, peakRps: 1, elapsedSecondsPerRequest: 0.0518,
    simulation: { seed: 42, api_mix: [{ id: "fast", process: "handler", label: "単品", share: 0.9 }, { id: "slow", process: "handler", label: "一覧", share: 0.1 }],
      api_latency: [{ route: "fast", distributions: [histogram(null, 2, 1000)] },
        { route: "slow", distributions: [histogram(null, 500, 1)] }] } };
  const parsed = readProfile(raw);
  const estimate = (arrivalRps, workers, next = parsed) => evaluate({ arrivalRps, workers, serviceMs: next.service.base,
    targetMs: 200, latencyModel: next.latency.model });
  assert.deepEqual(reviewProfile(raw, parsed).pending, []);
  close(parsed.service.base, 51.8);
  close(estimate(0, 1).p95Ms, 500);
  close(estimate(0, 1).onTimeRatio, 0.9);
  assert.equal(estimate(1, 1).status, "unattainable");
  const loaded = estimate(15, 1);
  assert.ok(loaded.p95Ms > estimate(15, 2).p95Ms);
  assert.equal(loaded.p95Ms, estimate(15, 1).p95Ms);
  assert.equal(estimate(20, 1).status, "saturated");
  const curve = responseCurve(loaded);
  assert.ok(curve.every((point, index) => Number.isFinite(point.p95Ms) && (index === 0 || point.p95Ms >= curve[index - 1].p95Ms)));

  const lighter = { ...raw, simulation: { ...raw.simulation, api_mix: [{ id: "fast", share: 0.97 }, { id: "slow", share: 0.03 }] } };
  close(estimate(0, 1, readProfile(lighter)).p95Ms, 2);
  const missing = { ...raw, simulation: { ...raw.simulation, api_latency: raw.simulation.api_latency.slice(0, 1) } };
  assert.equal(readProfile(missing).latency.model, null);
  assert.match(reviewProfile(missing).pending.join(" "), /一覧の遅延分布が未計測/);
  const withoutSlow = { ...missing, simulation: { ...missing.simulation, api_mix: [{ id: "fast", share: 1 }, { id: "slow", share: 0 }] } };
  close(estimate(0, 1, readProfile(withoutSlow)).p95Ms, 2);
});

test("入力件数に一致する分布を使い、範囲外では既存の件数別時間係数で補正する", () => {
  const profile = { schema_version: PROFILE_VERSION, peakRps: 1, simulation: {
    distributions: { input_items: { low: 200, base: 200, high: 200 } },
    api_mix: [{ id: "list", label: "一覧", share: 1, calibration: { cpu_ms: { base: 22, points: [{}, {}] }, wait_ms: { base: 8 } } }],
    api_latency: [{ route: "list", distributions: [histogram(20, 4, 10), histogram(80, 10, 10)] }],
  } };
  const extrapolated = readProfile(profile);
  close(extrapolated.service.base, 30);
  assert.match(reviewProfile(profile, extrapolated).conditions.join(" "), /入力80件.*200件へ外挿/);
  const at80 = { ...profile, simulation: { ...profile.simulation, distributions: { input_items: { low: 80, base: 80, high: 80 } } } };
  close(readProfile(at80).service.base, 10);
  assert.doesNotMatch(reviewProfile(at80).conditions.join(" "), /外挿/);
  const noCoefficients = { ...profile, simulation: { ...profile.simulation,
    api_mix: [{ id: "list", label: "一覧", share: 1 }], api_latency: [{ route: "list", distributions: [histogram(20, 4, 10)] }] } };
  assert.equal(readProfile(noCoefficients).latency.model, null);
  assert.match(reviewProfile(noCoefficients).pending.join(" "), /入力件数に適用できる遅延分布または時間係数/);
});

test("件数が計測点の間なら隣接する分布の同じ分位を補間する", () => {
  const profile = { schema_version: PROFILE_VERSION, peakRps: 0, simulation: {
    distributions: { input_items: { low: 200, base: 200, high: 200 } },
    api_mix: [{ id: "list", label: "一覧", share: 1, calibration: { cpu_ms: { base: 77, points: [{}, {}] }, wait_ms: { base: 7 } } }],
    api_latency: [{ route: "list", distributions: [
      { ...histogram(250, 4, 18), bins: [{ ms: 60, count: 2 }, { ms: 4, count: 18 }] },
      histogram(300, 200, 10),
      { ...histogram(150, 2, 95), bins: [{ ms: 2, count: 95 }, { ms: 20, count: 5 }] },
    ] }],
  } };
  const estimate = (raw, targetMs) => {
    const parsed = readProfile(raw);
    return evaluate({ arrivalRps: 0, workers: 1, serviceMs: parsed.service.base, targetMs, latencyModel: parsed.latency.model });
  };
  const result = estimate(profile, 32);
  // The interpolated bins have 90% at 3 ms, 5% at 31 ms, and 5% at 40 ms.
  close(result.serviceMs, 6.25);
  close(result.p95Ms, 31);
  close(result.onTimeRatio, 0.95);
  close(estimate(profile, 30).onTimeRatio, 0.90);
  const review = reviewProfile(profile);
  assert.match(review.conditions.join(" "), /入力150件と250件の計測分布から200件へ補間/);
  assert.doesNotMatch(review.conditions.join(" "), /外挿/);

  const at175 = { ...profile, simulation: { ...profile.simulation,
    distributions: { input_items: { low: 175, base: 175, high: 175 } } } };
  const nearerLower = estimate(at175, 32);
  close(nearerLower.serviceMs, 4.575);
  close(nearerLower.p95Ms, 16.5);

  const api = profile.simulation.api_latency[0];
  const exact = { ...profile, simulation: { ...profile.simulation, api_latency: [{ ...api,
    distributions: [...api.distributions, histogram(200, 12, 20)] }] } };
  close(estimate(exact, 32).p95Ms, 12);
  assert.doesNotMatch(reviewProfile(exact).conditions.join(" "), /補間|外挿/);
});

test("CSVの到着間隔の並びを再生し、ポアソン到着でも処理時間の標本をそろえる", () => {
  const profile = { schema_version: PROFILE_VERSION, peakRps: 500, simulation: {
    seed: 2026, api_mix: [{ id: "list", share: 1 }], api_latency: [{ route: "list", distributions: [histogram(null, 1, 10)] }],
    arrival_intervals: { intervals_ms: [0, 0, 0, 4, 4, 4], measurements: [{ source: "アクセスログ", conditions: "平日ピーク" }] },
  } };
  const parsed = readProfile(profile);
  const { measuredModel, poissonModel, measuredRps } = parsed.arrivals;
  assert.equal(measuredRps, 500);
  assert.equal(measuredModel.durations, poissonModel.durations);
  assert.deepEqual(Array.from(measuredModel.gaps.slice(-6)), [0, 0, 0, 2, 2, 2]);
  const predict = (latencyModel, arrivalRps = 500) => evaluate({ arrivalRps, workers: 1, serviceMs: parsed.service.base,
    targetMs: 3, latencyModel });
  close(predict(measuredModel).p95Ms, 4);
  assert.notEqual(predict(poissonModel).p95Ms, predict(measuredModel).p95Ms);
  const evenSpacing = { ...profile, simulation: { ...profile.simulation,
    arrival_intervals: { ...profile.simulation.arrival_intervals, intervals_ms: [0, 4, 0, 4, 0, 4] } } };
  close(predict(readProfile(evenSpacing).arrivals.measuredModel).p95Ms, 2);
  close(predict(measuredModel, 250).p95Ms, 4);
  close(predict(measuredModel, 0).p95Ms, 1);
  assert.equal(predict(measuredModel, 1000).status, "saturated");
  assert.ok(responseCurve(predict(measuredModel)).every(({ p95Ms }) => Number.isFinite(p95Ms)));
  assert.ok(reviewProfile(profile, parsed).measurements.some(row => row.label === "到着間隔" && row.conditions === "平日ピーク"));
});

test("リクエストごとの処理時間を到着順に再生し、重いAPIが連続する場合のSLO超過を捉える", () => {
  const intervals_ms = Array(1000).fill(20);
  const legacy = { schema_version: PROFILE_VERSION, peakRps: 50, simulation: { seed: 42,
    api_mix: [{ id: "fast", share: 0.9 }, { id: "slow", share: 0.1 }],
    api_latency: [{ route: "fast", distributions: [histogram(null, 1, 900)] },
      { route: "slow", distributions: [histogram(null, 100, 100)] }],
    arrival_intervals: { intervals_ms },
  } };
  const predict = ({ service, arrivals }) => evaluate({ arrivalRps: 50, workers: 1, serviceMs: service.base,
    targetMs: 500, latencyModel: arrivals.measuredModel });
  const unpaired = readProfile(legacy);
  assert.equal(predict(unpaired).status, "within");
  assert.match(reviewProfile(legacy, unpaired).conditions.join(" "), /個々の処理時間の対応が未確認/);

  const predictSequence = processing_ms => predict(readProfile({ ...legacy, simulation: { ...legacy.simulation,
    arrival_intervals: { intervals_ms, processing_ms },
  } }));
  const burst = predictSequence(intervals_ms.map((_, index) => index < 100 ? 100 : 1));
  assert.equal(Number(burst.p95Ms.toFixed(6)), 7241);
  assert.equal(burst.status, "exceeds");
  const spread = predictSequence(intervals_ms.map((_, index) => index % 10 === 0 ? 100 : 1));
  close(spread.p95Ms, 100);
  assert.equal(spread.status, "within");
  assert.throws(() => predictSequence([100, 1]), /同じリクエストに対応/);
});

test("偏った処理トレースをサービス全体のSLO判定に使わない", () => {
  const intervals_ms = Array(1000).fill(2000);
  const simulation = { api_mix: [{ id: "lookup", share: 0.1 }, { id: "report", share: 0.9 }],
    api_latency: [{ route: "lookup", distributions: [histogram(null, 1, 1000)] },
      { route: "report", distributions: [histogram(null, 1000, 1000)] }] };
  const evaluateTrace = (route_ids) => {
    const processing_ms = intervals_ms.map((_, index) => route_ids?.[index] === "report" ? 1000 : 1);
    const profile = { schema_version: PROFILE_VERSION, peakRps: 0.5,
      simulation: { ...simulation, arrival_intervals: { intervals_ms, processing_ms, route_ids } } };
    const parsed = readProfile(profile);
    return { review: reviewProfile(profile, parsed), result: evaluate({ arrivalRps: 0.5, workers: 1,
      targetMs: 500, serviceMs: parsed.service.base, latencyModel: parsed.arrivals.measuredModel }) };
  };
  const legacy = evaluateTrace(undefined);
  assert.equal(legacy.result.p95Ms, 1);
  assert.match(legacy.review.pending.join(" "), /対象APIと構成比を確認できません/);
  assert.match(evaluateTrace(Array(1000).fill("lookup")).review.pending.join(" "), /対象APIが想定負荷/);
  assert.match(evaluateTrace(intervals_ms.map((_, index) => index < 900 ? "lookup" : "report")).review.pending.join(" "), /構成比が想定負荷/);
  const complete = evaluateTrace(intervals_ms.map((_, index) => index < 100 ? "lookup" : "report"));
  assert.deepEqual(complete.review.pending, []);
  close(complete.result.p95Ms, 1000);
  assert.equal(complete.result.status, "unattainable");
});

test("処理時間分布が未指定でも実測到着間隔を使い、無効な到着間隔は理由を表示する", () => {
  const intervals_ms = Array(12001).fill(1);
  intervals_ms[12000] = 3;
  const profile = { schema_version: PROFILE_VERSION, peakRps: 100, elapsedSecondsPerRequest: 0.001,
    simulation: { arrival_intervals: { intervals_ms } } };
  const parsed = readProfile(profile);
  assert.equal(parsed.latency, undefined);
  const { measuredModel, poissonModel, meanMs } = parsed.arrivals;
  assert.equal(measuredModel.durations, poissonModel.durations);
  assert.equal(measuredModel.gaps.length, intervals_ms.length + 2000);
  close(measuredModel.gaps.at(-1), 3 / meanMs);
  const result = evaluate({ arrivalRps: 100, workers: 1, serviceMs: parsed.service.base, targetMs: 20, latencyModel: measuredModel });
  assert.ok(Number.isFinite(result.p95Ms));
  assert.match(reviewProfile(profile, parsed).conditions.join(" "), /計測元または計測条件が欠けた/);
  const invalid = { ...profile, simulation: { arrival_intervals: { intervals_ms: [0, 0] } } };
  assert.equal(readProfile(invalid).arrivals, undefined);
  assert.match(reviewProfile(invalid).conditions.join(" "), /実測到着間隔を読み取れないため、ポアソン到着/);
});
