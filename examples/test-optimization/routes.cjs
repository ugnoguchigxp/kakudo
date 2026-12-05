"use strict";

const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");
const { nativePicker } = require("../workload-analysis/routes.cjs");

const worker = join(__dirname, "worker.py");
const venv = join(__dirname, "..", "..", ".venv", "bin", "python");
const modes = new Set(["quick", "standard", "optimized", "deep", "full"]);
const evidenceFields = ["coverage", "junit", "history", "collection", "policy"];
const MAX_RESPONSE = 96 * 1024 * 1024;
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

async function runWorker(python, command, input, signal) {
  const child = spawn(python, ["-I", "-B", worker, command], { stdio: ["pipe", "pipe", "ignore"], signal });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  const chunks = [];
  let size = 0;
  try {
    for await (const data of child.stdout) {
      size += data.length;
      if (size > MAX_RESPONSE) throw new WorkflowError(413, "結果が画面の上限を超えました。CLIでJSONを出力してください。");
      chunks.push(data);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (payload.error) throw new WorkflowError(422, payload.error);
    return payload.result;
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(signal.aborted ? 504 : 502, "解析を完了できませんでした。KakudoのPython環境を確認してください。");
  } finally {
    child.kill();
  }
}

function options(body) {
  if (!modes.has(body.mode)) throw new WorkflowError(400, "モードを選択してください。");
  const budget = body.budget ?? null;
  if (budget !== null && (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0 || budget > 1e9)) {
    throw new WorkflowError(400, "時間予算を秒で指定してください。");
  }
  return { mode: body.mode, budget };
}

function readEvidence(body) {
  const evidence = {};
  for (const key of evidenceFields) {
    if (body[key] == null || body[key] === "") continue;
    if (typeof body[key] !== "string" || body[key].length > 512) {
      throw new WorkflowError(400, "レポートは選択したフォルダ内の相対パスで指定してください。");
    }
    evidence[key] = body[key];
  }
  return evidence;
}

function createTestOptimizationRoutes({ origin, readJson, pickDirectory = nativePicker,
  python = process.env.KAKUDO_TEST_OPTIMIZATION_PYTHON || (existsSync(venv) ? venv : "python3"), cacheDir }) {
  const projects = new Map();
  let busy = false;
  return async function route(request, path) {
    if (request.method === "GET" && path === "/api/test-optimization/status") {
      return json({ supported: process.platform !== "win32" });
    }
    if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 404);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルのテスト最適化画面から実行してください。" }, 403);
    const signal = (ms) => AbortSignal.any([request.signal, AbortSignal.timeout(ms)]);
    if (busy) throw new WorkflowError(409, "処理が完了してからもう一度お試しください。");
    busy = true;
    try {
      if (path === "/api/test-optimization/browse") {
        try {
          const directory = await pickDirectory(python, signal(125000));
          if (!directory) return new Response(null, { status: 204 });
          const project = await runWorker(python, "inspect", directory, signal(5000));
          const token = randomUUID();
          projects.set(token, project);
          if (projects.size > 24) projects.delete(projects.keys().next().value);
          return json({ token, name: project.name });
        } catch {
          throw new WorkflowError(422, "フォルダ選択ダイアログとKakudoのPython環境を確認してください。");
        }
      }

      const body = await readJson(request, 128 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new WorkflowError(400, "入力を確認してください。");
      if (path === "/api/test-optimization/cover") {
        return json(await runWorker(python, "cover", { model: body.model, max_rows: body.max_rows }, signal(30_000)));
      }
      if (path === "/api/test-optimization/demo") {
        if (typeof body.scenario !== "string" || body.scenario.length > 40) throw new WorkflowError(400, "合成データを選択してください。");
        return json(await runWorker(python, "demo", { scenario: body.scenario, ...options(body) }, signal(30_000)));
      }
      if (path === "/api/test-optimization/plan") {
        const project = projects.get(body.token);
        if (!project) throw new WorkflowError(400, "Browseで対象フォルダを選択してください。");
        const baseline = body.baseline || "HEAD";
        const fallback = body.fallback ?? 5;
        if (typeof baseline !== "string" || baseline.length > 120 || typeof fallback !== "number" ||
            !Number.isFinite(fallback) || fallback < 0 || fallback > 1e9 ||
            (body.semantic_query != null && (typeof body.semantic_query !== "string" || body.semantic_query.length > 400))) {
          throw new WorkflowError(400, "基準コミット、推定秒数、意味検索の入力を確認してください。");
        }
        return json(await runWorker(python, "plan", {
          project, baseline, fallback, cache_dir: cacheDir, evidence: readEvidence(body),
          semantic_query: body.semantic_query || null, ...options(body),
        }, signal(625_000)));
      }
      return json({ error: "操作を確認してください。" }, 404);
    } finally {
      busy = false;
    }
  };
}

module.exports = { createTestOptimizationRoutes };
