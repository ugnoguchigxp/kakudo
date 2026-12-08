"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const format = require("./format.js");

test("fixedとpercentFixedは欠測を既存の記号で示す", () => {
  assert.equal(format.fixed(1.23456), "1.235");
  assert.equal(format.fixed(1.2, 1), "1.2");
  assert.equal(format.fixed(Number.NaN), "—");
  assert.equal(format.fixed(Number.POSITIVE_INFINITY), "—");
  assert.equal(format.percentFixed(0.1234), "12.34%");
  assert.equal(format.percentFixed(0.5, 1), "50.0%");
  assert.equal(format.percentFixed(null), "—");
  assert.equal(format.percentRounded(0.126), "13%");
});

test("localeとpercentLocaleはnullを欠測として扱う", () => {
  assert.equal(format.locale(null), "—");
  assert.equal(format.locale(undefined, { missing: "未確認" }), "未確認");
  assert.equal(format.locale(1234.5, { maximumFractionDigits: 1 }), "1,234.5");
  assert.equal(format.percentLocale(0.25), "25%");
  assert.equal(format.percentLocale(null), "—");
  const formatter = format.numberFormat({ maximumFractionDigits: 3 });
  assert.equal(formatter.format(1.23456), "1.235");
});

test("validateNumberは既存の入力エラーの文言を保つ", () => {
  assert.equal(format.validateNumber(2, "個数"), 2);
  assert.throws(() => format.validateNumber(Number.NaN, "部品公差", { nonnegative: true }), {
    name: "RangeError",
    message: "部品公差には0以上の数値を入力してください。",
  });
  assert.throws(() => format.validateNumber(1.5, "個数", { integer: true }), {
    name: "RangeError",
    message: "個数には整数を入力してください。",
  });
  assert.throws(() => format.validateNumber(-1, "個数", { nonnegative: true, integer: true }), /0以上の整数/);
});

test("fieldNumberは要素から検証付きで読み、aria-invalidを管理する", () => {
  const attrs = {};
  const el = {
    valueAsNumber: 3,
    setAttribute(k, v) { attrs[k] = v; },
    removeAttribute(k) { delete attrs[k]; },
  };
  assert.equal(format.fieldNumber(el, "個数", { integer: true, min: 1, max: 5, markInvalid: true }), 3);
  assert.equal(attrs["aria-invalid"], undefined);

  el.valueAsNumber = 9;
  assert.throws(() => format.fieldNumber(el, "個数", { min: 1, max: 5, markInvalid: true }), /1 〜 5 の範囲/);
  assert.equal(attrs["aria-invalid"], "true");

  format.clearInvalid([el]);
  assert.equal(attrs["aria-invalid"], undefined);

  assert.throws(() => format.validateNumber(0, "率", { min: 0.1 }), /0\.1 以上/);
  assert.throws(() => format.validateNumber(10, "率", { max: 5 }), /5 以下/);
  assert.throws(() => format.fieldNumber({ valueAsNumber: Number.NaN }, "個数"), /数値を入力/);
});

test("showErrorはError・文字列・クリアを扱う", () => {
  const element = { textContent: "", hidden: true };
  format.showError(element, new RangeError("入力エラー"));
  assert.equal(element.textContent, "入力エラー 前回の計算結果を表示しています。");
  assert.equal(element.hidden, false);
  format.showError(element, "そのまま表示");
  assert.equal(element.textContent, "そのまま表示");
  format.showError(element, null);
  assert.equal(element.textContent, "");
  assert.equal(element.hidden, true);
  format.showError(element, "");
  assert.equal(element.hidden, true);
});
