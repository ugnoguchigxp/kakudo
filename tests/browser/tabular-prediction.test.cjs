"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { demoPython } = require("../../examples/shared/python-worker.cjs");

const root = resolve(__dirname, "../..");
const origin = "http://127.0.0.1:4178";
const screen = `${origin}/tabular-prediction/index.html`;
const caseScreen = `${origin}/tabular-prediction/case.html`;

function python(code, options = {}) {
  return execFileSync(demoPython(), ["-B", "-c", code], { cwd: root, ...options });
}

async function openBrowser(t, app, { locale = "ja-JP" } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, viewport: { width: 1140, height: 850 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const response = await app(new Request(request.url(), {
      method: request.method(), headers: await request.allHeaders(), body: request.postDataBuffer() ?? undefined,
    }));
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  return page;
}

// The button stays disabled until the sheet's analysis finishes, which takes far longer than the
// default 10 s wait when every browser test file runs at once.
async function openComparison(page) {
  await page.getByRole("button", { name: "現行ルールと比較", exact: true }).click({ timeout: 60_000 });
}

function postResponse(page, path) {
  return page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(path),
    { timeout: 45_000 });
}

function sheetRowsResponse(page, name, timeout = 45_000) {
  const sheetPath = `/sheets/${encodeURIComponent(name)}/rows`;
  return page.waitForResponse(response => {
    const path = new URL(response.url()).pathname;
    return path.startsWith("/api/tabulens/workbooks/") && path.endsWith(sheetPath);
  }, { timeout });
}

test("予測検証のAPIはKakudoの画面から送った表だけを受け付ける", async () => {
  const app = createApp({ origin });
  const endpoint = `${origin}/api/tabular-prediction/inspect`;
  const inspect = (source, from = origin) => app(new Request(endpoint, {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify({ source }),
  }));
  assert.equal((await app(new Request(endpoint))).status, 405);
  assert.equal((await inspect({ kind: "sample" }, "http://localhost:4178")).status, 403);
  assert.equal((await inspect({ kind: "upload", name: "source.csv", path: "source.csv" })).status, 422);
  const invalid = await inspect({ kind: "upload", name: "width.csv", contents: Buffer.from("id,outcome\n1,0\n2\n").toString("base64") });
  assert.equal(invalid.status, 422);
  assert.match((await invalid.json()).error, /3行目/);
});

test("デモ一覧から受注サンプルを開き、現行と予測を同じ確認枠で比べる", { timeout: 90_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-tabulens-comparison-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const app = createApp({ origin, projects: { dataDir } });
  const page = await openBrowser(t, app);
  await page.goto(origin);
  await page.getByRole("link", { name: "TabuLens（表データ分析）", exact: true }).click();
  await page.getByRole("button", { name: "サンプルを開く" }).click();
  await openComparison(page);
  const panel = page.getByRole("complementary", { name: "現行ルールとの比較" });
  const sent = page.waitForResponse((response) => response.url().endsWith("/api/tabular-prediction/evaluate"));
  await panel.getByRole("button", { name: "予測と現行を比較" }).click();
  const response = await sent;
  assert.equal(response.status(), 200, await response.text());
  const { source } = response.request().postDataJSON();
  assert.equal(source.kind, "workbook");
  assert.deepEqual(source.training_sheet, { name: "CSV Data" });
  const result = panel.getByRole("region", { name: "比較結果", exact: true });
  await result.getByText("試行条件を満たしました").waitFor();
  assert.deepEqual(await result.locator("dd.font-semibold").allTextContents(), ["1件", "3件", "+2件"]);
  assert.equal(await result.getByText("4件を確認", { exact: true }).count(), 2);
  await result.getByText("対象は全3件", { exact: true }).waitFor();
  await result.getByText("学習 16行 · 候補選定 8行 · 最終評価 8行", { exact: true }).waitFor();
  await result.getByText("日・グループ別の成績", { exact: true }).click();
  assert.equal(await result.getByRole("table").locator("tbody tr").count(), 2);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "結果を JSON で保存" }).click();
  assert.equal((await downloaded).suggestedFilename(), "tabulens-result.json");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByLabel("試行に必要な追加検出件数").fill("3");
  assert.equal(await result.isVisible(), false);
  await page.getByRole("button", { name: "予測と現行を比較" }).click();
  await page.getByText("試行条件に届きませんでした").waitFor();
});

test("TabuLensはシートと前処理結果の読込をその場でやり直せる", { timeout: 45_000 }, async t => {
  const page = await openBrowser(t, createApp({ origin }));
  let sheetReadAttempts = 0;
  let allowPreparedRows = false;
  let jobRequests = 0;
  const scripts = [];
  await page.route(/\/api\/tabulens\/workbooks\/[^/]+\/sheets\/[^/]+\/rows\?/, route => {
    sheetReadAttempts += 1;
    return sheetReadAttempts === 1 ? route.fulfill({ status: 503, json: { error: "シートは一時的に取得できません。" } })
      : route.fallback();
  });
  await page.route(/\/api\/tabulens\/jobs\/[^/]+\/rows$/, route => allowPreparedRows ? route.fallback()
    : route.fulfill({ status: 503, json: { error: "前処理の結果は一時的に取得できません。" } }));
  page.on("request", request => {
    if (request.url().endsWith("/api/tabulens/jobs/run")) jobRequests += 1;
    if (request.resourceType() === "script") scripts.push(request.url());
  });

  await page.goto(screen);
  await page.getByRole("button", { name: "サンプルを開く" }).waitFor();
  assert.ok(scripts.every(url => !/(workbook-grid|computed-chart-panel)-/.test(url)));
  await page.getByRole("button", { name: "サンプルを開く" }).click();
  await page.getByRole("alert").filter({ hasText: "シートは一時的に取得できません。" }).waitFor();
  await page.getByRole("button", { name: "シートを再読み込み", exact: true }).click();
  await page.getByRole("button", { name: "前処理", exact: true }).click();
  assert.equal(sheetReadAttempts, 2);
  await page.getByRole("button", { name: "前処理を実行", exact: true }).click();

  await page.getByRole("alert").filter({ hasText: "前処理の結果は一時的に取得できません。" }).waitFor({ timeout: 20_000 });
  allowPreparedRows = true;
  await page.getByRole("button", { name: "前処理の結果を再取得", exact: true }).click();
  await page.locator(".ag-center-cols-container .ag-row[row-index='0']").waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(jobRequests, 1);
  assert.ok(scripts.some(url => /workbook-grid-.*\.js$/.test(url)));
  assert.ok(scripts.every(url => !/computed-chart-panel-/.test(url)));
  await page.getByRole("button", { name: "グラフ", exact: true }).click();
  await page.getByText("グラフに使う列", { exact: true }).waitFor();
  assert.ok(scripts.some(url => /computed-chart-panel-.*\.js$/.test(url)));
});

test("TabuLensは表やグラフのコードを読み込めなくても画面を維持する", { timeout: 30_000 }, async (t) => {
  const page = await openBrowser(t, createApp({ origin }));
  const rows = [{ value: 1 }];
  await page.route("**/api/tabulens/workbooks/sample", route => route.fulfill({ json: {
    workbook_id: "module-test",
    sheets: [{ name: "Sheet1", row_count: rows.length, preview_rows: rows, columns: [
      { name: "value", inferred_type: "numeric", sample_values: [1], null_count: 0, unique_count: 1 },
    ] }],
  } }));
  await page.route(/\/api\/tabulens\/workbooks\/module-test\/sheets\/Sheet1\/rows\?/, route => route.fulfill({ json: {
    row_count: rows.length, rows,
  } }));
  await page.route(/computed-chart-panel-.*\.js$/, route => route.abort());
  await page.goto(screen);
  await page.getByRole("button", { name: "サンプルを開く" }).click();
  const firstRow = page.locator(".ag-center-cols-container .ag-row[row-index='0']");
  await firstRow.waitFor();

  const charts = page.getByRole("button", { name: "グラフ", exact: true });
  await charts.click();
  await page.getByRole("alert").filter({ hasText: "グラフの表示に必要なファイルを読み込めませんでした。" }).waitFor();
  assert.equal(await firstRow.isVisible(), true);
  await charts.click();
  assert.equal(await page.getByRole("alert").count(), 0);

  await page.route(/workbook-grid-.*\.js$/, route => route.abort());
  await page.reload();
  await page.getByRole("button", { name: "サンプルを開く" }).click();
  await page.getByRole("alert").filter({ hasText: "表の表示に必要なファイルを読み込めませんでした。" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "ファイルを開く", exact: true }).isEnabled(), true);
});

test("Excelのデータシートを選び、グループ分割と回帰で比較する", { timeout: 90_000 }, async (t) => {
  const workbook = python(`
from io import BytesIO
import sys
from openpyxl import Workbook

book = Workbook()
book.active.title = "表紙"
book.active.append(["old_column"])
book.active.append(["前のシートの値"])
sheet = book.create_sheet("検証用")
sheet.append(["id", "lot", "work", "hours", "current"])
for group in "ABCD":
    for work in range(1, 5):
        sheet.append([f"{group}{work}", group, work, 2 * work + 1, 2 * work + 4])
stream = BytesIO()
book.save(stream)
sys.stdout.buffer.write(stream.getvalue())
`);
  const page = await openBrowser(t, createApp({ origin }));
  const started = Promise.withResolvers();
  const releaseRows = Promise.withResolvers();
  const answered = Promise.withResolvers();
  await page.route(/\/api\/tabulens\/workbooks\/[^/]+\/sheets\/%E8%A1%A8%E7%B4%99\/rows\?/, async route => {
    started.resolve();
    await releaseRows.promise;
    await route.fulfill({ json: { rows: [{ old_column: "前のシートの値" }], row_count: 1 } }).catch(() => {});
    answered.resolve();
  });
  t.after(() => releaseRows.resolve());
  await page.goto(screen);
  await page.getByLabel("読み込むファイル").setInputFiles({ name: "staffing.xlsx", mimeType: "application/octet-stream", buffer: workbook });
  const sheets = page.getByRole("navigation", { name: "シート一覧" });
  await sheets.getByRole("button", { name: "表紙", exact: true }).waitFor();
  await started.promise;
  await sheets.getByRole("button", { name: "検証用", exact: true }).click();
  await page.locator('.ag-row[row-index="0"] [col-id="id"]').getByText("A1", { exact: true }).waitFor();
  releaseRows.resolve();
  await answered.promise;
  assert.equal(await page.getByText("前のシートの値", { exact: true }).count(), 0);
  await openComparison(page);
  const panel = page.getByRole("complementary", { name: "現行ルールとの比較" });
  await panel.getByLabel("行を識別する列").selectOption("id");
  await panel.getByLabel("結果が記録された列").selectOption("hours");
  await panel.getByRole("checkbox", { name: "work", exact: true }).check();
  await panel.getByRole("checkbox", { name: "lot", exact: true }).uncheck();
  await panel.getByRole("checkbox", { name: "current", exact: true }).uncheck();
  await page.getByLabel("グループを識別する列").selectOption("lot");
  await page.getByLabel("候補選定に使うグループ").fill("C");
  await page.getByLabel("最終評価に使うグループ").fill("D");
  await page.getByLabel("評価方法").selectOption("regression");
  await page.getByLabel("誤差の単位").fill("時間");
  await page.getByRole("combobox", { name: "現行の見積もり列", exact: true }).selectOption("current");
  await page.getByLabel("試行に必要な誤差の減少幅").fill("2");
  await page.getByRole("button", { name: "予測と現行を比較" }).click();
  const result = panel.getByRole("region", { name: "比較結果", exact: true });
  await result.getByText("試行条件を満たしました").waitFor();
  await result.getByText("現行の平均絶対誤差", { exact: true }).waitFor();
  await result.getByText("+3 時間", { exact: true }).waitFor();
  await result.getByText("日・グループ別の成績", { exact: true }).click();
  assert.match(await result.locator("tbody").innerText(), /lot\s+D\s+4/);
});

function seedPredictionCase(dataDir) {
  return python(`
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from kakudo.problem.contracts import CreateProblem, UpdateProblem
from kakudo.problem.service import ProblemService

samples = Path("examples/workflow-delay")
service = ProblemService(SimpleNamespace(import_roots={}), "seed", run_worker=None)

async def setup():
    created = await service.call("kakudo_problem_create", CreateProblem(
        request_id=str(uuid4()), name="受注サンプル", concern={"kind": "text", "label": "確認の相談", "text": "締切超過を減らす"}
    ))
    case_id = created.data["case_id"]
    def change(current, **patch):
        return UpdateProblem.model_validate_json(json.dumps(dict(
            case_id=case_id, base_case_version_id=current.data["case_version_id"], request_id=str(uuid4()), **patch)))
    documents = await service.call("kakudo_problem_update", change(created, documents=[{"document": {
        "kind": "text", "label": "受注ログ", "text": (samples / "prediction-approval.csv").read_text(encoding="utf-8")
    }}]))
    settings = json.loads((samples / "prediction-settings.json").read_bytes())
    result = await service.call("kakudo_problem_update", change(documents, checks=[dict(
        **settings, id="predict", operation="prediction", document_id=documents.data["documents"][0]["document_id"],
        confirmation={"document_version_id": created.data["concern"]["document_version_id"], "start_line": 1, "end_line": 1}
    )]))
    assert result.status == "complete", result
    print(case_id)

asyncio.run(setup())
`, { encoding: "utf8", env: { ...process.env, KAKUDO_DATA_DIR: dataDir } }).trim();
}

test("旧予測検証のリンクから案件の表を開き、保存した結果を再表示できる", { timeout: 30_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-browser-problem-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const caseId = seedPredictionCase(dataDir);
  const page = await openBrowser(t, createApp({ origin, projects: { dataDir } }));
  await page.goto(`${caseScreen}?case=${caseId}&check=predict`);
  await page.waitForURL((url) => url.pathname === "/tabular-prediction/index.html");
  await page.getByText("現在の案件版で実行できる検証です。").waitFor();
  await page.getByText("登録資料 受注ログ", { exact: true }).waitFor();
  await page.getByText("missed_deadline", { exact: true }).waitFor();
  await page.getByRole("button", { name: "検証して案件に記録" }).click();
  await page.getByText("試行条件を満たしました").waitFor();
  const result = page.getByRole("region", { name: "比較結果", exact: true });
  const records = result.locator('dl[aria-label="案件への保存記録"] dd');
  const saved = await records.allTextContents();
  assert.equal(saved.length, 3);
  assert.match(saved[0], /^[0-9a-f-]{36}$/);
  await page.reload();
  await result.getByText("試行条件を満たしました").waitFor();
  assert.deepEqual(await records.allTextContents(), saved);
  assert.deepEqual(await result.locator("dd.font-semibold").allTextContents(), ["1件", "3件", "+2件"]);
});

test("案件の表で比較を記録し、編集後の結果と元の結果をそれぞれ開き直せる", { timeout: 75_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-browser-case-grid-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const caseId = seedPredictionCase(dataDir);
  const app = createApp({ origin, projects: { dataDir } });
  const page = await openBrowser(t, app);
  const start = `${screen}?case=${caseId}&check=predict`;
  await page.goto(start);
  const panel = page.getByRole("complementary", { name: "案件の予測検証" });
  await panel.getByText("登録資料 受注ログ", { exact: true }).waitFor();
  await page.locator('.ag-row[row-index="0"] [col-id="order_id"]').getByText("10-12-1", { exact: true }).waitFor();
  const record = panel.getByRole("button", { name: "検証して案件に記録", exact: true });
  const report = panel.getByRole("region", { name: "比較結果", exact: true });
  const savedRecord = report.locator('dl[aria-label="案件への保存記録"] dd');
  const baseRun = page.waitForResponse((response) => response.url().endsWith("/api/tabular-prediction/run-case"));
  await record.click();
  const original = await (await baseRun).json();
  assert.equal(original.case_id, caseId);
  await report.getByText("+2件", { exact: true }).waitFor();
  assert.deepEqual(await savedRecord.allTextContents(), [original.report.case.execution_id, original.case_version_id,
    original.report.case.document_version_ids.join("、")]);
  await page.reload();
  await report.getByText("+2件", { exact: true }).waitFor();

  await page.locator('.ag-body-viewport').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  const order = page.locator('.ag-row[row-index="24"]');
  await order.getByText("11-02-1", { exact: true }).waitFor();
  await order.locator('[col-id="current_review_rank"]').click();
  await page.getByRole("textbox", { name: "セルの値または数式" }).fill("=10+9");
  await page.getByRole("button", { name: "適用", exact: true }).click();
  const editedRun = page.waitForResponse((response) => response.url().endsWith("/api/tabulens/workbooks/record-case-comparison"));
  await record.click();
  const response = await editedRun;
  assert.equal(response.status(), 200, await response.text());
  const edited = await response.json();
  assert.equal(edited.case_id, caseId);
  assert.notEqual(edited.case_version_id, original.case_version_id);
  assert.notEqual(edited.document.document_version_id, original.document.document_version_id);
  await report.getByText("+1件", { exact: true }).waitFor();
  assert.deepEqual(await savedRecord.allTextContents(), [edited.report.case.execution_id, edited.case_version_id,
    edited.report.case.document_version_ids.join("、")]);
  const retry = async (payload) => app(new Request(`${origin}/api/tabulens/workbooks/record-case-comparison`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(payload),
  }));
  const payload = response.request().postDataJSON();
  const repeated = await retry(payload);
  const repeatedView = await repeated.json();
  assert.equal(repeated.status, 200, JSON.stringify(repeatedView));
  assert.equal(repeatedView.report.case.execution_id, edited.report.case.execution_id);
  assert.equal((await retry({ ...payload, request_id: "00000000-0000-0000-0000-000000000001" })).status, 409);

  const invalidRows = payload.edits.rows.map((row) => row.order_id === "11-02-1" ? { ...row, order_id: "" } : row);
  const invalid = await retry({ ...payload, case_version_id: edited.case_version_id, document_version_id: edited.document.document_version_id,
    request_id: "00000000-0000-0000-0000-000000000002", edits: { ...payload.edits, rows: invalidRows } });
  const invalidView = await invalid.json();
  assert.equal(invalid.status, 200, JSON.stringify(invalidView));
  assert.equal(invalidView.draft.result.verdict, "needs_input");
  assert.equal(invalidView.case_version_id, edited.case_version_id);
  assert.equal(invalidView.history.length, 2);

  const reopened = page.waitForResponse((response) => response.url().endsWith("/api/tabular-prediction/case"));
  await page.reload();
  const reopenedView = await (await reopened).json();
  assert.equal(reopenedView.case_version_id, edited.case_version_id, JSON.stringify(reopenedView));
  assert.equal(reopenedView.report?.case.execution_id, edited.report.case.execution_id);
  await report.getByText("+1件", { exact: true }).waitFor();
  assert.equal(await savedRecord.first().textContent(), edited.report.case.execution_id);
  await panel.getByText("保存した検証結果", { exact: true }).click();
  await panel.locator(`a[href$="execution=${original.report.case.execution_id}"]`).click();
  await panel.getByText("実行時の資料と保存結果を表示しています。", { exact: true }).waitFor();
  await report.getByText("+2件", { exact: true }).waitFor();
  assert.equal(await savedRecord.first().textContent(), original.report.case.execution_id);
  assert.equal(await record.count(), 0);
});

test("元の TabuLens 画面でシートを切り替え、編集した表で探索・学習する", { timeout: 180_000 }, async (t) => {
  const workbook = python(`
from io import BytesIO
import sys
from openpyxl import Workbook

book = Workbook()
train = book.active
train.title = "教師データ"
answers = book.create_sheet("答え合わせ")
header = ["row_id", "depth", "width", "label"]
train.append(header)
answers.append(header)
for n in range(1, 25):
    train.append([f"T{n:02d}", n, n % 3, "ready" if n > 12 else "pending"])
answers.append(["A01", 301, "=6+6", "ready"])
stream = BytesIO()
book.save(stream)
sys.stdout.buffer.write(stream.getvalue())
`);
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-browser-tabulens-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const page = await openBrowser(t, createApp({ origin, projects: { dataDir } }), { locale: "en-US" });
  await page.goto(origin);
  await page.getByRole("link", { name: "TabuLens（表データ分析）", exact: true }).click();
  await page.getByRole("heading", { name: "TabuLens", exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "ja");
  const file = page.getByLabel("読み込むファイル");
  const [unsupported] = await Promise.all([
    postResponse(page, "/api/tabulens/workbooks/upload"),
    file.setInputFiles({ name: "unsupported.txt", mimeType: "text/plain", buffer: Buffer.from("test") }),
  ]);
  assert.equal(unsupported.status(), 415, await unsupported.text());
  await page.getByRole("alert").filter({ hasText: "Excel（.xlsx）または UTF-8 の CSV ファイルを選んでください。" }).waitFor();
  const [, initialRows] = await Promise.all([
    postResponse(page, "/api/tabulens/workbooks/upload").then(async upload => {
      assert.equal(upload.status(), 200, await upload.text());
    }),
    sheetRowsResponse(page, "教師データ", 60_000),
    file.setInputFiles({ name: "measurements.xlsx", mimeType: "application/octet-stream", buffer: workbook }),
  ]);
  assert.equal(initialRows.status(), 200, await initialRows.text());
  const sheets = page.getByRole("navigation", { name: "シート一覧" });
  const train = sheets.getByRole("button", { name: "教師データ" });
  const answers = sheets.getByRole("button", { name: "答え合わせ" });
  const firstDepth = page.locator('.ag-row[row-index="0"] [col-id="depth"]');
  await page.getByRole("button", { name: "探索", exact: true }).waitFor();
  await page.locator('.ag-header-cell[col-id="depth"] .ag-header-cell-filter-button').click();
  await page.getByPlaceholder("フィルター...", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await firstDepth.getByText("1", { exact: true }).click();
  assert.equal(await train.getAttribute("aria-pressed"), "true");
  await page.getByRole("textbox", { name: "セルの値または数式" }).fill("=100+1");
  await page.getByRole("button", { name: "適用", exact: true }).click();
  await firstDepth.getByText("101", { exact: true }).waitFor();
  const [answerRows] = await Promise.all([sheetRowsResponse(page, "答え合わせ"), answers.click()]);
  assert.equal(answerRows.status(), 200, await answerRows.text());
  await firstDepth.getByText("301", { exact: true }).waitFor();
  await train.click();
  await firstDepth.getByText("101", { exact: true }).waitFor();

  const post = (path) => postResponse(page, path);
  const explore = post("/api/tabulens/explorations/run");
  await page.getByRole("button", { name: "探索", exact: true }).click();
  const explored = await explore;
  assert.equal(explored.status(), 200, await explored.text());
  assert.equal(explored.request().postDataJSON().sheet_name, "教師データ");
  assert.equal(explored.request().postDataJSON().source_rows[0].depth, 101);
  assert.ok((await explored.json()).model_sweep.items.some((item) => item.status === "success"));
  await page.getByRole("heading", { name: "探索結果" }).waitFor();
  await page.getByText("候補モデルの比較", { exact: true }).waitFor();

  await page.getByRole("button", { name: "前処理", exact: true }).click();
  const [prepared, preparedRows] = await Promise.all([
    post("/api/tabulens/jobs/run"),
    page.waitForResponse(response => /\/api\/tabulens\/jobs\/[^/]+\/rows$/.test(response.url()), { timeout: 60_000 }),
    page.getByRole("button", { name: "前処理を実行" }).click(),
  ]);
  assert.equal(prepared.status(), 200, await prepared.text());
  assert.equal(preparedRows.status(), 200, await preparedRows.text());
  assert.equal(prepared.request().postDataJSON().source_rows[0].depth, 101);
  const prepareDownload = page.waitForEvent("download", { timeout: 45_000 });
  await page.getByRole("link", { name: "Excel に出力" }).click();
  const preparedFile = await (await prepareDownload).path();
  python(`
from io import BytesIO
from math import isclose
import sys
from openpyxl import load_workbook
book = load_workbook(BytesIO(sys.stdin.buffer.read()))
assert isclose(book["results"]["B2"].value, 1), "The edited value should be the maximum after normalization"
assert book["formulas"]["E2"].value == "=6+6"
assert book["formulas"]["E2"].data_type == "s"
`, { input: readFileSync(preparedFile) });
  await page.getByRole("button", { name: "モデル学習" }).click();
  const run = post("/api/tabulens/model-workflows/run");
  const boundary = page.waitForResponse(response => /\/model-workflows\/[^/]+\/boundary$/.test(response.url()), { timeout: 45_000 });
  await page.getByRole("button", { name: "学習を実行", exact: true }).click();
  const learned = await run;
  assert.equal(learned.status(), 200, await learned.text());
  const result = await learned.json();
  assert.equal(result.use_case, "classification");
  assert.ok(result.rows.some((row) => row._predicted_class != null));
  const graph = await boundary;
  assert.equal(graph.status(), 200, await graph.text());
  await page.getByText("評価指標", { exact: true }).waitFor();
  await page.getByText("正解率", { exact: true }).waitFor();
  await page.getByRole("button", { name: "境界グラフ", exact: true }).click();
  await page.getByRole("dialog", { name: "境界グラフ" }).getByText(/24 点/).waitFor();
  await page.keyboard.press("Escape");
  const download = page.waitForEvent("download", { timeout: 45_000 });
  await page.getByRole("link", { name: "Excel に出力" }).click();
  assert.match((await download).suggestedFilename(), /-workflow\.xlsx$/);
});

test("TabuLens の教師データ、最終評価、答え合わせを指定し、シート上の編集を比較に使う", { timeout: 180_000 }, async (t) => {
  const workbook = python(`
from io import BytesIO
import sys
from openpyxl import Workbook

book = Workbook()
training = book.active
training.title = "教師データ"
test = book.create_sheet("評価対象")
answers = book.create_sheet("答え合わせ")
training.append(["id", "lot", "work", "実績"])
test.append(["id", "lot", "work", "current", "実績"])
answers.append(["注文番号", "確認済みの実績"])
for group in "ABC":
    for work in range(1, 5):
        training.append([f"{group}{work}", group, work, 2 * work + 1])
actuals = []
for work, order in enumerate(["001", "1", "002", "003"], 1):
    test.append([order, "D", work, 2 * work + 4, 2 * work + 1])
    actuals.append([order, 2 * work + 1])
for row in reversed(actuals):
    answers.append(row)
stream = BytesIO()
book.save(stream)
sys.stdout.buffer.write(stream.getvalue())
`);
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-tabulens-compare-sheets-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const page = await openBrowser(t, createApp({ origin, projects: { dataDir } }));
  await page.goto(screen);
  await page.getByLabel("読み込むファイル").setInputFiles({ name: "validation.xlsx", mimeType: "application/octet-stream", buffer: workbook });
  await openComparison(page);
  const panel = page.getByRole("complementary", { name: "現行ルールとの比較" });
  await panel.getByLabel("シートの使い方").selectOption("multiple");
  await panel.getByLabel("教師データのシート").selectOption("教師データ");
  await panel.getByLabel("最終評価のシート").selectOption("評価対象");
  await panel.getByRole("checkbox", { name: "lot", exact: true }).uncheck();
  await panel.getByLabel("グループを識別する列").selectOption("lot");
  await panel.getByLabel("候補選定に使うグループ").fill("C");
  await panel.getByLabel("最終評価に使うグループ").fill("D");
  await panel.getByLabel("評価方法").selectOption("regression");
  await panel.getByLabel("誤差の単位").fill("時間");
  await panel.getByRole("combobox", { name: "現行の見積もり列", exact: true }).selectOption("current");
  await panel.getByLabel("試行に必要な誤差の減少幅").fill("2");
  const compare = panel.getByRole("button", { name: "予測と現行を比較", exact: true });
  const result = panel.getByRole("region", { name: "比較結果", exact: true });
  const [baseline] = await Promise.all([postResponse(page, "/api/tabular-prediction/evaluate"), compare.click()]);
  assert.equal(baseline.status(), 200, await baseline.text());
  await result.getByText("+3 時間", { exact: true }).waitFor();

  await panel.getByLabel("答え合わせのシート").selectOption("答え合わせ");
  await panel.getByLabel("答え合わせの行 ID 列").selectOption("注文番号");
  await panel.getByLabel("答え合わせの結果列").selectOption("確認済みの実績");
  const selectAnswer = page.getByRole("navigation", { name: "シート一覧" }).getByRole("button", { name: "答え合わせ" });
  const [answerRows] = await Promise.all([sheetRowsResponse(page, "答え合わせ"), selectAnswer.click()]);
  assert.equal(answerRows.status(), 200, await answerRows.text());
  const answer = page.locator('.ag-row[row-index="3"]');
  await answer.getByText("001", { exact: true }).waitFor();
  await answer.locator('[col-id="確認済みの実績"]').click();
  await page.getByRole("textbox", { name: "セルの値または数式" }).fill("=2+2");
  await page.getByRole("button", { name: "適用", exact: true }).click();
  const [response] = await Promise.all([postResponse(page, "/api/tabular-prediction/evaluate"), compare.click()]);
  assert.equal(response.status(), 200, await response.text());
  const { source } = response.request().postDataJSON();
  assert.equal(source.training_sheet.name, "教師データ");
  assert.equal(source.evaluation_sheet.name, "評価対象");
  assert.deepEqual(source.answer_sheet.edits.rows.find((row) => row["注文番号"] === "001"), { "注文番号": "001", "確認済みの実績": 4 });
  const { result: report } = await response.json();
  assert.deepEqual(report.data.summary.evaluation.baseline.mae, 2.75);
  assert.ok(Math.abs(report.data.summary.evaluation.prediction.mae - 0.25) < 1e-12);
  await result.getByText("+2.5 時間", { exact: true }).waitFor();
  await result.getByText("学習 8行 · 候補選定 4行 · 最終評価 4行", { exact: true }).waitFor();
  await result.getByText("表で編集した値を使用（答え合わせ）", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "比較パネルを閉じる" }).click();
  await openComparison(page);
  await result.getByText("+2.5 時間", { exact: true }).waitFor();
});

test("TabuLens の回帰、異常検知、クラスタリングを元のワークフローから実行できる", { timeout: 60_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "kakudo-tabulens-models-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const app = createApp({ origin, projects: { dataDir } });
  async function post(path, data) {
    const response = await app(new Request(`${origin}/api/tabulens/${path}`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(data),
    }));
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const workbook = await post("workbooks/sample", {});
  assert.equal(workbook.sheets[0].display_name, "CSV データ");
  const input = { workbook_id: workbook.workbook_id, sheet_name: "CSV Data" };
  const features = ["approval_wait_minutes", "current_review_rank"];
  const mapping = { feature_columns: features, label_column: "missed_deadline", id_column: "order_id" };
  const job = await post("jobs/run", { ...input, mapping, run_ml: false, run_cleansing: false });
  const common = { ...input, mapping, source_job_id: job.job_id };
  const regression = await post("model-workflows/run", { ...common, use_case: "prediction", algorithm: "linear_regression" });
  assert.ok(regression.rows.some((row) => Number.isFinite(row._predicted_value)));
  const inference = await post(`model-workflows/${regression.workflow_id}/predict`, {
    rows: [{ approval_wait_minutes: 80, current_review_rank: 2 }],
  });
  assert.ok(Number.isFinite(inference.predictions[0].value));
  const unsupervised = { ...common, mapping: { ...mapping, label_column: null } };
  const anomalies = await post("model-workflows/run", { ...unsupervised, use_case: "anomaly_detection", algorithm: "isolation_forest" });
  assert.equal(anomalies.rows.filter((row) => Number.isFinite(row._anomaly_score)).length, 32);
  const clusters = await post("model-workflows/run", {
    ...unsupervised, use_case: "clustering", algorithm: "kmeans", params: { cluster_count: 3 },
  });
  assert.equal(new Set(clusters.rows.map((row) => row._cluster_id)).size, 3);
});
