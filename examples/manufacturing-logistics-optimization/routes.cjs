"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const path = "/api/manufacturing-logistics/plan";
const worker = join(__dirname, "worker.py");
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function createLogisticsRoute({ origin, readJson, python = demoPython() }) {
  return async function route(request) {
    if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルの工場間輸送画面から実行してください。" }, 403);
    const input = await readJson(request, 8192);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    return json(await runWorker(python, worker, "plan", input, signal));
  };
}

module.exports = { createLogisticsRoute, path };
