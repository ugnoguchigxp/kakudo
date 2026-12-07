"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const worker = join(__dirname, "worker.py");
const prefix = "/api/transaction-reconciliation/";
const actions = new Set(["preflight", "run", "sample"]);
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function createReconciliationRoutes({ origin, readJson, python = demoPython() }) {
  return async function route(request, path) {
    const action = path.slice(prefix.length);
    if (request.method !== "POST" || !actions.has(action)) return json({ error: "操作を確認してください。" }, 404);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルの取引照合画面から実行してください。" }, 403);
    const input = await readJson(request, 8 * 1024 * 1024);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(145_000)]);
    return json(await runWorker(python, worker, action, input, signal));
  };
}

module.exports = { createReconciliationRoutes, prefix };
