"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const endpoint = origin + "/api/test-optimization/";
const pageURL = origin + "/test-optimization/index.html";

test("Chromiumで組合せ生成、Browse、差分キャッシュとpytest計画の保存を確認", { timeout: 50_000 }, async () => {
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
    const context = await browser.newContext({ viewport: { width: 1400, height: 1080 } });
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
    await page.getByRole("button", { name: "フォルダを選択" }).waitFor();
    assert.equal(await page.locator("#data-kind").inputValue(), "project");
    assert.equal(await page.locator("#plan-submit").isDisabled(), true);
    assert.equal(await page.locator("#plan-result").isVisible(), false);
    await page.locator("#data-kind").selectOption("synthetic");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#plan-metrics").innerText(), /影響範囲\s+5\s+選択\s+2/);
    assert.match(await page.locator("#prediction").innerText(), /185 \/ 20 秒/);

    await page.locator("#cover-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "独立検証の結果を表示しました" }).waitFor();
    assert.match(await page.locator("#cover-metrics").innerText(), /1,048,576/);
    assert.match(await page.locator("#cover-metrics").innerText(), /生成ケース\s+8\s+相互作用の被覆率\s+100%/);
    await page.locator("#strength").selectOption("4");
    await page.locator("#cover-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "独立検証の結果を表示しました" }).waitFor();
    assert.match(await page.locator("#coverage-strength").innerText(), /4-way\s+77,520/);

    await page.locator("#data-kind").selectOption("project");
    await page.getByRole("button", { name: "フォルダを選択" }).press("Enter");
    await page.getByText("order-app", { exact: true }).waitFor();
    assert.match(await page.locator("#git-root").innerText(), /Git ルート .*order-app/);
    await page.getByRole("button", { name: "main との分岐点を使う" }).press("Enter");
    assert.equal(await page.locator("#baseline").inputValue(), git("rev-parse", "HEAD").toString().trim());
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#pytest-command").innerText(), /tests\/test_orders.py::test_total/);
    assert.match(await page.locator("#execution-targets").innerText(), /pytest\s+1 \/ 1 件/);
    assert.match(await page.locator("#plan-notices").innerText(), /CIのテスト手順 1 件。browser \/ npm test/);
    const records = page.locator("#project-records");
    assert.match(await records.innerText(), /新しいプロジェクト「order-app」として記録します。/);
    await records.getByRole("button", { name: "計画を記録" }).press("Enter");
    await records.getByRole("status").filter({ hasText: "「order-app」に保存しました。" }).waitFor();
    await page.locator("#scan-detail summary").press("Enter");
    assert.match(await page.locator("#scan-metrics").innerText(), /AST 再解析\s+2/);
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#scan-metrics").innerText(), /再利用したファイル\s+3\s+AST 再解析\s+0/);
    await page.getByText("検証範囲・依存関係", { exact: true }).press("Enter");
    await page.getByRole("img", { name: /変更ファイルと選択テスト/ }).waitFor();
    assert.match(await page.locator("#changes").innerText(), /orders.py\s+total \(modified\)/);

    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "計画 JSON", exact: true }).press("Enter"),
    ]);
    const plan = JSON.parse(await readFile(await file.path(), "utf8"));
    assert.equal(plan.selection.selected_count, 1);
    assert.equal(plan.changes[0].file, "orders.py");
    assert.equal(plan.execution.ci_scope.steps[0].collection_in_plan, false);
    await page.getByText("計測レポートと選定条件", { exact: true }).press("Enter");
    await page.locator("#runtime-baseline").fill(git("rev-parse", "HEAD").toString().trim());
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#plan-notices").innerText(), /実行履歴による絞り込みを適用できませんでした。.*pytest 収集結果/);
    await page.locator("#runtime-baseline").fill("");
    assert.deepEqual(errors, []);
    assert.equal(await readFile(source, "utf8"), "def total(qty): return qty * 10 + 0\n");
    if (process.env.KAKUDO_TEST_OPTIMIZATION_SCREENSHOT) {
      await page.screenshot({ path: process.env.KAKUDO_TEST_OPTIMIZATION_SCREENSHOT, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1400, height: 1080 });
    await page.locator("#baseline").fill("not-a-ref");
    assert.equal(await page.locator("#plan-result").isVisible(), false);
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("alert").filter({ hasText: "Git baseline cannot be resolved" }).waitFor();

    // Selecting the same folder again finds its project and offers the baseline of the recorded plan.
    await page.getByRole("button", { name: "フォルダを選択" }).press("Enter");
    await records.getByRole("status").filter({ hasText: "記録済みのプロジェクト「order-app」です。" }).waitFor();
    const head = git("rev-parse", "HEAD").toString().trim();
    await page.getByRole("button", { name: `前回記録した計画の比較基準 ${head.slice(0, 12)} を使う` }).press("Enter");
    assert.equal(await page.locator("#baseline").inputValue(), head);

    picked = join(temp, "bun-app");
    await mkdir(picked);
    await writeFile(join(picked, "package.json"), '{"name":"browser-fixture","scripts":{"test":"bun test"}}');
    await writeFile(join(picked, "math.ts"), "export const value = 9;\n");
    await writeFile(join(picked, "math.test.ts"), 'import { expect, test } from "bun:test";\nimport { value } from "./math.ts";\ntest("value", () => expect(value).toBe(9));\n');
    execFileSync("git", ["-C", picked, "init", "-q"]);
    execFileSync("git", ["-C", picked, "add", "--", "."]);
    execFileSync("git", ["-C", picked, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Baseline"]);
    await page.getByRole("button", { name: "フォルダを選択" }).press("Enter");
    await page.getByText("bun-app", { exact: true }).waitFor();
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "解析結果を表示しました" }).waitFor();
    assert.match(await page.locator("#plan-notices").innerText(), /比較基準からの差分は 0 件/);
    await writeFile(join(picked, "math.ts"), "export const value = 9 + 0;\n");
    await page.locator("#plan-submit").press("Enter");
    await page.getByRole("status").filter({ hasText: "計画を作成しました" }).waitFor();
    assert.match(await page.locator("#result-scope").innerText(), /bun-app \/ [a-f0-9]{12} \/ Bun \/ standard/);
    assert.match(await page.locator("#plan-metrics").innerText(), /既存テストファイル\s+1/);
    assert.equal(await page.locator("#pytest-command").innerText(), "bun test ./math.test.ts");
    const [bunFile] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "計画 JSON", exact: true }).press("Enter"),
    ]);
    assert.equal(bunFile.suggestedFilename(), "test-plan.json");
    const bunPlan = JSON.parse(await readFile(await bunFile.path(), "utf8"));
    assert.equal(bunPlan.tests["math.test.ts"].evidence.unknown_dependency, false);
    assert.deepEqual(bunPlan.execution.commands[0].argv, ["bun", "test", "./math.test.ts"]);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    await rm(temp, { recursive: true, force: true });
  }
});
