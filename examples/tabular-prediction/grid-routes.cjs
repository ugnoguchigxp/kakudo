"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");

const prefix = "/api/tabulens/";
const areas = new Set(["workbooks", "jobs", "explorations", "model-workflows"]);
const worker = join(__dirname, "grid-worker.py");
const maxBytes = 64 * 1024 * 1024;
const json = (error, status) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

function createTabuLensRoutes({ origin, readBytes, dataDir, python = demoPython() }) {
  const env = { ...process.env };
  if (dataDir) env.KAKUDO_DATA_DIR = dataDir;

  return async (request, url) => {
    const subpath = url.pathname.slice(prefix.length);
    if (!areas.has(subpath.split("/", 1)[0])) return json("TabuLens の操作が見つかりません。", 404);
    if (request.method !== "GET" && request.method !== "POST") return json("TabuLens の操作に対応していません。", 405);
    const sender = request.headers.get("origin");
    if ((sender || request.method === "POST") && sender !== origin) {
      return json("Kakudo のローカル画面から実行してください。", 403);
    }

    const type = request.headers.get("content-type");
    const payload = request.body ? await readBytes(request, maxBytes + 16 * 1024) : Buffer.alloc(0);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(115_000)]);
    const result = await runWorker(python, worker, "request", {
      path: "/api/" + subpath + url.search,
      method: request.method,
      headers: type ? { "Content-Type": type } : {},
      body: payload.toString("base64"),
    }, signal, env);
    return new Response(Buffer.from(result.body, "base64"), {
      status: result.status,
      headers: { ...result.headers, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  };
}

module.exports = { createTabuLensRoutes, prefix };
