"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { evaluate, readProfile, responseCurve, PROFILE_VERSION, MAX_WORKERS } = require("./engine.js");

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
