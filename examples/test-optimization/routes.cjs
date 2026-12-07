"use strict";

const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");
const { nativePicker } = require("../workload-analysis/routes.cjs");

const worker = join(__dirname, "worker.py");
const modes = new Set(["quick", "standard", "optimized", "deep", "full"]);
const evidenceFields = ["coverage", "junit", "history", "collection", "policy"];
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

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
  const revision = body.runtime_baseline;
  if (revision != null && revision !== "") {
    if (typeof revision !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
      throw new WorkflowError(400, "実行履歴の基準コミットには完全な Git コミット ID を指定してください。");
    }
    evidence.runtime_baseline = revision;
  }
  return evidence;
}

function createTestOptimizationRoutes({ origin, readJson, pickDirectory = nativePicker,
  python = demoPython(process.env.KAKUDO_TEST_OPTIMIZATION_PYTHON), cacheDir, resolveProject = async () => null }) {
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
          const project = await runWorker(python, worker, "inspect", directory, signal(5000));
          const token = randomUUID();
          projects.set(token, project);
          if (projects.size > 24) projects.delete(projects.keys().next().value);
          const project_record = await resolveProject({ kind: "directory", path: project.path, identity: project.identity,
            git_root: project.git_root, name: project.name }, request.signal);
          return json({ token, name: project.name, path: project.path, git_root: project.git_root,
            branch_baseline: project.branch_baseline, project_record });
        } catch {
          throw new WorkflowError(422, "フォルダ選択ダイアログとKakudoのPython環境を確認してください。");
        }
      }

      const body = await readJson(request, 128 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new WorkflowError(400, "入力を確認してください。");
      if (path === "/api/test-optimization/cover") {
        return json(await runWorker(python, worker, "cover", { model: body.model, max_rows: body.max_rows }, signal(30_000)));
      }
      if (path === "/api/test-optimization/demo") {
        if (typeof body.scenario !== "string" || body.scenario.length > 40) throw new WorkflowError(400, "合成データを選択してください。");
        return json(await runWorker(python, worker, "demo", { scenario: body.scenario, ...options(body) }, signal(30_000)));
      }
      if (path === "/api/test-optimization/plan") {
        const project = projects.get(body.token);
        if (!project) throw new WorkflowError(400, "プロジェクトフォルダを選択してください。");
        const baseline = body.baseline || "HEAD";
        const fallback = body.fallback ?? 5;
        if (typeof baseline !== "string" || baseline.length > 120 || typeof fallback !== "number" ||
            !Number.isFinite(fallback) || fallback < 0 || fallback > 1e9 ||
            (body.static_impact != null && typeof body.static_impact !== "boolean") ||
            (body.semantic_query != null && (typeof body.semantic_query !== "string" || body.semantic_query.length > 400))) {
          throw new WorkflowError(400, "基準コミット、推定秒数、選定条件を確認してください。");
        }
        return json(await runWorker(python, worker, "plan", {
          project, baseline, fallback, cache_dir: cacheDir, evidence: readEvidence(body),
          semantic_query: body.semantic_query || null, static_impact: body.static_impact ?? false, ...options(body),
        }, signal(625_000)));
      }
      return json({ error: "操作を確認してください。" }, 404);
    } finally {
      busy = false;
    }
  };
}

module.exports = { createTestOptimizationRoutes };
