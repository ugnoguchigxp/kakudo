"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { chromium } = require("playwright");
const { demoGroups, demos } = require("../../examples/shared/demo-navigation.js");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { demoPython } = require("../../examples/shared/python-worker.cjs");
const { loadFixture: loadBatchFixture } = require("../../examples/global-batch-scheduling/test-fixture.cjs");

const origin = "http://127.0.0.1:4178";
const root = resolve(__dirname, "../../examples");
const artifacts = join(__dirname, "artifacts");

const workloadExample = {
  schema_version: "kakudo.workload-profile.v1", name: "注文管理", source: "workload-analysis", estimate_status: "estimated",
  deployment_service: "注文照会API", project: { name: "注文管理", source_directories: ["src/http", "src/shared"] },
  scan_coverage: { status: "complete", outside_directories: [{ path: "admin", reason: "outside_scope" }] },
  runtime: "python", containerized: true, users: 100, avgRps: 0.5, peakRps: 1, monthlyRequests: 100000, hoursPerMonth: 730,
  cpuSecondsPerRequest: 0.008, elapsedSecondsPerRequest: 0.01,
  memory: { baseGB: 0.2, perConcurrentGB: 0.002, alreadyIncludesOverhead: true },
  db: { mode: "none", qpsAtPeak: 0, queriesPerRequest: 0 }, storageGB: 0, egressGBPerMonth: 0,
  simulation: { api_mix: [{ share: 1 }], input_basis: {
    note: "ワーカー1台の基準条件", measurements: { "distributions.daily_users": { source: "アクセスログ", conditions: "検証環境の平日12時台" } },
  } },
};

const workloadFile = profile => ({ name: "workload-profile.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(profile)) });

async function checkWorkloadEvidence(page) {
  const evidence = page.locator("#workload-evidence");
  await evidence.getByText("注文照会API", { exact: true }).waitFor();
  assert.match(await evidence.innerText(), /配置対象のサービス\s+注文照会API.*ソース解析範囲\s+src\/http、src\/shared.*アクセスログ.*検証環境の平日12時台.*ワーカー1台の基準条件/s);
  await evidence.locator("summary").press("Enter");
  assert.match(await evidence.innerText(), /admin · ソース解析の選択範囲外/);
}

const plan = {
  scope: "仮想市の年間図書貸出数",
  unit: "冊/年",
  checks: [],
  methods: [{
    name: "人口から推定",
    description: "人口と住民当たりの貸出冊数を掛けます。",
    assumptions: [
      { id: "population", label: "市内人口", kind: "assumed", low: 8000, base: 10000, high: 12000,
        unit: "人", note: "合成の仮定", lookup: { metric: "住民基本台帳の人口", geography: "仮想市", period: "2025年" } },
      { id: "rate", label: "住民当たりの貸出冊数", kind: "assumed", low: 2, base: 4, high: 7,
        unit: "冊/(人*年)", note: "合成の仮定", lookup: null },
    ],
    steps: [{ id: "total", label: "年間図書貸出総数", unit: "冊/年", op: "multiply", inputs: ["population", "rate"] }],
  }],
};

async function checkScenario(page, id) {
  if (id === "waste-collection") {
    assert.equal(await page.locator("#trip-count").innerText(), "3");
    await page.locator("#tab-terrain").press("End");
    assert.equal(await page.locator("#tab-vehicle").getAttribute("aria-selected"), "true");
    const trips = page.locator("#maxTrips");
    await trips.press("Home");
    await trips.press("ArrowRight");
    await page.getByRole("status").filter({ hasText: "最低3往復必要" }).waitFor();
    await page.getByRole("button", { name: "初期条件に戻す" }).press("Enter");
    await page.waitForFunction(() => document.getElementById("trip-count").textContent === "3");
  } else if (id === "container-shipping") {
    await page.locator("#open-inventory").press("Enter");
    const table = page.getByRole("region", { name: "現地工場の品目別在庫と不足日" });
    await table.waitFor();
    assert.equal(await table.locator("tbody tr").count(), 20);
    await table.focus();
    assert.equal(await table.evaluate((element) => element === document.activeElement), true);
  } else if (id === "classroom-cooling") {
    await page.locator('[data-case="limit"]').press("Enter");
    assert.match(await page.locator("#room-status").innerText(), /範囲外/);
    await page.getByRole("status").filter({ hasText: "室温範囲を保てません" }).waitFor();
  } else if (id === "mountain-search") {
    await page.locator("#place").press("Enter");
    assert.equal(await page.locator("#map").evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await page.locator("#estimate-result").waitFor({ state: "visible" });
    assert.match(await page.locator("#estimate-chance").innerText(), /\d+%/);
  } else if (id === "semantic-integration") {
    const diagram = page.locator("#panel-mapping .mapping-svg-wrap");
    await diagram.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector("#panel-mapping .mapping-svg-wrap").scrollLeft > 0);

    const scenarios = await page.locator("#scenario-nav [data-scenario]").evaluateAll((buttons) => buttons.map((button) => button.dataset.scenario));
    const views = await page.locator(".view-tabs [data-subtab]").evaluateAll((buttons) => buttons.map((button) => button.dataset.subtab));
    assert.equal(scenarios.length, 3);
    assert.equal(views.length, 6);
    for (const scenario of scenarios) {
      await page.locator(`#scenario-nav [data-scenario="${scenario}"]`).press("Enter");
      for (const view of views) {
        await page.locator(`.view-tabs [data-subtab="${view}"]`).press("Enter");
        if (view === "specs") await page.locator("#panel-specs details > summary").first().press("Enter");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${scenario} / ${view}`);
      }
    }
  } else if (id === "data-architecture") {
    await checkDataPlacementInput(page);
  } else if (id === "performance-slo") {
    await checkPerformanceSlo(page);
  } else if (id === "cloud-architecture") {
    await checkRecommendationHelp(page);
    await checkCloudSizing(page);
  } else if (id === "incident-recovery") {
    const status = page.locator("#report-status");
    await status.filter({ hasText: "合成ケースを読み込みました" }).waitFor();
    assert.equal(await page.locator("#affected-count").innerText(), "8 / 24");
    assert.equal(await page.locator("#site-grid button").count(), 24);
    assert.match(await page.locator("#leading-cause").innerText(), /VPN切断/);
    await page.locator("#graph-site").selectOption("london");
    await page.locator("#time-zone").selectOption("local");
    assert.match(await page.locator("#timeline-table").innerText(), /Europe\/London/);
    await page.locator("#preset").selectOption("s17");
    await page.getByText("原因不明", { exact: true }).first().waitFor();
    await page.locator("#probe-picker").selectOption("vpnStatus@gateway-a");
    await page.locator("#probe-result").selectOption("abnormal");
    await page.locator("#apply-probe").press("Enter");
    await status.filter({ hasText: "調査結果を反映しました" }).waitFor();
    assert.equal(await page.locator("#leading-cause").innerText(), "VPN切断");
    assert.match(await page.locator("#timeline-table").innerText(), /調査結果の入力/);
    await page.locator("#observation-files").setInputFiles({
      name: "health.jsonl", mimeType: "application/json",
      buffer: Buffer.from('{"componentId":"db","eventType":"component_healthy","occurredAt":"2026-03-09T01:23:05Z","message":"password=synthetic-secret"}\n{broken'),
    });
    await status.filter({ hasText: "観測ファイル1件を読み込みました" }).waitFor();
    assert.match(await page.locator("#import-note").innerText(), /確認事項 1件/);
    assert.match(await page.locator("#timeline-table").innerText(), /password=\[masked\]/);
    assert.doesNotMatch(await page.locator("#timeline-table").innerText(), /synthetic-secret/);
    await page.locator("#preset").selectOption("s12");
    assert.equal(await page.locator("#replay-count").innerText(), "33件");
    assert.match(await page.locator("#replay-metrics").innerText(), /96\.7%/);
    await page.locator("#fault-choice").selectOption("database");
    assert.match(await page.locator("#architecture-table").innerText(), /Service専用VM＋Batch専用VM\s+48\s+24\s+26分\s+26分/);
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-report").press("Enter")]);
    const incident = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.equal(incident.schemaVersion, "kakudo.incident-report.v1");
    assert.equal(incident.reprocessing.confirmedCommitted, 967);
  } else if (id === "global-batch-scheduling") {
    const status = page.locator("#run-status");
    await status.filter({ hasText: "試算完了" }).waitFor();
    assert.equal(await page.locator("#preset").inputValue(), "global");
    assert.deepEqual(await page.locator("#peak-before, #peak-after").allTextContents(), ["6", "4"]);
    assert.deepEqual(await page.locator("#api-before, #api-after").allTextContents(), ["912 回", "678 回"]);
    assert.match(await page.locator("#regional-counts").innerText(), /アジア・太平洋 9・欧州 7・米州 8/);
    const pins = page.locator("#world-map-pins"), choices = page.locator("#map-cluster-choices");
    assert.equal(await pins.locator("[data-map-sites]").evaluateAll((markers) =>
      markers.flatMap((marker) => marker.dataset.mapSites.split(" ")).length), 24);
    assert.deepEqual(await page.locator("#world-before-start, #world-after-start").allTextContents(), ["10/20 20:25", "10/20 19:50"]);
    const tokyoPin = pins.locator('[data-map-sites~="tokyo"]');
    await tokyoPin.press("Enter");
    await choices.getByRole("button", { name: "東京 UTC+09:00", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await tokyoPin.getAttribute("aria-expanded"), "false");
    assert.equal(await tokyoPin.evaluate((element) => document.activeElement === element), true);
    await tokyoPin.press("Enter");
    await choices.getByRole("button", { name: "大阪 UTC+09:00", exact: true }).press("Enter");
    assert.equal(await page.locator("#schedule-site").inputValue(), "osaka");
    assert.equal(await page.locator("#world-site-name").innerText(), "大阪");
    assert.equal(await page.locator("#world-map-selected-label").innerText(), "大阪");
    assert.equal(await page.locator("#gantt").evaluate((canvas) => canvas.clientWidth === canvas.parentElement.clientWidth), true);
    await page.locator("#time-basis").selectOption("local");
    assert.match(await page.locator("#schedule-range").innerText(), /同じ瞬間の現地時刻/);
    await page.locator("#schedule-region").selectOption("region:Americas");
    assert.equal(await page.locator("#schedule-site option").count(), 8);
    await pins.getByRole("button", { name: "シドニー UTC+11:00", exact: true }).press("Enter");
    assert.equal(await page.locator("#schedule-region").inputValue(), "region:Asia");
    assert.equal(await page.locator("#schedule-site").inputValue(), "sydney");
    assert.deepEqual(await page.locator("#world-before-start, #world-after-start").allTextContents(), ["10/20 19:53", "10/20 19:53"]);
    await page.locator("#schedule-region").selectOption("region:Americas");
    await page.locator("#schedule-site").selectOption("toronto");
    assert.match(await page.locator("#site-zone-details").innerText(), /America\/Toronto.*UTC−04:00/);
    assert.match(await page.locator("#site-times").innerText(), /10\/20 20:07/);
    await page.locator("#job-details summary").press("Enter");
    assert.equal(await page.locator("#job-table tbody tr").count(), 1);
    assert.match(await page.locator("#job-table thead").innerText(), /現行の実行.*調整後の実行/s);
    await page.locator("#schedule-region").selectOption("region:Asia");
    await page.locator("#schedule-site").selectOption("tokyo");
    assert.match(await page.locator("#site-times").innerText(), /10\/20 20:25.*10\/20 19:50.*10\/21 00:00/s);
    await page.locator("#focus-api-peak").press("Enter");
    assert.match(await page.locator("#site-zone-details").innerText(), /選択時刻 10\/20 21:11/);
    await page.locator("#site-time-settings summary").press("Enter");
    await page.locator("#site-time-zone").fill("Asia/Taipei");
    await page.locator("#site-earliest").fill("195");
    await page.locator("#apply-site-time").press("Enter");
    await page.locator("#site-zone-details").filter({ hasText: "Asia/Taipei · UTC+08:00" }).waitFor();
    assert.match(await page.locator("#site-times").innerText(), /10\/20 20:15/);
    const map = page.locator("#map-table");
    assert.equal(await map.locator("td[data-layout]").count(), 25);
    await map.getByRole("button").first().press("Enter");
    assert.match(await page.locator("#map-detail").innerText(), /Service.*Batch.*コア相当/);
    for (const [id, schema] of [["schedule", "schedule-profile"], ["workload", "workload-profile"], ["decision", "architecture-decision"]]) {
      const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-" + id).press("Enter")]);
      const profile = JSON.parse(await readFile(await download.path(), "utf8"));
      assert.equal(profile.schema_version, "kakudo." + schema + ".v1");
      if (id === "schedule") {
        const tokyo = profile.jobs.find(({ siteId }) => siteId === "tokyo");
        assert.equal(tokyo.timeZone, "Asia/Taipei");
        assert.equal(tokyo.earliestStartSeconds, 195 * 60);
      }
    }
    await page.locator("#schedule-region").selectOption("region:Europe");
    await page.locator("#schedule-site").selectOption("london");
    assert.match(await page.locator("#site-zone-details").innerText(), /UTC\+01:00/);
    await page.locator("#evaluation-date").fill("2026-10-27");
    await page.locator("#calculate").press("Enter");
    await page.locator("#site-zone-details").filter({ hasText: "Europe/London · UTC+00:00" }).waitFor();
    assert.match(await page.locator("#site-times").innerText(), /10\/27 20:01/);
    assert.equal(await page.locator("#world-before-start").innerText(), "10/27 20:01");
    assert.equal(await page.locator("#world-before-offset").innerText(), "UTC+00:00");
    await page.locator("#configuration summary").press("Enter");
    await page.locator("#scenario-json").fill("{");
    await page.locator("#apply-input").press("Enter");
    await page.getByRole("alert").filter({ hasText: "入力を確認してください" }).waitFor();
    await page.locator("#preset").selectOption("outage");
    await status.filter({ hasText: "試算完了" }).waitFor();
    assert.match(await page.locator("#recovery-summary").innerText(), /96 件.*68\.57 分/s);
    assert.equal(await page.locator("#recovery-table tbody tr").count(), 6);
    const firstStart = await page.locator("#world-before-start").getAttribute("datetime");
    await page.locator("#world-run").selectOption({ index: 1 });
    assert.notEqual(await page.locator("#world-before-start").getAttribute("datetime"), firstStart);
    await checkBatchWorkloadProfile(page);
  } else if (id === "answer-detective") {
    const asked = page.locator("#prompt-title");
    const first = await asked.innerText();
    await page.getByRole("button", { name: "わからない", exact: true }).press("Enter");
    assert.notEqual(await asked.innerText(), first);
    await page.locator("#undo").press("Enter");
    assert.equal(await asked.innerText(), first);
  } else if (id === "disaster-response") {
    await page.waitForFunction(() => /^\d+\.\d+$/.test(document.querySelector("#best-value").textContent));
    assert.match(await page.locator("#optimization-status").innerText(), /最大値を確認|上限/);
    await page.locator("#patient-cases summary").press("Enter");
    await page.locator("#patient-rows tr").first().waitFor();
    assert.equal(await page.locator("#patient-rows tr").count(), 200);
    await page.getByRole("button", { name: "計算方法", exact: true }).press("Enter");
    await page.getByRole("link", { name: "台帳と試算結果を確認・保存" }).press("Enter");
    await page.waitForURL(/#model$/);
    await page.waitForFunction(() => document.activeElement === document.querySelector("#model[open] summary"));
    await page.getByRole("button", { name: "試算結果を保存" }).waitFor();
  } else if (id === "hyperloglog") {
    await page.locator("#play").press("Enter");
    await page.waitForFunction(() => document.querySelector("#page-views").textContent !== "0");
    await page.locator("#reset").press("Enter");
    assert.equal(await page.locator("#page-views").innerText(), "0");
  } else if (id === "quality-decomposition") {
    await page.waitForFunction(() => /\d+.*%/.test(document.querySelector("#observed-after").textContent));
    assert.equal(await page.locator("#reversal-label").innerText(), "厳密な逆転");
    assert.match(await page.locator("#finding-title").innerText(), /全6工場で改善.*全社では悪化/);
    assert.match(await page.locator("#reversal-text").innerText(), /−0\.37ポイント.*\+1\.18ポイント/);
    assert.match(await page.locator("#mix-evidence").innerText(), /バクニン.*4\.6%から26\.5%/);
    await page.getByRole("link", { name: "費用と品質を比べる", exact: true }).press("Enter");
    await page.waitForURL(/#planning-title$/);
    const comparison = page.getByRole("region", { name: "同じ需要で4案を比較" });
    assert.equal(await comparison.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
    assert.match(await page.locator("#plan-basis").innerText(), /2025\/12.*月間試算.*3\.00%/);
    assert.match(await page.locator("#plan-recommendation").innerText(), /移管のみ.*品質改善のみ.*137,280円.*149\.7個/);
    const quality = comparison.getByRole("radio", { name: "品質改善のみ", exact: true });
    await quality.press("Space");
    assert.equal(await quality.isChecked(), true);
    assert.match(await page.locator("#chosen-action").innerText(), /品質改善のみ.*106,600円増.*145\.5個減/);
    const transfer = comparison.getByRole("radio", { name: "移管のみ", exact: true });
    await transfer.press("Space");
    await page.locator("#transfer").press("End");
    assert.equal(await transfer.isDisabled(), true);
    assert.match(await page.locator("#chosen-action").innerText(), /選んだ施策が条件外/);
    assert.match(await page.locator("#transfer-guidance").innerText(), /0〜45%.*最大106個/);
    await page.getByRole("button", { name: "条件内の移管割合に合わせる" }).press("Enter");
    assert.equal(await page.locator("#transfer").inputValue(), "45");
    assert.equal(await transfer.isEnabled(), true);
    assert.equal(await transfer.isChecked(), false);

    await page.getByText("月別の生産数量と不良数", { exact: true }).press("Enter");
    const trend = page.getByRole("region", { name: "月別の生産数量と不良数" });
    await trend.waitFor();
    assert.equal(await trend.locator("tbody tr").count(), 24);
    await page.locator("#trend-metric").selectOption("volume");
    await page.getByRole("img", { name: "月ごとの生産数量" }).waitFor();
    await page.locator("#group-rows").getByRole("button", { name: "名古屋", exact: true }).press("Enter");
    assert.equal(await page.locator("#observed-title").innerText(), "名古屋の実績不良率");
    assert.equal(await page.locator("#group-axis").inputValue(), "product");
    await page.locator("#scope-path").getByRole("button", { name: "全社" }).press("Enter");
    await page.locator("#group-axis").selectOption("product");
    await page.locator("#reference").selectOption("pooled");
    assert.equal(await page.locator("#standard-before").innerText(), "—");
    assert.match(await page.locator("#standard-warning").innerText(), /必要な区分に実績がありません/);
    await page.locator("#common-only").check();
    assert.match(await page.locator("#standard-before").innerText(), /%$/);
    await page.locator("#preset").selectOption("worsen");
    assert.equal(await page.locator("#reversal-label").innerText(), "厳密な逆転");
    assert.match(await page.locator("#observed-delta").innerText(), /^−/);
    await page.locator("#preset").selectOption("hotspot");
    assert.equal(await page.locator("#reversal-label").innerText(), "一部のグループで逆転");
    await page.locator("#preset").selectOption("ranking");
    await page.locator("#ranking-panel").waitFor();
    assert.match(await page.locator("#ranking-note").innerText(), /厳密な逆転/);
    await page.locator("#model").selectOption("simple");
    await page.locator("#preset").selectOption("improve");
    await page.locator("#transfer").press("End");
    assert.match(await page.locator("#action-result").innerText(), /移管上限を超過/);
    const beforeImprovement = await page.locator("#forecast-rate").innerText();
    await page.locator("#improvement").press("ArrowRight");
    assert.notEqual(await page.locator("#forecast-rate").innerText(), beforeImprovement);
    await page.locator("#demand-change").press("ArrowRight");
    assert.match(await page.locator("#demand-output").innerText(), /^\+/);
    await page.locator("#optimize").press("Enter");
    await page.locator("#optimization-results").waitFor();
    assert.match(await page.locator("#optimization-status").innerText(), /制約遵守を再計算/);
    const allocation = page.getByLabel("詳しく見る配分案");
    await allocation.selectOption("quality");
    assert.match(await page.locator("#allocation-summary").innerText(), /現行配分.*月間総費用.*期待不良数/);
    const observed = await page.locator("#observed-after").innerText();
    await page.locator("#ledger-qualityScale").fill("90");
    await page.getByRole("button", { name: "仮定を反映" }).press("Enter");
    assert.notEqual(await page.locator("#observed-after").innerText(), observed);
    await page.locator("#optimization-results").waitFor();
    assert.match(await page.locator("#optimization-status").innerText(), /制約遵守を再計算/);
  } else if (id === "crowd-flow") {
    await page.waitForFunction(() => /\d+\.\d+ 分/.test(document.querySelector("#kpi-mean").textContent));
    await page.locator("#clock").press("ArrowRight");
    assert.equal(await page.locator("#time-readout").textContent(), "1分");
    await page.locator("#reset-playback").press("Enter");
    assert.equal(await page.locator("#time-readout").textContent(), "0分");
    assert.match(await page.locator("#kpi-completion").textContent(), /分$/);
    assert.match(await page.locator("#conservation-badge").innerText(), /人数保存誤差/);
    await page.locator('#policy-buttons [data-policy="route"]').press("Enter");
    assert.match(await page.locator("#active-policy-badge").innerText(), /経路分散/);
    await page.locator('[data-preset="bridge-closed"]').press("Enter");
    assert.match(await page.locator("#preset-description").innerText(), /中央桜橋/);
    await page.locator("#tab-roads").press("Enter");
    assert.equal(await page.locator("#tab-roads").getAttribute("aria-selected"), "true");
    await page.locator("#run-sensitivity").press("Enter");
    await page.locator("#sensitivity-results").waitFor({ state: "visible", timeout: 35000 });
    assert.match(await page.locator("#sensitivity-status").textContent(), /試行完了（12回/);
  } else if (id === "tolerance-analysis") {
    const simulation = page.locator("#resultA .card").filter({ hasText: "モンテカルロ" });
    const standard = await simulation.innerText();
    assert.match(standard, /完成品適合率/);
    await page.getByLabel("ばらつきモデル").selectOption("wear");
    await page.locator("#runA").press("Enter");
    assert.notEqual(await simulation.innerText(), standard);
    const instructions = page.getByRole("region", { name: /組立指示/ });
    assert.equal(await instructions.locator("tr").count(), 21);
    await instructions.focus();
    assert.equal(await instructions.evaluate((element) => element === document.activeElement), true);
  } else if (id === "group-testing") {
    await page.waitForFunction(() => document.querySelector("#plan-select").options.length > 1);
    assert.equal(await page.locator("#show-truth").isDisabled(), true);
    await page.locator("#play").press("Enter");
    await page.waitForFunction(() => document.querySelector("#play-time").textContent !== "0 分");
    await page.locator("#play").press("Enter");
    assert.equal(await page.locator("#play").innerText(), "再生");
    await page.locator("#seek").press("End");
    await page.locator("#day-result").waitFor();
    assert.notEqual(await page.locator("#play-tests").innerText(), "0 回");
    await page.getByRole("button", { name: "リセット", exact: true }).press("Enter");
    assert.equal(await page.locator("#play-time").innerText(), "0 分");
    assert.equal(await page.locator("#day-result").getAttribute("hidden"), "");
    await page.locator("#step").press("Enter");
    assert.match(await page.locator("#factory-state").innerText(), /稼働中 [1-9]/);

    await page.locator("#count").fill("4");
    await page.locator("#rate").fill("100");
    await page.locator("#groupSize").fill("2");
    await page.getByText("感度・特異度・希釈と再検査", { exact: true }).click();
    await page.locator("#verify").uncheck();
    await page.locator("#recalculate").click();
    await page.locator("#plan-select").selectOption("matrix-dd:2");
    assert.match(await page.locator("#matrix-table").innerText(), /未測定/);
    await page.locator("#seek").press("End");
    await page.locator("#add-verification").waitFor();
    assert.match(await page.locator("#factory-state").innerText(), /未確定 4 個/);
    assert.match(await page.locator("#matrix-table").innerText(), /陽性 \/ 候補2/);
    await page.locator("#add-verification").press("Enter");
    await page.locator("#seek").press("End");
    assert.match(await page.locator("#factory-state").innerText(), /不良確定 4 個.*未確定 0 個/);

    const plans = page.locator("#plan-select");
    const hwangKnown = plans.locator('option[value^="hwang-known:"]');
    assert.equal(await hwangKnown.count(), 0);
    await page.locator("#defectiveCountMode").selectOption("known");
    await page.locator("#knownDefectives").fill("5");
    await page.locator("#recalculate").click();
    assert.match(await page.locator("#settings-message").innerText(), /0〜4の整数/);
    await page.locator("#knownDefectives").fill("1");
    await page.locator("#recalculate").click();
    await page.locator("#recommendation").waitFor();
    assert.match(await page.locator("#comparison-caption").innerText(), /不良数を 1 個に固定/);
    const comparison = await page.locator("#comparison-rows").innerText();
    assert.match(comparison, /二分探索/);
    assert.match(comparison, /Hwang法（既知数）/);
    assert.match(comparison, /Hwang型（未知数）/);
    assert.equal(await page.locator("#known-count").inputValue(), "1");
    await plans.selectOption("hwang-known:4");
    await page.locator("#seek").press("End");
    assert.equal(await page.locator("#play-tests").innerText(), "2 回");
    assert.match(await page.locator("#day-stats").innerText(), /実際の不良品\s*1/);
    await plans.selectOption("hwang-unknown:4");
    await page.locator("#step").press("Enter");
    assert.match(await page.locator("#logic-list").innerText(), /サイズ計算用の推定数/);
    await page.locator("#seek").press("End");
    assert.equal(await page.locator("#play-tests").innerText(), "4 回");
    assert.match(await page.locator("#day-stats").innerText(), /実際の不良品\s*1/);
    await page.locator("#ideal").selectOption("false");
    await page.locator("#recalculate").click();
    assert.equal(await plans.locator('option[value^="hwang-"]').count(), 0);
    assert.match(await plans.inputValue(), /^binary:/);
  } else if (id === "experiment-design") {
    assert.match(await page.locator("#candidate-count").innerText(), /729/);
    await page.locator("#step1").press("Enter");
    assert.equal(await page.locator("#history-table tbody tr").count(), 1);
    await page.locator("#step10").press("Enter");
    assert.ok((await page.locator("#history-table tbody tr").count()) >= 11);
    await page.locator("#mode").selectOption("real");
    assert.equal(await page.locator("#real-card").isVisible(), true);
  } else if (id === "polymer-yield") {
    await page.waitForFunction(() => /\d+.*個\/kg/.test(document.querySelector("#kpi-parts-per-kg").textContent));
    assert.match(await page.locator("#kpi-conservation").innerText(), /質量保存誤差 0\.0+ g/);
    await page.locator('[data-preset="color-sequence"]').press("Enter");
    assert.match(await page.locator("#preset-description").innerText(), /非対称パージ行列/);
    await page.locator("#tab-batch").press("Enter");
    assert.equal(await page.locator("#tab-batch").getAttribute("aria-selected"), "true");
    assert.match(await page.locator("#batch-exact-note").innerText(), /1個=1900g.*5個=940g.*10個=820g.*20個=760g/);
    await page.locator("#tab-calibration").press("Enter");
    await page.locator("#btn-apply-cal").press("Enter");
    assert.match(await page.locator("#calibration-summary").innerText(), /校正適用中/);
  } else if (id === "fermi-estimation") {
    assert.match(await page.locator("#connection").innerText(), /未接続/);
    const question = page.locator("#question");
    await question.fill("仮想市の年間図書貸出数は？");
    await page.locator("#estimate").press("Enter");
    await page.getByRole("alert").filter({ hasText: "ローカルアプリを起動" }).waitFor();
    assert.equal(await question.inputValue(), "仮想市の年間図書貸出数は？");
  }
}

async function checkNavigation(page, currentId) {
  const header = page.getByRole("banner");
  assert.equal(await header.locator("select:visible").count(), 0);
  assert.equal(await header.locator("summary:visible").count(), 1);
  const nav = header.locator(".demo-nav");
  const trigger = nav.locator(":scope > summary");
  assert.equal(await trigger.innerText(), "デモ一覧");
  const button = header.getByRole("button", { name: "計算方法", exact: true });
  const [menuBox, helpBox] = await Promise.all([trigger.boundingBox(), button.boundingBox()]);
  assert.ok(menuBox && helpBox && Math.abs(menuBox.y - helpBox.y) <= 1
    && Math.abs(menuBox.height - helpBox.height) <= 1, currentId + " のヘッダー");
  await trigger.press("Enter");
  const list = nav.getByRole("navigation", { name: "デモ一覧" });
  await list.waitFor();
  const box = await list.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= page.viewportSize().width, currentId + " のデモ一覧");
  assert.equal(await list.locator('[aria-current="page"]').count(), 1);
  assert.equal(await list.getByRole("link").count(), demos.length - 1);
  assert.deepEqual(await list.getByRole("heading").allTextContents(), demoGroups.map(({ label }) => label));
  for (const { label, demos: entries } of demoGroups) {
    const section = list.getByRole("region", { name: label, exact: true });
    assert.equal(await section.locator('[aria-current="page"]').count(), Number(entries.some(({ id }) => id === currentId)));
    assert.deepEqual(await section.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      entries.filter(({ id }) => id !== currentId).map(({ id }) => "../" + id + "/index.html"));
  }
  await list.getByRole("link").first().focus();
  await page.keyboard.press("Escape");
  assert.equal(await nav.getAttribute("open"), null);
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
}

async function checkCalculationHelp(page) {
  const trigger = page.getByRole("banner").getByRole("button", { name: "計算方法", exact: true });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "計算方法" });
  await dialog.waitFor();
  assert.ok((await dialog.locator("#help-summary").innerText()).trim());
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector("calculation-help").shadowRoot.activeElement
    ?.matches('.help-trigger[aria-expanded="false"]'));
}

async function checkRecommendationHelp(page) {
  const trigger = page.getByRole("button", { name: "提案アルゴリズム", exact: true });
  const dialog = page.getByRole("dialog", { name: "提案アルゴリズム", exact: true });
  const close = dialog.getByRole("button", { name: "閉じる", exact: true });
  assert.equal(await trigger.innerText(), "?");
  await trigger.press("Enter");
  await dialog.waitFor();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await dialog.getByRole("heading", { level: 3 }).allTextContents(),
    ["構成候補を作る", "需要充足率を求める", "月額費用を積み上げる", "推奨の対象を絞る", "表示中の試算条件"]);
  assert.deepEqual(await dialog.locator("#recommendation-conditions dd").allTextContents(),
    ["80%", "70%", "指定なし", "単一AZ", "10,000回"]);
  assert.equal(await close.evaluate(button => button.getRootNode().activeElement === button), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.getElementById("recommendation-help").shadowRoot.activeElement
    ?.matches('.help-trigger[aria-expanded="false"]'));

  await trigger.click();
  await close.click();
  await dialog.waitFor({ state: "hidden" });
}

async function checkHostedFermi(browser) {
  let service = "missing";
  let failure = { status: 401, text: "login fixture" };
  const diagnostics = [];
  const releaseActual = Promise.withResolvers();
  const requests = [];
  const target = { metric: "年間図書貸出数", geography: "仮想市", period: "2025年", answer_terms: [], geography_aliases: [] };
  const checkedPlan = { ...plan, target };
  const app = createApp({ sdk: () => service, reportFailure: (...event) => diagnostics.push(event),
    run: async ({ search, outputSchema }) => {
      if (failure) throw Object.assign(new Error(failure.text), { status: failure.status });
      if (outputSchema.properties.issue) return { finalResponse: JSON.stringify({ issue: null, lookups: [], method_checks: [{
        method_index: 0, factor: "住民数と年間利用頻度", node_ids: ["population", "rate"], explanation: "住民一人あたりの頻度を市内人口に掛ける。",
      }] }), queries: [] };
      if (outputSchema.properties.records) {
        await releaseActual.promise;
        const record = { ...target, value: 42500, unit: "冊/年", source_title: "実績のテスト用年報",
          source_url: "https://example.org/report", source_row: "仮想市 2025年 年間図書貸出数 42,500冊" };
        return { finalResponse: JSON.stringify({ records: [record], note: "" }), queries: ["仮想市 図書館 貸出数 2025 年報"] };
      }
      if (search) return { finalResponse: JSON.stringify({ observation: null, rejection_reason: "資料がありません。" }), queries: [] };
      return { finalResponse: JSON.stringify(checkedPlan), queries: [] };
    } });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) return route.abort();
      if (request.method() === "POST") requests.push(new URL(request.url()).pathname);
      const body = request.postDataBuffer();
      const result = await app(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(),
        body: body?.length ? body : undefined }));
      await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers),
        body: Buffer.from(await result.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const url = origin + "/fermi-estimation/index.html";
    await page.goto(url);
    await page.getByRole("button", { name: "SDK未導入" }).waitFor();
    await checkCalculationHelp(page);
    service = "installed";
    await page.reload();
    await page.getByRole("button", { name: "ローカル接続" }).waitFor();

    const question = page.locator("#question");
    const questionText = "仮想市の年間図書貸出数は？";
    await question.fill(questionText);
    await page.locator("#estimate").press("Enter");
    await page.getByRole("alert").filter({ hasText: "ログイン" }).waitFor();
    assert.equal(await question.inputValue(), questionText);
    assert.deepEqual(diagnostics, [["fermi-estimation", "plan", "login_required"]]);
    assert.equal(await page.getByText("login fixture").count(), 0);

    failure = null;
    await page.locator("#estimate").press("Enter");
    await page.getByRole("heading", { name: "暫定試算" }).waitFor();
    assert.equal(await question.inputValue(), questionText);
    await page.getByText("確定時の推定", { exact: true }).waitFor();
    assert.equal(await page.getByText("公表実績", { exact: true }).count(), 0);
    assert.match(await page.locator("#method-checks").innerText(), /住民数と年間利用頻度/);
    releaseActual.resolve();
    await page.getByRole("link", { name: "実績のテスト用年報" }).waitFor();
    assert.deepEqual(requests.slice(-2), ["/api/estimate", "/api/actual"]);
    const metrics = page.locator("#actual-metrics");
    assert.match(await metrics.innerText(), /確定時の推定\s+40,000/);
    assert.match(await metrics.innerText(), /公表実績\s+42,500/);
    assert.match(await metrics.innerText(), /推定 − 実績\s+-2,500/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator("#open-assumptions").press("Enter");
    await page.getByRole("spinbutton", { name: "住民当たりの貸出冊数 中心" }).fill("5");
    await page.getByRole("button", { name: "再計算", exact: true }).press("Enter");
    assert.equal(await page.locator("#estimate-value").innerText(), "50,000");
    assert.match(await metrics.innerText(), /確定時の推定\s+40,000/);
    await page.locator(".demo-nav summary").press("Enter");
    await page.getByRole("link", { name: /山岳捜索/ }).press("Enter");
    await page.getByRole("heading", { level: 1, name: "手がかりで変わる捜索計画" }).waitFor();
  } catch (error) {
    const page = context.pages()[0];
    if (page) await page.screenshot({ path: join(artifacts, "chromium-fermi-http.png") }).catch(() => {});
    throw error;
  } finally {
    releaseActual.resolve();
    await context.close();
  }
}

async function checkPerformanceSlo(page) {
  const verdict = page.locator("#verdict");
  const arrival = page.locator("#arrival-rps");
  assert.match(await verdict.innerText(), /想定負荷は目標内/);
  assert.deepEqual(await page.locator("#p95, #slo-limit, #utilization").allTextContents(), ["149.79", "85.02", "80"]);
  await page.getByRole("img", { name: "負荷と p95 応答時間" }).waitFor();
  await page.getByText("プロファイルの処理時間の幅で比較", { exact: true }).press("Enter");
  assert.equal(await page.locator("#range-rows tr").count(), 3);
  assert.match(await page.locator("#range-rows tr").last().innerText(), /長め\s+12 ms\s+898\.72 ms/);

  await arrival.fill("90");
  assert.match(await verdict.innerText(), /p95 が目標を超過/);
  assert.equal(await page.locator("#p95").innerText(), "299.57");
  await arrival.fill("100");
  assert.match(await verdict.innerText(), /ワーカーが飽和/);
  assert.equal(await page.locator("#p95").innerText(), "—");
  await page.locator("#workers").fill("2");
  assert.match(await verdict.innerText(), /想定負荷は目標内/);
  await page.locator("#target-ms").fill("25");
  assert.match(await verdict.innerText(), /低負荷でも p95 の目標に届きません/);
  assert.equal(await page.locator("#slo-limit").innerText(), "—");

  const file = page.locator("#profile-file");
  await file.setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("{") });
  await page.getByRole("alert").filter({ hasText: "JSON として読み取れません" }).waitFor();
  assert.equal(await arrival.inputValue(), "100");
  await file.setInputFiles({ name: "unknown.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ schema_version: "kakudo.workload-profile.v1", name: "HTTP負荷が未確認" })) });
  await page.getByText("HTTP負荷が未確認", { exact: true }).waitFor();
  assert.equal(await arrival.inputValue(), "");
  assert.equal(await page.locator("#service-ms").inputValue(), "");
  assert.equal(await page.locator("#result-body").isVisible(), false);

  await page.getByRole("button", { name: "サンプルに戻す" }).press("Enter");
  assert.match(await verdict.innerText(), /想定負荷は目標内/);
  assert.equal(await page.locator("#p95").innerText(), "149.79");

  const mixed = { ...workloadExample, elapsedSecondsPerRequest: 0.0518,
    simulation: { ...workloadExample.simulation, api_mix: [{ share: 0.9 }, { share: 0.1 }] } };
  await file.setInputFiles(workloadFile(mixed));
  await checkWorkloadEvidence(page);
  assert.equal(await page.locator("#verdict-title").innerText(), "判定保留");
  assert.match(await verdict.innerText(), /複数のHTTP処理をまとめた平均時間.*処理別の構成比と応答時間分布/);
  assert.equal(await page.locator("#p95").innerText(), "163.66");

  await file.setInputFiles(workloadFile(workloadExample));
  await page.locator("#verdict-title").filter({ hasText: /^想定負荷は目標内$/ }).waitFor();
  await arrival.fill("2");
  assert.equal(await page.locator("#verdict-title").innerText(), "条件付きのSLO試算");
  assert.match(await verdict.innerText(), /ピーク負荷または平均処理時間に画面で指定した値/);
}

async function checkHostedWorkload(browser) {
  const id = "workload-analysis";
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-zip-browser-"));
  const sample = join(temporary, "sample");
  const outputFolders = [
    ["dist-web", "build_output", "ビルド成果物"],
    ["src/verification-reports", "verification_output", "検証成果物"],
  ];
  const distribution = { path: "src/public/flatten.min.js", reason: "third_party_minified", distribution: "lodash-es@4.17.21",
    source: "https://cdn.jsdelivr.net/npm/lodash-es@4.17.21/flatten.min.js" };
  const distributionLabel = `${distribution.path} · 外部配布の圧縮済みJavaScript · ${distribution.distribution} · ${distribution.source}`;
  const archive = join(temporary, "sample.zip");
  const trashed = join(temporary, "trashed.zip");
  const repository = "https://github.com/example/project";
  const api = "https://api.github.com/repos/example/project";
  const commit = "a".repeat(40);
  const location = `https://codeload.github.com/example/project/legacy.zip/${commit}`;
  const fetchGitHub = async (url) => {
    if (url === `${api}/git/ref/tags/v1`) return Response.json({ ref: "refs/tags/v1", object: { type: "commit", sha: commit } });
    if (url === `${api}/zipball/${commit}`) return new Response(null, { status: 302, headers: { Location: location } });
    assert.equal(url, location);
    return new Response(await readFile(trashed));
  };
  let pickedDirectory = sample;
  const app = createApp({ workload: { pickDirectory: async () => pickedDirectory, pickZip: async () => archive,
    trashZip: path => rename(path, trashed), fetchGitHub } });
  let waiting = Promise.withResolvers();
  let release = Promise.withResolvers();
  let scans = 0;
  try {
    await cp(join(root, id, "sample"), sample, { recursive: true });
    for (const [folder] of outputFolders) {
      await mkdir(join(sample, folder));
      await writeFile(join(sample, folder, "generated.py"), '@app.get("/generated")\ndef generated(): pass\n');
    }
    await mkdir(join(sample, "src/public"), { recursive: true });
    await writeFile(join(sample, distribution.path), '/*! Minified by jsDelivr using Terser v5.39.0.\n' +
      ' * Original file: /npm/lodash-es@4.17.21/flatten.js\n * https://www.jsdelivr.com/using-sri-with-dynamic-files\n */\n' +
      'app.get("/generated", () => 1);');
    execFileSync(demoPython(), ["-m", "zipfile", "-c", archive, sample]);
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/workload/scan" && [1, 3].includes(++scans)) {
        waiting.resolve();
        await release.promise;
        return route.abort().catch(() => {});
      }
      const body = request.postDataBuffer();
      const response = await app(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(),
        body: body?.length ? body : undefined }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${origin}/${id}/index.html`);
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await page.getByText("sample", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("解析対象ディレクトリ").inputValue(), "src");
    const scan = page.getByRole("button", { name: "Scan", exact: true });
    await scan.click();
    await waiting.promise;
    await page.getByRole("progressbar", { name: "スキャン進捗" }).waitFor();
    await page.getByRole("button", { name: "キャンセル" }).click();
    await page.getByText("スキャンをキャンセルしました。", { exact: true }).waitFor();
    release.resolve();

    await scan.click();
    await page.getByRole("heading", { name: "スキャン結果" }).waitFor();
    await page.locator("#scan-outside-title").click();
    for (const [folder, , label] of outputFolders) {
      await page.locator("#scan-outside").getByText(`${folder} · ${label}`, { exact: true }).waitFor();
    }
    await page.locator("#scan-excluded-files-title").click();
    await page.locator("#scan-excluded-file-rows").getByText(distributionLabel, { exact: true }).waitFor();
    const items = page.getByRole("row").filter({ hasText: "list_items" });
    assert.match(await items.innerText(), /SQL\s+1 \+ n/);
    assert.match(await items.innerText(), /N\+1候補/);
    assert.match(await page.locator("#complexity").innerText(), /UNKNOWN/);
    const simulate = page.getByRole("button", { name: "試算する" });
    const exportProfile = async () => {
      const next = page.waitForEvent("download");
      await page.getByRole("button", { name: /Workload Profile/ }).click();
      return JSON.parse(await readFile(await (await next).path(), "utf-8"));
    };
    await simulate.click();
    await page.getByRole("img", { name: /ピークCPU需要のヒストグラム/ }).waitFor();
    const standard = await exportProfile();
    assert.equal(standard.schema_version, "kakudo.workload-profile.v1");
    assert.equal(standard.simulation.trials, 10000);
    assert.equal(standard.trials.length, 10000);
    assert.equal(standard.api_count, 3);
    assert.equal(standard.simulation.input_basis.distributions.daily_users, "default");
    assert.match(await page.locator("#estimate-scope").innerText(), /ソース解析範囲 src/);
    assert.match(await page.locator("#estimate-outside").innerText(), /db · ソース解析の選択範囲外 · SQL 1件を参照/);
    assert.match(await page.locator("#estimate-outside").innerText(), /tests · 走査の除外ルール/);
    for (const [folder, reason, label] of outputFolders) {
      assert.deepEqual(standard.scan_coverage.outside_directories.find(({ path }) => path === folder), { path: folder, reason });
      await page.locator("#estimate-outside").getByText(`${folder} · ${label}`, { exact: true }).waitFor();
    }
    assert.deepEqual(standard.scan_coverage.excluded_files, [distribution]);
    await page.locator("#estimate-excluded-file-rows").getByText(distributionLabel, { exact: true }).waitFor();
    const coefficients = page.getByText("CPU・メモリ・DB・通信の仮定と試行設定", { exact: true });
    await coefficients.click();
    const calibrated = page.locator("#cpu_at_reference_ms-1");
    await page.locator("#cpu_at_reference_ms-2").fill("150");
    await calibrated.fill("99");
    await coefficients.click();
    await page.locator("#daily_users-2").fill("9000");
    await page.locator("#daily_users-1").fill("4000");
    const usersBasis = page.getByLabel("1日あたりの利用者数の根拠", { exact: true });
    assert.equal(await usersBasis.inputValue(), "assumption");
    await usersBasis.selectOption("measured");
    await page.getByLabel("計測条件・仮定のメモ", { exact: false }).fill("監視ログで確認した日次利用者数");
    await page.getByLabel("プリセット").selectOption("high");
    assert.equal(await calibrated.inputValue(), "99");
    assert.equal(await page.locator("#daily_users-1").inputValue(), "4000");
    assert.equal(await usersBasis.inputValue(), "measured");
    await simulate.click();
    const high = await exportProfile();
    assert.ok(high.estimates.peak_cpu_cores.p90 > standard.estimates.peak_cpu_cores.p90);
    assert.ok(high.estimates.db_queries_per_day.p90 > standard.estimates.db_queries_per_day.p90);
    const grounds = high.simulation.input_basis;
    assert.equal(grounds.distributions.daily_users, "measured");
    assert.equal(grounds.distributions.cpu_at_reference_ms, "assumption");
    assert.equal(grounds.distributions.peak_multiplier, "default");
    assert.equal(grounds.note, "監視ログで確認した日次利用者数");
    await page.locator("#basis-title").click();
    const basisTable = page.getByRole("region", { name: "設定値と根拠", exact: true });
    for (const [name, label] of [["1日あたりの利用者数", "実測"], ["基準件数での追加CPU時間", "利用者の想定"], ["ピーク負荷倍率", "初期値"]]) {
      await basisTable.getByRole("row", { name: new RegExp(name) }).getByRole("cell", { name: label, exact: true }).waitFor();
    }
    assert.match(await page.locator("#basis-note").innerText(), /監視ログで確認した日次利用者数/);
    assert.equal(scans, 2);
    const reenterMeasuredUsers = async () => {
      const { low, base, high: upper } = high.simulation.distributions.daily_users;
      for (const [index, value] of [low, base, upper].entries()) {
        await page.locator(`#daily_users-${index}`).fill(String(value));
      }
      await usersBasis.selectOption("measured");
      await page.getByLabel("計測条件・仮定のメモ", { exact: false }).fill(grounds.note);
    };
    waiting = Promise.withResolvers();
    release = Promise.withResolvers();
    await scan.click();
    await waiting.promise;
    await page.getByRole("button", { name: "キャンセル" }).click();
    await page.getByText("スキャンをキャンセルしました。", { exact: true }).waitFor();
    release.resolve();
    assert.equal((await exportProfile()).estimates.peak_cpu_cores.p90, high.estimates.peak_cpu_cores.p90);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.getByRole("button", { name: "ZIPを開く", exact: true }).click();
    await page.getByText("sample.zip", { exact: true }).waitFor();
    const zipRoot = page.getByLabel("ZIP内のプロジェクトルート");
    assert.equal(await zipRoot.inputValue(), "sample");
    await zipRoot.selectOption(".");
    const scope = page.getByLabel("解析対象ディレクトリ");
    assert.equal(await scope.inputValue(), ".");
    await zipRoot.selectOption("sample");
    assert.equal(await scope.inputValue(), "src");
    await scan.click();
    await page.getByRole("heading", { name: "スキャン結果" }).waitFor();
    assert.ok((await readFile(archive)).length > 0);
    await reenterMeasuredUsers();
    await simulate.click();
    const zipped = await exportProfile();
    assert.equal(zipped.project.source_snapshot.kind, "zip");
    assert.match(zipped.project.source_snapshot.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(zipped.simulation, high.simulation);
    assert.deepEqual(zipped.estimates, high.estimates);
    assert.deepEqual(zipped.trials, high.trials);
    assert.deepEqual(zipped.scan_coverage.outside_directories, high.scan_coverage.outside_directories);
    assert.deepEqual(zipped.scan_coverage.excluded_files, high.scan_coverage.excluded_files);
    await assert.rejects(readFile(archive), { code: "ENOENT" });
    await page.getByText("試算が完了し、ZIPをゴミ箱に移しました。", { exact: true }).waitFor();
    assert.equal(await scan.isDisabled(), true);
    await simulate.click();
    assert.deepEqual((await exportProfile()).trials, zipped.trials);

    await page.getByText("公開GitHubリポジトリを取り込む", { exact: true }).click();
    await page.getByLabel("リポジトリURL").fill(repository);
    await page.getByLabel("参照の種類").selectOption("tag");
    await page.getByLabel("ブランチ・タグ名").fill("v1");
    await page.getByRole("button", { name: "GitHubから取り込む", exact: true }).click();
    await page.getByText(`コミット ${commit}`, { exact: true }).waitFor();
    assert.equal(await zipRoot.inputValue(), "sample");
    assert.equal(await scope.inputValue(), "src");
    await scan.click();
    await page.getByRole("heading", { name: "スキャン結果" }).waitFor();
    await reenterMeasuredUsers();
    await simulate.click();
    const github = await exportProfile();
    assert.deepEqual(github.simulation, zipped.simulation);
    assert.deepEqual(github.estimates, zipped.estimates);
    assert.deepEqual(github.trials, zipped.trials);
    assert.equal(github.project.source_snapshot.commit_sha, commit);
    assert.deepEqual(github.scan_coverage.outside_directories, high.scan_coverage.outside_directories);
    assert.deepEqual(github.scan_coverage.excluded_files, high.scan_coverage.excluded_files);
    await page.getByText("試算が完了し、取得したZIPを削除しました。", { exact: true }).waitFor();
    assert.equal(await scan.isDisabled(), true);

    await page.locator("#workloads summary").click();
    await page.getByRole("button", { name: "処理を追加", exact: true }).click();
    const operation = page.locator("#operation-rows fieldset");
    await operation.getByLabel("処理名", { exact: true }).fill("集計");
    await operation.getByLabel("1日あたりの処理回数", { exact: true }).fill("12");
    await operation.getByLabel("CPU時間（ms）", { exact: true }).fill("7");
    await operation.getByLabel("CPU時間（ms）の根拠", { exact: true }).selectOption("measured");
    await page.locator("#database-settings summary").click();
    await page.getByLabel("必要IOPS", { exact: true }).fill("300");
    await page.getByLabel("必要IOPSの根拠", { exact: true }).selectOption("measured");
    await simulate.click();
    const supplemented = await exportProfile();
    assert.deepEqual(supplemented.simulation.input_basis.operations, [{ frequency: "assumption", calibration: { cpu_ms: "measured" } }]);
    assert.deepEqual(supplemented.simulation.input_basis.database, { iops: "measured" });

    const csvFile = page.getByLabel("実測値CSV", { exact: true });
    const csvHeader = "metric,target,unit,value,low,base,high,source,conditions\n";
    const measurements = [
      'daily_users,,人,,500,1600,3600,アクセスログ,"本番, 平日"',
      "cpu_ms,src/api.py#list_items,s,0.012,,,,プロファイラ,入力100件",
      "wait_ms,src/api.py#list_items,ms,35,,,,APM,一覧APIのI/O待ち",
      "wait_ms,event:集計,ms,18,,,,ホスト監視,実行1回分",
    ];
    const measurementFile = { name: "measurements.csv", mimeType: "text/csv", buffer: Buffer.from(csvHeader + measurements.join("\n")) };
    await page.getByLabel("配置対象のサービス（任意）").fill("一覧API");
    await csvFile.setInputFiles(measurementFile);
    await page.getByText("4項目を反映しました。", { exact: true }).waitFor();
    await page.locator("#csv-title").click();
    assert.match(await page.locator("#csv-values").innerText(), /プロファイラ\s+入力100件\s+measurements\.csv 3行目/);
    await simulate.click();
    const measuredProfile = await exportProfile();
    assert.equal(measuredProfile.deployment_service, "一覧API");
    const measuredProcess = measuredProfile.processes.find(({ name }) => name === "list_items").id;
    const evidence = measuredProfile.simulation.input_basis.measurements;
    assert.deepEqual(evidence["distributions.daily_users"], { label: "1日あたりの利用者数", csv_file: "measurements.csv", csv_line: 2,
      source: "アクセスログ", conditions: "本番, 平日", input_unit: "人" });
    assert.equal(evidence[`api_calibrations.${measuredProcess}.cpu_ms`].input_unit, "s");
    assert.equal(evidence[`api_calibrations.${measuredProcess}.wait_ms`].source, "APM");
    assert.equal(evidence["operations.0.calibration.wait_ms"].conditions, "実行1回分");
    assert.equal(Object.keys(evidence).length, 4);
    assert.equal(measuredProfile.simulation.distributions.daily_users.base, 1600);
    const apiMix = measuredProfile.simulation.api_mix.find(({ process }) => process === measuredProcess);
    assert.equal(apiMix.calibration.cpu_ms.base, 12);
    assert.equal(apiMix.calibration.wait_ms.base, 35);
    assert.match(await page.locator("#basis-rows").getByRole("row", { name: /list_items.*CPU時間/ }).innerText(), /実測\s+プロファイラ\s+入力100件/);

    const invalidRows = 'daily_users,,人,999,,,,アクセスログ,本番\nwait_ms,unknown,ms,30,,,,APM,本番';
    await csvFile.setInputFiles({ name: "invalid.csv", mimeType: "text/csv", buffer: Buffer.from(csvHeader + invalidRows) });
    await page.locator("#csv-error").filter({ hasText: /CSV 3行目.*target/ }).waitFor();
    assert.equal(await page.locator("#daily_users-1").inputValue(), "1600");
    assert.deepEqual((await exportProfile()).simulation.input_basis.measurements, evidence);

    const calibration = operation.last();
    for (const [control, value] of [[page.locator("#daily_users-1"), "1600"],
      [calibration.getByLabel("CPU時間（ms）", { exact: true }), "12"],
      [calibration.getByLabel("処理全体のI/O待ち（ms）", { exact: true }), "35"],
      [operation.first().getByLabel("処理全体のI/O待ち（ms）", { exact: true }), "18"]]) {
      await control.fill("0");
      await control.fill(value);
    }
    await simulate.click();
    const manualProfile = await exportProfile();
    assert.equal(manualProfile.simulation.input_basis.measurements, undefined);
    assert.deepEqual(manualProfile.estimates, measuredProfile.estimates);
    assert.deepEqual(manualProfile.trials, measuredProfile.trials);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const sizedHeader = "metric,target,input_items,unit,value,source,conditions\n";
    const sizedRows = ["cpu_ms,src/api.py#list_items,80,ms,18,プロファイラ,一覧80件",
      "cpu_ms,src/api.py#list_items,20,ms,6,プロファイラ,一覧20件",
      "wait_ms,src/api.py#list_items,20,ms,4,APM,一覧20件",
      "wait_ms,src/api.py#list_items,80,ms,10,APM,一覧80件"];
    const sizedFile = { name: "size.csv", mimeType: "text/csv", buffer: Buffer.from(sizedHeader + sizedRows.join("\n")) };
    await csvFile.setInputFiles(sizedFile);
    await page.getByText("2項目を反映しました。", { exact: true }).waitFor();
    assert.match(await page.locator("#csv-values").innerText(), /CPU時間.*計測範囲 20〜80件.*80件 18 ms.*size.csv 2行目/s);
    const setInputItems = async (count) => {
      for (const index of [0, 1, 2]) await page.locator(`#input_items-${index}`).fill(String(count));
      await simulate.click();
      return exportProfile();
    };
    await setInputItems(50);
    assert.match(await page.locator("#estimate-input-size-rows").innerText(), /計測範囲 20〜80件 · 試行した入力件数 50件 · 計測範囲内/);
    const extrapolated = await setInputItems(200);
    assert.match(await page.locator("#estimate-input-size-rows").innerText(), /CPU時間 · 計測範囲 20〜80件 · 試行した入力件数 200件 · 外挿あり/);
    assert.match(await page.locator("#basis-rows").getByRole("row", { name: /list_items.*CPU時間（入力20件）/ }).innerText(), /6 ms\s+実測\s+プロファイラ\s+一覧20件/);
    for (const item of extrapolated.simulation.input_size_calibrations) {
      assert.deepEqual(item.measured_input_items, { min: 20, max: 80 });
      assert.deepEqual(item.evaluated_input_items, { min: 200, max: 200 });
      assert.equal(item.extrapolated, true);
    }
    const path = `api_calibrations.${measuredProcess}`;
    assert.equal(extrapolated.simulation.input_basis.measurements[`${path}.wait_ms.80`].csv_line, 5);
    assert.equal(extrapolated.simulation.api_mix.find(({ process }) => process === measuredProcess).calibration.cpu_ms.base, 42);
    await csvFile.setInputFiles({ ...sizedFile, buffer: Buffer.from(sizedHeader + sizedRows[0]) });
    await page.locator("#csv-error").filter({ hasText: /2つ以上の異なる入力件数/ }).waitFor();
    assert.deepEqual((await exportProfile()).simulation, extrapolated.simulation);

    const latencyRows = ["latency_ms,src/api.py#list_items,20,ms,10,90,HTTPトレース,一覧20件",
      "latency_ms,src/api.py#list_items,20,ms,25,10,HTTPトレース,一覧20件",
      "latency_ms,src/api.py#list_items,80,ms,28,100,HTTPトレース,一覧80件",
      "latency_ms,src/api.py#totals,,ms,8,200,APM,集計API",
      "latency_ms,src/api.py#exchange_rates,,ms,30,50,APM,為替API"];
    const latencyFile = { name: "latency.csv", mimeType: "text/csv",
      buffer: Buffer.from("metric,target,input_items,unit,value,count,source,conditions\n" + latencyRows.join("\n")) };
    await csvFile.setInputFiles(latencyFile);
    await page.getByText("3項目を反映しました。", { exact: true }).waitFor();
    await simulate.click();
    const latencyProfile = await exportProfile();
    assert.deepEqual(latencyProfile.estimates, extrapolated.estimates);
    const { route, distributions } = latencyProfile.simulation.api_latency.find(({ process }) => process === measuredProcess);
    assert.equal(route, apiMix.id);
    assert.deepEqual(distributions.map(({ input_items, bins }) => [input_items, bins]),
      [[20, [{ ms: 10, count: 90 }, { ms: 25, count: 10 }]], [80, [{ ms: 28, count: 100 }]]]);
    assert.equal(distributions[1].measurements[0].conditions, "一覧80件");
    await page.locator("#estimate-api-latency summary").press("Enter");
    assert.match(await page.locator("#estimate-api-latency-rows").innerText(), /list_items.*入力80件 · 100回計測\s+HTTPトレース\s+一覧80件/s);
    const interpolatedLatencyProfile = await setInputItems(50);
    assert.deepEqual(interpolatedLatencyProfile.simulation.api_latency, latencyProfile.simulation.api_latency);
    await page.getByRole("button", { name: /list_items.*分布を解除/ }).click();
    await simulate.click();
    assert.equal((await exportProfile()).simulation.api_latency.length, 2);
    await csvFile.setInputFiles(latencyFile);
    await page.getByText("3項目を反映しました。", { exact: true }).waitFor();

    const arrivalsFile = { name: "arrivals.csv", mimeType: "text/csv", buffer: Buffer.from(
      "metric,unit,value,source,conditions\n" + [0, 0, 0, 8].map(value => `arrival_interval_ms,ms,${value},ゲートウェイ,平日ピーク`).join("\n")) };
    const importArrivals = async () => {
      await csvFile.setInputFiles(arrivalsFile);
      await page.getByText("1項目を反映しました。", { exact: true }).waitFor();
    };
    await importArrivals();
    await simulate.click();
    const arrivalProfile = await exportProfile();
    assert.deepEqual(arrivalProfile.simulation.arrival_intervals, { intervals_ms: [0, 0, 0, 8], measured_rps: 500,
      measurements: [{ label: "到着間隔", csv_file: "arrivals.csv", csv_line: 2,
        source: "ゲートウェイ", conditions: "平日ピーク", input_unit: "ms" }] });
    await page.locator("#estimate-arrival-intervals summary").press("Enter");
    assert.match(await page.locator("#estimate-arrival-interval-rows").innerText(), /4間隔.*500 件\/秒\s+ゲートウェイ\s+平日ピーク/s);
    await page.getByRole("button", { name: "到着間隔を解除", exact: true }).click();
    await simulate.click();
    assert.equal((await exportProfile()).simulation.arrival_intervals, undefined);
    await importArrivals();

    await calibration.getByLabel("CPU時間（ms）", { exact: true }).fill("50");
    await simulate.click();
    const overwritten = await exportProfile();
    assert.equal(overwritten.simulation.input_basis.api_calibrations[measuredProcess].cpu_ms, "assumption");
    assert.deepEqual(overwritten.simulation.input_size_calibrations.map(({ metric }) => metric), ["wait_ms"]);
    assert.equal(overwritten.simulation.input_basis.measurements[`${path}.cpu_ms.20`], undefined);

    await csvFile.setInputFiles(measurementFile);
    await page.getByText("4項目を反映しました。", { exact: true }).waitFor();
    await simulate.click();
    assert.equal((await exportProfile()).simulation.input_size_calibrations, undefined);
    await csvFile.setInputFiles(sizedFile);
    await page.getByText("2項目を反映しました。", { exact: true }).waitFor();
    await coefficients.click();
    await page.locator("#reference").fill("125");
    await page.getByLabel("基準データ数の根拠", { exact: true }).selectOption("measured");
    await page.getByRole("checkbox", { name: "クエリ特性を計測済み" }).check();
    await page.getByLabel("計測条件・仮定のメモ", { exact: false }).fill("切り替え前の計測条件");

    pickedDirectory = join(temporary, "another-project");
    for (const folder of ["apps/api/src/server", "src"]) await mkdir(join(pickedDirectory, folder), { recursive: true });
    await writeFile(join(pickedDirectory, "package.json"), JSON.stringify({ workspaces: ["apps/*"],
      scripts: { start: "npm run start:api", "start:api": "npm run start --workspace=@fixture/api" } }));
    await writeFile(join(pickedDirectory, "apps/api/package.json"), JSON.stringify({ name: "@fixture/api", type: "module",
      scripts: { start: "node dist/index.cjs", build: "tsup src/server/index.ts --out-dir dist --format cjs" } }));
    await writeFile(join(pickedDirectory, "apps/api/src/server/index.ts"), 'app.get("/status", () => ({ ok: true }));');
    await writeFile(join(pickedDirectory, "apps/api/src/embed.tsx"), 'import { createRoot } from "react-dom/client";' +
      'createRoot(document.getElementById("app")).render(<main />);');
    await writeFile(join(pickedDirectory, "src", "browser.min.js"), 'app.get("/client-route", () => 0);');
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await page.getByText("another-project", { exact: true }).waitFor();
    assert.equal(await scope.inputValue(), "apps/api/src");
    await page.locator("#server-entry").filter({ hasText: "apps/api/src/server/index.ts" }).waitFor();
    await scan.click();
    await page.getByRole("heading", { name: "スキャン結果" }).waitFor();
    assert.equal(await page.locator("#daily_users-1").inputValue(), "10000");
    assert.equal(await usersBasis.inputValue(), "default");
    assert.equal(await page.locator("#csv-applied").isHidden(), true);
    assert.equal(await operation.count(), 0);
    assert.equal(await page.locator("#database-iops").inputValue(), "");
    assert.equal(await page.locator("#reference").inputValue(), "100");
    await simulate.click();
    const switched = await exportProfile();
    assert.equal(switched.project.name, "another-project");
    assert.deepEqual(switched.project.source_directories, ["apps/api/src"]);
    assert.equal(switched.project.server_entry, "apps/api/src/server/index.ts");
    assert.equal(switched.api_count, 1);
    assert.equal(switched.coverage, 1);
    assert.equal(switched.scan_coverage.source_files, 1);
    assert.deepEqual(switched.scan_coverage.outside_directories, [{ path: "src", reason: "outside_scope", analysed_sql_files: 0 }]);
    assert.deepEqual(switched.scan_coverage.excluded_files, [
      { path: "apps/api/src/embed.tsx", reason: "browser_runtime", evidence: "react-dom/client のDOMマウント" },
    ]);
    await page.locator("#estimate-excluded-file-rows").getByText("apps/api/src/embed.tsx · ブラウザ実行用 · react-dom/client のDOMマウント", { exact: true }).waitFor();
    assert.equal(switched.deployment_service, undefined);
    assert.equal(switched.simulation.distributions.daily_users.base, 10000);
    assert.equal(switched.simulation.input_basis.distributions.daily_users, "default");
    assert.equal(switched.simulation.input_basis.reference_items, "default");
    assert.deepEqual(switched.simulation.input_basis.database, {});
    assert.deepEqual(switched.simulation.input_basis.api_calibrations, {});
    assert.equal(switched.simulation.input_basis.measurements, undefined);
    assert.equal(switched.simulation.input_size_calibrations, undefined);
    assert.equal(switched.simulation.api_latency, undefined);
    assert.equal(switched.simulation.arrival_intervals, undefined);
    assert.equal(switched.simulation.input_basis.note, undefined);
    assert.equal(switched.simulation.database.complexity, "unknown");

    await page.getByRole("link", { name: "性能の事前推定・SLO評価", exact: true }).click();
    await page.waitForURL(`${origin}/performance-slo/index.html`);
    const profileFile = workloadFile(measuredProfile);
    await page.locator("#profile-file").setInputFiles(profileFile);
    await page.locator("#profile-name").filter({ hasText: measuredProfile.name }).waitFor();
    assert.equal(await page.locator("#profile-name").innerText(), measuredProfile.name);
    assert.equal(Number(await page.locator("#arrival-rps").inputValue()), measuredProfile.peakRps);
    assert.equal(Number(await page.locator("#service-ms").inputValue()), measuredProfile.elapsedSecondsPerRequest.base * 1000);
    assert.match(await page.locator("#workload-evidence").innerText(), /配置対象のサービス\s+一覧API.*ソース解析範囲\s+src.*list_items.*CPU時間.*プロファイラ.*入力100件/s);
    await page.locator("#workload-evidence summary").filter({ hasText: "対象外のディレクトリ" }).click();
    for (const [folder, , label] of outputFolders) {
      await page.locator("#workload-evidence").getByText(`${folder} · ${label}`, { exact: true }).waitFor();
    }
    await page.locator("#workload-evidence summary").filter({ hasText: "対象外のファイル" }).click();
    await page.locator("#workload-evidence").getByText(distributionLabel, { exact: true }).waitFor();
    await page.getByRole("img", { name: "負荷と p95 応答時間" }).waitFor();
    await page.locator("#profile-file").setInputFiles(workloadFile(extrapolated));
    await page.locator("#workload-evidence").getByText(/入力件数 200件 · 外挿あり/).first().waitFor();
    assert.match(await page.locator("#verdict-detail").innerText(), /計測範囲外の入力件数でCPU時間またはI\/O待ちを外挿/);

    await page.locator("#profile-file").setInputFiles(workloadFile(latencyProfile));
    await page.locator("#latency-mix summary").press("Enter");
    assert.match(await page.locator("#latency-mix-rows").innerText(), /list_items 33\.33%（100回計測）/);
    assert.match(await page.locator("#workload-evidence").innerText(), /list_items.*入力80件.*HTTPトレース.*一覧80件/);
    assert.match(await page.locator("#verdict-detail").innerText(), /入力80件の計測値から200件へ外挿/);
    assert.equal(await page.locator("#verdict-title").innerText(), "条件付きのSLO試算");
    await page.locator("#profile-file").setInputFiles(workloadFile(interpolatedLatencyProfile));
    const interpolated = page.locator("#verdict-detail").filter({ hasText: /入力20件と80件の計測分布から50件へ補間/ });
    await interpolated.waitFor();
    assert.doesNotMatch(await interpolated.innerText(), /外挿/);
    assert.match(await page.locator("#latency-mix-rows").innerText(), /list_items 33\.33%（補間元の計測200回）/);
    const incomplete = { ...latencyProfile, simulation: { ...latencyProfile.simulation,
      api_latency: latencyProfile.simulation.api_latency.filter(({ process }) => process !== measuredProcess) } };
    await page.locator("#profile-file").setInputFiles(workloadFile(incomplete));
    await page.locator("#verdict-title").filter({ hasText: /^判定保留$/ }).waitFor();
    assert.match(await page.locator("#verdict-detail").innerText(), /list_itemsの遅延分布が未計測/);

    await page.locator("#profile-file").setInputFiles(workloadFile(arrivalProfile));
    await page.locator("#arrival-summary").filter({ hasText: "4間隔 · 計測時の到着率 500 件/秒" }).waitFor();
    const mode = page.getByLabel("到着間隔のモデル", { exact: true });
    assert.equal(await mode.inputValue(), "measured");
    const measuredP95 = await page.locator("#p95").innerText();
    assert.match(await page.locator("#model-description").innerText(), /実測の到着間隔を記録順に再生/);
    assert.match(await page.locator("#workload-evidence").innerText(), /到着間隔 · ゲートウェイ · 平日ピーク/);
    await mode.selectOption("poisson");
    assert.notEqual(await page.locator("#p95").innerText(), measuredP95);
    assert.match(await page.locator("#model-description").innerText(), /ポアソン過程/);
    await mode.selectOption("measured");
    assert.equal(await page.locator("#p95").innerText(), measuredP95);

    await page.goto(`${origin}/cloud-architecture/index.html`);
    await page.getByRole("tab", { name: "JSON / YAML を読み込む" }).click();
    await page.locator("#file").setInputFiles(profileFile);
    await page.locator(".profile-details summary").press("Enter");
    await page.locator("#profileSummary").filter({ hasText: `${measuredProfile.name} / 利用者` }).waitFor();
    assert.match(await page.locator("#profileSummary").innerText(), /workload-analysis/);
    assert.match(await page.locator("#workload-evidence").innerText(), /配置対象のサービス\s+一覧API.*ソース解析範囲\s+src.*プロファイラ.*入力100件/s);
    assert.deepEqual(pageErrors, []);
  } catch (error) {
    const page = context.pages()[0];
    if (page) await page.screenshot({ path: join(artifacts, "chromium-workload-http.png") }).catch(() => {});
    throw error;
  } finally {
    release.resolve();
    await context.close();
    await rm(temporary, { recursive: true, force: true });
  }
}

async function checkCloudSizing(page) {
  const summary = page.locator("#summaryCards");
  const manual = page.getByRole("tab", { name: "画面で入力" });
  const imported = page.getByRole("tab", { name: "JSON / YAML を読み込む" });
  const run = page.getByRole("button", { name: "試算する", exact: true });
  const reset = page.getByRole("button", { name: "入力例に戻す" });
  const monthly = page.getByLabel("月間リクエスト（万件）");
  const dr = page.getByLabel("災害対策（DR）");
  const ingress = page.getByLabel("HTTP公開経路");
  const provider = page.getByLabel("比較対象");
  const profileFile = page.locator("#file");
  const metrics = () => summary.locator(".result-metrics dd").allTextContents();
  assert.equal(await manual.getAttribute("aria-selected"), "true");
  assert.deepEqual(await page.locator("#users, #peakRps, #monthlyRequests, #cpu-low, #cpu-base, #cpu-high").evaluateAll(fields => fields.map(field => field.value)),
    ["100", "2", "10", "0.05", "0.2", "1"]);
  assert.equal(await page.getByLabel("ランタイム").inputValue(), "bun");
  assert.equal(await page.getByLabel("DB構成").inputValue(), "sqlite");
  assert.equal(await dr.inputValue(), "single");
  assert.match(await summary.innerText(), /t4g\.small.*EBS gp3 20 GiB/);
  assert.deepEqual(await metrics(), ["$16.69", "100.0%"]);
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").some(({ name }) => /\/profile\.(json|ya?ml)$/.test(name))), false);

  await page.locator(".compare-controls summary").press("Enter");
  await ingress.selectOption("api-gateway");
  await monthly.fill("20");
  assert.match(await page.locator("#result-status").innerText(), /前回の試算結果/);
  assert.deepEqual(await metrics(), ["$16.69", "100.0%"]);
  await run.press("Enter");
  assert.deepEqual(await metrics(), ["$17.39", "100.0%"]);
  await reset.press("Enter");
  assert.equal(await monthly.inputValue(), "10");
  assert.deepEqual(await metrics(), ["$17.04", "100.0%"]);

  await page.locator("#cpu-high").fill("0.01");
  await run.press("Enter");
  await page.getByRole("alert").filter({ hasText: "CPU処理時間は下限、代表値、上限" }).waitFor();
  assert.deepEqual(await metrics(), ["$17.04", "100.0%"]);
  await reset.press("Enter");
  await ingress.selectOption("auto");

  await manual.press("ArrowRight");
  assert.equal(await imported.getAttribute("aria-selected"), "true");
  assert.equal(await monthly.isVisible(), false);
  await profileFile.setInputFiles(join(root, "cloud-architecture", "profile.json"));
  await page.locator(".profile-details summary").press("Enter");
  await page.locator("#profileSummary").filter({ hasText: "小規模Web API（Bun＋SQLite）" }).waitFor();
  assert.deepEqual(await metrics(), ["$16.69", "100.0%"]);

  const yaml = "name: YAMLの確認用\nruntime: node\nusers: 100\npeakRps: 10\nmonthlyRequests: 1000000\ncpuSecondsPerRequest:\n  low: 0.02\n  base: 0.05\n  high: 0.12";
  await profileFile.setInputFiles({ name: "profile.yaml", mimeType: "application/yaml", buffer: Buffer.from(yaml) });
  await page.locator("#profileSummary").filter({ hasText: "YAMLの確認用" }).waitFor();
  assert.deepEqual(await metrics(), ["$26.14", "85.4%"]);
  await imported.press("ArrowLeft");
  await run.press("Enter");
  assert.deepEqual(await metrics(), ["$16.69", "100.0%"]);

  await dr.selectOption("multiaz");
  await run.press("Enter");
  await summary.getByText("マルチAZの推奨は保留", { exact: true }).waitFor();
  await page.getByRole("button", { name: "提案アルゴリズム", exact: true }).press("Enter");
  const algorithm = page.getByRole("dialog", { name: "提案アルゴリズム", exact: true });
  assert.equal(await algorithm.locator("#recommendation-dr").innerText(), "マルチAZ");
  await page.keyboard.press("Escape");
  await algorithm.waitFor({ state: "hidden" });
  const reference = page.getByRole("region", { name: "単一AZの参考構成" });
  assert.deepEqual(await reference.locator(".result-metrics dd").allTextContents(), ["$16.69", "100.0%"]);

  const heavyPath = join(root, "cloud-architecture", "profile-high-load.json");
  const heavyProfile = JSON.parse(await readFile(heavyPath, "utf8"));
  await manual.press("ArrowRight");
  await profileFile.setInputFiles(heavyPath);
  await page.locator("#profileSummary").filter({ hasText: heavyProfile.name }).waitFor();
  assert.deepEqual(await metrics(), ["$298.27", "99.7%"]);

  await page.locator("#profile-editor summary").press("Enter");
  const profileText = page.getByLabel("Workload Profile本文");
  await provider.selectOption("Azure");
  await profileText.fill(JSON.stringify({ ...heavyProfile, monthlyRequests: 40_000_000 }));
  await run.press("Enter");
  assert.deepEqual(await metrics(), ["$461.80", "99.8%"]);
  await profileFile.setInputFiles(heavyPath);
  await summary.getByText("$323.80", { exact: true }).waitFor();
  assert.deepEqual(await metrics(), ["$323.80", "99.8%"]);

  await provider.selectOption("");
  const heavyBun = { ...heavyProfile, runtime: "bun" };
  await profileText.fill(JSON.stringify(heavyBun));
  await run.press("Enter");
  assert.deepEqual(await metrics(), ["$298.27", "99.7%"]);
  const sqlite = { ...heavyBun.db, mode: "embedded", engine: "sqlite", capacityBasis: "disk-io-estimate",
    ioUnitsPerStatement: 10, requiredMiBPerSecond: 4.6875 };
  await profileText.fill(JSON.stringify({ ...heavyBun, db: sqlite }));
  await run.press("Enter");
  await summary.getByText("マルチAZの推奨は保留", { exact: true }).waitFor();
  assert.match(await reference.innerText(), /AWS EC2 c7g\.2xlarge × 1台\s+EBS gp3 100 GiB/);
  assert.deepEqual(await reference.locator(".result-metrics dd").allTextContents(), ["$274.00", "100.0%"]);
  await reference.getByText("月額費用の内訳", { exact: true }).press("Enter");
  assert.deepEqual(await reference.locator(".cost-details dd").allTextContents(), ["$219.00", "$10.00", "$45.00"]);
  assert.equal(await page.getByLabel("災害対策（DR）").inputValue(), "multiaz");
  await reference.getByRole("button", { name: "単一AZで試算" }).press("Enter");
  assert.equal(await page.getByLabel("災害対策（DR）").inputValue(), "single");
  assert.equal(await reference.isVisible(), false);
  assert.match(await summary.innerText(), /条件付き推奨.*\s+AWS EC2\s+c7g\.2xlarge/);
  assert.deepEqual(await metrics(), ["$274.00", "100.0%"]);

  await page.getByRole("link", { name: "すべての候補を見る" }).press("Enter");
  await page.waitForURL(/#candidate-title$/);
  assert.ok(await page.locator("#candidates tbody tr").count() > 2);
  const small = page.getByRole("row").filter({ has: page.getByRole("cell", { name: /^EC2\s+m7g\.large × 1$/ }) });
  assert.match(await small.innerText(), /7\.5%.*推奨目標80%未達.*\$120\.70/s);
  const medium = page.getByRole("row").filter({ has: page.getByRole("cell", { name: /^EC2\s+m7g\.xlarge × 1$/ }) });
  assert.match(await medium.innerText(), /64\.5%.*推奨目標80%未達.*\$186\.40/s);

  await ingress.selectOption("both");
  await run.press("Enter");
  assert.deepEqual(await metrics(), ["$364.00", "100.0%"]);
  await summary.getByText("月額費用の内訳", { exact: true }).press("Enter");
  assert.deepEqual(await summary.locator(".cost-details dd").allTextContents(), ["$219.00", "$10.00", "$45.00", "$20.00", "$70.00"]);

  await profileFile.setInputFiles(workloadFile({ ...workloadExample, scan_coverage: { ...workloadExample.scan_coverage, status: "incomplete" } }));
  await checkWorkloadEvidence(page);
  await summary.getByText("判定保留", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /解析が完了していない箇所/);
  assert.equal(await page.locator("#candidates .best").count(), 0);

  await profileFile.setInputFiles(workloadFile({ ...workloadExample, simulation: { ...workloadExample.simulation, input_basis: {} } }));
  await summary.getByText("計測条件が記録されていません。", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /条件付き推奨/);

  await profileFile.setInputFiles(workloadFile({ ...workloadExample, cpuSecondsPerRequest: null }));
  await summary.getByText("CPU処理時間が未確認です。", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /判定保留/);
  assert.equal(await page.locator("#workload-evidence").getByText("注文照会API", { exact: true }).isVisible(), true);
}

async function checkBatchWorkloadProfile(page) {
  const { input, job } = loadBatchFixture();
  input.jobs = [job("集計")];
  const config = page.locator("#configuration");
  if (await config.getAttribute("open") === null) await config.locator("summary").press("Enter");
  const editor = page.locator("#scenario-json");
  const apply = page.locator("#apply-input");
  await editor.fill(JSON.stringify(input));
  await apply.press("Enter");
  await page.locator("#run-status").filter({ hasText: /試算完了.*1 拠点/ }).waitFor();
  await page.locator("#workload-file").setInputFiles(workloadFile(workloadExample));
  await checkWorkloadEvidence(page);
  await page.locator("#recommendation").filter({ hasText: /^判定保留$/ }).waitFor();
  assert.match(await page.locator("#recommendation-reason").innerText(), /適用するServiceの拠点またはBatchジョブが未指定/);
  assert.match(await page.locator("#workload-evidence").innerText(), /バッチ計画での適用先\s+未設定/);

  const missingConditions = { ...workloadExample, simulation: { ...workloadExample.simulation, input_basis: {} } };
  await editor.fill(JSON.stringify({ ...input, workloadBinding: { siteId: "a" }, workloadProfile: missingConditions }));
  await apply.press("Enter");
  await page.locator("#recommendation").filter({ hasText: /^条件付き/ }).waitFor();
  assert.match(await page.locator("#recommendation-reason").innerText(), /計測条件が記録されていません/);
  assert.match(await page.locator("#workload-evidence").innerText(), /バッチ計画での適用先\s+Service a/);
}

async function checkDataPlacementInput(page) {
  const profile = JSON.parse(await page.locator("#profileText").inputValue());
  const table = profile.datasets.find((dataset) => dataset.table === "order_history");
  const tableName = "注文明細 &amp; 履歴";
  for (const query of profile.queries) query.tables = query.tables.map((name) => name === table.table ? tableName : name);
  table.table = tableName;
  const query = profile.queries.find(({ id }) => id === "Q4");
  query.id = "日次 &lt;集計&gt;";
  query.purpose = "売上 &amp; 受注の集計";
  for (const mart of profile.martCandidates) mart.queries = mart.queries.map((id) => id === "Q4" ? query.id : id);
  profile.martCandidates[0].name = "明細 &lt;日次&gt;";
  profile.martCandidates[0].id = "M1 &amp; 日次";
  profile.schema_version = "kakudo.workload-profile.v1";

  await page.locator("#trials").fill("100");
  await page.locator("#file").setInputFiles({ name: "data-placement.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(profile)) });
  for (const label of [tableName, query.id, query.purpose]) {
    await page.locator("#classTables").getByText(label, { exact: true }).waitFor();
  }
  assert.ok((await page.locator("#diagram svg").textContent()).includes(query.id));
  assert.ok((await page.locator("#martTable").textContent()).includes(profile.martCandidates[0].name));
  assert.ok((await page.locator("#summaryCards").textContent()).includes(profile.martCandidates[0].id));
  assert.equal(await page.locator("#loadCompare .bar.before").first().evaluate((bar) => bar.style.width), "100%");
  await page.locator("#runMap").press("Enter");
  await page.locator("#selectionMap table.heatmap").waitFor();
  return profile;
}

async function checkHostedDataPlacement(browser) {
  const app = createApp();
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  try {
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const response = await app(new Request(request.url(), { method: request.method() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.addInitScript(() => {
      window.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.cspViolations.push(event.violatedDirective));
    });
    const response = await page.goto(`${origin}/data-architecture/index.html`);
    assert.match(response.headers()["content-security-policy"], /default-src 'self'/);
    const profile = await checkDataPlacementInput(page);
    await page.locator("#splitComponent").selectOption("warehouse");
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#exportWorkload").click()]);
    const workload = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.equal(workload.schema_version, "kakudo.workload-profile.v1");
    assert.equal(workload.dataPlacement.component, "warehouse");
    assert.equal(workload.peakRps, null);

    const input = page.locator("#profileText");
    await input.fill(JSON.stringify({ ...profile, liveCapacityCpuSecPerDay: 0 }));
    await input.press("Tab");
    await page.locator("#summaryCards").getByText("適合構成なし", { exact: true }).waitFor();
    assert.equal(await page.locator("#exportWorkload").isVisible(), false);
    assert.equal(await page.locator("#diagram svg").count(), 0);

    const { schema_version } = profile;
    await input.fill(JSON.stringify({ schema_version, source: "workload-analysis", db: { qpsAtPeak: 42 } }));
    await input.press("Tab");
    assert.match(await page.locator("#profileSummary").innerText(), /テーブル別の datasets が必要.*クエリ別の queries が必要/);
    assert.equal(await page.locator("#summaryCards .kpi").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.cspViolations), []);

    await page.goto(`${origin}/cloud-architecture/index.html`);
    await page.getByRole("tab", { name: "JSON / YAML を読み込む" }).click();
    await page.locator("#file").setInputFiles({ name: download.suggestedFilename(), mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(workload)) });
    await page.locator(".profile-details summary").press("Enter");
    await page.locator("#profileSummary").filter({ hasText: "分離後の需要" }).waitFor();
    await page.locator("#summaryCards").getByText("判定保留", { exact: true }).waitFor();
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
}

async function checkHostedAnswerDetective(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  const requested = Promise.withResolvers();
  const releaseSearch = Promise.withResolvers();
  const sourceUrl = "https://example.org/flightless-birds";
  const facts = { aquatic: false, flight: false, heavy: true, longNeck: true };
  const candidate = {
    id: "web:ダチョウ", name: "ダチョウ", facts,
    sources: Object.fromEntries(Object.keys(facts).map((id) => [id, sourceUrl])),
    identification: { kind: "uniqueRecord", label: "資料の条件に合う鳥", sourceUrl,
      conditions: [{ attributeId: "heavy", value: true }, { attributeId: "longNeck", value: true }] },
  };
  let searchCount = 0;
  try {
    const search = async (query) => {
      searchCount += 1;
      requested.resolve(query);
      await releaseSearch.promise;
      return { candidates: [candidate], questions: [], searchCount: 1 };
    };
    const app = createApp({ origin, sdk: () => "installed", answerDetective: { search } });
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const response = await app(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(),
        body: request.postDataBuffer() ?? undefined }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const answers = page.getByRole("group", { name: "回答" });
    const respond = (label) => answers.getByRole("button", { name: label, exact: true }).press("Enter");
    await page.goto(`${origin}/answer-detective/index.html`);
    await page.getByText("Codex SDK · gpt-6-luna", { exact: true }).waitFor();
    for (const label of ["いいえ", "いいえ", "いいえ", "はい"]) await respond(label);
    assert.equal(await page.locator("#prompt-title").innerText(), "「イエネコ」ですか？");
    assert.equal(await page.locator("#question-step").innerText(), "答え合わせ");
    await respond("はい");
    assert.equal(await page.locator("#question-step").innerText(), "クリア！");
    assert.equal(searchCount, 0);

    await page.locator("#reset").press("Enter");
    for (const label of ["いいえ", "いいえ", "はい", "はい"]) await respond(label);
    assert.equal(await page.locator("#prompt-title").innerText(), "「キリン」ですか？");
    await respond("いいえ");
    await page.getByText("候補を調べています。", { exact: true }).waitFor();
    const query = await requested.promise;
    assert.deepEqual(query.rejectedNames, ["キリン"]);
    assert.equal(await answers.isVisible(), false);
    assert.equal(await page.locator("#undo").isDisabled(), true);
    await page.locator(".history summary").press("Enter");
    assert.equal(await page.locator("#history-list select").first().isDisabled(), true);
    await page.locator('#answer-actions [data-answer="no"]').evaluate((button) => button.click());
    assert.equal(await page.locator("#history-list li").count(), 5);
    assert.equal(await page.locator("#question-step").innerText(), "検索中");

    releaseSearch.resolve();
    await page.getByText("「ダチョウ」ですか？", { exact: true }).waitFor();
    assert.equal(await page.locator("#question-step").innerText(), "答え合わせ");
    await respond("はい");
    assert.equal(await page.locator("#question-step").innerText(), "クリア！");
    assert.equal(await page.locator("#prompt-title").innerText(), "ダチョウ");
    assert.equal(searchCount, 1);
  } finally {
    releaseSearch.resolve();
    await context.close();
  }
}

const requestedDemos = process.env.KAKUDO_DEMOS?.split(",") ?? demos.map(({ id }) => id);
const checkedDemos = demos.filter(({ id }) => requestedDemos.includes(id));
assert.equal(checkedDemos.length, new Set(requestedDemos).size, "KAKUDO_DEMOS contains an unknown demo");
test("Chromiumでデモの閲覧・キーボード操作・復旧を検証", { timeout: 125000 }, async () => {
  await mkdir(artifacts, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    for (const { id } of checkedDemos) {
      try {
        await page.setViewportSize({ width: 1440, height: 950 });
        await page.goto(pathToFileURL(join(root, id, "index.html")).href);
        await page.getByRole("heading", { level: 1 }).waitFor();
        await checkNavigation(page, id);
        await page.setViewportSize({ width: 390, height: 850 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, id);
        await checkNavigation(page, id);
        await checkCalculationHelp(page);
        await checkScenario(page, id);
        assert.deepEqual(pageErrors, [], id);
      } catch (error) {
        await page.screenshot({ path: join(artifacts, "chromium-" + id + ".png") }).catch(() => {});
        throw error;
      }
    }
    await context.close();
    if (requestedDemos.includes("answer-detective")) await checkHostedAnswerDetective(browser);
    if (requestedDemos.includes("fermi-estimation")) await checkHostedFermi(browser);
    if (requestedDemos.includes("workload-analysis")) await checkHostedWorkload(browser);
    if (requestedDemos.includes("data-architecture")) await checkHostedDataPlacement(browser);
  } finally {
    await browser.close();
  }
});
