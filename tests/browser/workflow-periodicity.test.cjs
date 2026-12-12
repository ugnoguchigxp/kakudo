"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const endpoint = `${origin}/api/workflow-periodicity/analyze`;

test("分析ルートはシード42の判定とグラフ用データを返す", async () => {
  const app = createApp({ origin });
  const post = (seed, from = origin) => app(new Request(endpoint, {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify({ seed }),
  }));
  const response = await post(42);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.seed, 42);
  assert.equal(result.power_threshold_percent, 30);
  assert.deepEqual(result.cases.map((entry) => entry.period_minutes), [60, 90, null, 60, 90]);
  assert.deepEqual(result.cases.map((entry) => entry.profile?.cause ?? null), [
    "stoppage", "stoppage", null, "batch_arrivals", "batch_arrivals",
  ]);
  assert.deepEqual(result.cases[2].daily_peaks, [160, 90, 180]);
  assert.equal(result.cases[0].comparison.waiting.length, 360);
  assert.equal(result.cases[1].comparison.daily_power_percent.length, 3);
  assert.equal((await post(-1)).status, 422);
  assert.equal((await post(42, "http://localhost:4178")).status, 403);
});

test("比較画面を開き、シードを変えて5ケースを再計算できる", { timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const app = createApp({ origin });
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const response = await app(new Request(request.url(), {
        method: request.method(), headers: await request.allHeaders(), body: request.postDataBuffer() ?? undefined,
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);
    await page.getByRole("link", { name: "工程の渋滞周期", exact: true }).click();
    await page.getByText("シード 42 を表示中").waitFor();
    const table = page.getByRole("table", { name: "判定一覧" });
    assert.equal(await table.locator("tbody tr").count(), 5);
    assert.match(await table.getByRole("row", { name: /不規則な停止/ }).innerText(), /周期未検出.*160 \/ 90 \/ 180/s);
    assert.match(await table.getByRole("row", { name: /90分おきに一括投入/ }).innerText(), /90分.*一括投入/s);

    const firstChart = page.locator("#comparison-rows canvas[height]").first();
    const initialTrace = await firstChart.evaluate((canvas) => canvas.toDataURL());
    await page.getByLabel("乱数シード").fill("106");
    await page.getByRole("button", { name: "再計算" }).click();
    await page.getByText("シード 106 を表示中").waitFor();
    assert.notEqual(await firstChart.evaluate((canvas) => canvas.toDataURL()), initialTrace);
    assert.equal(await page.locator("canvas").count(), 10);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText("日別FFTスペクトル（%）").first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
