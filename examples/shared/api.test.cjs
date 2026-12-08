"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const api = require("./api.js");

test("requestJsonとpostJsonはJSON送受信とエラーメッセージを処理する", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (url, init) => {
    calls.push([url, init]);
    return {
      ok: true,
      json: async () => ({ status: "ok", items: [1, 2] }),
    };
  };

  const res = await api.postJson("/api/test", { count: 2 });
  assert.deepEqual(res, { status: "ok", items: [1, 2] });
  assert.equal(calls[0][0], "/api/test");
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].headers["Content-Type"], "application/json");
  assert.equal(calls[0][1].body, '{"count":2}');

  globalThis.fetch = async () => ({
    ok: false,
    json: async () => ({ error: "入力が不正です" }),
  });
  await assert.rejects(() => api.requestJson("/api/fail"), /入力が不正です/);

  globalThis.fetch = async () => ({
    ok: false,
    json: async () => { throw new Error("bad json"); },
  });
  await assert.rejects(() => api.requestJson("/api/fail", { fallbackError: "通信失敗" }), /通信失敗/);
});
