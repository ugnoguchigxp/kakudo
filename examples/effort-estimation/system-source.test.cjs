"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { createSystemIntake, readBundle } = require("./system-intake.cjs");
const { selectSource, sourceSegments } = require("./system-source.cjs");
const { main } = require("./run.cjs");
const { encode, snapshot, readSnapshot } = require("./system-report.js");
const { estimate } = require("../../src/kakudo/js/effort/system-estimate.js");
const { summary } = require("../../src/kakudo/js/effort/system-record.js");
const { MAX_SOURCE, MAX_RFP, evidenceQuote, needsExtraction } = require("../../src/kakudo/js/effort/system-input.js");
const { draft: stock, text } = require("../../tests/fixtures/effort-estimation/stock.json");

const draft = { ...stock, questions: [] };
const now = () => new Date("2026-12-13T00:00:00Z");
const ranges = (...pairs) => ({ ranges: pairs.map(([start, end = start]) => ({ start, end })) });
const reply = value => ({ finalResponse: JSON.stringify(value), queries: [],
  usage: { input_tokens: 200, cached_input_tokens: 40, output_tokens: 10 } });
function scripted(...results) {
  const calls = [];
  const intake = createSystemIntake(async req => {
    calls.push(req);
    assert.equal(req.search, false);
    assert.ok(!req.signal.aborted);
    assert.ok(results.length);
    return reply(results.shift());
  }, { now });
  return { calls, intake };
}

test("excerpts are ordered original slices, never paraphrases or quotes spliced across omissions", () => {
  const doc = { name: "memo.txt", text: "昨日の議事録。認証を追加する。予算例は3万円。検収は現行端末で行う。" };
  const segments = sourceSegments(doc.text);
  const src = selectSource(doc, segments, ranges([4], [2], [2]));
  assert.equal(src.text, "認証を追加する。\n検収は現行端末で行う。");
  assert.equal(evidenceQuote(src, "検収", "対象").startLine, 1);
  assert.equal(evidenceQuote(src, "検収", "対象").originalStart, doc.text.indexOf("検収"));
  assert.throws(() => evidenceQuote(src, "追加する。\n検収", "対象"), /境界/);
  for (const invalid of [ranges([3, 2]), ranges([0]), ranges([2, 6]), ranges([1.5]), { ranges: "text" }]) {
    assert.throws(() => selectSource(doc, segments, invalid), /範囲/);
  }
  const long = "a".repeat(499) + "🍀".repeat(800);
  const pieces = sourceSegments(long);
  assert.ok(pieces.length > 3 && pieces.every(s => long.slice(s.start, s.end).isWellFormed()));
  assert.equal(selectSource({ text: long }, pieces, ranges([1, pieces.length])).text, long);
});

test("a pasted plan retains only the selected scope and applies citations at their original lines", async () => {
  const [scope, money, options] = text.split("\n");
  const original = ["", "# 実装計画", "計算例の予算は1億円", scope, "更新履歴だけ", money, options, "別案件の導入手順"].join("\n");
  const { calls, intake } = scripted(ranges([5, 6], [3]), draft);
  const { bundle } = await intake({ text: original.replaceAll("\n", "\r\n") });
  assert.equal(calls.length, 2);
  assert.match(calls[0].input.numberedText, /計算例の予算は1億円/);
  assert.deepEqual(calls[1].input.document, { name: "入力したRFP", text });
  const src = bundle.project.source;
  assert.equal(src.selection.originalDigest, createHash("sha256").update(original).digest("hex"));
  assert.equal(src.text, text);
  assert.equal(bundle.settings.budget, 120000);
  assert.equal(bundle.settings.deadline, "2027-01-05");
  for (const c of bundle.constraints) {
    assert.equal(c.status, "applied");
    assert.equal(c.citation.startLine, 6);
    assert.equal(c.citation.excerptLine, 2);
    assert.equal(original.slice(c.citation.originalStart, c.citation.originalStart + c.quote.length), c.quote);
  }
  assert.deepEqual(bundle.intake.usage, { input: 400, cached: 80, output: 20 });
  const result = estimate(bundle);
  assert.equal(result.quotes.requirement_1.startLine, 4);
  assert.equal(result.scenarios[0].point.cost, 150145.35);
  const report = readSnapshot(JSON.parse(encode("json", snapshot(bundle, result))));
  assert.equal(report.submission.state, "conditional");
  assert.ok(summary({ snapshot: report, confirmed: true }).data.reasons.some(row => row.includes("抽出")));
  assert.match(encode("md", report), /採用範囲.*原文4行、原文6〜7行/);
  assert.doesNotMatch(JSON.stringify(report), /1億円|別案件|更新履歴だけ/);
  src.selection.spans[1].startLine++;
  assert.throws(() => estimate(bundle), /抜粋/);
});

test("a long document keeps requirements at the end, retries oversized selections once and accepts a coherent longer scope", async () => {
  const intro = "来歴".repeat(8300);
  const input = intro + "\n" + text;
  const n = sourceSegments(input).length;
  const full = ranges([1, n]);
  const { calls, intake } = scripted(full, ranges([n - 2, n]), draft);
  const b = (await intake({ text: input })).bundle;
  assert.equal(calls.length, 3);
  assert.match(calls[1].instructions, /16,000文字を超えました/);
  assert.equal(calls[2].input.document.text, text);
  assert.equal(b.project.source.text, text);
  assert.equal(b.intake.usage.output, 30);
  const again = scripted(full, full, draft);
  const { bundle } = await again.intake({ text: input });
  assert.equal(bundle.project.source.text, input);
  assert.equal(bundle.settings.budget, 120000);
  assert.equal(again.calls.length, 3);
  const invalidRetry = scripted(full, ranges([n + 1]), draft);
  const recovered = await invalidRetry.intake({ text: input });
  assert.equal(recovered.bundle.project.source.text, input);
  assert.match(recovered.bundle.intake.attempts[1].error, /範囲/);
  assert.equal(needsExtraction({ text: "x".repeat(MAX_RFP) }), false);
  const manual = scripted();
  await assert.rejects(manual.intake({ text: "x".repeat(MAX_SOURCE + 1) }), { status: 400 });
  assert.equal((await manual.intake({ text: input, draft })).bundle.intake.model, null);
  assert.equal(manual.calls.length, 0);
});

test("an interrupted extraction never sends an estimate or repair request", async () => {
  const controller = new AbortController();
  let calls = 0;
  const intake = createSystemIntake(async () => {
    calls++;
    controller.abort();
    return reply(ranges([1, 3]));
  });
  await assert.rejects(intake({ name: "memo.md", text }, controller.signal));
  assert.equal(calls, 1);
});

test("short plain text can recover from insufficient scope and an empty selection never invents work", async () => {
  const auto = scripted({ insufficient: "形式が違います" }, ranges([2, 4]), draft);
  const { bundle } = await auto.intake({ text: "参考資料\n" + text });
  assert.deepEqual(bundle.intake.attempts.map(a => a.stage), ["estimate", "extract", "estimate"]);
  assert.equal(bundle.project.source.text, text);
  const empty = scripted(ranges());
  await assert.rejects(empty.intake({ name: "plan.md", text: "天気の記録" }), { code: "missing_system_scope" });
  assert.equal(empty.calls.length, 1);
  const invalid = scripted(ranges([0]), ranges([999]));
  await assert.rejects(invalid.intake({ text, extract: true }), { code: "invalid_source_selection" });
  assert.equal(invalid.calls.length, 2);
  const noEvidence = scripted(ranges([1, 3]), { ...draft, requirements: draft.requirements.map(r => ({ ...r, quote: "" })) },
    { changes: [] });
  await assert.rejects(noEvidence.intake({ text, extract: true }), /要求を一つ以上引用/);
});

test("the intake restores unique inline identifiers after a separate repair, with no fuzzy numerical or ambiguous matches", async () => {
  const original = "表紙\nCSVと \x60read_only\x60 と \x60admin\x60 を照合する。\n" + text;
  const proposed = structuredClone(draft);
  proposed.requirements[0].quote = "「read_only」と「admin」を照合する。";
  proposed.aiUses = [{ target: "work", number: 9, purpose: "review", status: "priced", calls: 1, runs: 1,
    inputTokens: 100, cachedTokens: 0, outputTokens: 50, reason: "レビュー" }];
  const { intake, calls } = scripted(ranges([2, 5]), proposed, { changes: [{ path: ["aiUses", "0", "number"], replacement: "1" }] });
  const { bundle } = await intake({ name: "plan.md", text: original });
  assert.equal(calls[2].input.document.text.includes("表紙"), false);
  assert.equal(bundle.requirements[0].quote, "\x60read_only\x60 と \x60admin\x60 を照合する。");
  assert.equal(bundle.intake.adjustments[0].before, proposed.requirements[0].quote);
  assert.equal(bundle.intake.attempts[2].repaired, true);
  assert.equal(bundle.intake.usage.input, 600);
  delete proposed.aiUses;
  assert.throws(() => readBundle(proposed, { name: "例", text: original + "\n" + original }, now()), /引用/);
  proposed.requirements[0].quote = "「read_only」と「admin2」を照合する。";
  assert.throws(() => readBundle(proposed, { name: "例", text: original }, now()), /引用/);
});

test("unverifiable optional AI breakdowns stay in the draft, never add duplicate costs or bypass core validation", async () => {
  const item = { target: "work", number: 1, status: "priced", purpose: "review", shared: true, runs: 1,
    calls: 2, inputTokens: 300, cachedTokens: 0, outputTokens: 50, reason: "レビュー" };
  const proposed = { ...draft, aiUses: [item, item] };
  const run = data => scripted(ranges([0]), ranges([1, 3]), data).intake({ text, extract: true });
  const { bundle } = await run(proposed);
  assert.match(bundle.intake.usageIssue, /重複/);
  assert.deepEqual(bundle.intake.draft.aiUses, proposed.aiUses);
  assert.equal(estimate(bundle).scenarios[0].point.cost, 150145.35);
  assert.match(encode("md", snapshot(bundle, estimate(bundle))), /用途別の比較は保留/);
  await assert.rejects(run({ ...proposed, requirements: proposed.requirements.map(r => ({ ...r, quote: "別案件" })) }), /引用/);
  await assert.rejects(scripted().intake({ text, draft: proposed }), /重複/);
});

test("the CLI supports automatically selected Markdown and explicitly selected short notes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "kakudo-source-"));
  try {
    for (const ext of ["md", "txt"]) {
      const filename = join(folder, "input." + ext);
      writeFileSync(filename, "担当交代の記録\n" + text);
      const { intake } = scripted(ranges([2, 4]), draft);
      const report = JSON.parse(await main(["estimate", "--rfp", filename, ...(ext === "md" ? [] : ["--extract"]), "--format", "json"], { intake }));
      assert.equal(report.config.bundle.project.source.text, text);
      assert.equal(report.result.quotes.requirement_2.startLine, 2);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
