"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");
const demo = require("./demo-data.js");

const worker = join(__dirname, "worker.py");
const prefix = "/api/transaction-reconciliation/";
const actions = new Set(["preflight", "run", "sample", "api-run"]);
const systems = new Set(["erp", "mes", "trace"]);
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function demoSnapshot(asOf, site) {
  return site === demo.profile.site ? demo.snapshots.find(({ as_of }) => as_of === asOf) : undefined;
}

function createReconciliationRoutes({ origin, readJson, python = demoPython() }) {
  return async function route(request, path) {
    const action = path.slice(prefix.length);
    if (request.method === "GET" && action.startsWith("demo/") && systems.has(action.slice(5))) {
      const query = new URL(request.url).searchParams;
      const snapshot = demoSnapshot(query.get("as_of"), query.get("site"));
      return snapshot ? json(snapshot.extracts[action.slice(5)]) : json({ error: "拠点と取得時点を確認してください。" }, 400);
    }
    if (request.method !== "POST" || !actions.has(action)) return json({ error: "操作を確認してください。" }, 404);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルの取引照合画面から実行してください。" }, 403);
    const input = await readJson(request, 8 * 1024 * 1024);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(145_000)]);
    if (action === "api-run") {
      const snapshot = demoSnapshot(input?.as_of, input?.site);
      if (!snapshot) return json({ error: "拠点と取得時点を確認してください。" }, 400);
      return json(await runWorker(python, worker, action, {
        profile: { ...demo.profile, as_of: snapshot.as_of }, extracts: input.extracts, previous: input.previous,
      }, signal));
    }
    return json(await runWorker(python, worker, action, input, signal));
  };
}

module.exports = { createReconciliationRoutes, prefix };
