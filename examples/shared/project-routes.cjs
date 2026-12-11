"use strict";

const { join } = require("node:path");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");
const { demoPython, runWorker } = require("./python-worker.cjs");

const worker = join(__dirname, "project-worker.py");
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VALUE_KINDS = new Set(["project_value_evaluation", "project_value_improvements"]);
const KINDS = new Set(["workload_scan", "workload_profile", "slo_evaluation", "cloud_sizing", "test_plan", ...VALUE_KINDS]);
const PRODUCERS = new Set(["workload-analysis", "performance-slo", "cloud-architecture", "data-architecture",
  "test-optimization", "project-value"]);
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function createProjectRoutes({ origin, readJson, python = demoPython(process.env.KAKUDO_PROJECT_PYTHON), dataDir } = {}) {
  const env = dataDir ? { ...process.env, KAKUDO_DATA_DIR: dataDir } : process.env;
  const call = (action, input, signal, ms = 15_000) =>
    runWorker(python, worker, action, input, AbortSignal.any([signal, AbortSignal.timeout(ms)]), env);

  /** Resolve a selection the server already holds; recording is optional, so failures only drop the record. */
  async function resolve(source, signal) {
    try {
      const project = await call("resolve", { source }, signal ?? AbortSignal.timeout(15_000));
      return { id: project.id, name: project.name, matched: project.matched };
    } catch {
      return null;
    }
  }

  function readSave(body) {
    const { project_id: projectId, kind, label = null, inputs = [], payload, producer } = body ?? {};
    if (typeof projectId !== "string" || !ID.test(projectId) || !KINDS.has(kind) || !PRODUCERS.has(producer) ||
        (label !== null && (typeof label !== "string" || label.length > 200)) ||
        VALUE_KINDS.has(kind) !== (producer === "project-value") ||
        !Array.isArray(inputs) || inputs.length > 16 || inputs.some(id => typeof id !== "string" || !ID.test(id)) ||
        !object(payload)) {
      throw new WorkflowError(400, "保存する内容を確認してください。");
    }
    return { project_id: projectId, kind, label, inputs, payload, producer };
  }

  return {
    resolve,
    async route(request, path) {
      const segments = path.split("/").slice(3);
      if (request.method === "GET") {
        if (segments.length === 0 || (segments.length === 1 && segments[0] === "")) {
          return json(await call("list", {}, request.signal));
        }
        if (segments.length === 2 && segments[0] === "artifacts" && ID.test(segments[1])) {
          return json(await call("get", { artifact_id: segments[1] }, request.signal, 30_000));
        }
        if (segments.length === 2 && ID.test(segments[0]) && segments[1] === "artifacts") {
          const kind = new URL(request.url).searchParams.get("kind");
          if (kind !== null && !KINDS.has(kind)) throw new WorkflowError(400, "成果物の種類を確認してください。");
          return json(await call("artifacts", { project_id: segments[0], kind }, request.signal));
        }
        return json({ error: "操作を確認してください。" }, 404);
      }
      if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 404);
      if (request.headers.get("origin") !== origin) return json({ error: "ローカルのデモ画面から実行してください。" }, 403);
      if (segments.length === 1 && segments[0] === "artifacts") {
        const body = readSave(await readJson(request, MAX_PAYLOAD_BYTES + 64 * 1024));
        return json(await call("save", body, request.signal, 60_000));
      }
      const body = await readJson(request, 4096);
      if (segments.length === 3 && segments[0] === "artifacts" && ID.test(segments[1]) && segments[2] === "pin") {
        if (typeof body?.pinned !== "boolean") throw new WorkflowError(400, "ピン留めの指定を確認してください。");
        return json(await call("pin", { artifact_id: segments[1], pinned: body.pinned }, request.signal));
      }
      if (segments.length === 2 && ID.test(segments[0]) && segments[1] === "merge") {
        if (typeof body?.into !== "string" || !ID.test(body.into)) throw new WorkflowError(400, "統合先のプロジェクトを選んでください。");
        return json(await call("merge", { project_id: segments[0], into: body.into }, request.signal));
      }
      return json({ error: "操作を確認してください。" }, 404);
    },
  };
}

module.exports = { createProjectRoutes };
