"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, mkdir, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const endpoint = origin + "/api/test-optimization/";
const pageURL = origin + "/test-optimization/index.html";

test("Chromiumで詳細設定、フォルダ選択、計画の保存と組合せ生成を確認", { timeout: 50_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), "kakudo-optimization-browser-"));
  let browser;
  try {
    const project = join(temp, "order-app");
    await mkdir(project);
    await mkdir(join(project, "tests"));
    await mkdir(join(project, ".github", "workflows"), { recursive: true });
    await writeFile(join(project, ".github", "workflows", "ci.yml"), "jobs:\n  browser:\n    steps:\n      - run: npm test --prefix tests/browser\n");
    const git = (...args) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" });
    const source = join(project, "orders.py");
    await writeFile(source, "def total(qty): return qty * 10\n");
    await writeFile(join(project, "tests", "test_orders.py"), "from orders import total\ndef test_total(): assert total(3) == 30\n");
    git("init", "-q", "-b", "main");
    git("add", "--", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Baseline");
    await writeFile(source, "def total(qty): return qty * 10 + 0\n");

    let picked = project;
    const app = createApp({ origin, testOptimization: { pickDirectory: async () => picked, cacheDir: join(temp, "cache") },
      projects: { dataDir: join(temp, "records") } });
    const reject = await app(new Request(endpoint + "browse", { method: "POST", headers: { origin: "https://example.invalid" } }));
    assert.equal(reject.status, 403);
    const noSelection = await app(new Request(endpoint + "plan", { method: "POST",
      headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ mode: "standard", token: "unknown" }) }));
    assert.equal(noSelection.status, 400);

    browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
    const context = await browser.newContext({ viewport: { width: 1400, height: 1080 }, reducedMotion: "reduce" });
    // Exercise the production app handler without opening a listening socket.
    await context.route(origin + "/**", async (route) => {
      const req = route.request();
      const response = await app(new Request(req.url(), {
        method: req.method(), headers: await req.allHeaders(), body: req.postDataBuffer(),
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pageURL);
    const settings = page.getByRole("dialog", { name: "計画の詳細設定" });
    const openSettings = page.getByRole("button", { name: "詳細設定" });
    const settingsSubmit = settings.getByRole("button", { name: "計画を作成" });
    await page.getByRole("button", { name: "フォルダを選択" }).waitFor();
    assert.equal(await page.locator("#data-kind").inputValue(), "project");
    assert.equal(await page.locator("#plan-submit").isDisabled(), true);
    assert.equal(await page.locator("#plan-result").isVisible(), false);
    assert.equal(await settings.isVisible(), false);
    const toolbar = await page.getByRole("group", { name: "実行計画の操作" }).boundingBox();
    assert.ok(toolbar.height <= 68, "desktop planning inputs fit in one row");
    await openSettings.press("Enter");
    await settings.waitFor();
    const drawer = await settings.boundingBox();
    assert.equal(drawer.x + drawer.width, 1400);
    assert.ok(drawer.x > 700, "the drawer leaves most of the results visible");
    assert.equal(await page.locator("#plan-submit").isVisible(), false);
    await page.locator("#data-kind").selectOption("synthetic");
    await settingsSubmit.press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.equal(await settings.isVisible(), false);
    assert.equal(await page.locator("#active-scenario").innerText(), "5件の重み付き集合被覆");
    assert.match(await page.locator(".selection-tally").innerText(), /2\s*\/\s*5\s+件/);
    assert.equal(await page.locator("#selection-scope").innerText(), "絞り込み後 / 全件");
    assert.match(await page.locator("#plan-metrics").innerText(), /影響範囲\s+5/);
    assert.match(await page.locator("#comparison").innerText(), /全件\s+185 秒\s+絞り込み後\s+20 秒/);

    await page.locator("#cover-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "独立検証の結果を表示しました" }).waitFor();
    assert.match(await page.locator("#cover-metrics").innerText(), /1,048,576/);
    assert.match(await page.locator("#cover-metrics").innerText(), /生成ケース\s+8\s+相互作用の被覆率\s+100%/);
    await page.locator("#strength").selectOption("4");
    await page.locator("#cover-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "独立検証の結果を表示しました" }).waitFor();
    assert.match(await page.locator("#coverage-strength").innerText(), /4-way\s+77,520/);

    await openSettings.press("Enter");
    await page.locator("#data-kind").selectOption("project");
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement.id === "plan-settings-open");
    await page.getByRole("button", { name: "フォルダを選択" }).press("Enter");
    await page.getByText("order-app", { exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement.id === "browse");
    assert.equal(await page.locator("#project-summary").isVisible(), true);
    assert.equal(await page.locator("#project-summary").getAttribute("title"), await realpath(project));
    assert.equal(await page.getByRole("button", { name: "フォルダを変更" }).innerText(), "変更");
    await openSettings.press("Enter");
    assert.match(await page.locator("#git-root").innerText(), /Git ルート .*order-app/);
    await page.getByRole("button", { name: "main との分岐点を使う" }).press("Enter");
    assert.equal(await page.locator("#baseline").inputValue(), git("rev-parse", "HEAD").toString().trim());
    await settings.getByRole("button", { name: "閉じる" }).press("Enter");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.equal(await page.locator("#change-detail").isVisible(), true);
    assert.match(await page.locator("#changes").innerText(), /orders.py\s+total \(modified\)/);
    assert.equal(await page.locator("#selection-scope").innerText(), "絞り込み後 / 把握した範囲");
    assert.match(await page.locator("#changes").innerText(), /直接 import/);
    const changeExamples = page.locator("#changes .change-examples");
    assert.equal(await changeExamples.locator("li").first().isVisible(), false);
    await changeExamples.locator("summary").press("Enter");
    await changeExamples.getByText(/tests\/test_orders.py::test_total/).waitFor();
    await changeExamples.locator("summary").press("Enter");
    assert.equal(await page.getByRole("button", { name: "コマンドをコピー" }).isVisible(), true);
    assert.match(await page.locator("#pytest-command").innerText(), /tests\/test_orders.py::test_total/);
    assert.match(await page.locator("#execution-targets").innerText(), /pytest\s+1 \/ 1 件/);
    assert.match(await page.locator("#plan-notices").innerText(), /CIのテスト手順 1 件。browser \/ npm test/);
    const records = page.locator("#project-records");
    await page.locator(".plan-records summary").press("Enter");
    assert.match(await records.innerText(), /新しいプロジェクト「order-app」として記録します。/);
    const savePlan = records.getByRole("button", { name: "計画を記録" });
    const copyCommand = page.getByRole("button", { name: "コマンドをコピー" });
    const exportPlan = page.getByRole("button", { name: "計画 JSON", exact: true });
    await savePlan.press("Enter");
    await records.getByRole("status").filter({ hasText: "「order-app」に保存しました。" }).waitFor();
    await page.locator("#scan-detail summary").press("Enter");
    assert.match(await page.locator("#scan-metrics").innerText(), /AST 再解析\s+2/);
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#scan-metrics").innerText(), /再利用したファイル\s+3\s+AST 再解析\s+0/);
    await page.getByText("検証範囲・依存関係", { exact: true }).press("Enter");
    await page.getByRole("img", { name: /変更ファイルと選択テスト/ }).waitFor();

    const [file] = await Promise.all([
      page.waitForEvent("download"),
      exportPlan.press("Enter"),
    ]);
    const plan = JSON.parse(await readFile(await file.path(), "utf8"));
    assert.equal(plan.selection.selected_count, 1);
    assert.equal(plan.changes[0].file, "orders.py");
    assert.equal(plan.execution.ci_scope.steps[0].collection_in_plan, false);
    await openSettings.press("Enter");
    const resultsBesideDrawer = await page.locator(".plan-results").boundingBox();
    assert.ok(resultsBesideDrawer.x + resultsBesideDrawer.width <= (await settings.boundingBox()).x);
    await settings.getByText("計測レポートと選定条件", { exact: true }).press("Enter");
    await page.locator("#runtime-baseline").fill(git("rev-parse", "HEAD").toString().trim());
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await page.locator("#plan-stale").isVisible(), true);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await copyCommand.isDisabled(), true);
    assert.equal(await exportPlan.isDisabled(), true);
    assert.equal(await savePlan.isDisabled(), true);
    await openSettings.press("Enter");
    await settingsSubmit.press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.equal(await page.locator("#plan-stale").isVisible(), false);
    assert.equal(await copyCommand.isEnabled(), true);
    assert.equal(await exportPlan.isEnabled(), true);
    assert.equal(await savePlan.isEnabled(), true);
    assert.match(await page.locator("#plan-notices").innerText(), /実行履歴による絞り込みを適用できませんでした。.*pytest 収集結果/);
    assert.deepEqual(errors, []);
    assert.equal(await readFile(source, "utf8"), "def total(qty): return qty * 10 + 0\n");
    if (process.env.KAKUDO_TEST_OPTIMIZATION_SCREENSHOT) {
      await page.screenshot({ path: process.env.KAKUDO_TEST_OPTIMIZATION_SCREENSHOT, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await openSettings.press("Enter");
    assert.equal((await settings.boundingBox()).width, 390);
    await page.locator("#runtime-baseline").fill("");
    await page.locator("#budget").selectOption("custom");
    await settings.getByRole("button", { name: "閉じる" }).press("Enter");
    await page.locator("#plan-submit").press("Enter");
    await settings.waitFor();
    assert.equal(await page.locator("#custom-budget").evaluate((input) => input.validity.valueMissing), true);
    assert.equal(await page.locator("#custom-budget").evaluate((input) => input === document.activeElement), true);
    await page.locator("#custom-budget").fill("30");
    await settingsSubmit.press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    await settings.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1400, height: 1080 });
    const head = git("rev-parse", "HEAD").toString().trim();
    await page.locator("#baseline").fill("not-a-ref");
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await copyCommand.isDisabled(), true);
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("alert").filter({ hasText: "Git baseline cannot be resolved" }).waitFor();
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await page.locator("#plan-stale").isVisible(), true);
    assert.equal(await exportPlan.isDisabled(), true);
    await page.locator("#baseline").fill(head);
    assert.equal(await page.locator("#plan-stale").isVisible(), false);
    assert.equal(await copyCommand.isEnabled(), true);

    // The last successful result stays visible during a retry and after cancellation.
    let pendingPlan;
    await page.route(endpoint + "plan", (route) => { pendingPlan = route; }, { times: 1 });
    const attemptedPlan = page.waitForRequest(endpoint + "plan");
    await page.locator("#plan-submit").press("Enter");
    await attemptedPlan;
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await copyCommand.isDisabled(), true);
    await page.getByRole("button", { name: "中止" }).press("Enter");
    await page.getByRole("status").filter({ hasText: "処理を中止しました" }).waitFor();
    assert.equal(await page.locator("#plan-result").isVisible(), true);
    assert.equal(await copyCommand.isEnabled(), true);
    assert.equal(await page.locator("#plan-status").evaluate(element => element === document.activeElement), true);
    await pendingPlan?.abort().catch(() => {});

    // Selecting the same folder again finds its project and offers the baseline of the recorded plan.
    await page.getByRole("button", { name: "フォルダを変更" }).press("Enter");
    await records.getByRole("status").filter({ hasText: "記録済みのプロジェクト「order-app」です。" }).waitFor();
    await openSettings.press("Enter");
    await page.getByRole("button", { name: `前回記録した計画の比較基準 ${head.slice(0, 12)} を使う` }).press("Enter");
    assert.equal(await page.locator("#baseline").inputValue(), head);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await writeFile(join(project, "conftest.py"), "def pytest_collection_modifyitems(items):\n    pass\n");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.equal(await page.locator("#selection-scope").innerText(), "絞り込み後 / 把握した範囲");
    assert.match(await page.locator("#comparison").innerText(), /把握した範囲/);
    await openSettings.press("Enter");
    const reports = ["coverage", "junit", "history", "collection", "policy"];
    for (const id of reports) await page.locator("#" + id).fill("order-" + id + ".json");
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });

    picked = join(temp, "bun-app");
    await mkdir(picked);
    await writeFile(join(picked, "package.json"), '{"name":"browser-fixture","scripts":{"test":"bun test"}}');
    await writeFile(join(picked, "math.ts"), "export const value = 9;\n");
    await writeFile(join(picked, "math.test.ts"), 'import { expect, test } from "bun:test";\nimport { value } from "./math.ts";\ntest("value", () => expect(value).toBe(9));\n');
    execFileSync("git", ["-C", picked, "init", "-q"]);
    execFileSync("git", ["-C", picked, "add", "--", "."]);
    execFileSync("git", ["-C", picked, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Baseline"]);
    await page.getByRole("button", { name: "フォルダを変更" }).press("Enter");
    await page.getByText("bun-app", { exact: true }).waitFor();
    for (const id of reports) assert.equal(await page.locator("#" + id).inputValue(), "");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "解析結果を表示しました" }).waitFor();
    assert.match(await page.locator("#plan-notices").innerText(), /比較基準からの差分は 0 件/);
    await writeFile(join(picked, "math.ts"), "export const value = 9 + 0;\n");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#result-scope").innerText(), /bun-app \/ [a-f0-9]{12} \/ Bun \/ standard/);
    assert.match(await page.locator(".selection-tally").innerText(), /1\s*\/\s*1\s+ファイル/);
    assert.equal(await page.locator("#pytest-command").innerText(), "bun test ./math.test.ts");
    const [bunFile] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "計画 JSON", exact: true }).press("Enter"),
    ]);
    assert.equal(bunFile.suggestedFilename(), "test-plan.json");
    const bunPlan = JSON.parse(await readFile(await bunFile.path(), "utf8"));
    assert.equal(bunPlan.tests["math.test.ts"].evidence.unknown_dependency, false);
    assert.deepEqual(bunPlan.execution.commands[0].argv, ["bun", "test", "./math.test.ts"]);

    // The saved baseline belongs to the open folder, even if the destination in the records panel changes.
    await savePlan.press("Enter");
    await records.getByRole("status").filter({ hasText: "「bun-app」に保存しました。" }).waitFor();
    const bunHead = execFileSync("git", ["-C", picked, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const previousBaseline = settings.getByRole("button", {
      name: `前回記録した計画の比較基準 ${bunHead.slice(0, 12)} を使う`,
    });
    await openSettings.press("Enter");
    await previousBaseline.waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await records.getByRole("combobox", { name: "プロジェクト", exact: true }).selectOption({ label: "order-app" });
    await openSettings.press("Enter");
    await previousBaseline.press("Enter");
    assert.equal(await page.locator("#baseline").inputValue(), bunHead);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    await rm(temp, { recursive: true, force: true });
  }
});
