"use strict";

const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const playwright = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { INTERVIEW_PATH } = require("../../examples/effort-estimation/interview.cjs");
const samples = require("../../examples/effort-estimation/system-examples.js");
const { estimate } = require("../../src/kakudo/js/effort/system-estimate.js");
const { snapshot } = require("../../examples/effort-estimation/system-report.js");
const { modelFixture } = require("../../examples/effort-estimation/system-test-fixture.cjs");

const url = pathToFileURL(resolve(__dirname, "../../examples/effort-estimation/legacy.html")).href;
const origin = "http://127.0.0.1:4178";
const localUrl = origin + "/effort-estimation/legacy.html";
const browserNames = (process.env.KAKUDO_EFFORT_BROWSERS ?? "chromium").split(",");

async function ready(page) {
  await page.waitForFunction(() => document.querySelector(".results").getAttribute("aria-busy") === "false");
  assert.match(await page.locator("#run-status").innerText(), /試行が完了/);
}

async function routeLocalApp(page, run) {
  const app = createApp({ sdk: () => "installed", run, reportFailure: () => {} });
  await page.route(origin + "/**", async route => {
    const request = route.request();
    const response = await app(new Request(request.url(), {
      method: request.method(), headers: await request.allHeaders(), body: request.postData(),
    }));
    const body = Buffer.from(await response.arrayBuffer());
    try {
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
    } catch (error) {
      if (!request.failure()) throw error;
    }
  });
}

function modelOutput(output) {
  return { finalResponse: JSON.stringify(output), queries: [] };
}

function question(target, text, reason) {
  return { target, question: text, reason };
}

test("the new workspace compares test environments, records the answer, and reopens the saved result", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true, locale: "ja-JP" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const fileUrl = pathToFileURL(resolve(__dirname, "../../examples/effort-estimation/index.html")).href;
    await page.goto(fileUrl);
    assert.equal(await page.locator("#rfp-text").inputValue(), "");
    await page.getByRole("button", { name: /社内申請・承認システム/ }).click();
    assert.equal(await page.locator("#cost").innerText(), "¥291,976");
    assert.match(await page.locator("#key-metrics").innerText(), /47人時[\s\S]*入力 262\.5万 ／ 出力 40万/);
    assert.match(await page.locator("#brief").innerText(), /GPT-6\.3 Astra Standard.*使用量は基準の2\.5倍（2〜3倍）/s);
    await page.getByRole("button", { name: /個別実行・直接照合/ }).click();
    assert.equal(await page.locator("#cost").innerText(), "¥243,976");
    assert.match(await page.locator("#tests").innerText(), /固有ケース[\s\S]*4件/);
    await page.getByRole("button", { name: "回答する", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: /個別実行・直接照合/ }).click();
    assert.match(await page.getByRole("status").innerText(), /−¥48,000、-8人時/);
    await page.getByRole("button", { name: /見積書を出力/ }).click();
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "JSON", exact: true }).click();
    const report = JSON.parse(await readFile(await (await downloaded).path(), "utf8"));
    assert.equal(report.result.scenarios[0].point.cost, 243975.5);
    assert.equal(report.config.bundle.answers.execution, "direct");
    assert.equal(report.result.scenarios[0].point.aiCost, 5975.5);
    assert.equal(report.ancestors.at(-1).cost, 291975.5);
    assert.ok(report.parent);
    await page.getByRole("button", { name: "新しい見積もり", exact: true }).click();
    await page.locator("#version-file").setInputFiles({ name: "system.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) });
    await page.getByRole("heading", { name: "社内申請・承認システム", exact: true }).waitFor();
    assert.equal(await page.locator("#cost").innerText(), "¥243,976");
    await page.setViewportSize({ width: 360, height: 810 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("file imports preserve newer RFP edits and a valid estimate when the incoming snapshot is incomplete", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      const read = File.prototype.text;
      File.prototype.text = function () {
        if (this.name !== "earlier.md") return read.call(this);
        return new Promise(resolve => { window.finishRfpRead = () => resolve("以前のRFP"); });
      };
    });
    const fileUrl = pathToFileURL(resolve(__dirname, "../../examples/effort-estimation/index.html")).href;
    await page.goto(fileUrl);
    await page.locator("#rfp-file").setInputFiles({ name: "earlier.md", mimeType: "text/markdown", buffer: Buffer.from("以前のRFP") });
    await page.waitForFunction(() => typeof window.finishRfpRead === "function");
    await page.locator("#rfp-text").fill("修正したRFP");
    await page.evaluate(async () => {
      window.finishRfpRead();
      await Promise.resolve();
    });
    assert.equal(await page.locator("#rfp-text").inputValue(), "修正したRFP");

    const bundle = samples.approval();
    bundle.answers.rules = "department";
    const report = snapshot(bundle, estimate(bundle));
    const upload = (name, data) => page.locator("#version-file").setInputFiles({
      name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)),
    });
    await upload("input.json", bundle);
    const title = page.getByRole("heading", { name: bundle.project.title, exact: true });
    await title.waitFor();
    const previousCost = await page.locator("#cost").innerText();
    await page.getByText("数量の仮定と参照した実績", { exact: true }).click();
    const ruleBasis = page.locator("#brief .quote-entry").filter({ has: page.getByText("承認規程", { exact: true }) });
    assert.match(await ruleBasis.innerText(), /4 ／ 4 ／ 4/);

    report.config.bundle.project.title = "破損した保存版";
    delete report.result.scenarios[0].summary;
    await page.getByRole("button", { name: "見積版を開く", exact: true }).click();
    await upload("incomplete.json", report);
    const alert = page.getByRole("dialog").getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /保存版の見積結果が欠けている/);
    assert.equal(await page.locator("#project-title").textContent(), bundle.project.title);
    assert.equal(await page.locator("#cost").textContent(), previousCost);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("opening the document search sample applies Astra once, including when changing the number of cases", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ locale: "ja-JP" });
    page.setDefaultTimeout(8000);
    await routeLocalApp(page, async () => { throw new Error("samples must not call the model"); });
    await page.goto(origin + "/effort-estimation/index.html");
    await page.getByRole("button", { name: /文書検索・閲覧権限システム/ }).click();
    assert.equal(await page.locator("#cost").innerText(), "¥547,171");
    assert.match(await page.locator("#brief").innerText(), /GPT-6\.3 Astra Standard.*使用量は基準の2\.5倍（2〜3倍）/s);
    assert.match(await page.locator("#key-metrics").innerText(), /90人時[\s\S]*入力 355万 ／ 出力 40万/);
    await page.getByRole("button", { name: "組み合わせの網羅性を検証", exact: true }).click();
    await page.getByText("網羅性を検証済み　12／12条件").waitFor();
    assert.equal(await page.locator("#cost").innerText(), "¥529,074");
    assert.match(await page.locator("#key-metrics").innerText(), /87人時[\s\S]*入力 347\.5万 ／ 出力 40万/);
  } finally {
    await browser.close();
  }
});

test("implementation plans keep late requirements, expose selected lines and leave unsuccessful input editable", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 380, height: 840 }, locale: "ja-JP" });
    const errors = [], calls = [];
    page.on("pageerror", error => errors.push(error.message));
    const sample = samples.approval(), scope = sample.project.source.text;
    const plan = "# 移行計画\n" + "今回と無関係な旧見積り\n".repeat(1600) + scope;
    await routeLocalApp(page, async ({ input }) => {
      calls.push(input);
      if (!input.numberedText) return modelFixture(sample);
      if (!input.numberedText.includes("既存の社内認証")) return modelOutput({ ranges: [] });
      return modelOutput({ ranges: [{ start: 1602, end: 1606 }] });
    });
    await page.goto(origin + "/effort-estimation/index.html");
    const file = page.locator("#rfp-file"), editor = page.locator("#rfp-text");
    await file.setInputFiles({ name: "implementation.md", mimeType: "text/markdown", buffer: Buffer.from(plan) });
    await page.waitForFunction(() => document.querySelector("#rfp-name").value === "implementation.md");
    assert.equal(await editor.inputValue(), plan);
    await page.locator("#decompose").click();
    await page.getByRole("heading", { name: sample.project.title, exact: true }).waitFor();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].document.text, scope);
    assert.equal(await page.locator("#cost").innerText(), "¥291,976");
    assert.match(await page.locator("#estimate-checks").innerText(), /抽出範囲の概算.*除外/);
    await page.getByText("見積もりに使った抜粋を表示", { exact: true }).click();
    assert.match(await page.locator("#brief").innerText(), /原文1602〜1606行/);
    assert.doesNotMatch(await page.locator("#brief").innerText(), /無関係な旧見積り/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("button", { name: "抜粋を編集", exact: true }).click();
    assert.equal(await editor.inputValue(), scope);
    await page.locator("#rfp-name").fill("memo.txt");
    await editor.fill("会議終了。");
    await page.locator("#rfp-extract").check();
    await page.locator("#decompose").click();
    await page.getByText(/開発対象が見つかりませんでした/).waitFor();
    assert.equal(await editor.inputValue(), "会議終了。");
    assert.equal(calls.length, 3);
    await editor.fill("a".repeat(100001));
    await page.locator("#decompose").click();
    assert.match(await page.locator("#notice").innerText(), /100,000文字/);
    assert.equal((await editor.inputValue()).length, 100001);
    assert.equal(calls.length, 3);
    await page.locator("#back-to-estimate").click();
    assert.equal(await page.locator("#cost").innerText(), "¥291,976");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("a second RFP reaches the fresh workspace through the application API and verified coverage changes its estimate", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  const source = samples.knowledge();
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 }, locale: "ja-JP" });
    await routeLocalApp(page, async ({ input, search }) => {
      assert.equal(search, false);
      assert.equal(input.document.text, source.project.source.text);
      return modelFixture(source);
    });
    await page.goto(origin + "/effort-estimation/index.html");
    await page.locator("#rfp-text").fill(source.project.source.text);
    await page.getByRole("button", { name: /RFPから見積もる/ }).click();
    await page.getByRole("heading", { name: source.project.title, exact: true }).waitFor();
    assert.equal(await page.locator("#cost").innerText(), "¥547,171");
    assert.match(await page.locator("#brief").innerText(), /GPT-6\.3 Astra Standard.*使用量は基準の2\.5倍（2〜3倍）/s);
    assert.match(await page.locator("#key-metrics").innerText(), /入力 355万 ／ 出力 40万/);
    await page.getByRole("button", { name: "組み合わせの網羅性を検証", exact: true }).click();
    await page.getByText("網羅性を検証済み　12／12条件").waitFor();
    assert.equal(await page.locator("#cost").innerText(), "¥529,074");
    await page.getByRole("button", { name: "単価・稼働条件を編集" }).click();
    await page.getByLabel("使用量の代表値（倍）").fill("3");
    await page.getByRole("button", { name: "再計算", exact: true }).click();
    assert.equal(await page.locator("#cost").innerText(), "¥530,488");
    assert.match(await page.locator("#key-metrics").innerText(), /入力 417万 ／ 出力 48万/);
    await page.getByRole("button", { name: "RFPを編集", exact: true }).click();
    assert.equal(await page.locator("#rfp-text").inputValue(), source.project.source.text);
  } finally {
    await browser.close();
  }
});

test("opening an earlier estimate prevents an outstanding RFP response from replacing it", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const page = await browser.newPage({ locale: "ja-JP" });
    const source = samples.knowledge();
    await routeLocalApp(page, async () => {
      started.resolve();
      await release.promise;
      return modelFixture(source);
    });
    await page.goto(origin + "/effort-estimation/index.html");
    await page.getByRole("button", { name: /社内申請・承認システム/ }).click();
    await page.getByRole("button", { name: "新しい見積もり", exact: true }).click();
    await page.locator("#rfp-text").fill(source.project.source.text);
    await page.getByRole("button", { name: /RFPから見積もる/ }).click();
    await started.promise;
    await page.getByRole("button", { name: "見積版を開く", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: /社内申請・承認システム/ }).click();
    release.resolve();
    await page.getByRole("heading", { name: "社内申請・承認システム", exact: true }).waitFor();
    assert.equal(await page.locator("#cost").innerText(), "¥291,976");
    assert.equal(await page.locator("#decompose").isEnabled(), true);
  } finally {
    release.resolve();
    await browser.close();
  }
});

for (const name of browserNames) {
  test(`effort estimator works from a local HTML file in ${name}`, async () => {
    const browser = await playwright[name].launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: "ja-JP" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.goto(url);
      await ready(page);
      assert.match(await page.locator("#run-status").innerText(), /10,000/);
      assert.match(await page.locator("#metrics").innerText(), /受入工数 P80[\s\S]*178\.7/);
      assert.match(await page.locator("#effort-quantiles").innerText(), /P80[\s\S]*178\.6/);

      await page.locator("#cdf").click();
      assert.equal(await page.locator("#cdf").getAttribute("aria-pressed"), "true");
      await page.locator("#tab-summary").press("ArrowRight");
      assert.equal(await page.locator("#tab-ai").getAttribute("aria-selected"), "true");
      assert.match(await page.locator("#inverse").innerText(), /81\.7/);
      assert.match(await page.locator("#inverse").innerText(), /55\.2/);

      await page.locator("#trials").fill("120");
      await page.locator("#run").click();
      await ready(page);
      assert.match(await page.locator("#run-status").innerText(), /120/);
      await page.locator("#tab-schedule").click();
      await page.getByText("タスク依存グラフ", { exact: true }).click();
      await page.locator("#dependency-chart").waitFor({ state: "visible" });
      assert.equal(await page.locator("#wbs-table tbody tr").count(), 27);

      await page.locator("#tab-decisions").click();
      await page.locator("#compare").click();
      await page.getByText(/推奨案/).waitFor();
      assert.match(await page.locator("#comparison-table").innerText(), /従来型チーム/);
      await page.locator("#invest").click();
      await page.getByText(/1案件あたりの平均原価削減/).waitFor();

      await page.locator("#tab-evidence").click();
      assert.match(await page.locator("#retrieval-status").innerText(), /Ruri/);
      await page.locator("#retrieval-query").selectOption("implementation");
      assert.match(await page.locator("#retrieval-table").innerText(), /実装/);
      await page.locator("#reason").fill("合成条件の初回記録");
      await page.getByRole("button", { name: "この版を保存", exact: true }).click();
      assert.match(await page.locator("#history-table").innerText(), /v1[\s\S]*初回記録/);

      await page.getByText("要求・IF設計を取り込む", { exact: true }).click();
      await page.locator("#example-design").click();
      await ready(page);
      assert.match(await page.locator("#requirements-table").innerText(), /orders\.openapi\.yaml/);
      await page.getByText("見積を出力", { exact: false }).first().click();
      const downloaded = page.waitForEvent("download");
      await page.getByRole("button", { name: "WBS（CSV）", exact: true }).click();
      const file = await downloaded;
      assert.match(await readFile(await file.path(), "utf8"), /"作業ID","工程"/);

      await page.setViewportSize({ width: 375, height: 812 });
      await page.locator(".export-menu summary").click();
      assert.equal(await page.locator(".export-options").evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth;
      }), true);
      await page.locator(".export-menu summary").click();
      for (const id of ["tab-summary", "tab-ai", "tab-schedule", "tab-decisions", "tab-evidence"]) {
        await page.locator("#" + id).click();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, id);
      }
      const imported = require("../fixtures/effort-estimation/imported.json");
      await page.locator("#trials").fill("48");
      await page.locator("#source-file").setInputFiles({
        name: "requirements.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(imported)),
      });
      await page.waitForFunction(title => document.querySelector("#project-title").textContent === title, imported.project.title);
      await ready(page);
      assert.doesNotMatch(await page.locator("#scope").textContent(), /出荷|受入11|差異7/);
      assert.match(await page.locator("#requirements-table").textContent(), /在庫一覧/);
      assert.doesNotMatch(await page.locator("#requirements-table").textContent(), /出荷|orders\.openapi/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });

  test(`free-text scope questions produce a three-point WBS and feed the estimator in ${name}`, async () => {
    const browser = await playwright[name].launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const button = name => page.getByRole("button", { name, exact: true });
    try {
      await page.goto(url);
      await ready(page);
      assert.match(await page.locator("#intake-problem").inputValue(), /倉庫の現在庫/);
      assert.equal(await page.locator("#intake-ai-start").isDisabled(), true);
      assert.equal(await page.getByRole("link", { name: "ローカル版を開く" }).getAttribute("href"), localUrl);
      await button("範囲の確認に進む").click();
      assert.equal(await page.locator("#intake-item-0").inputValue(), "入出庫を記録する");
      await button("見積条件を確認する").click();
      await button("WBSと3点見積を作る").click();
      assert.equal(await page.locator("#intake-wbs tbody tr").count(), 27);
      const baseline = await page.locator("#intake-totals dd").nth(1).innerText();
      await button("見積条件に戻る").click();
      await page.locator("#intake-count-0").fill("5");
      await button("WBSと3点見積を作る").click();
      assert.ok(parseFloat(await page.locator("#intake-totals dd").nth(1).innerText()) > parseFloat(baseline));

      await button("見積条件に戻る").click();
      await button("対象範囲に戻る").click();
      await button("課題に戻る").click();
      await page.locator("#intake-problem").fill("倉庫の在庫を担当交代時にも確認できるようにしたい。");
      await button("範囲の確認に進む").click();
      assert.equal(await page.locator("#intake-item-0").inputValue(), "入出庫を記録する");
      await page.locator("#intake-item-0").fill("入庫と出庫を記録する");
      await button("見積条件を確認する").click();
      assert.equal(await page.locator("#intake-count-0").inputValue(), "5");
      await button("対象範囲に戻る").click();
      await button("課題に戻る").click();
      await button("別の課題を始める").click();
      await page.locator("#intake-problem").fill("既存の勤怠システムへの転記を自動化したい。");
      await button("範囲の確認に進む").click();
      assert.equal(await page.locator("#intake-item-0").inputValue(), "");
      await page.locator("#intake-item-0").fill("勤怠データを送信する");
      await page.locator("#intake-type-0").selectOption("api");
      await page.locator("#intake-outside").fill("給与計算");
      await button("見積条件を確認する").click();
      await page.getByLabel("接続するAPIの操作は何件ありますか？", { exact: true }).waitFor();
      await page.locator("#intake-acceptance").fill("集計済みの勤怠データを受信先で照合できる。");
      await page.locator("#intake-dependency").selectOption("required");
      await page.locator("#intake-dependency-detail").fill("勤怠システム担当からAPIの利用承認");
      await button("WBSと3点見積を作る").click();
      assert.match(await page.locator("#intake-message").innerText(), /件数を入力するか/);
      await page.locator("#intake-allow-assumptions").check();
      await button("WBSと3点見積を作る").click();
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /1・3・8件を仮置き/);
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /勤怠システム担当/);
      assert.match(await page.locator("#intake-current-estimate").innerText(), /異種システム間のIF開発/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);

      await page.locator("#trials").fill("48");
      await page.locator(".export-menu summary").click();
      assert.match(await page.locator("#export-target").innerText(), /条件を変更したため/);
      assert.equal(await page.locator('[data-export="csv"]').isDisabled(), true);
      await page.locator(".export-menu summary").click();
      await button("このWBSで試算する").click();
      await ready(page);
      assert.match(await page.locator("#run-status").innerText(), /48試行/);
      assert.equal(await page.locator("#project-title").innerText(), "既存の勤怠システムへの転記を自動化したい");
      assert.equal(await page.locator("#project").inputValue(), "intake");
      assert.match(await page.locator("#intake-current-estimate").innerText(), /このWBSを下の試算に使用中/);
      await page.locator("#tab-evidence").click();
      assert.match(await page.locator("#scope").innerText(), /給与計算/);
      assert.match(await page.locator("#requirements-table").innerText(), /勤怠データを送信する/);

      await page.locator("#reason").fill("確認回答を保持する");
      await button("この版を保存").click();
      await button("見積条件に戻る").click();
      await page.locator("#intake-count-0").fill("9");
      await page.locator("#history-table").getByRole("button", { name: "v1", exact: true }).click();
      await ready(page);
      await button("見積条件に戻る").click();
      assert.equal(await page.locator("#intake-count-0").inputValue(), "");
      assert.match(await page.locator("#intake-acceptance").inputValue(), /勤怠データ/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });

  test(`AI proposes project-specific questions and the confirmed answers reach the simulation in ${name}`, async () => {
    const browser = await playwright[name].launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true, locale: "ja-JP" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const button = name => page.getByRole("button", { name, exact: true });
    const problem = "店舗に在庫差分を送信し、入出庫履歴を照合したい。";
    const editedScope = "店舗の在庫APIで送信と照会を行う";
    const countQuestion = "在庫を送信・照会するAPI操作は何件ですか？";
    const waitQuestion = "店舗の在庫APIの利用には誰からどの承認が必要ですか？";
    const complexityQuestion = "在庫APIで再送や二重更新防止の追加対応が必要ですか？";
    const daysQuestion = "店舗のAPI利用承認まで何暦日を見込みますか？";
    const stageQuestion = "店舗から承認が下りるまでどの工程が着手できませんか？";
    const dependency = "店舗システム担当からAPI利用の承認を待つ";
    const complexity = "再送時の二重更新防止と拠点別の認可";
    const acceptance = "店舗で在庫差分を翌営業日までに確認し、入出庫履歴と照合できる。";
    const inputs = [];
    try {
      await routeLocalApp(page, async ({ input }) => {
        inputs.push(input);
        if (input.action === "decompose") return modelOutput({ items: [
          { label: "店舗に在庫差分を送る", type: "api", quote: "店舗に在庫差分を送信" },
          { label: "入出庫履歴を照合する", type: "feature", quote: "入出庫履歴を照合" },
        ], questions: [question("outside", "旧在庫履歴の移行は今回の対象ですか？", "移行作業の有無を確認します。")] });
        if (input.scope.dependency === "required") return modelOutput({ questions: [
          question("dependency-detail", waitQuestion, "店舗側で必要な調整と待ちを確認します。"),
          question("acceptance-count", "送信・照会と照合について受入テストは何件ですか？", "試験作業の規模を確認します。"),
          question("dependency-wait", daysQuestion, "API連携の日程に影響します。"),
          question("dependency-stages", stageQuestion, "承認に依存する作業を明確にします。"),
        ] });
        return modelOutput({ questions: [
          question("count-0", countQuestion, "API操作数から実装と結合テストの規模を確認します。"),
          question("count-1", "履歴を照合する機能は何件ですか？", "照合機能の実装規模を確認します。"),
          question("acceptance", "店舗で何を確認できれば受け入れられますか？", "受入条件を作業に反映します。"),
          question("complexity-0", complexityQuestion, "追加の実装とテストの工数を確認します。"),
        ] });
      });
      await page.goto(localUrl);
      await ready(page);
      await page.getByText("基準工数と人員配置", { exact: true }).click();
      await page.locator("#start").fill("2026-12-14");
      await page.locator("#deadline").fill("2027-04-15");
      await page.locator("#effort-budget").fill("72.5");
      await page.locator("#headcount").fill("4");
      await page.locator("#intake-problem").fill(problem);
      await button("AIで課題を分解").click();
      await page.getByLabel("旧在庫履歴の移行は今回の対象ですか？", { exact: true }).waitFor();
      assert.deepEqual(inputs[0], { action: "decompose", problem });
      assert.equal(await page.locator("#intake-item-0").inputValue(), "店舗に在庫差分を送る");
      assert.match(await page.locator("#intake-source-0").innerText(), /店舗に在庫差分を送信/);
      await page.locator("#intake-item-0").fill(editedScope);
      assert.equal(await page.locator("#intake-source-0").isVisible(), false);
      await page.locator("#intake-outside").fill("旧在庫履歴の移行");
      await button("AIで見積条件を確認する").click();
      await page.getByLabel(countQuestion, { exact: true }).fill("5");
      assert.deepEqual(inputs[1].scope.items.map(item => [item.label, item.count]), [[editedScope, null], ["入出庫履歴を照合する", null]]);
      assert.equal(inputs[1].scope.outside, "旧在庫履歴の移行");
      await page.getByLabel("履歴を照合する機能は何件ですか？", { exact: true }).fill("2");
      await page.getByLabel("店舗で何を確認できれば受け入れられますか？", { exact: true }).fill(acceptance);
      await page.getByLabel(complexityQuestion, { exact: true }).selectOption("complex");
      await page.locator("#intake-complexity-detail-0").fill(complexity);
      await page.locator("#intake-complexity-1").selectOption("standard");
      await page.locator("#intake-dependency").selectOption("required");
      await button("AIで未回答の質問を見直す").click();
      await page.getByLabel(waitQuestion, { exact: true }).fill(dependency);
      assert.deepEqual(inputs[2].fields.map(field => field.id), ["acceptance-count", "dependency-detail", "dependency-wait", "dependency-stages"]);
      assert.deepEqual(inputs[2].scope.items.map(item => item.count), [5, 2]);
      assert.equal(inputs[2].scope.items[0].complexityDetail, complexity);
      assert.equal(inputs[2].scope.acceptance, acceptance);
      assert.equal(await page.locator("#intake-count-0").inputValue(), "5");
      await page.getByLabel("送信・照会と照合について受入テストは何件ですか？", { exact: true }).fill("4");
      assert.equal(await page.locator("#intake-dependency-wait-label").innerText(), daysQuestion);
      assert.equal(await page.locator("#intake-dependency-stages-label").innerText(), stageQuestion);
      await page.locator("#intake-wait-low").fill("10");
      await page.locator("#intake-wait-base").fill("20");
      await page.locator("#intake-wait-high").fill("35");
      await page.locator("#intake-dependency-gate-0").selectOption("0/detail");
      await button("ほかの工程を追加").click();
      await page.locator("#intake-dependency-gate-1").selectOption("shared/release");
      await button("WBSと3点見積を作る").click();
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /5 実装単位 \/ 回答したAPI操作数/);
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /店舗システム担当からAPI利用の承認/);
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /外部待ち 10・20・35 暦日（回答）/);
      assert.match(await page.locator("#intake-wbs tbody").innerText(), /複雑さ 1・1\.25・1\.6 倍（再送時の二重更新防止/);
      assert.deepEqual(await page.locator(".intake-trial-grid dd").allTextContents(), ["2026-12-14", "2027-04-15", "72.5 人日", "4 人"]);
      await page.locator("#effort-budget").fill("61.25");
      assert.equal(await page.locator("#intake-trial-budget").innerText(), "61.25 人日");
      await page.getByText("AIの確認質問と回答", { exact: true }).click();
      assert.match(await page.locator("#intake-exchange").innerText(), /5 API操作/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);

      await page.locator("#trials").fill("48");
      await button("このWBSで試算する").click();
      await ready(page);
      assert.match(await page.locator("#run-status").innerText(), /48試行/);
      assert.match(await page.locator("#intake-current-estimate").innerText(), /このWBSを下の試算に使用中/);
      await page.locator(".export-menu summary").click();
      const downloading = page.waitForEvent("download");
      await button("見積・全試行（JSON）").click();
      const downloaded = await downloading;
      const estimate = JSON.parse(await readFile(await downloaded.path(), "utf8"));
      assert.equal(estimate.samples.length, 48);
      const { start, deadline, effortBudget } = estimate.config.settings;
      assert.deepEqual([start, deadline, effortBudget, estimate.result.people.length], ["2026-12-14", "2027-04-15", 61.25, 4]);
      const apiTask = estimate.result.wbs.find(task => task.id === "S1-DEV");
      assert.equal(apiTask.size.value, 5);
      assert.equal(apiTask.basis.complexity.detail, complexity);
      assert.equal(apiTask.effort.base, 5 * (1.85 * 1.25));
      assert.deepEqual(estimate.result.wbs.find(task => task.id === "COORD-1").wait, { low: 10, base: 20, high: 35 });
      assert.deepEqual(estimate.result.wbs.filter(task => task.dependencies.includes("COORD-1")).map(task => task.id), ["S1-DES", "REL"]);
      assert.equal(estimate.result.wbs.find(task => task.id === "SYS").size.value, 4);
      assert.equal(estimate.scope.acceptance, acceptance);
      assert.ok(estimate.scope.intake.interview.exchange.some(entry => entry.question === waitQuestion && entry.answer === dependency));

      await page.locator("#tab-evidence").click();
      await page.locator("#reason").fill("AIの確認回答を保存する");
      await button("この版を保存").click();
      await button("見積条件に戻る").click();
      await page.locator("#intake-count-0").fill("9");
      await page.locator("#history-table").getByRole("button", { name: "v1", exact: true }).click();
      await ready(page);
      await button("見積条件に戻る").click();
      assert.equal(await page.getByLabel(countQuestion, { exact: true }).inputValue(), "5");
      assert.equal(await page.locator("#intake-wait-base").inputValue(), "20");
      assert.equal(await page.locator("#intake-dependency-gate-1").inputValue(), "shared/release");
      assert.equal(await page.locator("#intake-complexity-detail-0").inputValue(), complexity);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}

test("an unsuccessful AI consultation keeps the draft usable and falls back to the standard questions", async () => {
  const browser = await playwright[browserNames[0]].launch({ headless: true });
  const page = await browser.newPage({ locale: "ja-JP" });
  const problem = "日々の作業を減らしたい。";
  let calls = 0;
  try {
    await routeLocalApp(page, async ({ input }) => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("not logged in"), { status: 401 });
      if (input.action === "decompose") return modelOutput({ items: [], questions: [
        question("scope", "どの業務を誰が行い、何を減らしたいですか？", "対象業務と成果を確認します。"),
      ] });
      return modelOutput({ questions: [] });
    });
    await page.goto(localUrl);
    await page.locator("#intake-problem").fill(problem);
    await page.locator("#intake-ai-start").click();
    await page.getByText(/Codexにログインしてから/).waitFor();
    assert.equal(await page.locator("#intake-problem").inputValue(), problem);
    await page.locator("#intake-ai-start").click();
    await page.getByRole("heading", { name: "どの業務を誰が行い、何を減らしたいですか？" }).waitFor();
    assert.equal(await page.locator("#intake-scope-refine").isVisible(), true);
    assert.equal(await page.locator("#intake-item-0").inputValue(), "");
    await page.locator("#intake-item-0").fill("月末の集計結果を共有する");
    await page.locator("#intake-scope-next").click();
    await page.getByText(/画面の質問に回答して見積を続けられます/).waitFor();
    await page.getByLabel("実装する機能は何件ありますか？", { exact: true }).fill("3");
    assert.match(await page.locator("#intake-counts").innerText(), /月末の集計結果を共有する/);
    assert.equal(calls, 3);
  } finally {
    await browser.close();
  }
});

test("canceling an AI request leaves the problem intact and discards the old result", async () => {
  const browser = await playwright[browserNames[0]].launch({ headless: true });
  const page = await browser.newPage({ locale: "ja-JP" });
  const oldProblem = "店舗に在庫を送る。";
  const nextProblem = "毎日の作業時間を集計する。";
  let release;
  let started;
  const oldResult = new Promise(resolve => { release = resolve; });
  const oldRequest = new Promise(resolve => { started = resolve; });
  try {
    await routeLocalApp(page, async ({ input }) => {
      if (input.problem === oldProblem) {
        started();
        await oldResult;
      }
      const label = input.problem === oldProblem ? "在庫を送信する" : "作業時間を集計する";
      return modelOutput({ items: [{ label, type: "feature", quote: input.problem }], questions: [] });
    });
    await page.goto(localUrl);
    await page.locator("#intake-problem").fill(oldProblem);
    await page.locator("#intake-ai-start").click();
    await oldRequest;
    const canceled = page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === INTERVIEW_PATH);
    await page.locator("#intake-ai-cancel").click();
    await canceled;
    assert.equal(await page.locator("#intake-problem").inputValue(), oldProblem);
    assert.equal(await page.locator("#intake-scope").isVisible(), false);
    release();
    await page.locator("#intake-problem").fill(nextProblem);
    await page.locator("#intake-ai-start").click();
    await page.locator("#intake-scope").waitFor({ state: "visible" });
    assert.equal(await page.locator("#intake-item-0").inputValue(), "作業時間を集計する");
    await page.locator("#intake-scope-manual").click();
    await page.getByLabel("実装する機能は何件ありますか？", { exact: true }).waitFor();
  } finally {
    release();
    await browser.close();
  }
});

for (const name of browserNames) {
  test("stock RFP, accessible warnings, selection and saved version via keyboard in " + name, async () => {
    const { text, draft } = require("../fixtures/effort-estimation/stock.json");
    const browser = await playwright[name].launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true, locale: "ja-JP" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    try {
      await routeLocalApp(page, async () => modelOutput({ ...draft, questions: [] }));
      await page.goto(origin + "/effort-estimation/index.html");
      await page.locator("#rfp-text").fill(text);
      await page.locator("#decompose").press("Enter");
      await page.getByText("¥150,145", { exact: true }).first().waitFor();
      for (const width of [1440, 360]) {
        await page.setViewportSize({ width, height: 850 });
        const warning = page.locator("#estimate-checks");
        assert.ok(await warning.isVisible());
        assert.match(await warning.innerText(), /120,000円.*30,145円超過[\s\S]*2027-01-06.*1日遅れ/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      }
      await page.locator("#edit-settings").press("Enter");
      await page.getByLabel("希望納期（当日を含む）").fill("2027-01-06");
      await page.getByRole("button", { name: "再計算", exact: true }).press("Enter");
      assert.match(await page.locator("#estimate-checks").innerText(), /余裕 0日/);
      await page.locator("#new-estimate").press("Enter");
      await page.getByRole("button", { name: /社内申請・承認システム/ }).press("Enter");
      await page.getByRole("button", { name: /個別実行・直接照合/ }).press("Enter");
      await page.locator("#open-export").press("Enter");
      const dialog = page.getByRole("dialog");
      assert.match(await dialog.innerText(), /243,976[\s\S]*291,976/);
      await dialog.getByRole("button", { name: /子版で確定/ }).press("Enter");
      await dialog.getByText(/以下の出力対象　基準案 ¥243,976/).waitFor();
      assert.doesNotMatch(await dialog.innerText(), /比較中/);
      const downloaded = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "JSON", exact: true }).press("Enter");
      const report = JSON.parse(await readFile(await (await downloaded).path(), "utf8"));
      assert.equal(report.result.scenarios[0].point.cost, 243975.5);
      assert.equal(report.submission.scenarioId, report.result.scenarios[0].id);
      assert.equal(report.ancestors[0].cost, 291975.5);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}

test("failed repair preserves the RFP and supports offline draft corrections and storage errors", async () => {
  const { text, draft } = require("../fixtures/effort-estimation/stock.json");
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    let calls = 0;
    const broken = structuredClone(draft);
    broken.questions = [];
    broken.requirements[0].quote = "資料にない引用";
    await routeLocalApp(page, async () => modelOutput(++calls === 1 ? broken : { changes: [] }));
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
    });
    await page.goto(origin + "/effort-estimation/index.html");
    await page.locator("#rfp-text").fill(text);
    await page.locator("#rfp-name").press("Enter");
    await page.locator("#draft-json").waitFor();
    assert.equal(await page.locator("#rfp-text").inputValue(), text);
    assert.deepEqual(JSON.parse(await page.locator("#draft-json").inputValue()), broken);
    await page.locator("#draft-json").fill(JSON.stringify({ ...draft, questions: [] }));
    await page.locator("#use-draft").press("Enter");
    await page.getByText("¥150,145", { exact: true }).first().waitFor();
    assert.equal(calls, 2);
    await page.locator("#open-export").press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /このブラウザに保存/ }).press("Enter");
    assert.match(await dialog.getByRole("alert").innerText(), /保存できません/);
    const downloaded = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "JSON", exact: true }).press("Enter");
    const report = JSON.parse(await readFile(await (await downloaded).path(), "utf8"));
    assert.equal(report.config.bundle.intake.model, null);
    assert.ok(Math.abs(report.result.scenarios[0].point.cost - 150145.35) < 1e-6);
  } finally {
    await browser.close();
  }
});

test("canceling a large calculation preserves the previous version and the edited input", async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const { draft, text } = require("../fixtures/effort-estimation/stock.json");
    const { readBundle } = require("../../examples/effort-estimation/system-intake.cjs");
    const { bundle } = readBundle(draft, { text, name: "stock" }, new Date("2026-12-14T00:00:00Z"));
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(7000);
    await routeLocalApp(page, async () => { throw new Error("unexpected"); });
    await page.goto(origin + "/effort-estimation/index.html");
    await page.getByRole("button", { name: /社内申請・承認システム/ }).click();
    await page.locator("#edit-settings").click();
    await page.getByRole("button", { name: "見積入力を編集（JSON）" }).click();
    const editor = page.getByLabel("見積入力のJSON");
    bundle.project.id = JSON.parse(await editor.inputValue()).project.id;
    bundle.settings.trials = 10000;
    const multiplier = bundle.inputs.find(i => i.id === "dev_token_multiplier");
    multiplier.kind = "triangular";
    await editor.fill(JSON.stringify(bundle));
    const submit = page.getByRole("button", { name: "検査して再計算" });
    await submit.press("Enter");
    await page.getByRole("button", { name: "計算を中止" }).press("Enter");
    assert.equal(await page.locator("#cost").innerText(), "¥291,976");
    assert.equal(JSON.parse(await editor.inputValue()).settings.trials, 10000);
    multiplier.kind = "bounds";
    await editor.fill(JSON.stringify(bundle));
    await submit.press("Enter");
    await page.getByText("¥150,145", { exact: true }).first().waitFor();
    assert.match(await page.locator("#estimate-checks").innerText(), /32案を評価/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
