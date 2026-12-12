"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const path = "/api/workflow-periodicity/analyze";
const worker = join(__dirname, "worker.py");
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function createWorkflowPeriodicityRoute({ origin, readJson, python = demoPython() }) {
  return async (request) => {
    if (request.method !== "POST") return json({ error: "再計算にはPOSTを使ってください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "Kakudoのローカル画面から実行してください。" }, 403);
    const input = await readJson(request, 1024);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    return json(await runWorker(python, worker, "analyze", input, signal));
  };
}

module.exports = { createWorkflowPeriodicityRoute, path };
