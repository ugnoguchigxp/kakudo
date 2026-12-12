"use strict";

const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const fixture = join(__dirname, "../../examples/development-planning");
const inputFile = (name, data) => ({ name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) });

async function withPage(run) {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const app = createApp({ origin });
    await context.route(`${origin}/**`, async (route) => {
      const incoming = route.request();
      const response = await app(new Request(incoming.url(), {
        method: incoming.method(), headers: await incoming.allHeaders(), body: incoming.postDataBuffer() ?? undefined,
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function recordWork(page, target, { result, at, cost, usage }) {
  await page.getByRole("button", { name: "作業・調査結果を記録" }).click();
  const form = page.getByRole("dialog", { name: "作業・調査結果を記録" });
  assert.equal(await form.getByLabel("対象", { exact: true }).inputValue(), target);
  await form.getByLabel("結果", { exact: true }).selectOption(result);
  await form.getByLabel("発生時刻").fill(at);
  await form.getByLabel("この記録までの累積原価（円）").fill(cost);
  await form.getByLabel("根拠").fill("調査チケット");
  if (usage) await form.getByLabel("連携担当の累積占有（分）").fill(usage);
  await form.getByRole("button", { name: "記録して再評価" }).click();
  await form.waitFor({ state: "hidden" });
}

async function savedLog(page) {
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "観測ログを保存" }).click();
  const download = await downloadPromise;
  return readFile(await download.path(), "utf8");
}

test("着手限界と二つの遅れが重なる場合を計算結果から読める", { timeout: 30_000 }, async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/development-planning/index.html`);
    await page.getByRole("button", { name: "案件を読み込む" }).click();
    const dialog = page.getByRole("dialog", { name: "案件を読み込む" });
    await dialog.getByLabel("案件ファイル（JSON・YAML）").setInputFiles(join(fixture, "start-limits.json"));
    await dialog.getByRole("button", { name: "読み込む", exact: true }).click();
    const limits = page.getByRole("table", { name: "着手限界" });
    await limits.getByText("12/14 09:30", { exact: true }).first().waitFor();
    const sensitivities = page.getByRole("table", { name: "二つの所要時間の比較" });
    const severe = sensitivities.locator("tbody tr").last();
    assert.match(await severe.innerText(), /90分\s+90分.*12\/14 12:00.*受入が期限を超過/s);
    assert.equal(await sensitivities.locator("tbody tr").count(), 4);
  });
});

test("開発計画見積の一覧、予約・調査の再評価、過去の再現、ログ書き出しがつながる", { timeout: 50_000 }, async () => {
  await withPage(async (page) => {
    await page.goto(origin);
    await page.getByRole("link", { name: "開発計画見積", exact: true }).click();
    const comparison = page.getByRole("table", { name: "実行案の比較" });
    await comparison.waitFor();
    assert.deepEqual(await comparison.locator("tbody tr").allTextContents(), [
      "調査してから実行案を選ぶ推奨9万円100%12/17", "直接アプリ側を改修10万円100%12/17", "既存機能を前提に設定4.2万円60%—",
    ]);
    await page.getByText("未確保の予約枠を前提とする経路を含む試算").waitFor();
    await page.locator(".action-facts").getByText("12/15 12:00", { exact: true }).waitFor();
    await page.getByRole("button", { name: "予約結果を記録" }).click();
    const booking = page.getByRole("dialog", { name: "予約結果を記録" });
    await booking.getByLabel("結果", { exact: true }).selectOption("confirmed");
    await booking.getByLabel("根拠").fill("予約控え R-1");
    await booking.getByRole("button", { name: "記録して再評価" }).click();
    await booking.waitFor({ state: "hidden" });
    assert.equal(await page.getByText("予約待ち", { exact: true }).count(), 0);

    await recordWork(page, "probe-prepare", { result: "passed", at: "2026-12-14T11:00:00+09:00", cost: "20000", usage: "120" });
    await recordWork(page, "probe", { result: "unavailable", at: "2026-12-14T13:00:00+09:00", cost: "0" });
    await page.getByText("総原価 12万円 · 残り 10万円").waitFor();
    await page.getByRole("tab", { name: "観測の記録" }).click();
    assert.deepEqual(await page.locator(".metrics dd").allTextContents(), ["20,000円", "100,000円"]);
    const log = JSON.parse(await savedLog(page));
    assert.equal(log.case_id, "shipping");
    assert.deepEqual(log.events.map((event) => event.result ?? event.status), ["confirmed", "passed", "unavailable"]);
    assert.equal(log.events[1].cost_yen, "20000");

    await page.getByLabel("見積の基準時刻").fill("2026-12-14T09:00:00+09:00");
    await page.getByRole("button", { name: "この時点で再評価" }).click();
    await page.getByText("指定の時点で見積と受入判定を更新しました。").waitFor();
    assert.equal(await page.getByText("基準時刻の後", { exact: true }).count(), 2);
    await page.getByRole("tab", { name: "観測の記録" }).press("Home");
    assert.match(await comparison.locator("tbody tr").first().innerText(), /9万円/);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  });
});

test("外部結合80％でも必須の再送が未実行なら受入を保留する", { timeout: 35_000 }, async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/development-planning/index.html`);
    await page.getByRole("tab", { name: "受入判定" }).click();
    await page.getByRole("button", { name: "試験結果を取り込む" }).click();
    await page.getByRole("button", { name: "保留の合成例" }).click();
    await page.getByText("必須シナリオ 未実行", { exact: true }).waitFor();
    await page.getByText("受入保留", { exact: true }).waitFor();
    const table = page.getByRole("table", { name: "品質基準" });
    const external = table.getByRole("row", { name: /^外部結合/ });
    assert.match(await external.innerText(), /16 \/ 20\s+80%\s+80%\s+基準達成/);
    assert.match(await table.getByRole("row", { name: /^ユニット/ }).innerText(), /900 \/ 1,000\s+90%/);
    assert.match(await table.getByRole("row", { name: /^Playwright E2E/ }).innerText(), /適用外/);
    await page.getByRole("complementary", { name: "受入の次の行動" }).getByText("同じ出荷イベントを再送しても在庫更新は一回", { exact: true }).waitFor();
    await page.getByText("参照した試験レポート", { exact: true }).click();
    await page.getByRole("table", { name: "試験レポート" }).getByText("reports/shipping-integration-pending.xml", { exact: true }).waitFor();
    await page.getByRole("button", { name: "試験結果を取り込む" }).click();
    await page.getByRole("button", { name: "受入の合成例" }).click();
    await page.getByText("受入成立", { exact: true }).waitFor();
  });
});

test("任意の案件を取り込み、対応する試験ログと参照ファイルから受入を判定する", { timeout: 40_000 }, async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/development-planning/index.html`);
    const project = JSON.parse(await readFile(join(fixture, "shipping.json"), "utf8"));
    project.id = "custom-shipping";
    project.scope = "倉庫向けの受入検証";
    await page.getByRole("button", { name: "案件を読み込む" }).click();
    let dialog = page.getByRole("dialog", { name: "案件を読み込む" });
    await dialog.getByLabel("案件ファイル（JSON・YAML）").setInputFiles({ name: "case.yaml", mimeType: "text/yaml", buffer: Buffer.from(JSON.stringify(project)) });
    await dialog.getByRole("button", { name: "読み込む", exact: true }).click();
    await page.getByRole("heading", { name: project.scope }).waitFor();
    assert.equal(await page.getByText("合成例", { exact: true }).isVisible(), false);

    await page.getByRole("tab", { name: "受入判定" }).click();
    await page.getByRole("button", { name: "試験結果を取り込む" }).click();
    dialog = page.getByRole("dialog", { name: "試験結果を取り込む" });
    const logInput = dialog.getByLabel("観測ログ（JSON・YAML）");
    const submit = dialog.getByRole("button", { name: "読み込む", exact: true });
    const source = join(fixture, "shipping-accepted.json");
    await logInput.setInputFiles(source);
    await submit.click();
    await dialog.getByRole("alert").filter({ hasText: "案件IDまたは版が一致しません。" }).waitFor();

    const log = JSON.parse(await readFile(source, "utf8"));
    log.case_id = project.id;
    const file = inputFile("acceptance.json", log);
    await logInput.setInputFiles(file);
    await submit.click();
    await dialog.getByRole("alert").filter({ hasText: "reports/shipping-coverage.json" }).waitFor();
    const reportDirectory = join(fixture, "reports");
    const coverage = JSON.parse(await readFile(join(reportDirectory, "shipping-coverage.json"), "utf8"));
    const originalRoot = "/runner/one";
    const nextRoot = "/runner/two";
    const absoluteCoverage = (root) => ({ ...coverage, files: { [`${root}/shipping.py`]: coverage.files["shipping.py"] } });
    const rootInput = dialog.getByLabel("計測時のプロジェクトルート（任意）");
    await rootInput.fill(originalRoot);
    const attachments = dialog.getByLabel("参照ファイル（任意）");
    const reports = ["shipping-coverage.json", "shipping-unit.xml", "shipping-integration.xml"];
    await attachments.setInputFiles(await Promise.all(reports.map(async (name) => name === "shipping-coverage.json"
      ? inputFile(name, absoluteCoverage(originalRoot))
      : { name, mimeType: "application/xml", buffer: await readFile(join(reportDirectory, name)) })));
    for (const name of reports) await dialog.getByLabel(`相対パス · ${name}`).fill(`reports/${name}`);
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("受入成立", { exact: true }).waitFor();

    await page.getByRole("tab", { name: "観測の記録" }).click();
    const firstExport = await savedLog(page);
    await page.getByRole("tab", { name: "受入判定" }).click();
    await page.getByRole("button", { name: "試験結果を取り込む" }).click();
    const restyledLog = JSON.parse(firstExport);
    restyledLog.events[0].cost_yen = "0.000";
    await logInput.setInputFiles(inputFile("same-observations.json", restyledLog));
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("受入成立", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "観測の記録" }).click();
    assert.equal(await page.getByRole("table", { name: "観測記録" }).locator("tbody tr").count(), log.events.length);
    assert.equal(await savedLog(page), firstExport);

    await page.getByRole("tab", { name: "受入判定" }).click();
    await page.getByRole("button", { name: "試験結果を取り込む" }).click();
    const unit = log.events.find((event) => event.kind === "unit");
    const retest = { ...log, events: [{ ...unit, id: "unit-retest", at: "2026-12-17T15:01:00+09:00", coverage_file: "reports/retest.json" }] };
    await logInput.setInputFiles(inputFile("retest-observations.json", retest));
    await rootInput.fill(nextRoot);
    await attachments.setInputFiles(inputFile("retest.json", absoluteCoverage(nextRoot)));
    await dialog.getByLabel("相対パス · retest.json").fill("reports/retest.json");
    await submit.click();
    await dialog.getByRole("alert").filter({ hasText: `は計測ルート ${originalRoot} を参照しています。` }).waitFor();
    assert.match(await page.locator("#verdict").textContent(), /^受入成立/);

    await rootInput.fill(originalRoot);
    await attachments.setInputFiles(inputFile("retest.json", coverage));
    await dialog.getByLabel("相対パス · retest.json").fill("reports/retest.json");
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("受入成立", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "観測の記録" }).click();
    assert.equal(await page.getByRole("table", { name: "観測記録" }).locator("tbody tr").count(), log.events.length + 1);
    await page.getByLabel("見積の基準時刻").fill("2026-12-17T15:00:00+09:00");
    await page.getByRole("button", { name: "この時点で再評価" }).click();
    await page.getByText("指定の時点で見積と受入判定を更新しました。").waitFor();
    await page.getByRole("tab", { name: "受入判定" }).click();
    await page.getByText("受入成立", { exact: true }).waitFor();
  });
});

test("達成確率・カバレッジの丸めと残り予算で境界を取り違えない", { timeout: 30_000 }, async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/development-planning/index.html`);
    const project = JSON.parse(await readFile(join(fixture, "shipping.json"), "utf8"));
    project.budget_yen = "9007199254740993";
    project.deadline = "2026-12-17T15:00:30+09:00";
    project.quality.unit_files["shipping.py"] = 100000;
    for (const scenario of project.scenarios) scenario.quality.unit = { covered: 90000, total: 100000 };
    project.scenarios[0].probability = "0.999999999999999999";
    project.scenarios[1].probability = "0.000000000000000001";
    await page.getByRole("button", { name: "案件を読み込む" }).click();
    const importCase = page.getByRole("dialog", { name: "案件を読み込む" });
    await importCase.getByLabel("案件ファイル（JSON・YAML）").setInputFiles(inputFile("boundary-case.json", project));
    await importCase.getByRole("button", { name: "読み込む", exact: true }).click();
    await importCase.waitFor({ state: "hidden" });
    await page.locator("#constraints").getByText("12/17 15:00:30", { exact: true }).waitFor();
    const comparison = page.getByRole("table", { name: "実行案の比較" });
    await comparison.getByRole("row", { name: /^既存機能を前提に設定/ }).getByText("＜100%", { exact: true }).waitFor();

    await page.getByRole("tab", { name: "観測の記録" }).click();
    await page.getByRole("button", { name: "観測ログを取り込む" }).click();
    const importLog = page.getByRole("dialog", { name: "観測ログを取り込む" });
    const at = project.start_at;
    const log = { schema_version: 1, case_id: project.id, case_revision: project.revision, events: [
      { id: "fee", at, kind: "reservation", reservation: "review-slot", status: "confirmed", cost_yen: "9007199254740992", source: "test" },
      { id: "below-floor", at, kind: "unit", commit: project.quality.target_commit, catalog_revision: project.quality.catalog_revision,
        environment: project.quality.unit_environment, files: { "shipping.py": { covered: 89999, total: 100000 } }, result: "passed", source: "test" },
    ] };
    await importLog.getByLabel("観測ログ（JSON・YAML）").setInputFiles(inputFile("boundary-log.json", log));
    await importLog.getByRole("button", { name: "読み込む", exact: true }).click();
    await importLog.waitFor({ state: "hidden" });
    assert.deepEqual(await page.locator(".metrics dd").allTextContents(), ["9,007,199,254,740,992円", "1円"]);
    await page.getByRole("tab", { name: "受入判定" }).click();
    const unit = page.getByRole("table", { name: "品質基準" }).getByRole("row", { name: /^ユニット/ });
    assert.match(await unit.innerText(), /89,999 \/ 100,000\s+＜90%\s+90%\s+基準未達/);
  });
});
