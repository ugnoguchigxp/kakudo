"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const prefix = "/api/tabular-prediction/";
const actions = new Set(["inspect", "evaluate", "case", "run-case"]);
const worker = join(__dirname, "worker.py");
const uploadLimit = 64 * 1024 * 1024;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function createTabularPredictionRoutes({ origin, readJson, dataDir, python = demoPython() }) {
  const env = { ...process.env, KAKUDO_DEMO_NODE: process.execPath };
  if (dataDir) env.KAKUDO_DATA_DIR = dataDir;

  return async (request, pathname) => {
    const action = pathname.slice(prefix.length);
    if (!actions.has(action)) return json({ error: "予測検証の操作が見つかりません。" }, 404);
    if (request.method !== "POST") return json({ error: "予測検証にはPOSTを使ってください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "Kakudoのローカル画面から実行してください。" }, 403);
    const caseAction = action === "case" || action === "run-case";
    const maxBytes = caseAction ? 4096 : 4 * Math.ceil(uploadLimit / 3) + 4 * 1024 * 1024;
    const input = await readJson(request, maxBytes);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(115_000)]);
    return json(await runWorker(python, worker, action, input, signal, env));
  };
}

module.exports = { createTabularPredictionRoutes, prefix };
