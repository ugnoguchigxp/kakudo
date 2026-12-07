"use strict";

const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { chromium } = require("playwright");

const demo = resolve(__dirname, "../../examples/business-process-mining/index.html");
require("../../examples/business-process-mining/demo-report.js");
const sample = globalThis.KakudoProcessMiningSample;
const setReport = (page, data) => page.locator("#report-file").setInputFiles({
  name: "analysis.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)),
});

test("業務プロセス分析で期限超過から注文と元ログを確認できる", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(demo).href);
    assert.match(await page.locator("#analysis-source").innerText(), /800注文 · 10,000イベント/);
    assert.equal(await page.locator("#late-orders").innerText(), "74件");
    assert.match(await page.locator("#stage-list button").first().innerText(), /配送先の再確認/);
    assert.equal(await page.locator("#order-select").inputValue(), "ORD-0621");
    assert.match(await page.locator(".intervals").innerText(), /5時間20分/);
    await page.locator(".timeline summary").filter({ hasText: "配送先差し戻し" }).press("Enter");
    assert.match(await page.locator(".raw-evidence:visible").innerText(), /erp.csv.gz 739行.*ADDRESS_RETURNED/s);

    await page.locator("#stage-sort").selectOption("duration");
    const approval = page.locator("#stage-list button").first();
    assert.match(await approval.innerText(), /承認の着手待ち.*14時間/s);
    await approval.press("Enter");
    await page.locator("#order-select").selectOption("ORD-0443");
    assert.match(await page.locator("#order-detail").innerText(), /期限内.*14時間.*着手から完了まで 2分/s);
    await page.getByRole("button", { name: /出荷指示の連携/ }).press("Enter");
    assert.equal(await page.locator("#order-select").inputValue(), "ORD-0443");
    assert.match(await page.locator(".intervals").innerText(), /10秒/);
    await approval.press("Enter");
    await page.locator("#order-select").selectOption("ORD-0796");
    assert.match(await page.locator(".intervals").innerText(), /区間時間は未計測.*依頼から完了まで 18時間17分/s);

    await page.getByRole("button", { name: "実績フロー" }).press("Enter");
    assert.equal(await page.locator("#route-list button").count(), 6);
    await page.locator("#transition-detail summary").press("Enter");
    assert.match(await page.locator("#transition-list").innerText(), /通過回数/);
    await page.getByRole("button", { name: "逸脱 2" }).press("Enter");
    assert.equal(await page.locator("#order-select").inputValue(), "ORD-0792");
    assert.match(await page.locator("#order-detail").innerText(), /取得済みの承認履歴に出荷前の承認がない/);
    await page.getByRole("button", { name: "判定保留 2" }).press("Enter");
    assert.equal(await page.locator("#order-select").inputValue(), "ORD-0791");
    assert.match(await page.locator("#order-detail").innerText(), /出荷前の承認履歴の取得範囲が不足/);
    await page.locator("#order-select").selectOption("ORD-0797");
    assert.match(await page.locator("#order-detail").innerText(), /承認と出荷の先後を確認できない/);

    await page.getByRole("button", { name: "データ品質" }).press("Enter");
    assert.ok((await page.locator("#quality-summary").innerText()).includes("9,996 / 10,000イベント"));
    await page.locator("#issue-detail summary").press("Enter");
    await page.getByRole("button", { name: "ORD-0798", exact: true }).first().press("Enter");
    assert.match(await page.locator("#order-detail").innerText(), /同じIDに異なる内容/);

    const stages = sample.stages.map((stage) => stage.id === "address"
      ? { ...stage, order_ids: ["ORD-0795", ...stage.order_ids.slice(1)] } : stage);
    const variants = sample.flow.variants.map((variant, index) => index === 0
      ? { ...variant, order_ids: ["ORD-0795", ...variant.order_ids.slice(1)] } : variant);
    const alert = page.getByRole("alert");
    const summary = { ...sample.summary, deadlines: { ...sample.summary.deadlines, late: 75 } };
    const period = { ...sample.period, start: "2026-11-01" };
    for (const broken of [{ cases: [] }, { stages }, { flow: { ...sample.flow, variants } }, { summary }, { period }]) {
      await setReport(page, { ...sample, name: "持ち込み分析" });
      await page.getByRole("heading", { name: "持ち込み分析" }).waitFor();
      await alert.waitFor({ state: "hidden" });
      await setReport(page, { ...sample, ...broken });
      await alert.waitFor({ timeout: 4000 });
      assert.match(await alert.innerText(), /項目、参照先、または集計結果に不整合/);
      assert.equal(await page.locator("#analysis-name").innerText(), "持ち込み分析");
    }
    await page.getByRole("button", { name: "合成ログに戻す" }).press("Enter");
    await page.getByRole("heading", { name: "受注から出荷まで" }).waitFor();
    assert.equal(await page.getByRole("alert").isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("狭い画面で分析と注文履歴を横にはみ出さずに表示する", async () => {
  const browser = await chromium.launch();
  try {
    const longLabel = "address_verification_requested_on_shipping_branch_without_manual_resolution".repeat(3);
    const report = {
      ...sample,
      activities: { ...sample.activities, address_returned: longLabel },
      inputs: { ...sample.inputs, erp: { ...sample.inputs.erp, label: longLabel } },
    };
    for (const width of [320, 736]) {
      const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width === 320 });
      await page.goto(pathToFileURL(demo).href);
      await setReport(page, report);
      await page.locator("#analysis-source").filter({ hasText: "analysis.json" }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "滞留分析");
      for (const name of ["実績フロー", "データ品質", "滞留分析"]) {
        await page.getByRole("button", { name }).press("Enter");
        if (name === "実績フロー") {
          await page.locator("#transition-detail summary").press("Enter");
          assert.equal(await page.locator("#transition-list .table-scroll table").isVisible(), true);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name);
      }
      await page.getByRole("link", { name: "選択した注文の履歴へ" }).press("Enter");
      assert.equal(await page.evaluate(() => document.activeElement.id), "order-select");
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
