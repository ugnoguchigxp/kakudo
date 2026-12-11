"use strict";

const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");
const { demoPython, runWorker, runWorkerLines } = require("../shared/python-worker.cjs");
const { nativePicker } = require("../workload-analysis/routes.cjs");

const prefix = "/api/project-value/";
const worker = join(__dirname, "worker.py");
const MAX_REQUEST = 2 * 1024 * 1024;
const SELECTION_LIFETIME = 60 * 60 * 1000;
const MAX_SELECTIONS = 32;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const encode = value => Buffer.from(JSON.stringify(value) + "\n");

function createProjectValueRoutes({ origin, readJson, resolveProject, python = demoPython(), dataDir,
  codex, pickDirectory = nativePicker, deadlineMs = 260_000 } = {}) {
  const selections = new Map();
  const env = { ...process.env, ...(dataDir && { KAKUDO_DATA_DIR: dataDir }),
    ...(codex && { KAKUDO_PROJECT_VALUE_CODEX: codex }) };

  async function browse(signal) {
    let selected;
    try {
      selected = await pickDirectory(python, signal);
    } catch {
      throw new WorkflowError(422, "フォルダを選択できませんでした。選択ダイアログが利用できる環境を確認してください。");
    }
    if (!selected) return new Response(null, { status: 204 });
    const root = await runWorker(python, worker, "inspect", { path: selected },
      AbortSignal.any([signal, AbortSignal.timeout(8000)]), env);
    const projectRecord = await resolveProject({ kind: "directory", ...root }, signal);
    const token = randomUUID();
    if (selections.size >= MAX_SELECTIONS) selections.delete(selections.keys().next().value);
    selections.set(token, { root, projectId: projectRecord?.id ?? null, expiresAt: Date.now() + SELECTION_LIFETIME });
    return json({ source_token: token, path: root.path, name: root.name, project_record: projectRecord });
  }

  async function* evaluationEvents(input, signal) {
    let terminal = false;
    try {
      for await (const line of runWorkerLines(python, worker, "evaluate", input, signal, env)) {
        const event = JSON.parse(line);
        terminal = event.type === "result" || event.type === "error";
        yield Buffer.from(line + "\n");
      }
    } catch {
      terminal = false;
    }
    if (!terminal) yield encode({ type: "error", message: signal.aborted
      ? "評価を時間内に完了できませんでした。もう一度実行してください。"
      : "評価処理を完了できませんでした。Python と Codex の接続を確認してください。" });
  }

  return async function route(request, path) {
    const action = path.slice(prefix.length);
    if (action === "codex/status" && request.method === "GET") {
      return json(await runWorker(python, worker, "status", {},
        AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]), env));
    }
    if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 405);
    if (request.headers.get("origin") !== origin) return json({ error: "Kakudo の画面から実行してください。" }, 403);
    if (action === "browse") return browse(request.signal);
    if (!["evaluate/stream", "improvements", "read"].includes(action)) return json({ error: "操作を確認してください。" }, 404);
    const input = await readJson(request, MAX_REQUEST);
    if (action === "read") return json(await runWorker(python, worker, "read", input,
      AbortSignal.any([request.signal, AbortSignal.timeout(8000)]), env));
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(deadlineMs)]);
    if (action === "improvements") {
      return json(await runWorker(python, worker, "improvements", input, signal, env));
    }
    const selection = selections.get(input?.source_token);
    if (!selection || selection.expiresAt < Date.now()) {
      return json({ error: "フォルダ選択の有効期限が切れました。もう一度選んでください。" }, 409);
    }
    const { profile, judge, baseline_artifact_id: basis } = input;
    const events = evaluationEvents({
      root: selection.root, project_id: selection.projectId, profile, judge, baseline_artifact_id: basis,
    }, signal);
    const stream = Readable.from(events, { objectMode: false });
    stream.once("close", () => controller.abort());
    return new Response(Readable.toWeb(stream), {
      headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff" },
    });
  };
}

module.exports = { createProjectValueRoutes, prefix };
