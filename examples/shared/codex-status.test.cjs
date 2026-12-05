"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { modelFailure, sdkState } = require("./codex-status.cjs");

test("SDKの導入状況と実行時のエラーを切り分ける", () => {
  assert.equal(sdkState(() => "/local/sdk"), "installed");
  assert.equal(sdkState(() => { throw new Error(); }), "missing");
  const status = [
    [Object.assign(new Error(), { code: "ERR_MODULE_NOT_FOUND" }), "sdk_missing", 503],
    [new Error("401 Unauthorized (fixture-sensitive-text)"), "login_required", 401],
    [new Error("model not found"), "model_unavailable", 503],
    [new DOMException("timed out", "TimeoutError"), "timeout", 504],
    [new DOMException("canceled", "AbortError"), "canceled", 499],
  ];
  for (const [failure, code, httpStatus] of status) {
    const result = modelFailure(failure);
    assert.equal(result.code, code);
    assert.equal(result.status, httpStatus);
    assert.doesNotMatch(result.message, /fixture-sensitive-text/);
  }
});
