"use strict";

const assert = require("node:assert/strict");
const { mkdir, readFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { chromium } = require("playwright");
const { demoGroups, demos } = require("../../examples/shared/demo-navigation.js");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { createApp: createAnswerDetectiveApp } = require("../../examples/answer-detective/serve.cjs");

const origin = "http://127.0.0.1:4178";
const root = resolve(__dirname, "../../examples");
const artifacts = join(__dirname, "artifacts");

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

async function checkHostedFermi(browser) {
  let service = "missing";
  let failure = { status: 401, text: "login fixture" };
  const diagnostics = [];
  const app = createApp({ sdk: () => service, reportFailure: (...event) => diagnostics.push(event),
    run: async ({ search, outputSchema }) => {
      if (failure) throw Object.assign(new Error(failure.text), { status: failure.status });
      if (outputSchema.properties.issue) return { finalResponse: JSON.stringify({ issue: null, lookups: [] }), queries: [] };
      if (search) return { finalResponse: JSON.stringify({ observation: null, rejection_reason: "資料がありません。" }), queries: [] };
      return { finalResponse: JSON.stringify(plan), queries: [] };
    } });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) return route.abort();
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
    await page.locator(".demo-nav summary").press("Enter");
    await page.getByRole("link", { name: /山岳捜索/ }).press("Enter");
    await page.getByRole("heading", { level: 1, name: "手がかりで変わる捜索計画" }).waitFor();
  } catch (error) {
    const page = context.pages()[0];
    if (page) await page.screenshot({ path: join(artifacts, "chromium-fermi-http.png") }).catch(() => {});
    throw error;
  } finally {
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
}

async function checkHostedWorkload(browser) {
  const id = "workload-analysis";
  const app = createApp({ workload: { pickDirectory: async () => join(root, id, "sample") } });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  let waiting = Promise.withResolvers();
  let release = Promise.withResolvers();
  let scans = 0;
  try {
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
    const coefficients = page.getByText("CPU・メモリ・DB・通信の仮定と試行設定", { exact: true });
    await coefficients.click();
    const calibrated = page.locator("#cpu_at_reference_ms-1");
    await page.locator("#cpu_at_reference_ms-2").fill("150");
    await calibrated.fill("99");
    await coefficients.click();
    await page.getByLabel("プリセット").selectOption("high");
    assert.equal(await calibrated.inputValue(), "99");
    await simulate.click();
    const high = await exportProfile();
    assert.ok(high.estimates.peak_cpu_cores.p90 > standard.estimates.peak_cpu_cores.p90);
    assert.ok(high.estimates.db_queries_per_day.p90 > standard.estimates.db_queries_per_day.p90);
    assert.equal(scans, 2);
    waiting = Promise.withResolvers();
    release = Promise.withResolvers();
    await scan.click();
    await waiting.promise;
    await page.getByRole("button", { name: "キャンセル" }).click();
    await page.getByText("スキャンをキャンセルしました。", { exact: true }).waitFor();
    release.resolve();
    assert.equal((await exportProfile()).estimates.peak_cpu_cores.p90, high.estimates.peak_cpu_cores.p90);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.getByRole("link", { name: "性能の事前推定・SLO評価", exact: true }).click();
    await page.waitForURL(`${origin}/performance-slo/index.html`);
    const profileFile = { name: "workload-profile.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(high)) };
    await page.locator("#profile-file").setInputFiles(profileFile);
    await page.getByText("sample", { exact: true }).waitFor();
    assert.equal(Number(await page.locator("#arrival-rps").inputValue()), high.peakRps);
    assert.equal(Number(await page.locator("#service-ms").inputValue()), high.elapsedSecondsPerRequest.base * 1000);
    await page.getByRole("img", { name: "負荷と p95 応答時間" }).waitFor();

    await page.goto(`${origin}/cloud-architecture/index.html`);
    await page.locator("#file").setInputFiles(profileFile);
    await page.locator("#profileSummary").filter({ hasText: "sample / 利用者" }).waitFor();
    assert.match(await page.locator("#profileSummary").innerText(), /workload-analysis/);
    assert.deepEqual(pageErrors, []);
  } catch (error) {
    const page = context.pages()[0];
    if (page) await page.screenshot({ path: join(artifacts, "chromium-workload-http.png") }).catch(() => {});
    throw error;
  } finally {
    release.resolve();
    await context.close();
  }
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
    await page.locator("#file").setInputFiles({ name: download.suggestedFilename(), mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(workload)) });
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
    const app = createAnswerDetectiveApp({ origin, sdk: () => "installed", search: async (query) => {
      searchCount += 1;
      requested.resolve(query);
      await releaseSearch.promise;
      return { candidates: [candidate], questions: [], searchCount: 1 };
    } });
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
