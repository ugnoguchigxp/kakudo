"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const intake = "/api/project-value/";

function request(path, body, { from = origin, signal } = {}) {
  return new Request(origin + path, body === undefined ? { signal } : {
    method: "POST", headers: { "Content-Type": "application/json", Origin: from }, body: JSON.stringify(body), signal,
  });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "kakudo-project-value-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(dir, "shipment");
  await cp(join(__dirname, "../../examples/workload-analysis/sample"), project, { recursive: true });
  await writeFile(join(project, "README.md"), "# 出荷受付\n受付フロー\n", "utf8");
  await mkdir(join(project, "docs", "operations"), { recursive: true });
  await writeFile(join(project, "docs", "operations", "receiving.md"), "受付・照合の手順。交代時は担当者へ未処理を引き継ぐ。\n", "utf8");
  const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" }).toString().trim();
  git("init", "-q");
  git("add", "--", ".");
  git("commit", "-qm", "first revision");
  const codex = join(dir, "codex-fixture");
  await copyFile(join(__dirname, "../fixtures/project-value-codex.py"), codex);
  await chmod(codex, 0o700);
  const dataDir = join(dir, "records");
  return { dir, project, codex, git, makeApp: (extra = {}, records = dataDir) => createApp({
    workload: { pickDirectory: async () => project },
    projects: { dataDir: records },
    projectValue: { pickDirectory: async () => project, codex, ...extra },
  }) };
}

const profile = { name: "出荷受付", dimensions: ["conceptValue"] };

test("評価の進捗を途中で受信し、切断した評価の後に再試行できる", { timeout: 25_000 }, async t => {
  const { dir, makeApp } = await fixture(t);
  const app = makeApp();
  assert.equal((await app(request(intake + "browse", {}, { from: "https://elsewhere.invalid" }))).status, 403);
  assert.equal((await app(request(intake + "evaluate/stream", { source_token: "unknown", profile }))).status, 409);
  const selection = await (await app(request(intake + "browse", {}))).json();
  const body = { source_token: selection.source_token, profile };
  const pidFile = join(dir, "fixture.pid");
  const previousMode = process.env.KAKUDO_PROJECT_VALUE_FIXTURE;
  const previousPid = process.env.KAKUDO_PROJECT_VALUE_FIXTURE_PID;
  process.env.KAKUDO_PROJECT_VALUE_FIXTURE = "hang";
  process.env.KAKUDO_PROJECT_VALUE_FIXTURE_PID = pidFile;
  const hanging = makeApp();
  if (previousMode === undefined) delete process.env.KAKUDO_PROJECT_VALUE_FIXTURE;
  else process.env.KAKUDO_PROJECT_VALUE_FIXTURE = previousMode;
  if (previousPid === undefined) delete process.env.KAKUDO_PROJECT_VALUE_FIXTURE_PID;
  else process.env.KAKUDO_PROJECT_VALUE_FIXTURE_PID = previousPid;
  const hangingSelection = await (await hanging(request(intake + "browse", {}))).json();
  const signal = new AbortController();
  const response = await hanging(request(intake + "evaluate/stream",
    { ...body, source_token: hangingSelection.source_token }, { signal: signal.signal }));
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pid;
  try {
    let activity = "";
    while (!activity.includes("Codex が資料を評価")) {
      const { value, done } = await stream.read();
      assert.equal(done, false);
      activity += value;
    }
    for (let attempt = 0; attempt < 50 && !pid; attempt++) {
      pid = Number(await readFile(pidFile, "ascii").catch(() => ""));
      if (!pid) await sleep(20);
    }
    assert.ok(pid > 0);
  } finally {
    signal.abort();
    await stream.cancel();
  }
  let running = true;
  for (let attempt = 0; attempt < 50 && running; attempt++) {
    try {
      process.kill(pid, 0);
      await sleep(20);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      running = false;
    }
  }
  assert.equal(running, false, "切断した評価の子プロセスが残っている");

  const completed = await app(request(intake + "evaluate/stream", body));
  const events = (await completed.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.at(-1).type, "result");
  const evaluation = events.at(-1).result;
  assert.equal(evaluation.report.overall_score, 70);
  assert.equal(evaluation.schema_version, "kakudo.project-value-evaluation.v3");
  assert.ok(evaluation.coverage.areas.some(area => area.directory === "docs" && area.full === 1));
  assert.deepEqual(evaluation.report.dimensions[0].evidence, ["docs/operations/receiving.md"]);
  assert.equal(evaluation.report.dimensions[0].metrics[0].value, 2);
  assert.equal(evaluation.comparison, null);
  const empty = await (await app(request(`/api/projects/${selection.project_record.id}/artifacts?kind=project_value_evaluation`))).json();
  assert.deepEqual(empty.artifacts, []);

  const broken = makeApp({}, join(selection.path, "README.md"));
  const unavailable = await (await broken(request(intake + "browse", {}))).json();
  assert.equal(unavailable.project_record, null);
  const draft = await broken(request(intake + "evaluate/stream", { source_token: unavailable.source_token, profile }));
  const draftEvents = (await draft.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(draftEvents.at(-1).result.report.overall_score, 70);

  const actualTime = Date.now;
  try {
    Date.now = () => actualTime() + 61 * 60 * 1000;
    assert.equal((await app(request(intake + "evaluate/stream", body))).status, 409);
  } finally {
    Date.now = actualTime;
  }
});

test("負荷推定と同じプロジェクトへ評価と改善案を記録し、再読込と再評価ができる", { timeout: 85_000 }, async t => {
  const { dir, project, git, makeApp } = await fixture(t);
  let app = makeApp();
  let failSave = false;
  let failList = false;
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const errors = [];
  await context.route(origin + "/**", async route => {
    const incoming = route.request();
    if (failSave && incoming.method() === "POST" && incoming.url() === origin + "/api/projects/artifacts") {
      return route.fulfill({ status: 503, json: { error: "プロジェクトの記録を読み書きできませんでした。" } });
    }
    if (failList && incoming.method() === "GET" && incoming.url() === origin + "/api/projects") {
      failList = false;
      return route.fulfill({ status: 503, json: { error: "プロジェクト一覧が一時的に取得できません。" } });
    }
    const response = await app(new Request(incoming.url(), {
      method: incoming.method(), headers: await incoming.allHeaders(), body: incoming.postDataBuffer() ?? undefined,
    }));
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", error => errors.push(error.message));
  const get = async path => (await app(request(path))).json();
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const panel = () => page.locator(".project-records");
  const record = async name => {
    await click(name);
    await panel().getByRole("status").filter({ hasText: "に保存しました。" }).waitFor();
  };
  await page.goto(origin + "/workload-analysis/index.html");
  const sharedGutter = await page.locator(".demo-header-inner").evaluate(element => getComputedStyle(element).paddingInlineStart);
  await click("Browse");
  await page.locator("#scan").click();
  await record("スキャンを記録");
  const [known] = (await get("/api/projects")).projects;
  assert.ok(known.id);
  assert.ok(known.latest.workload_scan);

  await page.goto(origin + "/project-value/index.html");
  const banner = page.getByRole("banner");
  await banner.getByRole("link", { name: "Kakudo デモ一覧" }).waitFor();
  assert.equal(await banner.locator(".demo-header-inner").evaluate(element => getComputedStyle(element).paddingInlineStart),
    sharedGutter);
  assert.equal(await page.locator("main.demo-shell").evaluate(element => getComputedStyle(element).paddingInlineStart),
    sharedGutter);
  await banner.locator(".demo-nav > summary").press("Enter");
  await banner.getByRole("navigation", { name: "デモ一覧" }).waitFor();
  assert.equal(await banner.locator("[aria-current=page]").textContent(), "プロジェクト価値評価ローカルアプリが必要");
  await page.keyboard.press("Escape");
  assert.equal(await banner.locator(".demo-nav").getAttribute("open"), null);
  await click("フォルダを選ぶ");
  await panel().getByRole("status").filter({ hasText: "記録済みのプロジェクト「shipment」" }).waitFor();
  assert.equal(await panel().getByLabel("プロジェクト", { exact: true }).inputValue(), known.id);
  await click("評価する");
  const score = page.locator(".value-score-strip dd").first();
  await score.filter({ hasText: /^70/ }).waitFor();
  await page.getByText("受付の確認手順 · 2 手順").waitFor();
  await page.getByText("引き継ぎ所要時間 · 未測定").waitFor();
  const materials = page.getByText("使った資料と評価条件", { exact: true });
  await materials.click();
  await page.getByRole("region", { name: "資料の収集範囲" }).getByText(/docs.*全文 1/).waitFor();
  await materials.click();
  assert.equal(await page.locator(".value-score-strip > div").first()
    .evaluate(element => getComputedStyle(element).paddingInlineStart), "14px");
  assert.ok(await page.locator(".value-source-panel").evaluate(element =>
    element.querySelector("button").getBoundingClientRect().right <= element.getBoundingClientRect().right));
  const path = `/api/projects/${known.id}/artifacts`;
  assert.deepEqual((await get(path + "?kind=project_value_evaluation")).artifacts, []);
  failSave = true;
  await click("評価を記録");
  await panel().getByRole("status").filter({ hasText: "記録を読み書きできませんでした" }).waitFor();
  await score.filter({ hasText: /^70/ }).waitFor();
  const failedSaveDownload = page.waitForEvent("download");
  await click("評価 JSON を保存");
  const unsaved = JSON.parse(await readFile(await (await failedSaveDownload).path(), "utf8"));
  assert.equal(unsaved.report.overall_score, 70);
  assert.deepEqual((await get(path + "?kind=project_value_evaluation")).artifacts, []);
  failSave = false;
  await record("評価を記録");
  const [evaluationMeta] = (await get(path + "?kind=project_value_evaluation")).artifacts;
  assert.equal(evaluationMeta.project_id, known.id);
  await click("評価を記録");
  await panel().getByRole("status").filter({ hasText: "に保存済みです。" }).waitFor();
  assert.equal((await get(path + "?kind=project_value_evaluation")).artifacts.length, 1);

  await page.getByRole("checkbox", { name: "受付の追跡可能性を選択", exact: true }).check();
  await click("改善案を生成");
  await page.getByRole("heading", { name: "受付履歴を確認する" }).waitFor();
  assert.deepEqual((await get(path + "?kind=project_value_improvements")).artifacts, []);
  await record("改善案を記録");
  const [ideasMeta] = (await get(path + "?kind=project_value_improvements")).artifacts;
  assert.deepEqual(ideasMeta.inputs, [evaluationMeta.id]);
  assert.equal(ideasMeta.project_id, known.id);
  const storedEvaluation = await get(`/api/projects/artifacts/${evaluationMeta.id}`);
  const storedIdeas = await get(`/api/projects/artifacts/${ideasMeta.id}`);
  assert.equal(storedIdeas.payload.evaluation_run_id, storedEvaluation.payload.run_id);
  assert.equal(storedEvaluation.revision_status, "same");
  const otherFolder = join(dir, "another-project");
  await mkdir(otherFolder);
  const otherApp = makeApp({ pickDirectory: async () => otherFolder });
  const other = await (await otherApp(request(intake + "browse", {}))).json();
  await otherApp(request("/api/projects/artifacts", {
    project_id: other.project_record.id, kind: "workload_scan", producer: "workload-analysis",
    payload: { schema_version: "kakudo.workload-profile.v1", name: "別のプロジェクト", estimate_status: "analysis_only" },
  }));
  await click("評価を記録");
  await panel().getByRole("status").filter({ hasText: "に保存済みです。" }).waitFor();
  await panel().getByLabel("プロジェクト", { exact: true }).selectOption(other.project_record.id);
  assert.equal(await page.getByRole("button", { name: "評価を記録", exact: true }).isEnabled(), false);
  await panel().getByLabel("プロジェクト", { exact: true }).selectOption(known.id);
  await writeFile(join(project, "README.md"), "# Revision two\n受付履歴\n", "utf8");
  git("add", "README.md");
  git("commit", "-qm", "second revision");
  app = makeApp();
  failList = true;
  await page.reload();
  await page.getByRole("alert").filter({ hasText: "プロジェクトの記録を読み込めませんでした。" }).waitFor();
  await click("プロジェクト一覧を再取得");
  await panel().getByLabel("プロジェクト", { exact: true }).selectOption(known.id);
  await panel().getByLabel("保存済み").selectOption(evaluationMeta.id);
  await click("記録から開く");
  await page.getByRole("heading", { name: "受付履歴を確認する" }).waitFor();
  await panel().getByRole("status").filter({ hasText: "登録フォルダのコミットが変わっています" }).waitFor();
  await page.getByText("受付件数の実績は未確認。", { exact: true }).waitFor();
  const downloading = page.waitForEvent("download");
  await click("改善案 JSON を保存");
  const downloaded = JSON.parse(await readFile(await (await downloading).path(), "utf8"));
  assert.deepEqual(downloaded, storedIdeas.payload);
  if (process.env.KAKUDO_PROJECT_VALUE_PREVIEW) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: process.env.KAKUDO_PROJECT_VALUE_PREVIEW });
  }
  await page.setViewportSize({ width: 390, height: 850 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.KAKUDO_PROJECT_VALUE_MOBILE_PREVIEW) {
    await page.screenshot({ path: process.env.KAKUDO_PROJECT_VALUE_MOBILE_PREVIEW });
  }
  await page.setViewportSize({ width: 1440, height: 950 });

  await click("フォルダを選ぶ");
  await page.locator("button:enabled").filter({ hasText: /^評価する$/ }).waitFor();
  await panel().getByLabel("保存済み").selectOption(evaluationMeta.id);
  await click("記録から開く");
  await click("再評価する");
  await score.filter({ hasText: /^76/ }).waitFor();
  await page.getByText("+6", { exact: true }).first().waitFor();
  await record("評価を記録");
  const [revised] = (await get(path + "?kind=project_value_evaluation")).artifacts;
  assert.deepEqual(revised.inputs, [evaluationMeta.id]);
  const revision = await get(`/api/projects/artifacts/${revised.id}`);
  assert.equal(revision.payload.comparison.overall_delta, 6);
  assert.equal(revision.payload.source_revision, "git:" + git("rev-parse", "HEAD"));
  await page.getByLabel("JSON ファイルを開く").setInputFiles({ name: "improvements.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(downloaded)) });
  await page.getByRole("heading", { name: "受付履歴を確認する" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "改善案を記録", exact: true }).isEnabled(), false);

  const legacy = JSON.parse(await readFile(join(__dirname, "../fixtures/project-value-v1.json"), "utf8"));
  const saveLegacy = async (kind, payload, inputs) => {
    const response = await app(request("/api/projects/artifacts", {
      project_id: known.id, kind, payload, inputs, producer: "project-value",
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const legacyEvaluation = await saveLegacy("project_value_evaluation", legacy.evaluation, []);
  await saveLegacy("project_value_improvements", legacy.improvements, [legacyEvaluation.id]);
  await page.reload();
  await panel().getByLabel("プロジェクト", { exact: true }).selectOption(known.id);
  await panel().getByLabel("保存済み").selectOption(legacyEvaluation.id);
  await click("記録から開く");
  await score.filter({ hasText: /^64/ }).waitFor();
  await page.getByRole("checkbox", { name: "コンセプト価値を選択", exact: true }).waitFor();
  await page.getByRole("heading", { name: "照合担当を履歴に残す" }).waitFor();
  await page.getByText("64 → 69", { exact: true }).waitFor();
  await materials.click();
  await page.getByText("資料の収集状況は記録されていません。", { exact: true }).waitFor();
  await page.getByLabel("JSON ファイルを開く").setInputFiles({
    name: "evaluation-v1.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(legacy.evaluation)),
  });
  await page.getByRole("heading", { name: "照合担当を履歴に残す" }).waitFor({ state: "detached" });
  await score.filter({ hasText: /^64/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "評価を記録", exact: true }).isEnabled(), false);

  await page.getByRole("link", { name: "設定", exact: true }).click();
  await page.reload();
  assert.equal(await page.locator("main.demo-shell").evaluate(element => getComputedStyle(element).paddingInlineStart), sharedGutter);
  await page.getByRole("status").filter({ hasText: "ログイン済み" }).waitFor();
  assert.equal(await page.getByLabel("モデル", { exact: true }).getAttribute("placeholder"), "fixture-model");
  await page.setViewportSize({ width: 390, height: 850 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});
