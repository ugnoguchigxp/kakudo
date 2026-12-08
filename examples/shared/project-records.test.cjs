"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const records = require("./project-records.js");

test("artifactLabelは作成日時・種別ラベル・タイトルを整形する", () => {
  const label = records.artifactLabel({
    created_at: "2026-12-07T09:30:00Z",
    kind: "slo_evaluation",
    label: "本番想定",
  });
  assert.match(label, /SLO評価/);
  assert.match(label, /本番想定/);

  const fallback = records.artifactLabel({
    created_at: "2026-12-07T09:30:00Z",
    kind: "custom_kind",
    summary: { profile_name: "注文API" },
  });
  assert.match(fallback, /custom_kind/);
  assert.match(fallback, /注文API/);
});

test("api.listとapi.saveは適切なエンドポイントを呼び出す", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (url, options) => {
    requests.push([url, options]);
    return { ok: true, json: async () => ({ projects: [] }) };
  };

  await records.api.list();
  await records.api.artifacts("proj-1", "workload_scan");
  await records.api.save({ project_id: "proj-1", kind: "slo_evaluation" });
  assert.equal(requests[0][0], "/api/projects");
  assert.equal(requests[1][0], "/api/projects/proj-1/artifacts?kind=workload_scan");
  assert.equal(requests[2][0], "/api/projects/artifacts");
  assert.equal(requests[2][1].method, "POST");
});
