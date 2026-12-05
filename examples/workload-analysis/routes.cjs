"use strict";

const { execFile, spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { Readable } = require("node:stream");
const { promisify } = require("node:util");
const { MODEL, WorkflowError, object, runLuna } = require("../fermi-estimation/luna.cjs");

const execute = promisify(execFile);
const worker = join(__dirname, "scan.py");
const venv = join(__dirname, "..", "..", ".venv", "bin", "python");
const workerArgs = (command) => ["-E", "-s", "-B", worker, command];

const features = new Set(["sql", "sql_loop", "n_plus_one", "sql_plan", "bulk", "external", "memory", "parallel", "unknown"]);
const reviews = ["db_plan", "db_queries", "cpu_baseline", "memory_baseline", "external_wait", "parallelism", "batch_window"];
const signalCounts = ["database", "repeated_sql", "external", "branch", "unresolved"];
const reviewSchema = object({ findings: { type: "array", items: object({ id: { type: "integer" },
  concern: { type: "string", enum: reviews }, reason: { type: "string" }, measure: { type: "string" } }) } });

async function nativePicker(python, signal) {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execute("/usr/bin/osascript", ["-e",
        'POSIX path of (choose folder with prompt "Kakudoで解析するプロジェクトを選択")'], { timeout: 120000, signal });
      return stdout.replace(/\n$/, "");
    } catch (error) {
      if (error.stderr?.includes("(-128)")) return null;
      throw error;
    }
  }
  const { stdout } = await execute(python, workerArgs("pick"), { timeout: 120000, signal });
  return JSON.parse(stdout);
}

async function* workerEvents(python, command, input, signal) {
  const child = spawn(python, workerArgs(command), { stdio: ["pipe", "pipe", "ignore"], signal });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) yield line;
  } finally {
    lines.close();
    child.kill();
  }
}

async function* scanEvents(python, project, source, extraSources, signal, scanTimeout) {
  const deadline = AbortSignal.timeout(scanTimeout);
  const budget = AbortSignal.any([signal, deadline]);
  let last;
  const started = performance.now();
  try {
    for await (const line of workerEvents(python, "scan", { project, source, extra_sources: extraSources }, budget)) {
      if (line.startsWith('{"checkpoint":')) {
        last = JSON.parse(line).checkpoint;
        continue;
      }
      yield Buffer.from(line + "\n");
      if (line.startsWith('{"result":')) return;
    }
  } catch {
    // Worker errors can contain machine-specific paths and should stay local.
  }
  if (signal.aborted) return;
  if (last) {
    const status = deadline.aborted ? "timeout" : "interrupted";
    last.coverage.status = status;
    last.scan.elapsed_ms = Math.round(performance.now() - started);
    if (status === "interrupted") last.unanalysed = last.unanalysed.map(item =>
      item.reason === "timeout" ? { ...item, reason: status } : item);
    yield Buffer.from(JSON.stringify({ result: last }) + "\n");
    return;
  }
  yield Buffer.from(JSON.stringify({ error: "解析を終了できませんでした。選択したディレクトリとPythonの設定を確認してください。" }) + "\n");
}

function readReview(body) {
  const signals = body?.signals;
  if (!Array.isArray(signals) || signals.length < 1 || signals.length > 8 || signals.some((item) =>
    !["api", "batch", "function", "worker", "module", "cli"].includes(item?.kind) || !Array.isArray(item.flags) ||
    item.flags.length > features.size || !item.flags.every((flag) => features.has(flag)) ||
    signalCounts.some(key => item.counts?.[key] != null &&
      (!Number.isInteger(item.counts[key]) || item.counts[key] < 0 || item.counts[key] > 500)))) {
    throw new WorkflowError(400, "補足する解析情報を確認してください。");
  }
  return signals.map(({ kind, flags, counts }, id) => ({ id, kind, flags, counts: Object.fromEntries(signalCounts
    .filter(key => counts?.[key] != null).map(key => [key, counts[key]])) }));
}

async function review(body, run, signal, reviewTimeout) {
  const signals = readReview(body);
  const budget = AbortSignal.any([signal, AbortSignal.timeout(reviewTimeout)]);
  try {
    budget.throwIfAborted();
    const response = await Promise.race([
      run({ instructions: `Review only the workload signals provided as data. Prioritize up to four different checks for cloud sizing in Japanese.
For each id and concern, reason identifies observed signals or counts that make the check matter. measure describes the observation to collect,
the comparison to run (such as two input counts, or idle vs active), and which unknown it resolves. A count is a static site count, not actual frequency.
For repeated queries or plans, use db_queries or db_plan. For opaque code, use cpu_baseline or memory_baseline.
For networking or overlapping work, use external_wait or parallelism. For batches, use batch_window.
Keep each field under 150 characters. Never infer absolute time, throughput, services or prices. Do not use tools or search.`,
      input: { signals }, outputSchema: reviewSchema, search: false, signal: budget, reasoningEffort: "low" }),
      new Promise((_, reject) => budget.addEventListener("abort", () => reject(budget.reason), { once: true })),
    ]);
    const { findings } = JSON.parse(response.finalResponse);
    if (response.queries.length || !Array.isArray(findings) || findings.length > 4 || findings.some((item) =>
      !Number.isInteger(item?.id) || item.id < 0 || item.id >= signals.length || !reviews.includes(item.concern)
      || [item.reason, item.measure].some(value => typeof value !== "string" || !value.trim() || value.length > 150))) {
      throw new Error("Invalid review");
    }
    return { model: MODEL, findings: findings.map(({ id, concern, reason, measure }) => ({ id, concern, reason: reason.trim(), measure: measure.trim() })) };
  } catch {
    throw new WorkflowError(budget.aborted ? 504 : 502, budget.aborted ? "AI補足の待ち時間が上限に達しました。" :
      "AI補足を取得できませんでした。Codex SDKの導入とログインを確認してください。");
  }
}

function createWorkloadRoutes({ origin, readJson, run = runLuna, pickDirectory = nativePicker,
  python = process.env.KAKUDO_WORKLOAD_PYTHON || (existsSync(venv) ? venv : "python3"), reviewTimeout = 20000, scanTimeout = 597000 }) {
  const selections = new Map();
  const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  return async function workload(request, path) {
    if (path === "/api/workload/status" && request.method === "GET") return json({ supported: process.platform !== "win32" });
    if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 404);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルの負荷分析画面から実行してください。" }, 403);

    if (path === "/api/workload/browse") {
      try {
        const directory = await pickDirectory(python, request.signal);
        if (!directory) return new Response(null, { status: 204 });
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
        for await (const line of workerEvents(python, "inspect", directory, signal)) {
          const project = JSON.parse(line);
          const token = randomUUID();
          selections.set(token, project);
          if (selections.size > 24) selections.delete(selections.keys().next().value);
          return json({ token, name: project.name, sources: project.sources, default_source: project.default_source });
        }
      } catch {
        // The operating system picker can fail without a graphical login session.
      }
      throw new WorkflowError(422, "ディレクトリを開けませんでした。Python 3.11以上とフォルダ選択ダイアログが使える環境を確認してください。");
    }

    if (path === "/api/workload/scan") {
      const { token, source, extra_sources: extraSources = [] } = (await readJson(request, 4096)) ?? {};
      const project = selections.get(token);
      if (!project?.sources.includes(source) || !Array.isArray(extraSources) || extraSources.length > 16 ||
          extraSources.some(item => item === "." || !project.sources.includes(item))) {
        throw new WorkflowError(400, "Browseで選択したディレクトリと解析対象を確認してください。");
      }
      const stream = Readable.from(scanEvents(python, project, source, extraSources, request.signal, scanTimeout));
      return new Response(Readable.toWeb(stream), { headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      } });
    }
    if (path === "/api/workload/review") return json(await review(await readJson(request, 8192), run, request.signal, reviewTimeout));
    return json({ error: "操作を確認してください。" }, 404);
  };
}

module.exports = { createWorkloadRoutes, nativePicker };
