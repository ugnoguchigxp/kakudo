"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFile } = require("node:fs/promises");
const test = require("node:test");
const { chromium } = require("playwright");
const { createApp } = require("../../examples/fermi-estimation/serve.cjs");
const { demoPython } = require("../../examples/shared/python-worker.cjs");

const origin = "http://127.0.0.1:4178";
const requested = process.env.KAKUDO_DEMOS;

test("広域の19便を地図で比較し、費用・締切余裕と受入枠を再試算できる", {
  // About 10 s alone; over 30 s while the other browser test files run in parallel.
  timeout: 90_000,
  skip: requested && !requested.split(",").includes("manufacturing-logistics-optimization"),
}, async () => {
  const browser = await chromium.launch({ executablePath: process.env.KAKUDO_CHROMIUM_PATH });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    const app = createApp();
    let holdNext = false;
    let failNext = false;
    await context.route(origin + "/**", async (route) => {
      const request = route.request();
      const isPlan = request.url().endsWith("/api/manufacturing-logistics/plan");
      if (isPlan && failNext) {
        failNext = false;
        await route.fulfill({ status: 502, json: { error: "試験用の通信エラー" } });
        return;
      }
      const delayed = isPlan && holdNext;
      if (delayed) {
        holdNext = false;
        held.resolve();
        await release.promise;
      }
      const response = await app(new Request(request.url(), { method: request.method(),
        headers: await request.allHeaders(), body: request.postDataBuffer() || undefined }));
      const fulfilled = route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()) });
      if (delayed) await fulfilled.catch(() => {}).finally(finished.resolve); // The page aborts the old request.
      else await fulfilled;
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin + "/");
    await page.getByRole("link", { name: "工場間輸送・空容器回収" }).click();
    await page.getByRole("cell", { name: "19便", exact: true }).waitFor();
    await page.getByText("19拠点・19輸送区間", { exact: true }).waitFor();
    await page.locator("#current-conflicts").getByText(/甲府のバースの利用上限を 10:00/).waitFor();
    const overview = page.getByRole("button", { name: "広域地図" });
    const canvas = page.getByRole("img", { name: /輸送地図|を結ぶ輸送区間/ });
    const slider = page.getByRole("slider", { name: "再生時刻（JST）" });
    const picker = page.getByLabel("確認する便");
    assert.equal(await overview.getAttribute("aria-pressed"), "true");
    assert.equal(await picker.locator("option").count(), 19);
    assert.equal(await page.locator("#timeline tbody tr").count(), 19);
    assert.equal(await slider.getAttribute("aria-valuetext"), "06:50 日本時間");
    const firstFrame = await canvas.evaluate((item) => item.toDataURL());
    await slider.evaluate((input) => {
      input.value = "295"; // 06:50 + 295 minutes
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(await slider.getAttribute("aria-valuetext"), "11:45 日本時間");
    assert.equal(await page.locator("#network-driving").textContent(), "11 / 19便");
    assert.equal(await page.locator("#network-delivered").textContent(), "22ロット");
    assert.equal(await page.locator("#network-boxes").textContent(), "16個");
    const movingFrame = await canvas.evaluate((item) => item.toDataURL());
    assert.notEqual(movingFrame, firstFrame);
    await picker.selectOption({ label: "青森 → 盛岡 · V02" });
    assert.match(await page.locator("#route-stage").textContent(), /復路を走行中/);
    await picker.selectOption({ label: "岡山 → 高松 · V15" });
    assert.match(await page.locator("#route-stage").textContent(), /岡山で運行完了/);
    await picker.selectOption({ label: "熊本 → 鹿児島 · V19" });
    assert.match(await page.locator("#route-stage").textContent(), /復路を走行中/);
    assert.equal(await page.locator("#route-load").textContent(), "空箱 8個");
    const selectedFrame = await canvas.evaluate((item) => item.toDataURL());
    await page.getByRole("button", { name: "輸送区間" }).press("Enter");
    await page.getByRole("img", { name: "熊本と鹿児島を結ぶ輸送区間" }).waitFor();
    assert.notEqual(await canvas.evaluate((item) => item.toDataURL()), selectedFrame);
    assert.equal(await slider.getAttribute("aria-valuetext"), "11:45 日本時間");
    await slider.press("End");
    assert.equal(await slider.getAttribute("aria-valuetext"), "17:40 日本時間");
    assert.equal(await page.locator("#network-delivered").textContent(), "38ロット");
    assert.equal(await page.locator("#network-boxes").textContent(), "152個");

    await page.setViewportSize({ width: 390, height: 850 });
    await overview.press("Enter");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await canvas.evaluate((item) => item.getBoundingClientRect().right <= innerWidth));
    await page.getByLabel("川越便の供給期限").fill("11:14");
    await page.getByRole("button", { name: "再計算", exact: true }).click();
    await page.locator("#proposed-conflicts").getByText(/供給期限 11:14/).waitFor();
    await page.getByText("成立する便があると再生できます。", { exact: true }).waitFor();
    assert.equal(await slider.isVisible(), false);
    assert.equal(await overview.getAttribute("aria-pressed"), "true");

    const costDifference = page.locator("#cost-difference");
    assert.equal(await costDifference.isVisible(), false);
    await page.getByLabel("シナリオ").selectOption("cost-comparison");
    await costDifference.getByText("1,250円削減", { exact: true }).waitFor();
    const comparisonBody = page.locator("#comparison-body");
    assert.deepEqual(await comparisonBody.getByRole("row", { name: /^成立性/ }).getByRole("cell").allTextContents(), ["成立", "成立"]);
    assert.deepEqual(await comparisonBody.getByRole("row", { name: /^費用/ }).getByRole("cell").allTextContents(), ["598,250円", "597,000円"]);
    assert.deepEqual(await comparisonBody.getByRole("row", { name: /^荷待ち時間/ }).getByRole("cell").allTextContents(), ["50分", "0分"]);
    const replayPlans = page.getByRole("group", { name: "地図に表示する計画" });
    const baselineView = replayPlans.getByRole("button", { name: "現行案", exact: true });
    const proposalView = replayPlans.getByRole("button", { name: "提案", exact: true });
    await picker.selectOption({ label: "川越 → 甲府 · V01" });
    await page.getByRole("button", { name: "輸送区間" }).press("Enter");
    await slider.evaluate((input) => {
      input.value = "190"; // 06:50 + 190 minutes
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(await proposalView.getAttribute("aria-pressed"), "true");
    assert.match(await page.locator("#route-stage").textContent(), /往路を走行中/);
    assert.equal(await page.locator("#route-wait").textContent(), "0分");
    const proposalFrame = await canvas.evaluate((item) => item.toDataURL());
    await baselineView.press("Enter");
    assert.equal(await baselineView.getAttribute("aria-pressed"), "true");
    await page.getByRole("img", { name: "川越と甲府を結ぶ輸送区間・現行案" }).waitFor();
    assert.equal(await picker.inputValue(), "RUN01");
    assert.equal(await slider.getAttribute("aria-valuetext"), "10:00 日本時間");
    assert.match(await page.locator("#route-stage").textContent(), /甲府で荷待ち/);
    assert.equal(await page.locator("#route-wait").textContent(), "50分（09:40–10:30）");
    assert.equal(await page.locator("#network-waiting").textContent(), "1便");
    assert.notEqual(await canvas.evaluate((item) => item.toDataURL()), proposalFrame);
    assert.equal(await page.locator("#timeline-title").textContent(), "現行便の時刻表");
    await proposalView.press("Enter");
    assert.equal(await picker.inputValue(), "RUN01-LATER");
    assert.equal(await slider.getAttribute("aria-valuetext"), "10:00 日本時間");
    assert.equal(await canvas.evaluate((item) => item.toDataURL()), proposalFrame);
    assert.equal(await page.locator("#network-waiting").textContent(), "0便");

    const costDetails = page.getByText("検証と費用の明細", { exact: true });
    await costDetails.press("Enter");
    const costTable = page.locator("#cost-details");
    await costTable.getByRole("columnheader", { name: "差額" }).waitFor();
    assert.deepEqual(await costTable.getByRole("row", { name: /^乗務/ }).getByRole("cell").allTextContents(), ["207,050円", "205,300円", "-1,750円"]);
    assert.deepEqual(await costTable.getByRole("row", { name: /^作業枠変更/ }).getByRole("cell").allTextContents(), ["0円", "500円", "+500円"]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await costDetails.press("Enter");
    const priority = page.getByLabel("試算方針");
    const calculate = page.getByRole("button", { name: "再計算", exact: true });
    await priority.selectOption("deadline");
    await calculate.click();
    await costDifference.getByText("2,250円増加", { exact: true }).waitFor();
    assert.deepEqual(await comparisonBody.getByRole("row", { name: /^費用/ }).getByRole("cell").allTextContents(), ["598,250円", "600,500円"]);
    assert.deepEqual(await comparisonBody.getByRole("row", { name: /^川越便の締切余裕/ }).getByRole("cell").allTextContents(), ["0分", "75分"]);
    assert.equal(await picker.inputValue(), "RUN01-EARLY");
    assert.equal(await slider.getAttribute("aria-valuetext"), "06:45 日本時間");
    await baselineView.press("Enter");
    assert.equal(await slider.getAttribute("aria-valuetext"), "06:45 日本時間");
    assert.match(await page.locator("#route-stage").textContent(), /川越で出発準備前/);
    await proposalView.press("Enter");
    assert.equal(await slider.getAttribute("aria-valuetext"), "06:45 日本時間");
    assert.match(await page.locator("#route-stage").textContent(), /川越で点検/);
    await priority.selectOption("cost");
    await page.getByLabel("川越便の荷積み可能時刻").fill("07:45");
    await calculate.click();
    await page.locator("#current-conflicts").getByText(/荷積み開始 07:20.*荷揃い 07:45/).waitFor();
    assert.equal(await costDifference.isVisible(), false);
    assert.equal(await replayPlans.isVisible(), false);

    await page.setViewportSize({ width: 1440, height: 950 });
    await page.getByLabel("シナリオ").selectOption("delayed");
    await page.getByLabel("工場Bの空箱在庫（個）").waitFor();
    await page.getByRole("cell", { name: "成立しない", exact: true }).waitFor();
    await page.getByText("法令適合 未判定", { exact: true }).waitFor();
    await page.getByRole("button", { name: "この枠で再計算" }).press("Enter");
    await page.waitForFunction(() => document.activeElement.id === "comparison-title");
    for (const label of ["11:15", "12:30・8個", "14,000円"]) {
      await page.getByRole("cell", { name: label, exact: true }).waitFor();
    }
    await page.getByRole("heading", { name: "日本地図で輸送を再生" }).waitFor();
    assert.equal(await page.locator("#route-clock").innerText(), "08:50");
    const next = page.getByRole("button", { name: "次の作業" });
    for (const label of ["09:00", "09:30", "10:30", "11:00", "11:15"]) {
      await next.press("Enter");
      assert.equal(await page.locator("#route-clock").innerText(), label);
    }
    assert.match(await page.locator("#route-stage").innerText(), /復路を走行中/);
    assert.equal(await page.locator("#route-load").innerText(), "空箱 8個");
    assert.equal(await page.locator("#route-stock").innerText(), "工場A 0個 ／ 工場B 0個");
    assert.match(await page.locator("#route-delivery").innerText(), /部品供給済み/);
    const formerMap = await canvas.evaluate((item) => item.toDataURL());
    await overview.press("Enter");
    assert.equal(await overview.getAttribute("aria-pressed"), "true");
    assert.notEqual(await canvas.evaluate((item) => item.toDataURL()), formerMap);
    assert.equal(await page.locator("#route-clock").innerText(), "11:15");
    await slider.press("End");
    assert.equal(await page.locator("#route-clock").innerText(), "12:40");
    assert.equal(await page.locator("#route-stock").innerText(), "工場A 8個 ／ 工場B 0個");
    assert.match(await page.locator("#route-delivery").innerText(), /空箱受入済み/);
    await page.getByRole("button", { name: "もう一度再生" }).press("Enter");
    await page.waitForFunction(() => {
      const slider = document.getElementById("route-time");
      return slider.valueAsNumber > 0 && slider.valueAsNumber < 100;
    });
    await page.getByRole("button", { name: "一時停止" }).press("Enter");
    const download = async (name) => {
      const [saved] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
      return saved.path();
    };
    const result = await download("結果JSONを保存");
    await page.getByText("検証と費用の明細", { exact: true }).click();
    const input = await download("入力JSONを保存");
    const verify = execFileSync(demoPython(), ["-m", "kakudo", "manufacturing-logistics", "verify", input, result], { encoding: "utf8" });
    assert.equal(JSON.parse(verify).verified_plans, 1);
    assert.equal(JSON.parse(await readFile(result, "utf8")).requested_change, "MOVE-DOCK");

    const recalc = page.getByRole("button", { name: "再計算", exact: true });
    const stock = page.getByLabel("工場Bの空箱在庫（個）");
    await stock.fill("-1");
    await recalc.press("Enter");
    await page.getByRole("alert").filter({ hasText: "工場Bの空箱在庫（個）を確認してください。" }).waitFor();
    assert.equal(await stock.getAttribute("aria-invalid"), "true");
    await stock.fill("8");
    await page.getByRole("alert").waitFor({ state: "hidden" });
    await page.getByLabel("供給期限").fill("11:14");
    await page.getByText(/前回の結果.*供給期限 11:15/).waitFor();
    await recalc.press("Enter");
    await page.locator("#proposed-conflicts").getByText(/供給期限 11:14/).waitFor();
    await page.getByText("成立する便があると再生できます。", { exact: true }).waitFor();
    assert.equal(await slider.isVisible(), false);
    await page.getByLabel("供給期限").fill("11:15");
    await stock.fill("7");
    await recalc.click();
    await page.locator("#proposed-conflicts").getByText(/期末までに空容器 8個/).waitFor();

    await stock.fill("8");
    failNext = true;
    await recalc.click();
    await page.getByRole("alert").filter({ hasText: "試験用の通信エラー" }).waitFor();
    await recalc.click();
    await page.getByRole("cell", { name: "14,000円", exact: true }).waitFor();

    await page.getByLabel("供給期限").fill("11:14");
    holdNext = true;
    await recalc.click();
    await held.promise;
    await page.getByLabel("供給期限").fill("11:15");
    await page.getByLabel("荷積み可能時刻").fill("08:30");
    await recalc.click();
    await page.getByRole("heading", { name: "現行便の時刻表" }).waitFor();
    release.resolve();
    await finished.promise;
    assert.match(await page.locator("#applied-conditions").innerText(), /荷揃い 08:30.*供給期限 11:15/);
    await costDifference.getByText("0円（同額）", { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 850 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await canvas.evaluate((item) => item.getBoundingClientRect().right <= innerWidth));
    assert.equal(await slider.getAttribute("aria-valuetext"), "08:20 日本時間");
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await browser.close();
  }
});
