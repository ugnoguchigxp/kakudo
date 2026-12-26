"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const prefix = "/api/image-diff/";
const worker = join(__dirname, "worker.py");
const actions = new Set(["align", "diff"]);
const MAX_REQUEST = 40 * 1024 * 1024;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function createImageDiffRoutes({ origin, readJson, python = demoPython() }) {
  return async (request, pathname) => {
    const action = pathname.slice(prefix.length);
    if (!actions.has(action)) return json({ error: "見つかりませんでした。" }, 404);
    if (request.method !== "POST") return json({ error: "比較にはPOSTを使ってください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "Kakudoのローカル画面から実行してください。" }, 403);
    const input = await readJson(request, MAX_REQUEST);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]);
    return json(await runWorker(python, worker, action, input, signal));
  };
}

module.exports = { createImageDiffRoutes, prefix };
