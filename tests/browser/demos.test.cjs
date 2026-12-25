"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { realpathSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { chromium } = require("playwright");
const { demoGroups, demos, allDemos } = require("../../examples/shared/demo-navigation.js");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { demoPython } = require("../../examples/shared/python-worker.cjs");
const { loadFixture: loadBatchFixture } = require("../../examples/global-batch-scheduling/test-fixture.cjs");
const { create: createIncident } = require("../../examples/incident-recovery/scenarios.js");

const origin = "http://127.0.0.1:4178";
const root = resolve(__dirname, "../../examples");
// Hosted pages read and write project records; keep them out of the developer's own records.
const records = require("node:fs").mkdtempSync(join(tmpdir(), "kakudo-records-browser-"));
process.env.KAKUDO_DATA_DIR = records;
test.after(() => rm(records, { recursive: true, force: true }));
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

async function checkClassroomReplay(page) {
  const replay = page.locator("#fluid-temperature");
  const stages = replay.locator("[data-fluid-stage]");
  const time = replay.getByRole("slider", { name: "時刻" });
  const period = replay.locator("#fluid-period");
  const ready = (second) => page.waitForFunction((expected) =>
    [...document.querySelectorAll("[data-fluid-stage]")].every((stage) => stage.dataset.timeSeconds === String(expected)), second);
  const playNext = () => page.evaluate(() => new Promise((resolve, reject) => {
    const scenes = [...document.querySelectorAll("[data-fluid-stage]")];
    const play = document.getElementById("fluid-play");
    const observer = new MutationObserver(() => {
      observer.disconnect();
      clearTimeout(timeout);
      play.click();
      resolve(scenes.map((scene) => Number(scene.dataset.timeSeconds)));
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error("再生時刻が進みませんでした"));
    }, 5000);
    observer.observe(scenes[0], { attributes: true, attributeFilter: ["data-time-seconds"] });
    play.click();
  }));
  await ready(30660);
  assert.match(await replay.locator("#fluid-condition").innerText(), /37 ℃.*09:00〜17:00/);
  assert.deepEqual(await replay.locator('[data-fluid-metric="energy"] td').allTextContents(), ["23.01 kWh", "23.21 kWh"]);
  assert.deepEqual(await replay.locator("[data-fluid-power]").allTextContents(), ["0.00 kW・冷房停止", "1.61 kW"]);
  if (await stages.first().getAttribute("data-renderer") === "three") {
    assert.equal(await stages.first().getAttribute("data-supply-lines"), "0");
    assert.ok(Number(await stages.last().getAttribute("data-supply-lines")) > 0);
  }
  const reading = replay.locator('[data-fluid-metric="temperature"] td');
  const firstReading = await reading.allTextContents();
  await replay.locator("#fluid-seat").selectOption("29");
  assert.notDeepEqual(await reading.allTextContents(), firstReading);
  assert.ok((await replay.locator('[data-fluid-metric="wind"] td').allTextContents()).every((value) => /^[\d.]+ m\/s$/.test(value)));
  await replay.getByRole("button", { name: "鉛直面", exact: true }).press("Enter");
  assert.equal(await stages.last().getAttribute("data-slice"), "vertical");
  await replay.getByRole("button", { name: "風", exact: true }).press("Enter");
  assert.equal(await stages.first().getAttribute("data-layer"), "flow");

  await time.press("Home");
  await ready(0);
  assert.deepEqual(await reading.allTextContents(), ["24.0 ℃", "24.0 ℃"]);
  assert.deepEqual(await playNext(), [60, 60]);
  await period.selectOption("day-5");
  await time.press("End");
  await ready(86400);
  assert.equal(await time.getAttribute("aria-valuetext"), "24:00");
  await time.press("ArrowLeft");
  await ready(86340);
  assert.deepEqual(await playNext(), [86400, 86400]);
  await replay.getByRole("button", { name: "15:00 午後", exact: true }).press("Enter");
  await ready(54000);
  assert.equal(await period.inputValue(), "day-5");
  assert.deepEqual(await replay.locator("[data-fluid-power]").allTextContents(), ["2.96 kW", "2.94 kW"]);
  assert.deepEqual(await playNext(), [54300, 54300]);
  await period.selectOption("day-10");
  await ready(54300);
  assert.deepEqual(await playNext(), [54900, 54900]);
  assert.equal(await stages.last().getAttribute("data-slice"), "vertical");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await replay.getByText("選択時刻の全座席", { exact: true }).press("Enter");
  const seat = replay.getByRole("button", { name: /^4列目・窓側から3番/ });
  await seat.press("Enter");
  assert.equal(await seat.getAttribute("aria-pressed"), "true");
  assert.equal(await replay.locator("#fluid-seat").inputValue(), "20");
  await period.selectOption("0");
  await ready(30599);
  await time.press("ArrowRight");
  await ready(30600);
  await time.press("ArrowRight");
  await ready(30601);
  assert.equal(await time.getAttribute("aria-valuetext"), "08:30:01");
  if (await stages.last().getAttribute("data-renderer") === "three") {
    assert.ok(Number(await stages.last().getAttribute("data-supply-lines")) > 0);
  }

  const position = await page.evaluate(() => {
    const uniform = Int16Array.from({ length: 24 }, (_, i) => i % 3 === 2 ? 500 : 0);
    const sample = ClassroomFlow.sampler([[0, 2], [0, 2], [0, 2]], 1000);
    const point = [0.5, 0.5, 0.5];
    ClassroomFlow.advance(sample, uniform, point, 2, [0, 0, 0], [0, 0, 0]);
    return point;
  });
  assert.deepEqual(position, [0.5, 0.5, 1.5]);

  const payload = await page.evaluate(() => JSON.stringify(window.classroomCoolingPresets[0]));
  await page.getByText("CLIの結果を読み込む", { exact: true }).press("Enter");
  await page.locator("#custom-file").setInputFiles({
    name: "classroom-v1.json", mimeType: "application/json", buffer: Buffer.from(payload),
  });
  await page.getByText("classroom-v1.json の条件を表示しています。", { exact: true }).waitFor();
  assert.equal(await stages.last().getAttribute("data-time"), "08:30:01");

  const fallback = await page.context().newPage();
  try {
    await fallback.addInitScript(() => {
      const create = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
        return kind === "webgl2" ? null : create.call(this, kind, ...options);
      };
    });
    await fallback.goto(page.url());
    await fallback.locator("#fluid-flat").waitFor({ state: "visible" });
    assert.equal(await fallback.locator("#fluid-render-mode").innerText(), "2Dでは矢印が風向を表示");
    await fallback.locator("#fluid-time").press("Home");
    await fallback.waitForFunction(() => document.getElementById("fluid-scene-early").dataset.timeSeconds === "0");
    assert.equal(await fallback.locator("#fluid-clock").innerText(), "00:00");
    assert.equal(await fallback.locator("#fluid-flat").evaluate((canvas) => {
      const context = canvas.getContext("2d");
      return context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3] === 255;
    }), true);
  } finally {
    await fallback.close();
  }
}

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
    const floor = page.locator("#packing-show-floor");
    const three = page.locator("#packing-show-3d");
    await floor.press("Enter");
    assert.equal(await floor.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#packing-floor").isVisible(), true);
    if (await three.isEnabled()) {
      await three.press("Enter");
      assert.equal(await three.getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator("#packing-3d").isVisible(), true);
    }
    await page.locator("#securing-positions summary").press("Enter");
    const equipment = page.getByRole("region", { name: "荷締め具の取付位置" });
    await equipment.waitFor();
    assert.ok(await equipment.locator("tbody tr").count() > 0);

    const quick = page.getByRole("group", { name: "出荷条件を変えて試す" });
    const slots = quick.getByRole("button", { name: "コンテナを1本に絞る" });
    const comparison = page.locator("#quick-comparison");
    const comparedValues = comparison.locator("dd");
    const containerOptions = page.locator("#container-selector option");
    const drawnPackages = page.locator("#drawing .crate:not(.gear)");
    await floor.press("Enter");
    await slots.press("Enter");
    assert.equal(await slots.getAttribute("aria-pressed"), "true");
    assert.match(await page.locator("#quick-change").innerText(), /アメリカ.*予約枠 3本 → 20 ft 標準 1本/);
    assert.deepEqual(await comparedValues.allTextContents(), ["2 → 1 本", "129 → 37 梱包", "0 → 2,306 個", "0 → 3,670 個"]);
    assert.deepEqual(await containerOptions.allTextContents(), ["US-01 · 20GP"]);
    assert.equal(await drawnPackages.count(), 37);

    await quick.getByRole("button", { name: "搬入締切を3日早める" }).press("Enter");
    assert.match(await page.locator("#route-description").innerText(), /搬入締切 D\+3/);
    assert.deepEqual(await containerOptions.allTextContents(), ["US-01 · 40GP"]);
    assert.equal(await drawnPackages.count(), 38);

    await quick.getByRole("button", { name: "希望数を2割増やす" }).press("Enter");
    assert.match(await page.locator("#route-description").innerText(), /搬入締切 D\+6/);
    assert.deepEqual(await comparedValues.allTextContents(), ["2 → 3 本", "129 → 151 梱包", "0 → 0 個", "0 → 560 個"]);
    assert.equal(await drawnPackages.count(), 62);

    await page.getByRole("button", { name: /^タイ.*レムチャバン/ }).press("Enter");
    await quick.getByRole("button", { name: "搬入締切を3日早める" }).press("Enter");
    assert.equal(await page.locator("#no-containers").isVisible(), true);
    await quick.getByRole("button", { name: "元の条件" }).press("Enter");
    assert.equal(await comparison.isVisible(), false);
    assert.equal(await page.locator("#preset").inputValue(), "standard");
    assert.equal(await containerOptions.count(), 2);
    await page.getByRole("button", { name: /^アメリカ.*ロサンゼルス/ }).press("Enter");

    await page.locator("#open-inventory").press("Enter");
    const table = page.getByRole("region", { name: "現地工場の品目別在庫と不足日" });
    await table.waitFor();
    assert.equal(await table.locator("tbody tr").count(), 20);
    await table.focus();
    assert.equal(await table.evaluate((element) => element === document.activeElement), true);
    const readiness = page.locator("#readiness-result");
    const cutoff = page.locator("#readiness-cutoff");
    const inbound = page.getByRole("region", { name: "仕向地の荷揃いに関係する国内便" });
    assert.match(await cutoff.innerText(), /締切 D\+6.*129梱包/);
    const shownUS = { estimate: await readiness.innerText(), loads: await inbound.locator("tbody tr").count() };
    await page.locator("#inventory-destination").selectOption("3");
    assert.match(await cutoff.innerText(), /締切 D\+5.*89梱包/);
    const shownTH = { estimate: await readiness.innerText(), loads: await inbound.locator("tbody tr").count() };
    await page.locator("#show-replenishment").press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "replenishment-panel");

    await page.locator("#tab-shipping").press("Enter");
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-result").press("Enter")]);
    const saved = JSON.parse(await readFile(await download.path(), "utf8"));
    const riskPercent = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
    for (const [index, shown] of [[0, shownUS], [3, shownTH]]) {
      const { readiness: exported, demand } = saved.result.destinations[index];
      assert.equal(exported.cutoffDay, index === 0 ? 6 : 5);
      assert.equal(exported.packages, demand.reduce((total, item) => total + item.packages, 0));
      assert.ok(shown.loads > 1);
      assert.equal(shown.loads, exported.loads.length);
      assert.equal(new Set(exported.loads.map(({ id }) => id)).size, shown.loads);
      assert.ok(shown.estimate.includes(`${riskPercent.format(exported.bounds.lower)}〜${riskPercent.format(exported.bounds.upper)}`));
    }

    await page.locator("#preset").selectOption("limited");
    await page.locator("#open-inventory").press("Enter");
    await page.locator("#inventory-destination").selectOption("0");
    assert.match(await page.locator("#readiness-shortfall").innerText(), /最低必要量が [0-9,]+個不足/);
    assert.match(await readiness.innerText(), /積付け済みの全梱包/);

    const { conditions } = saved;
    conditions.destinations[0].slots = Object.fromEntries(Object.keys(conditions.destinations[0].slots).map((key) => [key, 0]));
    conditions.domestic.onTimePct = 0;
    conditions.history = { source: "試験用・学習実績なし", records: [] };
    await page.locator("#tab-settings").press("Enter");
    await page.locator("#settings-file").setInputFiles({
      name: "readiness.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(conditions)),
    });
    await page.waitForFunction(() => document.getElementById("preset").value === "custom");
    await page.locator("#calculate").press("Enter");
    await page.locator("#open-inventory").press("Enter");
    await page.locator("#inventory-destination").selectOption("0");
    assert.match(await readiness.innerText(), /未判定.*割り当てられた国内便がありません/);
    await page.locator("#inventory-destination").selectOption("1");
    assert.match(await readiness.innerText(), /未判定.*遅延分布を推定できない/);
  } else if (id === "warehouse-picking") {
    const policies = page.locator("#policy-picker");
    const adaptive = policies.getByRole("button", { name: "締切・混雑で直送", exact: true });
    const fixed = policies.getByRole("button", { name: "固定順の直送", exact: true });
    const recalculate = page.getByRole("button", { name: "再計算", exact: true });
    assert.equal(await policies.getByRole("button").count(), 4);
    assert.equal(await page.locator("#comparison-rows tr").count(), 4);
    assert.equal(await adaptive.getAttribute("aria-pressed"), "true");

    await page.setViewportSize({ width: 1440, height: 950 });
    await page.locator("#shelf").selectOption("S12");
    const stockRow = await page.locator("#shelf-stock tr").first().elementHandle();
    await page.locator("#replay-time").fill("4");
    assert.equal(await stockRow.evaluate(row => row.isConnected), true);
    await stockRow.dispose();

    await page.locator("#scenario").selectOption("s07");
    assert.match(await page.locator("#applied-settings").innerText(), /通常運用/);
    await recalculate.press("Enter");
    assert.match(await page.locator("#applied-settings").innerText(), /S07.*ロボット 1台.*15秒/);
    assert.match(await page.locator("#reason").innerText(), /補充 → ピック.*1分.*1分05秒/);
    const bStock = page.locator("#shelf-stock tr").filter({ has: page.getByRole("rowheader", { name: "B", exact: true }) });
    assert.deepEqual(await bStock.locator("td").allTextContents(), ["0", "0", "1"]);
    await page.locator("#replay-time").fill("25");
    assert.deepEqual(await bStock.locator("td").allTextContents(), ["1", "1", "0"]);

    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, id);
    await page.locator("#replenishment-ready").fill("18");
    await recalculate.press("Enter");
    assert.match(await page.locator("#reason").innerText(), /急ぎをピック.*40秒.*17秒.*41秒/);
    assert.equal(await page.locator("#clock").innerText(), "00:00");
    await page.getByRole("button", { name: "次のイベント", exact: true }).press("Enter");
    assert.equal(await page.locator("#clock").innerText(), "00:12");
    await fixed.press("Enter");
    assert.equal(await page.locator("#clock").innerText(), "00:12");
    assert.equal(await page.locator("#shelf").inputValue(), "S07");
    assert.match(await page.locator('#comparison-rows [data-policy="fixed"]').innerText(), /50%/);

    await page.locator("#robots").fill("0");
    await recalculate.press("Enter");
    assert.match(await page.getByRole("alert").innerText(), /ロボット台数/);
    assert.equal(await page.locator("#robots").getAttribute("aria-invalid"), "true");
    assert.match(await page.locator("#applied-settings").innerText(), /ロボット 1台.*18秒/);
    assert.equal(await page.locator("#clock").innerText(), "00:12");
    await page.locator("#robots").fill("1");
    assert.equal(await page.getByRole("alert").isVisible(), false);
    assert.equal(await page.locator("#robots").getAttribute("aria-invalid"), null);
    await recalculate.press("Enter");
    assert.equal(await page.getByRole("alert").isVisible(), false);
    assert.equal(await page.locator("#clock").innerText(), "00:00");

    await page.locator("#scenario").selectOption("twoShelves");
    await recalculate.press("Enter");
    await page.locator("#shelf").selectOption("S08");
    await adaptive.press("Enter");
    assert.equal(await page.locator("#shelf").inputValue(), "S08");
    assert.match(await page.locator('#comparison-rows [data-policy="adaptive"] td[data-label="棚の呼び出し"]').innerText(), /^2回$/);
    await policies.getByRole("button", { name: "補充先も選ぶ", exact: true }).press("Enter");
    assert.equal(await page.locator("#shelf").inputValue(), "S08");
    assert.match(await page.locator('#comparison-rows [data-policy="placement"] td[data-label="棚の呼び出し"]').innerText(), /^1回$/);
    await page.locator("#replay-time").fill("120");
    assert.equal(await page.locator("#playback-state").innerText(), "試算終了");
    assert.equal(await page.getByRole("button", { name: "次のイベント", exact: true }).isEnabled(), false);
    await page.getByRole("button", { name: "再生", exact: true }).press("Enter");
    await page.waitForFunction(() => Number(document.getElementById("replay-time").value) > 0);
    await page.getByRole("button", { name: "一時停止", exact: true }).press("Enter");
    assert.equal(await page.locator("#playback-state").innerText(), "一時停止");

    await page.locator("#scenario").selectOption("traffic");
    await recalculate.press("Enter");
    await adaptive.press("Enter");
    const traffic = page.getByRole("checkbox", { name: "通路を予約して渋滞を避ける" });
    assert.equal(await traffic.isChecked(), true);
    assert.match(await page.locator("#applied-settings").innerText(), /向かい合う2台.*通路予約/);
    assert.equal(await page.locator("#shelf").inputValue(), "S08");
    const aisleMetric = page.locator('#comparison-rows [data-policy="adaptive"] td[data-label="通路待ち"]');
    assert.match(await aisleMetric.innerText(), /1秒\s*迂回 1回/);
    await page.locator("#replay-time").fill("25");
    assert.equal(await page.locator("#shelf-state").innerText(), "通路待ち");
    assert.match(await page.locator("#live-counts").innerText(), /通路待ち 1台/);
    assert.match(await page.locator("#shelf-history").innerText(), /迂回して移動.*通路が空くまで1秒待機/s);
    await page.locator("#replay-time").press("ArrowRight");
    assert.equal(await page.locator("#shelf-state").innerText(), "搬送中");
    assert.match(await page.locator("#live-counts").innerText(), /通路待ち 0台/);

    await traffic.press("Space");
    assert.match(await page.locator("#applied-settings").innerText(), /通路予約/);
    await recalculate.press("Enter");
    assert.match(await page.locator("#applied-settings").innerText(), /最短経路/);
    assert.equal(await aisleMetric.innerText(), "集計対象外");
    assert.equal(await page.locator("#shelf").inputValue(), "S08");
    assert.doesNotMatch(await page.locator("#shelf-history").innerText(), /迂回/);
  } else if (id === "production-line") {
    const title = page.locator("#stations h3");
    assert.deepEqual(await title.allTextContents(), ["切断", "加工", "熱処理", "組み立て", "検査"]);
    assert.equal(await page.locator("#comparison-rows tr").count(), 4);
    assert.equal(await page.locator("[data-constraint=true] h3").innerText(), "熱処理");
    const search = page.getByRole("button", { name: "投入ルール探索", exact: true });
    const combined = page.getByRole("button", { name: "休憩込み改善案をラインに表示", exact: true });
    assert.equal(await search.getAttribute("aria-pressed"), "true");
    assert.match(await page.locator("#comparison-schedule").innerText(), /炉担当は同時休憩/);
    assert.equal(await page.locator("#common-rest-plan dd").count(), 6);
    assert.equal(await page.locator("#review-rows tr").count(), 4);
    assert.match(await page.locator("#proposal-rotation").innerText(), /納期内 45 → 52 個、炉の担当待ち 34 → 0 分/);
    await combined.press("Enter");
    assert.equal(await combined.getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => document.activeElement.id), "line-title");
    assert.match(await page.locator("#kpi-on-time").innerText(), /52 \/ 52/);
    assert.equal(await page.locator("#delivery-checks [data-met=true]").count(), 4);
    assert.match(await page.locator("#proposal-score").innerText(), /10試行中10試行/);
    assert.match(await page.locator("#dbr-explainer").innerText(), /ドラム・バッファ・ロープ/);
    assert.equal(await page.locator("#crew-rows .crew-row").count(), 7);
    assert.match(await page.locator("#crew-summary").innerText(), /6 名・実働 各7時間15分/);
    await page.getByRole("button", { name: "次の変化へ" }).press("Enter");
    assert.notEqual(await page.locator("#clock").innerText(), "08:00");
    assert.equal(await page.locator("#moving-count").innerText(), "1");
    assert.equal(await page.locator(".transfer:visible span").count(), 1);
    await page.getByRole("button", { name: "12:15へ" }).press("Enter");
    assert.equal(await page.locator("#clock").innerText(), "12:15");
    assert.equal(await page.locator('[data-worker="heat-a"] .crew-status').innerText(), "休憩中");
    assert.notEqual(await page.locator('[data-worker="heat-b"] .crew-status').innerText(), "休憩中");
    await page.getByRole("button", { name: "DBR", exact: true }).press("Enter");
    assert.match(await page.locator("#dbr-explainer").innerText(), /稼働予定をドラム/);
    assert.equal(await page.locator('[data-worker="heat-b"] .crew-status').innerText(), "休憩中");
    const dbrMetrics = page.locator("#comparison-rows tr").filter({ has: page.getByRole("rowheader", { name: "DBR", exact: true }) });
    assert.equal(await dbrMetrics.locator("td").nth(2).innerText(), "48");
    assert.equal(await dbrMetrics.locator("td").last().innerText(), "34");
    assert.match(await page.locator("#kpi-on-time").innerText(), /48 \/ 52/);
    await page.getByRole("slider", { name: "再生位置" }).press("End");
    assert.equal(await page.locator("#clock").innerText(), "16:30");
    assert.equal(await page.locator("#finished").innerText(), "51");
    await combined.press("Enter");
    assert.equal(await page.locator("#clock").innerText(), "16:30");
    assert.equal(await page.locator("#finished").innerText(), "52");
    await page.getByRole("button", { name: "もう一度" }).press("Enter");
    await page.waitForFunction(() => !["08:00", "16:30"].includes(document.getElementById("clock").textContent));
    await page.getByRole("button", { name: "一時停止" }).press("Enter");
    await page.locator("#breaks").selectOption("staggered");
    await page.locator("#equipment-details summary").press("Enter");
    await page.locator('input[name="process-1"]').fill("10");
    await page.getByRole("button", { name: "4方式を再計算" }).press("Enter");
    await page.getByRole("status").getByText("4方式を再計算しました。").waitFor();
    assert.equal(await page.locator("[data-constraint=true] h3").innerText(), "加工");
    await page.getByRole("button", { name: "全力生産", exact: true }).press("Enter");
    assert.match(await page.locator('[data-worker="cut"] .crew-name').getAttribute("title"), /11:30–12:15/);
    await page.getByRole("combobox", { name: "推移の指標" }).selectOption("good");
    assert.equal(await page.getByRole("img", { name: "4方式の良品完成数の推移と再生位置" }).count(), 1);
    await page.evaluate(() => {
      document.getElementById("recalculate").click();
      const demand = document.getElementById("demand");
      demand.value = "20";
      demand.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.getByRole("status").getByText("計算開始後に条件が変更されました。再計算で反映します。").waitFor();
    assert.match(await page.locator("#kpi-on-time").innerText(), /\/ 52/);
    assert.match(await page.locator("#deadlines").innerText(), /^10:00 3 個/);
    await page.getByRole("button", { name: "4方式を再計算" }).press("Enter");
    await page.getByRole("status").getByText("4方式を再計算しました。").waitFor();
    assert.match(await page.locator("#kpi-on-time").innerText(), /\/ 20/);
    assert.equal(await page.evaluate(() => document.activeElement.id), "recalculate");
    await page.locator("#breaks").selectOption("together");
    await page.locator('input[name="process-0"]').fill("45");
    await page.locator('input[name="process-1"]').fill("45");
    await page.locator('input[name="process-2"]').fill("36");
    await page.locator('input[name="lot"]').fill("8");
    await page.getByText("かんばん・DBR・ばらつき", { exact: true }).press("Enter");
    await page.locator('input[name="variation"]').fill("0");
    await page.locator('input[name="cards"]').fill("10");
    await page.getByRole("button", { name: "4方式を再計算" }).press("Enter");
    await page.getByRole("status").getByText("4方式を再計算しました。").waitFor();
    await page.getByRole("slider", { name: "再生位置" }).press("End");
    assert.equal(await page.locator('[data-machine="heat"] .station-status').innerText(), "終業までに完了不可");
    assert.equal(await page.locator('[data-machine="heat"] .station-stock strong').innerText(), "8");

    await page.getByRole("button", { name: "初期条件", exact: true }).press("Enter");
    await page.getByRole("status").getByText("4方式を再計算しました。").waitFor();
    await page.locator("#furnaceBreaks").selectOption("rotation");
    await page.getByRole("button", { name: "4方式を再計算" }).press("Enter");
    await page.getByRole("status").getByText("4方式を再計算しました。").waitFor();
    assert.match(await page.locator("#comparison-schedule").innerText(), /炉担当は交代休憩/);
    assert.equal(await dbrMetrics.locator("td").nth(2).innerText(), "51");
    assert.equal(await dbrMetrics.locator("td").last().innerText(), "0");
    for (const name of ["全力生産", "かんばん", "DBR", "投入ルール探索"]) {
      await page.getByRole("button", { name, exact: true }).press("Enter");
      await page.getByRole("button", { name: "12:15へ" }).press("Enter");
      assert.equal(await page.locator('[data-worker="heat-a"] .crew-status').innerText(), "休憩中");
      assert.notEqual(await page.locator('[data-worker="heat-b"] .crew-status').innerText(), "休憩中");
    }
    await page.getByRole("button", { name: "DBR", exact: true }).press("Enter");
    assert.match(await page.locator("#kpi-on-time").innerText(), /51 \/ 52/);
  } else if (id === "classroom-cooling") {
    await page.locator('[data-case="limit"]').press("Enter");
    assert.match(await page.locator("#room-status").innerText(), /範囲外/);
    await page.getByRole("status").filter({ hasText: "室温範囲を保てません" }).waitFor();
    await checkClassroomReplay(page);
  } else if (id === "mountain-search") {
    await page.locator("#place").press("Enter");
    assert.equal(await page.locator("#map").evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await page.locator("#estimate-result").waitFor({ state: "visible" });
    assert.match(await page.locator("#estimate-chance").innerText(), /\d+%/);

    const play = page.locator("#play");
    const time = page.locator("#time-readout");
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(60_000);
    await play.press("Enter");
    assert.equal(await play.innerText(), "一時停止");
    await page.clock.runFor(250);
    assert.equal(await time.innerText(), "1分");
    await play.press("Enter");
    assert.equal(await play.innerText(), "再生");
    await page.clock.runFor(500);
    assert.equal(await time.innerText(), "1分");
    await play.press("Enter");
    await page.clock.runFor(250);
    assert.equal(await time.innerText(), "2分");
  } else if (id === "semantic-integration") {
    assert.match(await page.locator(".choice.current").innerText(), /81.14点[\s\S]*未校正/);
    assert.match(await page.locator(".choice").nth(1).innerText(), /81.12点/);
    assert.match(await page.locator(".choice.current").innerText(), /基礎点 65.14 .*加点 16.00/);
    await page.locator(".choice.current summary").filter({ hasText: "取得元の値" }).click();
    assert.match(await page.locator(".choice.current").innerText(), /pieces_per_box.*12、6/);
    for (const [mode, threshold] of [["coverage", "90"], ["precision", "99"], ["balanced", "95"]]) {
      await page.locator(`[data-policy="${mode}"]`).press("Enter");
      assert.equal(await page.locator("#confidence-threshold").inputValue(), threshold);
    }
    await page.locator('[data-subtab="flow"]').click();
    await page.locator("#flow-arch-select").selectOption("direct");
    assert.match(await page.locator("#panel-flow").innerText(), /NOT_EXECUTABLE/);
    await page.locator('[data-subtab="mapping"]').click();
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
        if (view === "flow" && scenario === "bidirectional") {
          await page.locator("#hub-scenario-select").selectOption("partial_shipment_completion");
          assert.match(await page.locator("#panel-flow").innerText(), /出荷 43個 · 未出荷 5個[\s\S]*出荷 5個 · 未出荷 0個/);
          await page.locator('[data-flow-topo="direct_mesh"]').click();
          assert.match(await page.locator("#panel-flow").innerText(), /この構成の実行記録はありません/);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${scenario} / ${view}`);
      }
    }
  } else if (id === "data-architecture") {
    await checkDataPlacementInput(page);
    await checkCacheFreshness(page);
  } else if (id === "information-value-optimization") {
    const graph = page.getByRole("region", { name: "調査計画の分岐図" });
    const form = page.locator("#record-form");
    const update = form.getByRole("button", { name: "結果を記録して更新" });
    const planStatus = page.locator("#path-status");
    const importPlan = (name, data) => page.locator("#import-file").setInputFiles({
      name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)),
    });
    const savePlan = async () => {
      const [download] = await Promise.all([
        page.waitForEvent("download"), page.getByRole("button", { name: "計画を保存" }).click(),
      ]);
      return JSON.parse(await readFile(await download.path(), "utf8"));
    };
    const fillEvidence = async (document, location) => {
      await form.getByLabel("根拠資料", { exact: true }).fill(document);
      await form.getByLabel("該当箇所").fill(location);
    };

    await graph.getByRole("button", { name: "結果を入力", exact: true }).press("Enter");
    assert.equal(await form.getByRole("radio", { name: "要件内" }).evaluate(input => input === document.activeElement), true);
    await form.getByRole("radio", { name: "要件外" }).check();
    assert.match(await page.locator("#preview-content").innerText(), /構成案Aで決定.*移行PoCを見送り/s);
    assert.equal(await graph.locator('.iv-branch[data-state="preview"]').count(), 1);
    await update.click();
    assert.equal(await planStatus.isVisible(), false);
    assert.equal(await graph.locator('.iv-node[data-state="recorded"]').count(), 0);

    await form.getByRole("radio", { name: "要件内" }).check();
    assert.match(await page.locator("#preview-content").innerText(), /移行PoCに進む/);
    await form.getByLabel("実際にかかった日数").fill("2");
    assert.match(await page.locator("#preview-content").innerText(), /構成案Aで決定/);
    await form.getByLabel("実際にかかった日数").fill("1");
    await fillEvidence("負荷計測レポート", "p.4");
    await update.click();
    assert.equal(await planStatus.innerText(), "要件内を記録しました");
    assert.equal(await graph.locator('.iv-node[data-state="recorded"] strong').innerText(), "負荷ログ確認");
    assert.match(await graph.locator('.iv-branch[data-state="closed"]').innerText(), /要件外.*構成案A/s);
    assert.equal(await graph.locator(".iv-node[aria-current=step] strong").innerText(), "移行PoC");
    assert.equal(await page.locator("#path-source").innerText(), "負荷計測レポート p.4");
    assert.match(await page.locator("#path-overview").innerText(), /30万円.*4日/s);
    await page.getByRole("button", { name: "移行PoCに進む" }).press("Enter");
    assert.equal(await form.getByLabel("実際にかかった日数").inputValue(), "4");
    await form.getByRole("radio", { name: "合格", exact: true }).check();
    await fillEvidence("PoC実施記録", "結果一覧");
    await update.click();
    assert.equal(await graph.locator('.iv-node[data-state="recorded"]').count(), 2);
    await page.getByRole("button", { name: "構成案Bで決定" }).click();
    assert.equal(await planStatus.innerText(), "構成案Bで決定しました");

    await page.setViewportSize({ width: 320, height: 850 });
    await page.reload();
    await form.getByRole("radio", { name: "要件外" }).check();
    await fillEvidence("負荷計測レポート", "p.4");
    await update.click();
    assert.equal(await planStatus.innerText(), "要件外を記録しました");
    assert.match(await graph.locator('.iv-branch[data-state="closed"]').innerText(), /要件内.*移行PoC/s);
    assert.equal(await page.getByRole("button", { name: "移行PoCに進む" }).isVisible(), false);
    await page.getByRole("button", { name: "構成案Aで決定" }).press("Enter");
    assert.equal(await planStatus.innerText(), "構成案Aで決定しました");
    const decision = await savePlan();
    assert.deepEqual(decision.decision, { actionId: "A" });
    assert.equal(decision.observations.length, 1);
    await importPlan("decision.json", decision);
    await page.getByRole("status").filter({ hasText: "decision.json を読み込みました" }).waitFor();
    assert.equal(await planStatus.innerText(), "構成案Aで決定しました");
    assert.equal(await graph.locator('.iv-node[data-state="decided"] strong').innerText(), "構成案A");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const openComparison = page.getByRole("button", { name: "比較条件", exact: true });
    const comparison = page.getByRole("dialog", { name: "比較条件・調査候補" });
    const closeComparison = comparison.getByRole("button", { name: "閉じる", exact: true });
    const recommendation = comparison.locator("#recommendation");
    await openComparison.press("Enter");
    await comparison.waitFor();
    await page.keyboard.press("Escape");
    await comparison.waitFor({ state: "hidden" });
    assert.equal(await openComparison.evaluate(button => button === document.activeElement), true);
    await page.locator("#case-select").selectOption("infrastructure");
    await openComparison.press("Enter");
    assert.equal(await recommendation.innerText(), "負荷 PoC");
    assert.equal(await page.locator("#total-cost").innerText(), "722万円");
    assert.equal(await page.locator("#measure-picker").isVisible(), false);
    assert.match(await page.locator("#study-list").innerText(), /\+78万円/);
    await page.getByLabel("調査費（万円）", { exact: true }).fill("50");
    assert.equal(await recommendation.innerText(), "既存ログを確認");
    await page.locator('[data-study="logs"]').press("Enter");
    await page.getByLabel("調査費（万円）", { exact: true }).fill("100");
    await page.locator('[data-study="poc"]').press("Enter");
    await page.getByLabel("調査費（万円）", { exact: true }).fill("108");
    assert.equal(await recommendation.innerText(), "今決める · 構成案A");
    await closeComparison.press("Enter");

    await page.locator("#case-select").selectOption("orderShipping");
    await openComparison.press("Enter");
    assert.match(await page.locator("#measure-summary").innerText(), /E-007.*7時間.*D-004/);
    assert.equal(await recommendation.innerText(), "試作記録を照合");
    await closeComparison.press("Enter");
    assert.equal(await form.locator('input[name="outcome"]:checked').count(), 0);
    await form.getByRole("radio", { name: "7時間超と判定", exact: true }).check();
    await page.getByLabel("根拠資料", { exact: true }).fill("試作記録");
    await page.getByLabel("該当箇所", { exact: true }).fill("記録行8");
    await page.locator("#measurement-detail > summary").press("Enter");
    await page.getByLabel("実測値（時間）", { exact: true }).fill("8");
    await page.getByLabel("記録者", { exact: true }).fill("設計担当");
    await page.getByLabel("記録日", { exact: true }).fill("2026-12-07");
    await update.click();
    await openComparison.press("Enter");
    assert.equal(await recommendation.innerText(), "今決める · 出荷窓口側の配送先");
    assert.equal(await page.locator("#total-cost-label").innerText(), "これからの期待費用");
    await closeComparison.press("Enter");
    assert.match(await page.locator("#history-list").innerText(), /注文担当側の配送先 → 出荷窓口側の配送先/);

    const [measurement] = await Promise.all([
      page.waitForEvent("download"), page.getByRole("button", { name: "実測JSONを保存" }).click(),
    ]);
    const measured = JSON.parse(await readFile(await measurement.path(), "utf8"));
    assert.equal(measured.estimate_id, "E-007");
    assert.deepEqual(measured.measurement, { value: 8, unit: "時間" });
    await importPlan("plan.json", await savePlan());
    await page.getByRole("status").filter({ hasText: "plan.json を読み込みました" }).waitFor();
    await openComparison.press("Enter");
    assert.equal(await recommendation.innerText(), "今決める · 出荷窓口側の配送先");
    await closeComparison.press("Enter");
    assert.equal(await page.locator("#history-list li").count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const { infrastructure } = require("../../examples/information-value-optimization/scenarios.js");
    const wide = infrastructure();
    wide.unit = "円";
    wide.states[0].probability = 1 / 3;
    wide.states[1].probability = 2 / 3;
    wide.states.forEach(state => { state.costs = state.costs.map(amount => amount * 100_000_000); });
    await page.setViewportSize({ width: 320, height: 850 });
    await importPlan("wide-values.json", wide);
    await page.getByRole("status").filter({ hasText: "wide-values.json を読み込みました" }).waitFor();
    await openComparison.press("Enter");
    const scrollArea = page.getByRole("region", { name: "結果と期待費用" });
    assert.equal(await scrollArea.evaluate(element => element.scrollWidth > element.clientWidth), true);
    assert.equal(await scrollArea.locator("tbody th[scope=row]").count(), 2);
    await page.locator("#plan-assumptions summary").press("Enter");
    const probability = Number(await page.locator("[data-prior='0']").inputValue()) / 100;
    assert.ok(Math.abs(probability - 1 / 3) < 1e-12);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await closeComparison.press("Enter");

    await importPlan("invalid.json", { ...wide, title: "無効な計画",
      checks: [{ id: "Q-001", question: "確認事項", contact: "担当", fallback: { toString: null, valueOf: null } }] });
    await page.getByRole("alert").filter({ hasText: "採用条件と観測の記録" }).waitFor();
    assert.equal(await page.locator("#case-title").innerText(), "インフラ構成の選定");

    for (const [preset, chosen] of [["deliveryCapacity", "自社便"], ["inspection", "目視と自動の併用"]]) {
      await page.locator("#case-select").selectOption(preset);
      assert.equal(await graph.locator('.iv-node[data-state="recorded"]').count(), 3);
      assert.equal(await graph.locator('.iv-node[data-state="decided"] strong').innerText(), chosen);
      assert.equal(await page.locator("#history-list li").count(), 3);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }

    await page.getByRole("button", { name: "新規計画" }).press("Enter");
    const title = comparison.getByLabel("課題名");
    assert.equal(await title.evaluate(input => input === document.activeElement), true);
    await title.fill("検査業務の委託先を決める");
    await closeComparison.click();
    const draft = await savePlan();
    assert.equal(draft.title, "検査業務の委託先を決める");
    assert.deepEqual(draft.states[0].costs, [null, null]);
    await importPlan("新規計画.json", draft);
    await page.getByRole("status").filter({ hasText: "新規計画.json を読み込みました" }).waitFor();
    await openComparison.press("Enter");

    await comparison.getByRole("button", { name: "案を追加" }).click();
    const actionNames = ["内製", "委託", "併用"];
    for (const [index, name] of actionNames.entries()) await comparison.getByLabel(`案${index + 1}の名前`).fill(name);
    await comparison.getByRole("button", { name: "調査を追加" }).click();
    await comparison.getByLabel("調査名", { exact: true }).fill("試作を照合");
    await comparison.getByRole("button", { name: "状態を追加" }).click();
    await comparison.getByRole("button", { name: "状態を追加" }).click();
    await comparison.getByRole("button", { name: "状態4を外す" }).click();
    assert.equal(await comparison.locator("#likelihood-table tbody tr").count(), 3);

    const costs = [[100, 50, 110], [100, 180, 110], [100, 240, 85]];
    for (const [state, probability] of [50, 30, 20].entries()) {
      await comparison.locator(`[data-prior="${state}"]`).fill(String(probability));
      for (const [action, cost] of costs[state].entries()) {
        await comparison.locator(`[data-cost-state="${state}"][data-cost-action="${action}"]`).fill(String(cost));
      }
    }
    await comparison.getByLabel("状態確率の根拠").fill("過去10件の分布");
    await comparison.getByLabel("調査費（万円）", { exact: true }).fill("4");
    await comparison.getByLabel("調査日数（日）").fill("1");
    await comparison.getByLabel("情報源名").fill("試作報告");
    await comparison.getByLabel("判定の根拠").fill("代表条件で記録した結果");
    for (const [state, first] of [90, 5, 5].entries()) {
      await comparison.locator(`[data-state="${state}"][data-outcome="0"]`).fill(String(first));
      await comparison.locator(`[data-state="${state}"][data-outcome="1"]`).fill(String(95 - first));
    }
    assert.equal(await recommendation.innerText(), "試作を照合");
    await comparison.getByRole("button", { name: "この調査の結果を入力" }).press("Enter");
    await comparison.waitFor({ state: "hidden" });
    await form.getByRole("radio", { name: "見込み内" }).check();
    await fillEvidence("試作報告", "初回結果");
    await update.click();
    await page.getByRole("button", { name: "委託で決定" }).click();
    const authored = await savePlan();
    assert.deepEqual(authored.actions.map(action => action.label), actionNames);
    assert.deepEqual(authored.states.map(state => state.costs), costs);
    assert.deepEqual(authored.decision, { actionId: "action-2" });

    const { migrationWithExtraStudies } = require("../../examples/information-value-optimization/policy-test-fixture.cjs");
    await importPlan("無情報を含む100件.json", migrationWithExtraStudies());
    await page.getByRole("status").filter({ hasText: "無情報を含む100件.json を読み込みました" }).waitFor();
    assert.match(await page.locator("#policy-note").innerText(), /無情報の調査 97件を除外/);
    assert.equal(await page.locator("#policy-pick").innerText(), "項目の適合確認から始める");
    assert.match(await graph.innerText(), /項目がそろう\s*63\.5%.*差分同期の検証/s);
    const openPolicy = page.getByRole("button", { name: "調査順を比較", exact: true });
    await openPolicy.press("Enter");
    const rankedPolicies = page.getByRole("dialog", { name: "調査順を比較" });
    const rows = rankedPolicies.locator("#policy-ranking tbody tr");
    assert.equal(await rows.count(), 4);
    assert.match(await rows.nth(0).innerText(), /735\.196万円.*32\.333万円.*おすすめ/s);
    assert.match(await rows.nth(1).innerText(), /差分同期の検証.*738\.846万円.*3\.65万円/s);
    assert.match(await rows.nth(3).innerText(), /現行連携の維持.*800万円/s);
    await rankedPolicies.locator("summary").filter({ hasText: "項目がそろう" }).press("Enter");
    await rankedPolicies.locator("summary").filter({ hasText: "同期できる" }).press("Enter");
    await rankedPolicies.getByText("決定 · 新連携への移行", { exact: true }).waitFor();
    await rankedPolicies.getByRole("button", { name: "切替リハーサルから始める" }).press("Enter");
    assert.equal(await rankedPolicies.locator("#policy-detail-heading").innerText(), "切替リハーサルから始める");
    await page.keyboard.press("Escape");
    await rankedPolicies.waitFor({ state: "hidden" });
    assert.equal(await openPolicy.evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator("#policy-pick").innerText(), "項目の適合確認から始める");
    for (const [outcome, nextStudy] of [
      ["項目がそろう", "差分同期の検証"], ["同期できる", "切替リハーサル"], ["切替可能", null],
    ]) {
      await form.getByRole("radio", { name: outcome, exact: true }).check();
      await fillEvidence(`${outcome}の報告書`, "判定欄");
      await update.click();
      if (nextStudy) await page.getByRole("button", { name: `${nextStudy}に進む` }).press("Enter");
    }
    await page.getByRole("button", { name: "新連携への移行で決定" }).click();
    const migration = await savePlan();
    assert.equal(migration.studies.length, 100);
    assert.equal(migration.observations.length, 3);
    assert.deepEqual(migration.decision, { actionId: "migrate" });

    await importPlan("無情報に近い100件.json", migrationWithExtraStudies(0.0001));
    await page.getByRole("status").filter({ hasText: "無情報に近い100件.json を読み込みました" }).waitFor();
    assert.equal(await page.locator("#path-heading").innerText(), "推奨未確定");
    assert.match(await page.locator("#path-overview").innerText(), /期待費用の下限.*期待費用の上限\s*800万円/s);
    assert.equal(await page.getByRole("button", { name: /で決定$/ }).count(), 0);
    await openPolicy.press("Enter");
    await rankedPolicies.getByRole("columnheader", { name: "期待費用の下限" }).waitFor();
    assert.match(await rankedPolicies.locator("#policy-scope").innerText(), /推奨未確定/);
    assert.equal(await rows.count(), 101);
    await page.keyboard.press("Escape");
    await rankedPolicies.waitFor({ state: "hidden" });
    assert.equal((await savePlan()).decision, undefined);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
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
    const rto = createIncident("s03");
    rto.rtoMinutes = 10;
    Object.assign(rto.recovery.actions[0], { label: "短い復旧案", minutes: 1, failureProbability: 0.8 });
    Object.assign(rto.recovery.actions[1], { label: "失敗率が低い復旧案", minutes: 8, failureProbability: 0.01 });
    Object.assign(rto.timing, { trials: 2000, detection: 0, investigation: 0, additionalInformation: 0 });
    await page.locator("#scenario-file").setInputFiles(workloadFile(rto));
    await status.filter({ hasText: "構成を読み込みました" }).waitFor();
    assert.match(await page.locator("#recovery-note").innerText(), /短い復旧案.*20\.75%/);
    const minimum = page.locator("#rto-minimum");
    await minimum.fill("95");
    assert.match(await page.locator("#recovery-note").innerText(), /失敗率が低い復旧案.*99\.2%/);
    assert.equal(await page.locator("#plan-choice option").count(), 1);
    const filteredPlan = await page.locator("#plan-choice").inputValue();
    const [filteredDownload] = await Promise.all([page.waitForEvent("download"), page.locator("#export-report").click()]);
    const filtered = JSON.parse(await readFile(await filteredDownload.path(), "utf8"));
    assert.equal(filtered.recovery.choices.fastest, filteredPlan);
    assert.deepEqual(filtered.recovery.selection, { objective: "fastest", planId: filteredPlan, minimumRtoProbability: 0.95 });
    assert.equal(filtered.recoveryTimeEstimate.plans.find(({ planId }) => planId === filteredPlan).rtoProbability, 0.992);
    await minimum.fill("100");
    assert.match(await page.locator("#recovery-note").innerText(), /満たす案がありません/);
    const [emptyDownload] = await Promise.all([page.waitForEvent("download"), page.locator("#export-report").click()]);
    const empty = JSON.parse(await readFile(await emptyDownload.path(), "utf8"));
    assert.equal(empty.recovery.choices.fastest, null);
    assert.deepEqual(empty.recovery.selection, { objective: "fastest", planId: null, minimumRtoProbability: 1 });
    await minimum.fill("");
    await page.locator("#objective").selectOption("conservative");
    assert.match(await page.locator("#recovery-note").innerText(), /失敗率が低い復旧案.*99\.2%/);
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
    assert.equal(await page.locator("#risk-mode").inputValue(), "utilization");
    await page.getByText("工場別の稼働率と不良リスク補正", { exact: true }).press("Enter");
    assert.equal(await page.locator("#action-factory-loads tr").count(), 6);
    assert.match(await page.locator("#risk-basis").innerText(), /80%以上 1\.10倍.*95%以上 1\.25倍/);
    await page.locator("#risk-mode").selectOption("fixed");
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
    await page.locator("#risk-mode").selectOption("utilization");
    await page.locator("#optimize").press("Enter");
    await page.locator("#optimization-results").waitFor();
    assert.match(await page.locator("#optimization-status").innerText(), /制約遵守を再計算/);
    const allocation = page.getByLabel("詳しく見る配分案");
    await allocation.selectOption("quality");
    assert.match(await page.locator("#allocation-summary").innerText(), /現行配分.*月間総費用.*期待不良数/);
    await page.getByText("工場・製品別の配分を見る", { exact: true }).press("Enter");
    assert.match(await page.locator("#allocation-factories").innerText(), /%.*倍/s);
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
    const previous = await simulation.innerText();
    await page.getByLabel("ばらつきモデル").selectOption("correlated");
    await page.locator("#rho").fill("-0.6");
    await page.locator("#runA").press("Enter");
    assert.equal(await simulation.innerText(), previous);
    assert.match(await page.locator("#errorA").innerText(), /相関/);
    await page.locator("#rho").fill("1");
    await page.locator("#runA").press("Enter");
    assert.equal(await page.locator("#errorA").isVisible(), false);
    assert.doesNotMatch(await simulation.innerText(), /NaN|Infinity/);
    const recovered = await simulation.innerText();
    await page.locator("#sigmaPart").fill("-0.01");
    await page.locator("#runA").press("Enter");
    assert.match(await page.locator("#errorA").innerText(), /標準偏差/);
    assert.equal(await simulation.innerText(), recovered);
    await page.locator("#sigmaPart").fill("0");
    await page.locator("#sigmaCase").fill("0");
    await page.locator("#runA").press("Enter");
    assert.match(await simulation.innerText(), /100\.00%/);
    assert.match(await page.locator("#resultA .card").filter({ hasText: "RSS" }).innerText(), /Cp — \/ Cpk —/);
    await page.locator("#fitHi").fill("0.01");
    await page.locator("#runB").press("Enter");
    assert.match(await page.locator("#errorB").innerText(), /下限と上限/);
    assert.equal(await instructions.locator("tr").count(), 21);
    await page.locator("#fitHi").fill("0.02");
    await page.locator("#fitLo").fill("0.02");
    await page.locator("#runB").press("Enter");
    assert.equal(await page.locator("#errorB").isVisible(), false);
    assert.match(await instructions.innerText(), /適合する組はありません/);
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

    await page.locator("#ideal").selectOption("true");
    await page.getByText("最適化・試行・ロット", { exact: true }).press("Enter");
    await page.locator("#trials").fill("8");
    await page.locator("#riskLimit").fill("1");
    await page.locator("#validationTrials").fill("32");
    await page.locator("#recalculate").click();
    await page.locator("#best-plan").filter({ hasText: "推奨保留（試行数不足）" }).waitFor();
    assert.match(await page.locator("#best-summary").innerText(), /評価 32 日中 0 日で見逃し。片側95%上限 8\.94%.*最低 299 日/);
    assert.equal(await page.locator("#choose-best").isHidden(), true);
    await page.evaluate(() => {
      const days = document.getElementById("validationTrials");
      const recalculate = document.getElementById("recalculate");
      days.value = "80";
      days.dispatchEvent(new Event("input", { bubbles: true }));
      recalculate.click();
      days.value = "299";
      days.dispatchEvent(new Event("input", { bubbles: true }));
      recalculate.click();
    });
    await page.locator("#best-plan").filter({ hasText: /^推奨　/ }).waitFor();
    assert.match(await page.locator("#best-summary").innerText(), /評価 299 日中 0 日/);
    assert.equal(await page.locator("#choose-best").isVisible(), true);
  } else if (id === "experiment-design") {
    assert.match(await page.locator("#candidate-count").innerText(), /729/);
    await page.locator("#step1").press("Enter");
    assert.equal(await page.locator("#history-table tbody tr").count(), 1);
    await page.locator("#step10").press("Enter");
    assert.ok((await page.locator("#history-table tbody tr").count()) >= 11);
    await page.locator("#mode").selectOption("real");
    assert.equal(await page.locator("#real-card").isVisible(), true);
    const history = page.locator("#history-table tbody tr");
    await page.locator("#c-strength").fill("40");
    await page.locator("#c-strength").press("Tab");
    for (const fields of [
      { candidate: "1", dim: "0.02", surface: "100", warp: "0.01", strength: "39" },
      { candidate: "2", dim: "0.11", surface: "80", warp: "0.15", strength: "41" },
    ]) {
      for (const [name, value] of Object.entries(fields)) await page.locator("#real-" + name).fill(value);
      await page.locator("#real-add").press("Enter");
    }
    assert.match(await history.nth(0).innerText(), /未充足/);
    assert.equal(await history.nth(1).locator("td").nth(3).textContent(), "充足");
    assert.match(await page.locator("#next-note").innerText(), /0\.12, 45\]/);
    await page.locator("#confirm").press("Enter");
    assert.equal(await page.locator("#real-candidate").inputValue(), "2");

    const before = await history.allTextContents();
    const fileInput = page.locator("#import-file");
    await page.locator("#export-csv").press("Tab");
    assert.equal(await fileInput.evaluate((input) => input === document.activeElement), true);
    const realMeasurement = { success: true, dimError: 0.08, surface: 90, warp: 0.05, strength: 50, materialG: 18, timeMin: 45 };
    const jsonFile = (name, temperature) => ({
      name, mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify([{ candidate: [temperature, 50, 40, 30, 0.12, 15], obs: realMeasurement }])),
    });
    const csv = [
      "run,nozzleTemp,bedTemp,speed,fan,layer,infill,success,dimError,surface,warp,strength,materialG,timeMin,score,feasible,batch,printer,resin,date",
      "1,190,50,40,30,0.12,15,true,0.08,90,0.05,48,18,45,89,true,B-001,Test,PLA,",
      "2,198,50,40,30,0.12,15,true,0.08,90,0.05,48,18,45,89,true,B-002,Test,PLA,",
    ].join("\n");
    const note = page.locator("#real-note");
    await fileInput.setInputFiles({ name: "experiment-results.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await note.filter({ hasText: /取り込み/ }).waitFor();
    assert.match(await note.innerText(), /3行目.*198℃/);
    assert.deepEqual(await history.allTextContents(), before);
    await fileInput.setInputFiles(jsonFile("old-results.json", 198));
    await note.filter({ hasText: /JSON 1件目.*198℃/ }).waitFor();
    assert.deepEqual(await history.allTextContents(), before);

    await page.locator('#factor-table input[data-f="0"][data-l="0"]').fill("198");
    await page.locator("#apply-factors").press("Enter");
    assert.match(await history.nth(0).innerText(), /190 \/ 50.*候補外/s);
    assert.match(await page.locator("#next-note").innerText(), /制約を満たした.*ありません/);
    const matchingCsv = csv.replace("1,190,", "1,198,");
    await fileInput.setInputFiles({ name: "experiment-results.csv", mimeType: "text/csv", buffer: Buffer.from(matchingCsv) });
    await note.filter({ hasText: /2件を取り込みました/ }).waitFor();
    assert.match(await history.nth(0).innerText(), /198 \/ 50/);
    await page.locator("#c-strength").fill("49");
    await page.locator("#c-strength").press("Tab");
    assert.equal(await history.nth(0).locator("td").nth(3).textContent(), "未充足");
    assert.equal(await page.locator("#confirm").isDisabled(), true);

    await page.evaluate(() => {
      const original = File.prototype.text;
      const reads = new Map();
      window.experimentReads = reads;
      File.prototype.text = function () {
        return new Promise((resolve, reject) => {
          reads.set(this.name, () => original.call(this).then(resolve, reject));
        });
      };
    });
    await fileInput.setInputFiles(jsonFile("earlier.json", 205));
    await page.waitForFunction(() => window.experimentReads.has("earlier.json"));
    await fileInput.setInputFiles(jsonFile("later.json", 198));
    await page.waitForFunction(() => window.experimentReads.has("later.json"));
    await page.evaluate(() => window.experimentReads.get("later.json")());
    await note.filter({ hasText: /1件を取り込みました/ }).waitFor();
    await page.evaluate(() => window.experimentReads.get("earlier.json")());
    assert.match(await history.first().innerText(), /198 \/ 50/);
    assert.equal(await history.count(), 1);
    assert.equal(await history.first().locator("td").nth(3).textContent(), "充足");
    await fileInput.setInputFiles(jsonFile("obsolete.json", 198));
    await page.waitForFunction(() => window.experimentReads.has("obsolete.json"));
    await page.locator('#factor-table input[data-f="0"][data-l="0"]').fill("190");
    await page.locator("#apply-factors").press("Enter");
    await page.evaluate(() => window.experimentReads.get("obsolete.json")());
    assert.match(await history.first().innerText(), /198 \/ 50.*候補外/s);
    assert.equal(await note.innerText(), "");

    const downloadEvent = page.waitForEvent("download");
    await page.locator("#export-json").press("Enter");
    const downloaded = await downloadEvent;
    const [saved] = JSON.parse(await readFile(await downloaded.path(), "utf8"));
    assert.equal(saved.candidate[0], 198);
    assert.equal(saved.candidateUnits[0], "℃");
    assert.equal(saved.obs.strength, 50);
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
    const rates = page.locator("#calibration-profile-rows");
    assert.match(await rates.innerText(), /結果不明.*観測なし.*観測なし/s);
    const scope = { printerModel: "CoreXY-A", resin: "PLA", plannedCount: 10 };
    const stop = { ...scope, batchId: "B-1", batchStatus: "stopped" };
    const pass = { ...scope, batchId: "B-2", batchStatus: "completed", inspectedCount: 10, defectCount: 0 };
    const records = page.locator("#measurement-rows tr");
    const status = page.locator("#measurement-import-status");
    await page.locator("#import-text").fill(JSON.stringify([stop, pass, pass]));
    await page.locator("#btn-parse-text").press("Enter");
    await status.filter({ hasText: "2件の測定ログを取り込みました" }).waitFor();
    assert.equal(await records.count(), 2);
    assert.match(await rates.innerText(), /CoreXY-A・PLA・10個.*1 \/ 2.*0 \/ 10/s);
    await page.locator("#btn-parse-text").press("Enter");
    assert.equal(await records.count(), 2);
    assert.match(await rates.innerText(), /1 \/ 2.*0 \/ 10/s);
    await page.locator("#import-text").fill(JSON.stringify([pass, { ...pass, defectCount: 1 }]));
    await page.locator("#btn-parse-text").press("Enter");
    await status.filter({ hasText: "記録が重複し、測定内容が一致しません" }).waitFor();
    assert.match(await rates.innerText(), /1 \/ 2.*0 \/ 10/s);
    await page.locator("#file-import").setInputFiles({
      name: "measurements.csv",
      mimeType: "text/csv",
      buffer: Buffer.from([
        "batchId,printerModel,resin,plannedCount,batchStatus,inspectedCount,defectCount",
        "B-1,CoreXY-A,PLA,10,completed,10,5",
        "B-2,CoreXY-A,PLA,10,completed,10,5",
      ].join("\n")),
    });
    await status.filter({ hasText: "2件の測定ログを取り込みました" }).waitFor();
    assert.match(await rates.innerText(), /0 \/ 2.*10 \/ 20/s);
    assert.match(await page.locator("#reassessment-summary").innerText(), /E-023.*個別不良率/);
    await page.locator("#btn-clear-cal").press("Enter");
    assert.match(await page.locator("#calibration-summary").innerText(), /校正未適用/);
  } else if (id === "fermi-estimation") {
    assert.match(await page.locator("#connection").innerText(), /未接続/);
    const question = page.locator("#question");
    await question.fill("仮想市の年間図書貸出数は？");
    await page.locator("#estimate").press("Enter");
    await page.getByRole("alert").filter({ hasText: "ローカルアプリを起動" }).waitFor();
    assert.equal(await question.inputValue(), "仮想市の年間図書貸出数は？");
  } else if (id === "factory-staffing") {
    await page.waitForFunction(() => /固定\s+\d+人/.test(document.querySelector("#kpi-headcount").textContent));
    assert.ok(await page.locator("#policy-table tbody tr").count() === 4);
    assert.ok(await page.locator("#schedule-table tbody tr").count() === 9);
    assert.ok(await page.locator("#model-table tbody tr").count() === 3);
    const initialCost = await page.locator("#kpi-cost").innerText();

    await page.locator("#preset-select").selectOption("peak_surge");
    await page.waitForFunction((prev) => document.querySelector("#kpi-cost").textContent !== prev, initialCost);
    assert.match(await page.locator("#censoring-note").innerText(), /過小予測/);

    await page.locator("#shift-filter").selectOption("night");
    const wage = page.locator("#hourly-wage");
    await wage.fill("-100");
    await wage.dispatchEvent("change");
    await page.getByRole("alert").filter({ hasText: "通常時給" }).waitFor();
    assert.equal(await wage.getAttribute("aria-invalid"), "true");

    await page.locator("#reset-defaults").press("Enter");
    await page.waitForFunction(() => document.querySelector("#error-banner").hidden === true);
    assert.equal(await page.locator("#kpi-cost").innerText(), initialCost);

    const fileInput = page.locator("#csv-file");
    await fileInput.setInputFiles({
      name: "bad.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("date,shift,planned_units\n2026-04-01,early,1000\n"),
    });
    await page.getByRole("alert").filter({ hasText: "必須列" }).waitFor();
    await fileInput.setInputFiles(join(root, "factory-staffing", "sample-staffing-history.csv"));
    await page.locator("#status-banner").filter({ hasText: "sample-staffing-history.csv（540行）" }).waitFor();
  } else if (id === "forklift-visibility") {
    const state = page.locator("#person-state");
    const points = page.locator("#person-points li");
    const plan = page.getByRole("application", { name: /上から見た平面図/ });
    assert.equal(await state.innerText(), "見えない");
    assert.deepEqual(await points.allTextContents(), ["床：見えない", "900 mm：見えない", "1,500 mm：見えない"]);

    // 交差通路に近づくと見え始め、近すぎると足元が積荷に隠れる。
    const road = page.locator("#distance");
    const moveTo = value => road.evaluate((input, next) => { input.value = next; input.dispatchEvent(new Event("input", { bubbles: true })); }, value);
    await moveTo("9.5");
    assert.equal(await state.innerText(), "見える");
    await moveTo("13");
    assert.equal(await state.innerText(), "一部だけ見える");
    assert.match((await points.allTextContents()).join(), /床：見えない.*1,500 mm：見える/);

    await moveTo("7.5");
    const place = () => page.evaluate(() => ForkliftVisibilityView.state().person);
    const before = await place();
    await plan.press("ArrowRight");
    await plan.press("ArrowUp");
    const after = await place();
    assert.ok(Math.abs(after.z - before.z - .25) < 1e-9 && Math.abs(after.x - before.x - .25) < 1e-9);
    await page.getByRole("button", { name: "下へ", exact: true }).press("Enter");
    assert.ok(Math.abs((await place()).x - before.x) < 1e-9);

    await page.locator("#rack-loads").selectOption("low");
    assert.notEqual(await state.innerText(), "見えない");
    await page.locator("#rack-loads").selectOption("high");
    await page.locator("#aisle-width").fill("3");
    assert.match(await page.locator("#aisle-result").innerText(), /3\.265 m.*この通路では積み付けできません/);
    await page.locator("#aisle-width").fill("3.5");
    assert.match(await page.locator("#aisle-result").innerText(), /今の通路では積み付けできます/);
    await page.getByRole("checkbox", { name: "積荷をのせる" }).uncheck();
    assert.equal(await page.locator("#load-height").isDisabled(), true);

    await page.getByRole("button", { name: "再生", exact: true }).press("Enter");
    await page.waitForFunction(() => ForkliftVisibilityView.state().distance > 8);
    await page.getByRole("button", { name: "一時停止", exact: true }).press("Enter");
    await moveTo("29.4");
    await page.getByRole("button", { name: "再生", exact: true }).press("Enter");
    await page.getByRole("button", { name: "最初から再生", exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /安全|危険/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, id);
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
  const currentCount = Number(demos.some(({ id }) => id === currentId));
  assert.equal(await list.locator('[aria-current="page"]').count(), currentCount);
  assert.equal(await list.getByRole("link").count(), demos.length - currentCount);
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
    ["80%", "70%", "0.5 GB/台", "指定なし", "単一AZ", "10,000回"]);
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
    await page.getByRole("link", { name: "Kakudo デモ一覧", exact: true }).press("Enter");
    await page.waitForURL(origin + "/index.html");
    await page.getByRole("heading", { level: 1, name: "デモ一覧", exact: true }).waitFor();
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

  const intervals_ms = Array(1000).fill(20);
  const rows = [{ id: "fast", share: 0.9 }, { id: "slow", share: 0.1 }];
  const burst = { ...workloadExample, name: "重いAPIが連続する負荷", peakRps: 50, elapsedSecondsPerRequest: 0.0109,
    simulation: { ...workloadExample.simulation, seed: 42, api_mix: rows,
      api_latency: rows.map(({ id }, index) => ({ route: id, distributions: [{ input_items: null,
        bins: [{ ms: index ? 100 : 1, count: index ? 100 : 900 }],
        measurements: [{ source: "合成トレース", conditions: "ワーカー1台" }] }] })),
      arrival_intervals: { intervals_ms, measurements: [{ source: "合成トレース", conditions: "ワーカー1台" }] },
    } };
  await page.locator("#workers").fill("1");
  await page.locator("#target-ms").fill("500");
  await file.setInputFiles(workloadFile(burst));
  await page.locator("#profile-name").filter({ hasText: burst.name }).waitFor();
  assert.match(await verdict.innerText(), /条件付きのSLO試算.*個々の処理時間の対応が未確認/s);
  assert.equal(await page.locator("#p95").innerText(), "203");
  await file.setInputFiles(workloadFile({ ...burst, simulation: { ...burst.simulation,
    arrival_intervals: { ...burst.simulation.arrival_intervals, processing_ms: intervals_ms.map((_, index) => index < 100 ? 100 : 1),
      route_ids: intervals_ms.map((_, index) => index < 100 ? "slow" : "fast") },
  } }));
  await page.locator("#p95").getByText("7,241", { exact: true }).waitFor();
  assert.equal(await page.locator("#verdict-title").innerText(), "p95 が目標を超過");

  const oneRoute = { ...burst, name: "照会だけを計測", peakRps: 0.5, elapsedSecondsPerRequest: 0.9001,
    simulation: { ...burst.simulation, api_mix: [{ id: "fast", share: 0.1 }, { id: "slow", share: 0.9 }],
      api_latency: [burst.simulation.api_latency[0], { route: "slow", distributions: [{ input_items: null,
        bins: [{ ms: 1000, count: 1000 }], measurements: [{ source: "合成トレース", conditions: "集計API" }] }] }],
      arrival_intervals: { intervals_ms: Array(1000).fill(2000), processing_ms: Array(1000).fill(1),
        measurements: [{ source: "合成トレース", conditions: "照会APIのみ" }] } } };
  await file.setInputFiles(workloadFile(oneRoute));
  await page.locator("#profile-name").getByText(oneRoute.name, { exact: true }).waitFor();
  assert.equal(await page.locator("#p95").innerText(), "1");
  assert.equal(await page.locator("#verdict-title").innerText(), "判定保留");
  assert.match(await verdict.innerText(), /トレースの対象APIと構成比を確認できません/);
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
    const saveConditions = page.getByRole("button", { name: "条件JSONを保存", exact: true });
    const showScan = page.getByRole("button", { name: "スキャン結果を見る", exact: true });
    const changeProject = page.locator("#toggle-project");
    assert.equal(await saveConditions.isDisabled(), true);
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await page.getByText("sample", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("解析対象ディレクトリ").inputValue(), "src");
    const scan = page.locator("#scan");
    await scan.click();
    await waiting.promise;
    await page.getByRole("progressbar", { name: "スキャン進捗" }).waitFor();
    await page.getByRole("button", { name: "キャンセル" }).click();
    await page.getByText("スキャンをキャンセルしました。", { exact: true }).waitFor();
    release.resolve();

    await scan.click();
    await page.locator("#scan-summary").getByText("スキャン完了", { exact: true }).waitFor();
    assert.equal(await page.locator("#project-panel").isHidden(), true);
    assert.equal(await page.locator("#scan-result").isHidden(), true);
    const editor = page.locator("#model-panel");
    const results = page.getByRole("region", { name: "推定結果", exact: true });
    await page.setViewportSize({ width: 1440, height: 950 });
    const editorBox = await editor.boundingBox();
    const resultsBox = await results.boundingBox();
    assert.equal(resultsBox.y, editorBox.y);
    assert.ok(resultsBox.x > editorBox.x + editorBox.width);
    await page.setViewportSize({ width: 390, height: 850 });
    const mobileEditor = await editor.boundingBox();
    assert.ok((await results.boundingBox()).y > mobileEditor.y + mobileEditor.height);
    await showScan.click();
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
    const downloadJson = async button => {
      const next = page.waitForEvent("download");
      await button.click();
      const download = await next;
      return { name: download.suggestedFilename(), mimeType: "application/json", buffer: await readFile(await download.path()) };
    };
    const saveEstimate = page.getByRole("button", { name: /Workload Profile/ });
    const exportProfile = async () => JSON.parse((await downloadJson(saveEstimate)).buffer.toString("utf8"));
    const scanFile = await downloadJson(page.getByRole("button", { name: "スキャン結果を保存（JSON）" }));
    const scanSnapshot = JSON.parse(scanFile.buffer.toString("utf8"));
    assert.equal(scanSnapshot.estimate_status, "analysis_only");
    assert.deepEqual(scanSnapshot.trials, []);
    assert.equal(scanSnapshot.peakRps, null);
    assert.deepEqual(scanSnapshot.project.source_directories, ["src"]);
    assert.match(scanSnapshot.scan.id, /^[a-f0-9-]{36}$/);
    await showScan.click();
    assert.equal(await page.locator("#estimate").isHidden(), true);
    const usersBasis = page.getByLabel("1日あたりの利用者数の根拠", { exact: true });
    await page.locator("#daily_users-1").fill("5000");
    await saveConditions.click();
    await page.locator("#profile-error").filter({ hasText: "1日あたりの利用者数の範囲" }).waitFor();
    await usersBasis.selectOption("default");
    await simulate.click();
    await page.getByRole("img", { name: /ピークRPSのヒストグラム/ }).waitFor();
    const standard = await exportProfile();
    assert.equal(standard.schema_version, "kakudo.workload-profile.v1");
    assert.equal(standard.simulation.trials, 10000);
    assert.equal(standard.trials.length, 10000);
    assert.equal(standard.scan.id, scanSnapshot.scan.id);
    assert.equal(standard.api_count, 3);
    assert.equal(standard.simulation.input_basis.distributions.daily_users, "default");
    const rps = new Intl.NumberFormat("ja", { maximumSignificantDigits: 6 }).format(standard.estimates.peak_rps.p90);
    assert.equal(await page.locator("#histogram-p90").textContent(), `P90 ${rps} 回/秒`);
    await page.locator("#histogram-metric").selectOption("peak_cpu_cores");
    await page.getByRole("img", { name: /ピークCPU需要のヒストグラム/ }).waitFor();
    await page.locator("#estimate-details > summary").click();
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
    await changeProject.click();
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
    await editor.waitFor();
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
    assert.ok((await readFile(archive)).length > 0);
    assert.equal(await scan.isDisabled(), false);
    await page.getByRole("button", { name: "元のZIPをゴミ箱へ移す", exact: true }).click();
    await page.getByText("試算が完了し、ZIPをゴミ箱に移しました。", { exact: true }).waitFor();
    await assert.rejects(readFile(archive), { code: "ENOENT" });
    assert.equal(await scan.isDisabled(), true);
    await simulate.click();
    assert.deepEqual((await exportProfile()).trials, zipped.trials);

    await changeProject.click();
    await page.getByText("公開GitHubリポジトリを取り込む", { exact: true }).click();
    await page.getByLabel("リポジトリURL").fill(repository);
    await page.getByLabel("参照の種類").selectOption("tag");
    await page.getByLabel("ブランチ・タグ名").fill("v1");
    await page.getByRole("button", { name: "GitHubから取り込む", exact: true }).click();
    await page.getByText(`コミット ${commit}`, { exact: true }).waitFor();
    assert.equal(await zipRoot.inputValue(), "sample");
    assert.equal(await scope.inputValue(), "src");
    await scan.click();
    await editor.waitFor();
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
    await page.locator("#database-mode").selectOption("managed");
    await page.locator("#database-engine").selectOption("postgres");
    await page.getByLabel("必要接続数", { exact: true }).fill("30");
    await page.getByLabel("必要接続数の根拠", { exact: true }).selectOption("measured");
    await page.getByLabel("クエリ特性を計測済み", { exact: true }).check();
    assert.equal(await saveEstimate.isHidden(), true);
    const conditionsFile = await downloadJson(saveConditions);
    assert.equal(conditionsFile.name, "workload-conditions.json");
    const savedConditions = JSON.parse(conditionsFile.buffer);
    assert.equal(savedConditions.estimate_status, "analysis_only");
    assert.deepEqual(savedConditions.trials, []);
    await simulate.click();
    const arrivalProfile = await exportProfile();
    const { input_size_calibrations, ...arrivalConditions } = arrivalProfile.simulation;
    assert.ok(input_size_calibrations.length);
    assert.deepEqual(savedConditions.simulation, arrivalConditions);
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
    await changeProject.click();
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await page.getByText("another-project", { exact: true }).waitFor();
    assert.equal(await scope.inputValue(), "apps/api/src");
    await page.locator("#server-entry").filter({ hasText: "apps/api/src/server/index.ts" }).waitFor();
    await scan.click();
    await editor.waitFor();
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

    const scansBeforeResume = scans;
    await page.reload();
    const savedProfile = page.locator("#profile-file");
    const [profileChooser] = await Promise.all([page.waitForEvent("filechooser"),
      page.getByRole("button", { name: "JSONを開く", exact: true }).click()]);
    await profileChooser.setFiles(scanFile);
    await page.locator("#profile-status").getByText(`${scanFile.name} を読み込みました。`, { exact: true }).waitFor();
    await showScan.click();
    await page.locator("#coverage").filter({ hasText: "解析範囲 src" }).waitFor();
    assert.equal(await scan.isDisabled(), true);
    assert.equal(await page.locator("#estimate").isHidden(), true);
    await simulate.click();
    const resumedScan = await exportProfile();
    assert.equal(resumedScan.scan.id, scanSnapshot.scan.id);
    assert.deepEqual(resumedScan.trials, standard.trials);
    await page.locator("#daily_users-2").fill("2500");
    await page.locator("#daily_users-1").fill("2000");
    await page.locator("#daily_users-0").fill("1800");
    await simulate.click();
    const increasedLoad = await exportProfile();
    assert.equal(increasedLoad.scan.id, scanSnapshot.scan.id);
    assert.ok(increasedLoad.peakRps > resumedScan.peakRps);

    await savedProfile.setInputFiles(workloadFile({ ...scanSnapshot, processes: [{}] }));
    await page.locator("#profile-error").filter({ hasText: "JSONのスキャン情報" }).waitFor();
    assert.equal(await page.locator("#estimate").isVisible(), true);

    await savedProfile.setInputFiles(workloadFile({ ...savedConditions, simulation: { ...savedConditions.simulation, trials: 0 } }));
    await page.locator("#profile-error").filter({ hasText: "試行回数" }).waitFor();
    assert.equal(await page.locator("#estimate").isVisible(), true);
    await savedProfile.setInputFiles(conditionsFile);
    await page.locator("#profile-status").getByText(`${conditionsFile.name} を読み込みました。`, { exact: true }).waitFor();
    assert.equal(await page.getByLabel("プリセット").inputValue(), "high");
    assert.equal(await page.locator("#estimate").isHidden(), true);
    await simulate.click();
    const replayedConditions = await exportProfile();
    assert.deepEqual(replayedConditions, arrivalProfile);

    await savedProfile.setInputFiles(workloadFile(arrivalProfile));
    await page.locator("#model-status").filter({ hasText: "保存した試算条件を読み込みました。" }).waitFor();
    assert.equal(await page.locator("#estimate").isHidden(), true);
    assert.equal(await page.locator("#daily_users-1").inputValue(), String(arrivalProfile.simulation.distributions.daily_users.base));
    assert.equal(await scan.isDisabled(), true);
    await simulate.click();
    const replayedFile = await downloadJson(saveEstimate);
    const replayed = JSON.parse(replayedFile.buffer.toString("utf8"));
    assert.equal(replayed.scan.id, arrivalProfile.scan.id);
    assert.deepEqual(replayed.project.source_snapshot, arrivalProfile.project.source_snapshot);
    assert.deepEqual(replayed.simulation, arrivalProfile.simulation);
    assert.deepEqual(replayed.trials, arrivalProfile.trials);
    assert.deepEqual(replayed.estimates, arrivalProfile.estimates);
    assert.equal(scans, scansBeforeResume);
    assert.equal(replayed.db.qpsCoverage, "partial");
    assert.equal(replayed.db.qpsAtPeak, null);

    const aggregation = operation.first();
    assert.equal(await aggregation.getByLabel("処理名", { exact: true }).inputValue(), "集計");
    if (!(await page.locator("#workloads").evaluate(details => details.open))) await page.locator("#workloads summary").click();
    for (const kind of ["読み取り", "書き込み"]) {
      await aggregation.getByLabel(`SQL${kind}（回/処理）`, { exact: true }).fill("0");
    }
    await simulate.click();
    const confirmedDbFile = await downloadJson(saveEstimate);
    const confirmedDbProfile = JSON.parse(confirmedDbFile.buffer.toString("utf8"));
    assert.equal(confirmedDbProfile.db.qpsCoverage, undefined);
    assert.ok(confirmedDbProfile.trials.every(trial => Number.isFinite(trial.dbQps)));
    assert.equal(confirmedDbProfile.db.qpsAtPeak, confirmedDbProfile.estimates.peak_db_qps.p50);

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
    const latencySummary = page.locator("#latency-mix summary");
    await latencySummary.waitFor();
    await latencySummary.press("Enter");
    await page.locator("#latency-mix-rows").getByText(/list_items 33\.33%（100回計測）/).waitFor();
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

    await page.locator("#profile-file").setInputFiles(replayedFile);
    await page.locator("#arrival-summary").filter({ hasText: "4間隔 · 計測時の到着率 500 件/秒" }).waitFor();
    assert.equal(Number(await page.locator("#arrival-rps").inputValue()), replayed.peakRps);
    const mode = page.getByLabel("到着間隔のモデル", { exact: true });
    assert.equal(await mode.inputValue(), "measured");
    const measuredP95 = await page.locator("#p95").innerText();
    assert.match(measuredP95, /\d/);
    assert.match(await page.locator("#model-description").innerText(), /実測の到着間隔を記録順に再生/);
    assert.match(await page.locator("#workload-evidence").innerText(), /到着間隔 · ゲートウェイ · 平日ピーク/);
    await mode.selectOption("poisson");
    assert.notEqual(await page.locator("#p95").innerText(), measuredP95);
    assert.match(await page.locator("#model-description").innerText(), /ポアソン過程/);
    await mode.selectOption("measured");
    assert.equal(await page.locator("#p95").innerText(), measuredP95);

    await page.goto(`${origin}/cloud-architecture/index.html`);
    await page.getByRole("tab", { name: "JSON / YAML を読み込む" }).click();
    await page.locator("#file").setInputFiles(replayedFile);
    await page.locator(".profile-details summary").press("Enter");
    await page.locator("#profileSummary").filter({ hasText: `${replayed.name} / 利用者` }).waitFor();
    assert.match(await page.locator("#profileSummary").innerText(), /workload-analysis/);
    assert.match(await page.locator("#workload-evidence").innerText(), /配置対象のサービス\s+一覧API.*ソース解析範囲\s+src.*到着間隔.*ゲートウェイ.*平日ピーク/s);
    assert.match(await page.locator("#summaryCards").innerText(), /判定保留.*全処理のSQL発行回数/s);
    assert.equal(await page.locator("#candidates tr.best").count(), 0);
    await page.locator("#file").setInputFiles(confirmedDbFile);
    await page.locator("#summaryCards").getByText(/需要充足率80%以上で最小費用/).waitFor();
    assert.match(await page.locator("#summaryCards").innerText(), /需要充足率80%以上で最小費用.*AWS EC2.*t4g\.small/s);
    assert.deepEqual(await page.locator("#summaryCards .result-metrics dd").allTextContents(), ["$58.08", "94.4%"]);
    assert.equal(await page.locator("#candidates tr.best").count(), 1);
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
  assert.match(await summary.innerText(), /利用可能メモリ 1\.53 GiB（公称 2 GiB）/);
  assert.deepEqual(await metrics(), ["$16.69", "100.0%"]);
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").some(({ name }) => /\/profile\.(json|ya?ml)$/.test(name))), false);

  await page.locator(".compare-controls summary").press("Enter");
  const osReserve = page.getByLabel("VM・WebアプリのOS予約（GB/台）");
  assert.equal(await osReserve.inputValue(), "0.5");
  await page.getByLabel("アプリの基礎メモリ（GB）").fill("1.8");
  await run.press("Enter");
  assert.match(await summary.innerText(), /m7g\.large/);
  await osReserve.fill("0");
  await run.press("Enter");
  assert.match(await summary.innerText(), /t4g\.small/);
  await osReserve.fill("0.5");
  await reset.press("Enter");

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

  const requestLimits = { maxConcurrentExecutions: 1000, maxRequestsPerSecond: 5000 };
  const catalogRows = [
    { provider: "AWS", service: "Lambda", sku: "lambda-1024", region: "ap-northeast-1" },
    { provider: "AWS", service: "Lambda", sku: "lambda-3008", region: "ap-northeast-1" },
    { provider: "Azure", service: "Functions", sku: "functions-flex-1024", region: "japaneast" },
  ];
  await page.locator("#priceFile").setInputFiles({ name: "function-limits.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ entries: catalogRows.map(row => ({ ...row, functionLimits: requestLimits })) })) });
  await page.locator("#priceStatus").getByText(/関数の呼び出し枠 3件/).waitFor();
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

  input.sites[0].service = { cpu: 1, baseMemoryGb: 1, requestsPerSecond: 100, users: 200, latencyTargetMs: 1 };
  input.trials = 20;
  await editor.fill(JSON.stringify(input));
  await apply.press("Enter");
  await page.locator("#recommendation-reason").getByText(/応答時間は未評価/).waitFor();
  assert.match(await page.locator("#recommendation").innerText(), /^条件付き/);
}

async function checkCacheFreshness(page) {
  const stock = { name: "在庫の鮮度制約", datasets: [{ id: "d", table: "products", currentGB: 2, replicable: true, updatePerDay: 86400 }],
    queries: [{ id: "latest-stock", operation: "SELECT", tables: ["products"], execPerDay: 60_000, freshnessSec: 1, consistency: "eventual" }] };
  await page.locator("#file").setInputFiles(workloadFile(stock));
  await page.locator("#profileSummary").filter({ hasText: stock.name }).waitFor();
  await page.locator("#cache").check();
  await page.locator("#run").click();
  const row = page.locator("#classTables").getByRole("row", { name: /^latest-stock\b/ });
  assert.match(await row.innerText(), /Live DB \/ OLTP.*TTL または更新反映遅延が未確認/s);
  await page.locator("#cache-ttl").fill("0.5");
  await page.locator("#cache-refresh-delay").fill("0.5");
  await page.locator("#run").click();
  assert.match(await row.innerText(), /1秒\s+Live DB\s+Cache/);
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

async function checkHostedSemanticReview(browser) {
  const app = createApp({ origin });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 } });
  try {
    await context.route(origin + "/**", async route => {
      const req = route.request();
      const response = await app(new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(12000);
    await page.goto(origin + "/semantic-integration/index.html");
    const busy = async selector => {
      await page.locator(selector).first().click();
      await page.locator("#review-save:enabled").waitFor();
    };
    assert.match(await page.locator(".review-value").innerText(), /36、12/);
    await busy("[data-try]");
    assert.equal(await page.locator(".review-value").count(), 0);
    assert.match(await page.locator(".choice.current").innerText(), /81.12点[\s\S]*erp_get_order_lines/);
    await busy("#review-reset");
    assert.match(await page.locator(".choice.current").innerText(), /81.14点/);
    await page.locator("#field-decision input[name=reviewer]").fill("物流担当");
    await page.locator("#field-decision input[name=answer]").fill("受注明細から取得");
    await page.locator("#field-decision input[name=evidence]").fill("仕様書 2.3");
    await busy("#field-decision button");
    assert.match(await page.locator(".review-candidates h3").innerText(), /担当者確認済み/);
    await page.reload();
    await busy("#review-load");
    assert.match(await page.locator(".review-candidates h3").innerText(), /担当者確認済み/);
    await page.locator("#warehouse-assumption").fill("WH-TOKYO-01");
    await busy("#review-execute");
    assert.match(await page.locator("#review-status").innerText(), /仮想実行成功/);
    assert.match(await page.locator(".review-value").innerText(), /36、12/);
    await busy("#review-version");
    assert.match(await page.locator("#review-status").innerText(), /v2/);
    const [download] = await Promise.all([page.waitForEvent("download"),page.locator("[data-export=json]").click()]);
    const data = JSON.parse(await readFile(await download.path(),"utf8"));
    assert.equal(data.version,"v2");
    assert.equal(data.history.length,1);
    assert.equal(data.review.counts.confirmed,0);
    assert.equal(data.adoption,"HOLD");
    for (const scenario of ["bidirectional", "four_system"]) {
      await page.locator(`#scenario-nav [data-scenario="${scenario}"]`).click();
      await busy("#review-save");
      assert.match(await page.locator("#review-status").innerText(), /保存 ·/);
      await busy("#review-execute");
      assert.match(await page.locator("#review-status").innerText(), /仮想実行成功/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors,[]);
  } finally {
    await context.close();
  }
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

const requestedDemos = process.env.KAKUDO_DEMOS?.split(",") ?? allDemos.map(({ id }) => id);
const checkedDemos = allDemos.filter(({ id }) => requestedDemos.includes(id));
assert.equal(checkedDemos.length, new Set(requestedDemos).size, "KAKUDO_DEMOS contains an unknown demo");

test("取引照合で候補比較、修正案の記録、再照合を通しで確認", {
  timeout: 30_000,
  skip: !requestedDemos.includes("transaction-reconciliation"),
}, async () => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const app = createApp();
    const demoRequests = [];
    let failErp = false;
    let missingDemoApi = false;
    await context.route(origin + "/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/transaction-reconciliation/demo/")) {
        demoRequests.push(url);
        if (missingDemoApi) return route.fulfill({ status: 404 });
        if (failErp && url.pathname.endsWith("/erp")) {
          return route.fulfill({ status: 503, json: { error: "デモ用ERPが一時停止中です。" } });
        }
      }
      const response = await app(new Request(request.url(), { method: request.method(),
        headers: await request.allHeaders(), body: request.postDataBuffer() || undefined }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(8000);
    await page.goto(origin + "/transaction-reconciliation/index.html");
    await page.getByRole("heading", { name: "照合結果" }).waitFor();
    assert.equal(await page.locator("#source-files input:visible").count(), 0);
    assert.deepEqual(demoRequests.map((url) => url.pathname.split("/").at(-1)).sort(), ["erp", "mes", "trace"]);
    assert.ok(demoRequests.every((url) => url.searchParams.get("as_of") === "2026-12-07T10:00:00+09:00"));
    assert.equal(await page.getByRole("button", { name: "取消を試算", exact: true })
      .evaluate((button) => button.getBoundingClientRect().bottom < innerHeight), true);
    assert.equal(await page.locator("#source-rows").evaluate((details) => details.open), false);
    assert.equal(await page.getByRole("button", { name: /要対応.*2件/ }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#case-list button").count(), 2);
    await page.getByRole("button", { name: /すべて.*5件/ }).click();
    const difference = page.locator(".delta strong");
    assert.equal(await page.locator(".delta span").textContent(), "ERPのほうが多い");
    assert.equal(await difference.textContent(), "60 個");
    await page.locator("#case-evidence > summary").click();
    await page.locator("#source-rows > summary").click();
    await page.locator("#confirmed-groups summary").click();
    await page.locator("#case-history summary").click();
    await page.getByRole("button", { name: "取消を試算", exact: true }).click();
    assert.equal(await page.locator("#case-evidence").evaluate((details) => details.open), true);
    assert.equal(await page.locator("#confirmed-groups").evaluate((details) => details.open), true);
    assert.equal(await page.locator("#case-history").evaluate((details) => details.open), true);
    assert.equal(await page.locator("#repair-projection strong").textContent(), "+60 個 → 0 個");
    await page.getByRole("button", { name: "修正案を記録" }).click();
    await page.getByText("結果を保存", { exact: true }).click();
    const [review] = await Promise.all([page.waitForEvent("download"),
      page.getByRole("button", { name: "レビュー記録JSON" }).click()]);
    const reviewJson = JSON.parse(await readFile(await review.path(), "utf8"));
    assert.equal(reviewJson.records[0].plan.actions[0].record_id, "E-782");
    assert.equal(await difference.textContent(), "60 個");
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "結果JSON", exact: true }).click()]);
    const previous = await readFile(await download.path());
    const [csv] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "差分CSV" }).click()]);
    assert.match(await readFile(await csv.path(), "utf8"), /MO-2401.*duplicate/);
    assert.equal(await page.getByRole("rowheader", { name: /E-782/ }).count(), 1);

    const damaged = JSON.parse(previous);
    damaged.scope.site = "別拠点";
    damaged.cases[0].rows = [null];
    await page.locator("#input-panel summary").click();
    await page.locator("#result-file").setInputFiles({ name: "damaged.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(damaged)) });
    await page.locator("#workflow-error").filter({ hasText: /Kakudoから出力した照合結果JSON/ }).waitFor();
    assert.match(await page.locator("#scope").innerText(), /拠点 A/);
    assert.equal(await difference.textContent(), "60 個");
    const [retained] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "結果JSON", exact: true }).click()]);
    assert.equal(await readFile(await retained.path(), "utf8"), previous.toString("utf8"));

    const recalculated = JSON.parse(previous);
    recalculated.cases[0].repairs[0].after_status = "limited";
    await page.locator("#result-file").setInputFiles({ name: "recalculated.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(recalculated)) });
    await page.locator("#scope").filter({ hasText: /^拠点 A/ }).waitFor();
    await page.getByText("修正案を記録済み").waitFor();
    const [snapshot] = await Promise.all([page.waitForEvent("download"),
      page.getByRole("button", { name: "レビュー記録JSON" }).click()]);
    assert.equal(JSON.parse(await readFile(await snapshot.path(), "utf8")).records[0].plan.after_status, "matched");

    await page.getByRole("button", { name: /要確認.*1件/ }).click();
    await page.getByRole("button", { name: /MO-2402/ }).click();
    assert.equal(await page.locator(".delta span").textContent(), "MESのほうが多い");
    const before = await page.locator(".outside-candidate strong").allTextContents();
    await page.getByRole("button", { name: "候補 B" }).press("Enter");
    assert.notDeepEqual(await page.locator(".outside-candidate strong").allTextContents(), before);
    assert.equal(await difference.textContent(), "60 個");
    await page.setViewportSize({ width: 320, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.locator("#demo-as-of").selectOption("after");
    failErp = true;
    await page.getByRole("button", { name: "取得して照合" }).click();
    await page.locator("#workflow-error").filter({ hasText: /ERPのデータを取得できませんでした/ }).waitFor();
    assert.equal(await difference.textContent(), "60 個");
    failErp = false;
    await page.getByRole("button", { name: "取得して照合" }).click();
    await page.getByText("前回から 2件解消", { exact: true }).waitFor();
    await page.getByRole("button", { name: /MO-2401/ }).click();
    assert.equal(await difference.textContent(), "0 個");

    const sample = join(root, "transaction-reconciliation", "sample");
    const profile = (await readFile(join(sample, "profile.yaml"), "utf8")).replace(
      /((?:as_of|coverage_through): "2026-12-07T)10:00/g, (_, prefix) => prefix + "10:12");
    const erp = (await readFile(join(sample, "erp.csv"), "utf8")) +
      "E-783,A,MO-2401,A-17,-60,個,2026-12-07T10:03:00+09:00,2026-12-07T10:04:00+09:00,,E-782,false\n";
    await page.locator("#input-panel summary").click();
    await page.locator("#profile").setInputFiles({ name: "profile-after.yaml", mimeType: "text/yaml", buffer: Buffer.from(profile) });
    await page.locator("#erp").setInputFiles({ name: "erp-after.csv", mimeType: "text/csv", buffer: Buffer.from(erp) });
    await page.locator("#mes").setInputFiles(join(sample, "mes.csv"));
    await page.locator("#trace").setInputFiles(join(sample, "trace.csv"));
    await page.locator("#previous").setInputFiles({ name: "previous.json", mimeType: "application/json", buffer: previous });
    await page.getByRole("button", { name: "取込を確認" }).press("Enter");
    await page.locator("#preflight").getByText(/erp-after.csv/).waitFor();
    await page.getByRole("button", { name: "照合を実行" }).press("Enter");
    await page.locator("#comparison summary").click();
    const resolved = page.locator("#comparison").getByRole("row", { name: /MO-2401/ });
    assert.match(await resolved.innerText(), /解消を確認.*二重計上.*一致.*\+60 個 → 0 個/s);
    await page.getByRole("button", { name: /MO-2401/ }).click();
    assert.equal(await difference.textContent(), "0 個");
    assert.equal(await page.getByRole("button", { name: "レビュー記録JSON" }).isVisible(), false);
    assert.deepEqual(errors, []);

    missingDemoApi = true;
    const olderServer = await context.newPage();
    await olderServer.goto(origin + "/transaction-reconciliation/index.html");
    await olderServer.getByRole("button", { name: "取消を試算", exact: true }).waitFor();
    assert.match(await olderServer.locator("#scope").innerText(), /デモの同梱結果/);
    assert.match(await olderServer.locator("#workflow-status").innerText(), /同梱結果を表示しています/);
    await context.close();

    const offline = await browser.newPage({ viewport: { width: 390, height: 850 } });
    await offline.goto(pathToFileURL(join(root, "transaction-reconciliation", "index.html")).href);
    await offline.getByRole("button", { name: "取消を試算", exact: true }).waitFor();
    assert.match(await offline.locator("#scope").innerText(), /デモの同梱結果/);
    assert.equal(await offline.locator("#source-files").isVisible(), false);
    await offline.locator("#demo-as-of").selectOption("after");
    await offline.getByRole("button", { name: "選んだ時点を表示" }).click();
    await offline.getByText("前回から 2件解消", { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});

test("ChromiumでHTTPルートのデモ一覧から分類とデモを開ける", { timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 950 } });
    const app = createApp();
    await context.route(origin + "/**", async (route) => {
      const request = route.request();
      const response = await app(new Request(request.url(), { method: request.method(), headers: await request.allHeaders() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    const response = await page.goto(origin + "/");
    assert.equal(response.status(), 200);
    assert.equal(page.url(), origin + "/");
    await page.getByRole("heading", { level: 1, name: "デモ一覧" }).waitFor();
    const genres = page.getByRole("navigation", { name: "分類" });
    assert.equal(await genres.getByRole("link").count(), demoGroups.length);
    assert.equal(await page.getByRole("button").count(), 0);
    for (const { id, label, description, demos: entries } of demoGroups) {
      const genre = genres.getByRole("link", { name: label, exact: true });
      assert.equal(await genre.getAttribute("href"), `#${id}`);
      const group = page.getByRole("region", { name: label, exact: true });
      assert.equal(await group.locator(".catalog-group-summary").textContent(), description);
      assert.equal(await group.getByRole("link").count(), entries.length);
      for (const demo of entries) {
        const link = group.getByRole("link", { name: demo.label, exact: true });
        assert.equal(await link.getAttribute("href"), `/${demo.id}/index.html`);
        assert.equal(await link.locator(`#${demo.id}-description`).textContent(), demo.description);
        assert.ok((await link.locator(".catalog-requirements").textContent()).includes(demo.hint ?? "ブラウザで直接開けます"));
      }
    }
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px`);
    }
    await genres.getByRole("link", { name: "公共・暮らし", exact: true }).press("Enter");
    await page.waitForURL(origin + "/#community");
    await page.getByRole("link", { name: "山岳捜索", exact: true }).press("Enter");
    await page.waitForURL(origin + "/mountain-search/index.html");
    await page.getByRole("heading", { name: "青継山の捜索地図" }).waitFor();
    await page.goBack();
    await page.waitForURL(origin + "/#community");
    if (requestedDemos.includes("warehouse-picking")) {
      await genres.getByRole("link", { name: "製造・物流", exact: true }).press("Enter");
      await page.waitForURL(origin + "/#production");
      await page.getByRole("link", { name: "倉庫ピッキング・補充シミュレーター", exact: true }).press("Enter");
      await page.waitForURL(origin + "/warehouse-picking/index.html");
      await page.getByRole("heading", { level: 1, name: "倉庫ピッキング・補充シミュレーター" }).waitFor();
    }
  } finally {
    await browser.close();
  }
});

test("Chromiumで負荷推定の記録をSLO・クラウド・データ配置で使い回せる", { timeout: 90_000 }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-project-records-"));
  const sample = join(temporary, "sample");
  const dataDir = join(temporary, "records");
  const git = (...args) => execFileSync("git", ["-C", sample, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" }).toString().trim();
  await cp(join(root, "workload-analysis", "sample"), sample, { recursive: true });
  git("init", "-q");
  git("add", "--", ".");
  git("commit", "-qm", "Baseline");
  const scannedHead = git("rev-parse", "HEAD");
  let picked = sample;
  const app = createApp({ workload: { pickDirectory: async () => picked }, projects: { dataDir } });
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const body = request.postDataBuffer();
      const response = await app(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(),
        body: body?.length ? body : undefined }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const panel = page.locator("#project-records");
    const saved = () => panel.getByRole("status").filter({ hasText: "「sample」に保存しました。" }).waitFor();

    await page.goto(`${origin}/workload-analysis/index.html`);
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await panel.getByRole("status").filter({ hasText: "新しいプロジェクト「sample」として記録します。" }).waitFor();
    await page.locator("#scan").click();
    await page.locator("#scan-summary").getByText("スキャン完了", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "スキャンを記録" }).click();
    await saved();
    await page.getByRole("button", { name: "試算する" }).click();
    await page.getByRole("img", { name: /ピークRPSのヒストグラム/ }).waitFor();
    await panel.getByRole("button", { name: "Profileを記録" }).click();
    await saved();

    await page.goto(`${origin}/performance-slo/index.html`);
    await panel.locator("select").first().selectOption({ label: "sample" });
    await panel.getByRole("option", { name: /Workload Profile · sample/ }).waitFor({ state: "attached" });
    await panel.getByRole("button", { name: "Profileを読み込む" }).click();
    await panel.getByRole("status").filter({ hasText: "を読み込みました。" }).waitFor();
    assert.equal(await page.locator("#profile-name").innerText(), "sample");
    assert.doesNotMatch(await panel.innerText(), /コミットが変わっています/);
    // The narrow SLO side panel must contain its controls, and pages without merging must not show the button.
    assert.equal(await panel.getByRole("button", { name: /統合/ }).count(), 0);
    assert.deepEqual(await panel.evaluate(root => [...root.querySelectorAll("select, input, button")]
      .filter(el => el.offsetParent && el.getBoundingClientRect().right > root.getBoundingClientRect().right + 0.5)
      .map(el => el.outerHTML.slice(0, 80))), []);
    await panel.getByRole("button", { name: "評価を記録" }).click();
    await saved();

    await page.goto(`${origin}/cloud-architecture/index.html`);
    await panel.locator("select").first().selectOption({ label: "sample" });
    await panel.getByRole("option", { name: /Workload Profile · sample/ }).waitFor({ state: "attached" });
    await panel.getByRole("button", { name: "Profileを読み込む" }).click();
    await page.locator("#file-status").filter({ hasText: "プロジェクトの記録から読み込みました。" }).waitFor();
    await panel.getByRole("button", { name: "試算を記録" }).click();
    await saved();

    await page.goto(`${origin}/data-architecture/index.html`);
    await page.locator("#splitControls").waitFor();
    await panel.locator("select").first().selectOption({ label: "sample" });
    await panel.getByRole("button", { name: "分離後の Profile を記録" }).click();
    await saved();

    // A later commit marks the recorded profile as scanned from an older revision.
    git("commit", "-q", "--allow-empty", "-m", "Later");
    await page.goto(`${origin}/performance-slo/index.html`);
    await panel.locator("select").first().selectOption({ label: "sample" });
    await panel.getByRole("option", { name: /Workload Profile · sample/ }).waitFor({ state: "attached" });
    await panel.locator("select").nth(1).selectOption({ label: (await panel.getByRole("option", { name: /Workload Profile · sample/ }).innerText()) });
    await panel.getByRole("button", { name: "Profileを読み込む" }).click();
    await panel.getByRole("status").filter({ hasText: "走査後にソースのコミットが変わっています。" }).waitFor();
    assert.deepEqual(pageErrors, []);
    await context.unrouteAll({ behavior: "wait" });
    await context.close();

    // Read the persisted records independently of the browser state.
    const worker = (action, input = {}) => JSON.parse(execFileSync(demoPython(), ["-I", "-B",
      join(root, "shared", "project-worker.py"), action], { input: JSON.stringify(input),
      env: { ...process.env, KAKUDO_DATA_DIR: dataDir } }).toString()).result;
    const [project] = worker("list").projects;
    assert.equal(project.name, "sample");
    const { artifacts } = worker("artifacts", { project_id: project.id });
    const byKind = kind => artifacts.filter(item => item.kind === kind);
    const [scanRecord] = byKind("workload_scan");
    const profiles = byKind("workload_profile");
    const estimated = profiles.find(item => item.producer === "workload-analysis");
    assert.equal(scanRecord.source_revision, `git:${scannedHead}`);
    assert.deepEqual(estimated.inputs, [scanRecord.id]);
    assert.deepEqual(byKind("slo_evaluation")[0].inputs, [estimated.id]);
    assert.deepEqual(byKind("cloud_sizing")[0].inputs, [estimated.id]);
    assert.ok(profiles.some(item => item.producer === "data-architecture" && item.inputs.length === 0));

    // HTTP: pinning and merging require the page's origin; a merge moves the other folder's source.
    const call = (path, body, from = origin) => app(new Request(origin + path, { method: "POST",
      headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    assert.equal((await call(`/api/projects/artifacts/${estimated.id}/pin`, { pinned: true }, "https://remote.invalid")).status, 403);
    assert.equal((await (await call(`/api/projects/artifacts/${estimated.id}/pin`, { pinned: true })).json()).pinned, true);
    assert.equal((await call(`/api/projects/artifacts/${estimated.id}/pin`, { pinned: "yes" })).status, 400);
    assert.equal((await call("/api/projects/not-an-id/merge", { into: project.id })).status, 404);
    const copy = join(temporary, "sample-copy");
    await cp(sample, copy, { recursive: true });
    picked = copy;
    const other = (await (await call("/api/workload/browse", {})).json()).project_record;
    assert.equal(other.matched, "new");
    assert.equal((await call(`/api/projects/${other.id}/merge`, { into: other.id })).status, 400);
    const merged = await (await call(`/api/projects/${other.id}/merge`, { into: project.id })).json();
    assert.deepEqual(merged.sources.map(source => source.locator).sort(), [sample, copy].map(path => realpathSync(path)).sort());
    assert.equal((await (await call("/api/workload/browse", {})).json()).project_record.id, project.id);

    // Without a usable records file the API reports 503, the panel stays hidden and the page still works.
    const blocked = join(temporary, "blocked");
    await writeFile(blocked, "not a directory");
    const offline = createApp({ workload: { pickDirectory: async () => sample }, projects: { dataDir: blocked } });
    assert.equal((await offline(new Request(origin + "/api/projects"))).status, 503);
    const selection = await (await offline(new Request(origin + "/api/workload/browse", { method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" }))).json();
    assert.equal(selection.project_record, null);
    assert.equal(selection.name, "sample");
    const offlineContext = await browser.newContext();
    await offlineContext.route(`${origin}/**`, async (route) => {
      const response = await offline(new Request(route.request().url(), { method: route.request().method() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
    });
    const offlinePage = await offlineContext.newPage();
    await offlinePage.goto(`${origin}/performance-slo/index.html`);
    await offlinePage.locator("#verdict-title").filter({ hasNotText: "入力を確認しています" }).waitFor();
    assert.equal(await offlinePage.locator("#project-records").isHidden(), true);
    await offlineContext.unrouteAll({ behavior: "wait" });
    await offlineContext.close();
  } finally {
    await browser.close();
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("費用対効果のCLI出力を調査計画で開ける", { timeout: 20_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-benefit-browser-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const example = join(root, "order-shipping");
  const comparison = join(temporary, "comparison.json");
  await writeFile(comparison, execFileSync(demoPython(), ["-m", "kakudo", "design", join(example, "comparison.json"),
    "--compare", "--format", "shared-json"]));
  const report = execFileSync(demoPython(), ["-m", "kakudo", "benefit", comparison, "--assumptions",
    join(example, "benefit-assumptions.json"), "--format", "json"]);
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  await page.goto(pathToFileURL(join(root, "information-value-optimization/index.html")).href);
  await page.locator("#import-file").setInputFiles({ name: "benefit-report.json", mimeType: "application/json", buffer: report });
  const view = page.getByRole("region", { name: "意思決定の費用対効果", exact: true });
  await view.getByRole("listitem").filter({ hasText: "差引効果" }).getByText("2 時間", { exact: true }).waitFor();
  assert.deepEqual(await view.getByRole("row", { name: /^標準/ }).getByRole("cell").allTextContents(),
    ["8", "6", "2", "0", "0", "2", "算定対象外"]);
  await view.getByText("費用の根拠と換算", { exact: true }).click();
  await view.getByText(/選択案.*E-007/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  const incomplete = JSON.parse(report);
  incomplete.assumptions.baseline = null;
  await page.locator("#import-file").setInputFiles({ name: "incomplete.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incomplete)) });
  await page.getByRole("alert").filter({ hasText: "kakudo benefit で出力した費用対効果の JSON" }).waitFor();
  assert.equal(await view.isVisible(), true);
  await page.locator("#case-select").selectOption("infrastructure");
  await view.waitFor({ state: "hidden" });
});

test("問い合わせ分類はRuriが未準備でも最初の50件を処理できる", { timeout: 20_000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const app = createApp({ origin });
  await page.route(origin + "/**", async route => {
    const incoming = route.request();
    const response = await app(new Request(incoming.url(), { method: incoming.method(), headers: await incoming.allHeaders() }));
    if (incoming.url().endsWith("/api/status?environment=1")) {
      const status = await response.json();
      assert.equal(status.environment.core.state, "ready");
      const notReady = { state: "needs_setup", detail: "追加依存を準備してください。" };
      status.environment = { ...status.environment, ranking: notReady, ruri_model: notReady, ruri: notReady, hybrid: notReady };
      return route.fulfill({ json: status });
    }
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.goto(origin + "/inquiry-classification/index.html");
  await page.getByRole("link", { name: "環境の準備手順" }).waitFor();
  assert.equal(await page.getByRole("radio", { name: "Ruriのみ" }).isDisabled(), true);
  assert.equal(await page.getByRole("radio", { name: "文字列のみ" }).isChecked(), true);
  await page.getByRole("button", { name: "分類開始" }).click();
  await page.getByText("16 / 50件が正解", { exact: true }).waitFor();
});

// WebGL 2 を使えないブラウザーと同じ状態のページを開く。
async function openWithoutWebgl(browser, id, viewport) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === "webgl2" ? null : getContext.call(this, type, ...rest);
    };
  });
  await page.goto(pathToFileURL(join(root, id, "index.html")).href);
  return page;
}

test("倉庫の地図は2Dと3Dで同じ時刻に同じ場所を描く", {
  skip: !requestedDemos.includes("warehouse-picking"), timeout: 60_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(pathToFileURL(join(root, "warehouse-picking/index.html")).href);
  await page.locator("#robots").fill("12");
  await page.getByRole("button", { name: "再計算", exact: true }).click();
  await page.getByRole("button", { name: "補充先も選ぶ", exact: true }).click();

  const show2d = page.getByRole("button", { name: "2D", exact: true });
  const show3d = page.getByRole("button", { name: "3D", exact: true });
  const read = () => page.evaluate(() => ({ drawn: WarehousePickingView.positions(), scene: WarehousePickingView.scene() }));
  const seek = time => page.evaluate(value => WarehousePickingView.seek(value), time);
  const assertDrawn = ({ drawn, scene }, label) => {
    for (const kind of ["robots", "shelves"]) {
      assert.equal(Object.keys(drawn[kind]).length, scene[kind].length, label);
      for (const { id, x, z } of scene[kind]) {
        assert.ok(Math.hypot(drawn[kind][id].x - x, drawn[kind][id].z - z) < 1e-6, label + " " + id);
      }
    }
  };

  // 455秒は、通路待ちと作業台の待ちが重なる時刻。
  const times = [0, 455, 1234.5, 3600];
  const flat = [];
  for (const time of times) {
    await seek(time);
    flat.push(await read());
    assertDrawn(flat.at(-1), "2D " + time);
  }
  const crowded = await page.evaluate(() => {
    const { engine, replay } = Kakudo.warehouse;
    const scenario = WarehousePickingScenario.createScenario("standard", { robotCount: 12 });
    const prepared = replay.prepareReplay(scenario, engine.simulate(scenario, "adaptive"));
    // 列へ入る途中の車は並んだ車の上を通ることがあるので、3秒前から全員が止まっている列を選ぶ。
    let most = { count: 0 };
    for (let time = 3; time <= prepared.horizon; time += 1) {
      const before = new Map(replay.sceneAt(prepared, time - 3).robots.map(robot => [robot.id, robot]));
      const { robots } = replay.sceneAt(prepared, time);
      for (const { node } of Object.values(prepared.stations)) {
        const lined = robots.filter(robot => (robot.state === "queue" || robot.state === "work") && robot.node === node);
        if (lined.some(({ id, x, z }) => before.get(id).x !== x || before.get(id).z !== z)) continue;
        const count = lined.filter(({ state }) => state === "queue").length;
        if (count > most.count) most = { count, time, node };
      }
    }
    return most;
  });
  assert.ok(crowded.count >= 2, JSON.stringify(crowded));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 950 });
    await page.waitForFunction(expected => document.getElementById("floor").clientWidth < expected, width);
    // 作業台で2台以上が待つ場面で、実際に描いた記号の範囲を比べる。
    await page.getByRole("button", { name: "締切・混雑で直送", exact: true }).click();
    await seek(crowded.time);
    const { drawn, scene } = await read();
    const lined = scene.robots.filter(({ state, node }) => (state === "queue" || state === "work") && node === crowded.node);
    assert.ok(lined.filter(({ state }) => state === "queue").length >= 2);
    const symbols = lined.map(({ id, shelfId }) => drawn.marks.filter(mark => mark.id === id || mark.id === shelfId));
    for (const [index, own] of symbols.entries()) {
      assert.ok(own.length, lined[index].id + " を描く");
      for (const other of symbols.slice(index + 1).flat()) {
        for (const mark of own) {
          const apart = Math.max(mark.left - other.right, other.left - mark.right, mark.top - other.bottom, other.top - mark.bottom);
          assert.ok(apart > -.01, width + " px で " + mark.id + " と " + other.id + " が重なる");
        }
      }
    }
    assert.match(await page.locator("#waiting-list").innerText(), new RegExp(lined.map(({ id }) => "(?=.*" + id + ")").join("")));
    await page.getByRole("button", { name: "補充先も選ぶ", exact: true }).click();
    await seek(455);
    assert.match(await page.locator("#waiting-list").innerText(), /通路待ち R\d\d/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.setViewportSize({ width: 1440, height: 950 });

  await seek(455);
  await show3d.click();
  const has3d = await show3d.getAttribute("aria-pressed") === "true";
  if (!has3d) {
    console.log("倉庫の3D: 未確認（このChromiumではWebGL 2を使えません）");
    assert.match(await page.locator("#view-note").innerText(), /WebGL 2/);
  } else {
    // 直接、先へ進めてから戻る、手前から60倍で再生してから合わせる、の3通り。
    const approaches = [
      time => seek(time),
      async time => { await seek(Math.min(3600, time + 300)); await seek(time); },
      async time => {
        await seek(Math.max(0, time - 60));
        await page.locator("#speed").selectOption("60");
        const start = Number(await page.locator("#replay-time").inputValue());
        if (start < 3600) {
          await page.locator("#play").click();
          await page.waitForFunction(value => Number(document.getElementById("replay-time").value) > value, start);
        }
        await seek(time);
      },
    ];
    for (const [index, time] of times.entries()) {
      for (const approach of approaches) {
        await approach(time);
        const solid = await read();
        assertDrawn(solid, "3D " + time);
        assert.deepEqual(solid.scene, flat[index].scene);
      }
    }
    for (const view of ["上から", "斜めから"]) {
      const button = page.getByRole("button", { name: view, exact: true });
      await button.click();
      assert.equal(await button.getAttribute("aria-pressed"), "true");
    }
    // 捨てて作り直しても同じ場所に描く。
    await seek(455);
    for (let count = 0; count < 2; count += 1) {
      await page.evaluate(() => WarehousePickingView.recreate3d());
      assert.equal(await page.locator("#floor-3d canvas").count(), 1);
      assertDrawn(await read(), "作り直し");
    }
    // 時刻と方式を保ったまま2Dへ戻る。
    await show2d.click();
    assert.equal(await page.locator("#clock").innerText(), "07:35");
    assertDrawn(await read(), "2Dへ戻す");
    await show3d.click();
    await page.locator("#floor-3d canvas").evaluate(canvas => canvas.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
    await page.locator("#floor").waitFor({ state: "visible" });
    assert.match(await page.locator("#view-note").innerText(), /WebGL 2/);
    assertDrawn(await read(), "描画が止まった後");
    console.log("倉庫の3D: 確認済み");
  }

  await page.locator("#scenario").selectOption("s07");
  await page.getByRole("button", { name: "再計算", exact: true }).click();
  assert.equal(await show3d.isDisabled(), true);
  assert.match(await page.locator("#view-note").innerText(), /縮尺なしの図/);
  assert.deepEqual(pageErrors, []);

  const plain = await openWithoutWebgl(browser, "warehouse-picking", { width: 390, height: 850 });
  await plain.getByRole("button", { name: "3D", exact: true }).click();
  assert.match(await plain.locator("#view-note").innerText(), /WebGL 2を使えない/);
  assert.equal(await plain.locator("#floor").isVisible(), true);
  assert.equal(await plain.locator("#floor-3d canvas").count(), 0);
});

test("運転席の死角は床の色と歩行者の判定が一致する", {
  skip: !requestedDemos.includes("forklift-visibility"), timeout: 60_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  page.setDefaultTimeout(8000);
  await page.goto(pathToFileURL(join(root, "forklift-visibility/index.html")).href);

  // 歩行者を動かしながら、画面に描いた床の色を読み戻して判定と比べる。
  const compare = target => target.evaluate(() => {
    const { cellCenter, snapToCell, FLOOR } = Kakudo.visibility.sight;
    const { FLOOR_COLORS } = ForkliftFloorMap;
    const view = ForkliftVisibilityView;
    const hex = color => color && "#" + color.map(value => value.toString(16).padStart(2, "0")).join("");
    const { site } = view.state();
    const margin = 2 * site.length / document.getElementById("plan").clientWidth;
    const result = { compared: 0, plan: 0, scene: 0, mirrored: 0, states: new Set() };
    document.querySelector('#view-picker [data-view="top"]').click();
    for (const [height, button] of Array.from(document.getElementById("height-picker").children).entries()) {
      button.click();
      const { floor, distance } = view.state();
      const { columns, rows, cells } = floor;
      for (let index = 5; index < cells.length; index += 811) {
        const place = snapToCell(site, cellCenter(site, index % columns, Math.floor(index / columns)));
        if (!place) continue;
        // 車の絵が重なる升は、床の色を読めない。
        const { x, z } = Kakudo.visibility.site.roadPose(site, distance);
        if (Math.hypot(place.x - x, place.z - z) < 2.5) continue;
        // 棚の枠線のすぐ隣の升には、線のにじみが重なる。
        const nearRack = site.racks.some(({ bounds: { min, max } }) => place.x > min.x - margin && place.x < max.x + margin
          && place.z > min.z - margin && place.z < max.z + margin);
        if (nearRack) continue;
        view.placePerson(place);
        const { seen } = view.state();
        const expected = FLOOR_COLORS[seen.visible[height] ? FLOOR.visible : FLOOR.hidden];
        result.compared += 1;
        result.states.add(seen.state);
        result.plan += Number(hex(view.plan.colorAt(place)) === expected);
        if (view.scene) result.scene += Number(hex(view.scene.colorAt(place)) === expected);
      }
      // 左右や前後を取り違えると必ず食い違う、対称でない配置であること。
      for (let index = 0; index < cells.length; index += 1) {
        const column = index % columns;
        const row = Math.floor(index / columns);
        result.mirrored += Number(cells[index] !== cells[row * columns + columns - 1 - column]);
        result.mirrored += Number(cells[index] !== cells[(rows - 1 - row) * columns + column]);
      }
    }
    return { ...result, states: Array.from(result.states).sort(), has3d: !!view.scene };
  });
  // 3Dの色は、モデルを置いた状態で読む。
  if (await page.evaluate(() => !!ForkliftVisibilityView.scene)) await page.waitForFunction(() => ForkliftVisibilityView.scene.drawsModels);
  const colors = await compare(page.locator("body"));
  assert.ok(colors.compared >= 25 && colors.mirrored > 1000, JSON.stringify(colors));
  assert.equal(colors.plan, colors.compared, JSON.stringify(colors));
  if (colors.has3d) assert.equal(colors.scene, colors.compared, JSON.stringify(colors));
  if (colors.has3d) {
    await page.getByRole("button", { name: "運転席", exact: true }).click();
    assert.equal(await page.locator("#driver-note").isVisible(), true);
    await page.locator("#scene canvas").evaluate(canvas => canvas.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
    await page.locator("#scene-missing").waitFor();
    assert.equal(await page.locator("#driver-note").isVisible(), false);
  }
  console.log("死角の3D: " + (colors.has3d ? "確認済み" : "未確認（このChromiumではWebGL 2を使えません）"));

  const plain = await openWithoutWebgl(browser, "forklift-visibility", { width: 390, height: 850 });
  assert.match(await plain.getByRole("status").filter({ hasText: "WebGL 2" }).innerText(), /平面図と判定は使えます/);
  assert.equal(await plain.locator("#scene canvas").count(), 0);
  assert.equal(await plain.locator("#driver-note").isVisible(), false);
  const plan = await compare(plain.locator("body"));
  assert.equal(plan.has3d, false);
  assert.equal(plan.plan, plan.compared, JSON.stringify(plan));
  assert.equal(await plain.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("運転席の死角は3Dモデルを読めなくても箱で動く", {
  skip: !requestedDemos.includes("forklift-visibility"), timeout: 60_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  t.after(() => browser.close());
  const open = async prepare => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    page.setDefaultTimeout(8000);
    const seen = { errors: [], warnings: [], outside: [] };
    page.on("pageerror", error => seen.errors.push(error.message));
    page.on("console", message => { if (message.text().includes("3Dモデルを読めない")) seen.warnings.push(message.text()); });
    page.on("request", request => { if (!/^(file|blob|data):/.test(request.url())) seen.outside.push(request.url()); });
    await prepare?.(page);
    await page.goto(pathToFileURL(join(root, "forklift-visibility/index.html")).href);
    await page.locator("#person-state").filter({ hasText: "見えない" }).waitFor();
    return { page, seen };
  };
  // 同じ条件の判定と床の色を、文字にして比べる。
  const answers = page => page.evaluate(() => {
    const { floor, seen } = ForkliftVisibilityView.state();
    return seen.state + seen.visible.join() + Array.from(floor.cells).join("");
  });

  // 中央の目からの線を、描いた物が遮るかと、計算の箱が遮るかを比べる。
  const compare = (page, rackLoads) => page.evaluate(async loads => {
    const { cellCenter, createObserver, HEIGHTS, isVisible, snapToCell } = Kakudo.visibility.sight;
    const { DEFAULT_VEHICLE } = Kakudo.visibility.vehicle;
    const select = document.getElementById("rack-loads");
    select.value = loads;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    const { site, floor, distance } = ForkliftVisibilityView.state();
    const pose = Kakudo.visibility.site.roadPose(site, distance);
    const observer = createObserver(site, pose, DEFAULT_VEHICLE);
    const middle = { ...observer, eyes: [observer.eyes[2]] };
    const eye = Kakudo.visibility.geometry.toWorld(pose, observer.eyes[2]);
    const result = { points: 0, hidden: 0, onlyDrawn: 0, onlyCalculated: 0 };
    for (let index = 5; index < floor.cells.length; index += 61) {
      const place = snapToCell(site, cellCenter(site, index % floor.columns, Math.floor(index / floor.columns)));
      if (!place) continue;
      for (const y of HEIGHTS) {
        const point = { ...place, y };
        const drawn = ForkliftVisibilityView.scene.hides(eye, point);
        const hidden = !isVisible(middle, point);
        result.points += 1;
        result.hidden += Number(hidden);
        result.onlyDrawn += Number(drawn && !hidden);
        result.onlyCalculated += Number(!drawn && hidden);
      }
    }
    select.value = "high";
    select.dispatchEvent(new Event("input", { bubbles: true }));
    return result;
  }, rackLoads);
  const agrees = async (page, limits) => {
    for (const [rackLoads, limit] of Object.entries(limits)) {
      const result = await compare(page, rackLoads);
      const text = rackLoads + " " + JSON.stringify(result);
      assert.ok(result.points > 300 && result.hidden > result.points * .2, text);
      assert.ok(result.onlyDrawn + result.onlyCalculated <= result.points * limit, text);
    }
  };

  const { page, seen } = await open();
  if (!await page.evaluate(() => !!ForkliftVisibilityView.scene)) {
    t.skip("このChromiumではWebGL 2を使えません");
    return;
  }
  await page.waitForFunction(() => ForkliftVisibilityView.scene.drawsModels);
  const expected = await answers(page);
  // モデルには、計算に入れない筋かいなどの細部があり、「高い」で2.1%、「なし」で7.1%食い違う。
  // 車の前後を逆にすると「高い」で7.6%、棚の向きを逆にすると「なし」で23.6%になる。
  await agrees(page, { high: .04, none: .1 });

  // 読んでいる間に閉じても、後から描こうとしない。
  const closed = await page.evaluate(async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const scene = ForkliftScene.create(host, { onPlace() {}, onLost() {} });
    scene.dispose();
    await ForkliftModelParts.read(ShippingThree, ForkliftModels).then(ForkliftModelParts.dispose);
    await new Promise(resolve => setTimeout(resolve, 200));
    const result = { drawsModels: scene.drawsModels, left: host.childElementCount };
    host.remove();
    return result;
  });
  assert.deepEqual(closed, { drawsModels: false, left: 0 });
  assert.deepEqual(seen, { errors: [], warnings: [], outside: [] });

  const missing = await open(target => target.route("**/*-model.js", route => route.abort()));
  // 読めても、置くための部品が無いモデル。
  const renamed = await open(target => target.route("**/rack-model.js", async route => {
    const source = await readFile(join(root, "forklift-visibility/rack-model.js"), "utf8");
    const [, text] = source.match(/"base64":"([^"]+)"/);
    const bytes = Buffer.from(Buffer.from(text, "base64").toString("latin1").replaceAll('"beam"', '"beem"'), "latin1");
    await route.fulfill({ contentType: "text/javascript", body: source.replace(text, bytes.toString("base64")) });
  }));
  const broken = await open(target => target.addInitScript(() => {
    const models = Object.freeze({ forklift: { base64: "AAAA" }, pallet: { base64: "AAAA" }, rack: { base64: "AAAA" } });
    Object.defineProperty(globalThis, "ForkliftModels", { value: models });
  }));
  for (const { page: target, seen: found } of [missing, broken, renamed]) {
    await target.waitForTimeout(300);
    assert.equal(await target.evaluate(() => ForkliftVisibilityView.scene.drawsModels), false);
    assert.equal(await answers(target), expected);
    await agrees(target, { high: .005, none: .005 });
    await target.locator("#rack-loads").selectOption("low");
    assert.notEqual(await target.locator("#person-state").innerText(), "見えない");
    assert.deepEqual(found.errors, []);
  }
  assert.equal(await missing.page.evaluate(() => typeof ForkliftModels), "undefined");
  assert.equal(broken.seen.warnings.length, 1);
  assert.equal(renamed.seen.warnings.length, 1);
});

test("Chromiumでデモの閲覧・キーボード操作・復旧を検証", { timeout: 240_000 }, async t => {
  await mkdir(artifacts, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    for (const { id } of checkedDemos) {
      await t.test(id, { timeout: 30_000 }, async demo => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
        demo.after(() => context.close());
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          await page.goto(pathToFileURL(join(root, id, "index.html")).href);
          await page.getByRole("heading", { level: 1 }).waitFor();
          if (id === "mountain-search") {
            const { width, height } = await page.locator("#map").boundingBox();
            assert.ok(Math.abs(height - width * (510 / 900)) < 1, "山岳捜索の地図は縦横比を保つ");
          }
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
      });
    }
    if (requestedDemos.includes("semantic-integration")) await checkHostedSemanticReview(browser);
    if (requestedDemos.includes("answer-detective")) await checkHostedAnswerDetective(browser);
    if (requestedDemos.includes("fermi-estimation")) await checkHostedFermi(browser);
    if (requestedDemos.includes("workload-analysis")) await checkHostedWorkload(browser);
    if (requestedDemos.includes("data-architecture")) await checkHostedDataPlacement(browser);
  } finally {
    await browser.close();
  }
});
