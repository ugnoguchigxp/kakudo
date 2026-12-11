"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const path = "/api/development-planning/evaluate";
const worker = join(__dirname, "worker.py");
const maxRequestBytes = 16 * 1024 * 1024;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function createDevelopmentPlanningRoute({ origin, readJson, python = demoPython() }) {
  return async (request) => {
    if (request.method !== "POST") return json({ error: "見積と受入判定にはPOSTを使ってください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "Kakudoのローカル画面から実行してください。" }, 403);
    const body = await readJson(request, maxRequestBytes);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    return json(await runWorker(python, worker, "evaluate", body, signal));
  };
}

module.exports = { createDevelopmentPlanningRoute, path };
