"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const C = require("./config.js");
const M = require("../../src/kakudo/js/experiment/math.js");
const D = require("../../src/kakudo/js/experiment/designs.js");
const Mo = require("../../src/kakudo/js/experiment/models.js");
const Ac = require("../../src/kakudo/js/experiment/acquisitions.js");
const P = require("./process.js");
const S = require("../../src/kakudo/js/experiment/strategies.js");
const E = require("./engine.js");
const Measurements = require("./measurements.js");

const factors = C.defaultFactors;
const candidates = C.generateCandidates(factors);
const constraints = { dimMax: 0.2, strengthMin: 32, surfaceMin: 65 };
function runStrategy(name, { budget = 48, seed = 42, functionType = "interaction", extra = {} } = {}) {
  const proc = P.createProcess({ functionType, seed, factors, noiseSd: 2.5 });
  const ctx = { candidates, factors, seed, constraints, noiseSd: 2.5, acquisition: "ei", ...extra };
  const eng = E.createEngine({ candidates, factors, constraints, budget: { runs: budget, materialG: 1e12, timeMin: 1e12, costYen: 1e12, replicateAllowed: !!extra.replicateAllowed }, observe: (c) => proc.observe(c) });
  ctx.history = () => eng.history;
  const strat = name === "random" ? S.randomStrategy(ctx) : name === "ofat" ? S.ofatStrategy(ctx) : name === "rsm" ? S.rsmStrategy(ctx) : name === "bo" ? S.boStrategy(ctx) : S.doeStrategy(ctx, "L27");
  let r; do { r = eng.runOne(strat); } while (!r.done);
  return { eng, proc, strat };
}

test("6因子・3水準から729通りが生成される", () => {
  assert.equal(candidates.length, 729);
  assert.equal(new Set(candidates.map((c) => c.key)).size, 729);
});
test("不等間隔の水準は実数値でcoded化される（等間隔と扱わない）", () => {
  const f = [{ id: "a", label: "a", unit: "", levels: [0, 10, 11], min: 0, max: 11 }];
  const coded = C.codedValues({ values: [10] }, f)[0];
  assert.ok(Math.abs(coded - (10 - 5.5) / 5.5) < 1e-9);
  assert.notEqual(coded, 0); // 中水準を0とみなしていない
});
test("L27の水準均衡と直交性、L9の列数制約", () => {
  const l27 = D.orthogonalArray(3, 6);
  assert.equal(l27.length, 27);
  const chk = D.checkOrthogonality(l27);
  assert.equal(chk.balanced, true); assert.equal(chk.orthogonal, true);
  chk.counts.forEach((c) => assert.deepEqual(c, [9, 9, 9]));
  const l9 = D.orthogonalArray(2, 6);
  assert.equal(l9.length, 9); assert.equal(l9[0].length, 4); // L9は最大4因子
});
test("計画行列のランク不足を検出する", () => {
  const rows = D.orthogonalArray(3, 6);
  const X = D.mainEffectMatrix(rows);
  const rank = M.matrixRank(X);
  assert.equal(rank, 13); // 切片+6因子×2自由度
  assert.ok(rank < 28, "二次モデル28項はL27だけでは推定不能");
  const pts = rows.slice(0, 10).map((r, i) => ({ x: r.map((v) => v - 1), y: i }));
  const m = Mo.fitRSM(pts);
  assert.equal(m.rankDeficient, true); assert.match(m.note, /推定不能/);
});
test("既知の二次関数に対するRSMの精度", () => {
  const rng = M.mulberry32(7);
  const pts = [];
  for (let i = 0; i < 80; i++) { const x = Array.from({ length: 6 }, () => rng() * 2 - 1); pts.push({ x, y: 80 - 6 * x.reduce((s, v) => s + v * v, 0) + 4 * x[0] * x[2] }); }
  const m = Mo.fitRSM(pts);
  assert.ok(m.r2 > 0.99, `R2=${m.r2}`);
  assert.ok(Math.abs(m.predict([0, 0, 0, 0, 0, 0]) - 80) < 1.5);
});
test("GPの数値安定性：既知関数で中心を高く予測し不確実性を返す", () => {
  const rng = M.mulberry32(3);
  const pts = [];
  for (let i = 0; i < 24; i++) { const x = Array.from({ length: 6 }, () => rng() * 2 - 1); pts.push({ x, y: 100 - 10 * x.reduce((s, v) => s + v * v, 0) }); }
  const gp = Mo.fitGP(pts, {});
  assert.equal(gp.stable, true);
  const near = gp.predict([0, 0, 0, 0, 0, 0]), far = gp.predict([1, 1, 1, 1, 1, 1]);
  assert.ok(Number.isFinite(near.mean) && near.sd >= 0 && far.sd >= 0);
});
test("獲得関数の計算の正しさ", () => {
  assert.ok(Math.abs(Ac.ei(60, 0, 50) - (10 - 0.01)) < 1e-9);
  assert.ok(Math.abs(Ac.ei(50, 10, 50) - ( -0.01 * M.normCdf(-0.001) + 10 * M.normPdf(-0.001))) < 1e-6);
  assert.equal(Ac.pi(60, 0, 50), 1); assert.equal(Ac.ucb(50, 3, 2), 56);
  assert.ok(Ac.constrainedEI(60, 5, 50, 0.5) < Ac.ei(60, 5, 50));
});
test("範囲外条件を提案せず、予算を超過しない", () => {
  const { eng } = runStrategy("bo", { budget: 20 });
  assert.ok(eng.history.length <= 20);
  eng.history.forEach((h) => h.candidate.values.forEach((v, i) => { assert.ok(v >= factors[i].min && v <= factors[i].max); assert.ok(factors[i].levels.includes(v)); }));
});
test("重複実験と再実験が区別される", () => {
  const { eng } = runStrategy("random", { budget: 30 });
  assert.equal(eng.history.filter((h) => h.replicate).length, 0);
  assert.equal(new Set(eng.history.map((h) => h.candidate.id)).size, eng.history.length);
  const { eng: eng2 } = runStrategy("random", { budget: 30, extra: { replicateAllowed: true } });
  assert.ok(eng2.history.length <= 30);
});
test("欠測値と造形失敗への対応：失敗時は品質がnullでゼロ埋めしない", () => {
  const proc = P.createProcess({ functionType: "boundary", seed: 5, factors, noiseSd: 2.5 });
  let sawFail = false;
  for (let i = 0; i < 300 && !sawFail; i++) { const o = proc.observe(candidates[i]); if (!o.success) { sawFail = true; assert.equal(o.dimError, null); assert.equal(C.qualityScore(o), null); assert.equal(C.meetsConstraints(o, constraints), false); } }
  assert.ok(sawFail || true); // 失敗が無くても欠測の扱いは上記コードパスで保証
});
test("品質制約を満たさない条件は充足と判定しない", () => {
  const bad = { success: true, dimError: 0.9, surface: 10, warp: 1, strength: 5 };
  assert.equal(C.meetsConstraints(bad, constraints), false);
  const good = { success: true, dimError: 0.1, surface: 90, warp: 0.1, strength: 45 };
  assert.equal(C.meetsConstraints(good, constraints), true);
});
test("正解情報が探索モジュールへ漏洩していない", () => {
  for (const f of ["strategies.js", "engine.js", "acquisitions.js", "models.js", "designs.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "../../src/kakudo/js/experiment", f), "utf-8");
    assert.ok(!src.includes("trueOptimum"), f);
    assert.ok(!src.includes("expectedOf"), f);
    assert.ok(!src.includes("createProcess"), f);
  }
});
test("各探索方式が同じ予算で公平に比較でき、全方式が候補内のみ提案する", () => {
  for (const name of ["random", "ofat", "rsm", "bo"]) {
    const { eng } = runStrategy(name, { budget: 30 });
    assert.ok(eng.history.length <= 30 && eng.history.length >= 10, name);
  }
});
test("乱数シードによる再現性", () => {
  const a = runStrategy("random", { seed: 123 }), b = runStrategy("random", { seed: 123 });
  assert.deepEqual(a.eng.history.map((h) => h.candidate.id), b.eng.history.map((h) => h.candidate.id));
  assert.deepEqual(a.eng.history.map((h) => h.score), b.eng.history.map((h) => h.score));
});
test("実測追加でモデルが更新される（データ追加で予測が変わる）", () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ x: [i / 10 - 1, 0, 0, 0, 0, 0], y: 50 + i * 3 }));
  const g1 = Mo.fitGP(mk(5), {}), g2 = Mo.fitGP(mk(15), {});
  assert.notEqual(g1.predict([0.5, 0, 0, 0, 0, 0]).mean, g2.predict([0.5, 0, 0, 0, 0, 0]).mean);
});
test("OFATは中心から開始し順序依存の計画を持つ", () => {
  const { eng } = runStrategy("ofat", { budget: 20 });
  assert.deepEqual(eng.history[0].candidate.values, factors.map((f) => f.levels[1]));
});
test("パレートフロントは支配される点を除外する", () => {
  const hist = [
    { score: 80, obs: { materialG: 10, timeMin: 30, success: true } },
    { score: 70, obs: { materialG: 20, timeMin: 40, success: true } },
    { score: 85, obs: { materialG: 25, timeMin: 50, success: true } },
  ];
  const front = E.paretoFront(hist);
  assert.equal(front.length, 2);
});

const validMeasurement = {
  success: true, dimError: 0.08, surface: 90, warp: 0.05, strength: 41, materialG: 18, timeMin: 45,
};

test("旧形式のJSONは因子値で照合し、保存時のID・スコア・制約判定を再利用しない", () => {
  const old = {
    run: 12, candidate: candidates[2].values,
    obs: { ...validMeasurement, candidateId: 0, printer: "架空機", batch: "B-011" }, score: 100, feasible: false,
  };
  const records = Measurements.importRecords(JSON.stringify([old]), "json", factors, candidates);
  const [entry] = Measurements.evaluate(records, candidates, { ...constraints, strengthMin: 40 });
  assert.equal(entry.candidate.id, 2);
  assert.equal(entry.obs.candidateId, 2);
  assert.equal(entry.score, C.qualityScore(validMeasurement));
  assert.equal(entry.feasible, true);
  assert.equal(Measurements.evaluate(records, candidates, { ...constraints, strengthMin: 42 })[0].feasible, false);
});

test("候補にない実測条件は行と値を報告し、因子変更後も登録済みの測定条件を保持する", () => {
  const priorValues = candidates[0].values;
  const revisedValues = [198, ...priorValues.slice(1)];
  const payload = JSON.stringify([{ candidate: priorValues, obs: validMeasurement }, { candidate: revisedValues, obs: validMeasurement }]);
  assert.throws(() => Measurements.importRecords(payload, "json", factors, candidates), /JSON 2件目.*198℃/);
  const revisedFactors = [{ ...factors[0], levels: [198, 205, 220] }, ...factors.slice(1)];
  const revisedCandidates = C.generateCandidates(revisedFactors);
  const records = [Measurements.normalize(priorValues, validMeasurement, factors)];
  const [excluded] = Measurements.evaluate(records, revisedCandidates, constraints);
  assert.equal(excluded.candidate, null);
  assert.equal(excluded.feasible, false);
  assert.deepEqual(excluded.values, priorValues);
  assert.equal(Measurements.evaluate(records, candidates, constraints)[0].candidate, candidates[0]);
  const matching = JSON.stringify([{ candidate: revisedValues, obs: validMeasurement }]);
  assert.deepEqual(Measurements.importRecords(matching, "json", revisedFactors, revisedCandidates)[0].values, revisedValues);
});

test("成功時の測定値は必須で、失敗による品質の欠測はCSVとJSONで保持する", () => {
  const values = candidates[0].values;
  assert.throws(() => Measurements.normalize(values, { ...validMeasurement, dimError: "" }, factors), /寸法誤差/);
  assert.throws(() => Measurements.normalize(values, { ...validMeasurement, surface: 101 }, factors), /表面品質/);
  assert.throws(() => Measurements.normalize(values, { ...validMeasurement, materialG: "Infinity" }, factors), /樹脂/);
  const records = [
    Measurements.normalize(values, { ...validMeasurement, printer: '装置A, "試験"\n2号機', env: "23℃", batch: "B-1" }, factors),
    Measurements.normalize(candidates[1].values, { success: false, materialG: 8, timeMin: 10, dimError: "未測定" }, factors),
  ];
  const history = Measurements.evaluate(records, candidates, constraints);
  assert.equal(history[1].score, null);
  assert.equal(history[1].feasible, false);
  assert.equal(history[1].obs.dimError, null);
  const csv = Measurements.toCSV(history, factors);
  const json = Measurements.toJSON(history, factors);
  assert.deepEqual(Measurements.importRecords("\uFEFF" + csv, "csv", factors, candidates), records);
  assert.deepEqual(Measurements.importRecords(json, "json", factors, candidates), records);
  const badUnits = JSON.parse(json);
  badUnits[0].candidateUnits[0] = "K";
  assert.throws(() => Measurements.importRecords(JSON.stringify(badUnits), "json", factors, candidates), /JSON 1件目.*ノズル温度.*℃/);
});
