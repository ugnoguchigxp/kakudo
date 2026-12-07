"use strict";

const { execFile, spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { Readable } = require("node:stream");
const { promisify } = require("node:util");
const { MODEL, WorkflowError, object, runLuna } = require("../fermi-estimation/luna.cjs");
const { demoPython } = require("../shared/python-worker.cjs");
const { finishLocalZip } = require("./archive-cleanup.cjs");
const { githubProject, MAX_ZIP_BYTES } = require("./github-project.cjs");

const execute = promisify(execFile);
const worker = join(__dirname, "scan.py");
const workerArgs = (command) => ["-E", "-s", "-B", worker, command];
const MAX_RETAINED_ZIP_BYTES = 2 * MAX_ZIP_BYTES;

const features = new Set(["sql", "sql_loop", "n_plus_one", "sql_plan", "bulk", "external", "memory", "parallel", "unknown"]);
const reviews = ["db_plan", "db_queries", "cpu_baseline", "memory_baseline", "external_wait", "parallelism", "batch_window"];
const signalCounts = ["database", "repeated_sql", "external", "branch", "unresolved"];
const reviewSchema = object({ findings: { type: "array", items: object({ id: { type: "integer" },
  concern: { type: "string", enum: reviews }, reason: { type: "string" }, measure: { type: "string" } }) } });

async function pickPath(python, signal, macDialog, command) {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execute("/usr/bin/osascript", ["-e",
        `POSIX path of (${macDialog})`], { timeout: 120000, signal });
      return stdout.replace(/\n$/, "");
    } catch (error) {
      if (error.stderr?.includes("(-128)")) return null;
      throw error;
    }
  }
  const { stdout } = await execute(python, workerArgs(command), { timeout: 120000, signal });
  return JSON.parse(stdout);
}

function nativePicker(python, signal) {
  return pickPath(python, signal, 'choose folder with prompt "Kakudoで解析するプロジェクトを選択"', "pick");
}

function nativeZipPicker(python, signal) {
  return pickPath(python, signal, 'choose file of type {"zip"} with prompt "Kakudoで解析するZIPを選択"', "pick-zip");
}

async function* workerEvents(python, command, input, signal) {
  const child = spawn(python, workerArgs(command), { stdio: ["pipe", "pipe", "ignore"], signal });
  child.on("error", () => {});
  const closed = new Promise(resolve => child.once("close", resolve));
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) yield line;
  } finally {
    lines.close();
    child.kill();
    await closed;
  }
}

async function* zipEvents(python, command, zip, input, signal) {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-workload-zip-"));
  try {
    const staging = join(temporary, "project");
    await mkdir(staging);
    const archive = zip.path ?? join(temporary, "source.zip");
    if (zip.content) await writeFile(archive, zip.content, { flag: "wx", mode: 0o600, signal });
    yield* workerEvents(python, command, { ...input, archive, staging, sha256: zip.sha256,
      name: zip.name, snapshot: zip.snapshot }, signal);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function scanZipLayout(python, zip, signal) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  for await (const line of zipEvents(python, "inspect-zip", zip, {}, budget)) {
    const layout = JSON.parse(line);
    if (layout.error) throw new WorkflowError(422, layout.error);
    return layout;
  }
  throw new WorkflowError(422, "ZIPを開けませんでした。ZIPファイルとPythonの設定を確認してください。");
}

async function* scanEvents(python, input, zip, signal, scanTimeout, scanned) {
  const deadline = AbortSignal.timeout(scanTimeout);
  const budget = AbortSignal.any([signal, deadline]);
  let last;
  const started = performance.now();
  try {
    const events = zip ? zipEvents(python, "scan", zip, input, budget) : workerEvents(python, "scan", input, budget);
    for await (const line of events) {
      if (line.startsWith('{"checkpoint":')) {
        last = JSON.parse(line).checkpoint;
        continue;
      }
      if (line.startsWith('{"result":')) scanned();
      yield Buffer.from(line + "\n");
      if (line.startsWith('{"result":') || line.startsWith('{"error":')) return;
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
    scanned();
    yield Buffer.from(JSON.stringify({ result: last }) + "\n");
    return;
  }
  yield Buffer.from(JSON.stringify({ error: "解析を終了できませんでした。選択したプロジェクトとPythonの設定を確認してください。" }) + "\n");
}

function readReview(body) {
  const signals = body?.signals;
  if (!Array.isArray(signals) || signals.length < 1 || signals.length > 8 || signals.some((item) =>
    !["api", "batch", "function", "worker", "module", "cli"].includes(item?.kind) || !Array.isArray(item.flags) ||
    item.flags.length > features.size || !item.flags.every((flag) => features.has(flag)) ||
    signalCounts.some(key => item.counts?.[key] != null &&
      (!Number.isInteger(item.counts[key]) || item.counts[key] < 0 || item.counts[key] > 2000)))) {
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

function createWorkloadRoutes({ origin, readJson, run = runLuna, pickDirectory = nativePicker, pickZip = nativeZipPicker, fetchGitHub, trashZip,
  python = demoPython(process.env.KAKUDO_WORKLOAD_PYTHON), reviewTimeout = 20000, scanTimeout = 597000, resolveProject = async () => null }) {
  const selections = new Map();
  let retainedZipBytes = 0;
  const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

  function releaseDownload(selection) {
    if (selection.zip?.content) {
      retainedZipBytes -= selection.zip.content.byteLength;
      delete selection.zip.content;
    }
  }

  function register(selection) {
    const size = selection.zip?.content?.byteLength ?? 0;
    if (retainedZipBytes + size > MAX_RETAINED_ZIP_BYTES) {
      for (const previous of selections.values()) {
        releaseDownload(previous);
        if (retainedZipBytes + size <= MAX_RETAINED_ZIP_BYTES) break;
      }
    }
    const token = randomUUID();
    selections.set(token, selection);
    retainedZipBytes += size;
    if (selections.size > 24) {
      const [oldToken, previous] = selections.entries().next().value;
      releaseDownload(previous);
      selections.delete(oldToken);
    }
    return token;
  }

  async function registerZip(zip, signal) {
    const { name, roots, default_root, sha256, identity } = await scanZipLayout(python, zip, signal);
    signal.throwIfAborted();
    const root = zip.snapshot ? roots.at(-1).root : default_root;
    const token = register({ zip: { ...zip, sha256, identity }, roots, root });
    const display = zip.name ?? name;
    const repository = zip.snapshot?.kind === "github" ? zip.snapshot.repository?.replace(/^https:\/\/github\.com\//, "") : null;
    const project_record = await resolveProject(repository ? { kind: "github", repository, name: display } :
      { kind: "zip", sha256, name: display }, signal);
    return json({ token, name: display, roots, default_root: root, snapshot: zip.snapshot, project_record });
  }

  return async function workload(request, path) {
    if (path === "/api/workload/status" && request.method === "GET") return json({ supported: process.platform !== "win32" });
    if (request.method !== "POST") return json({ error: "操作を確認してください。" }, 404);
    if (request.headers.get("origin") !== origin) return json({ error: "ローカルの負荷分析画面から実行してください。" }, 403);

    if (path === "/api/workload/import-github") {
      const input = await readJson(request, 4096);
      return registerZip(await githubProject(input, request.signal, fetchGitHub), request.signal);
    }

    if (path === "/api/workload/browse-zip") {
      let selected;
      try {
        selected = await pickZip(python, request.signal);
      } catch {
        throw new WorkflowError(422, "ZIPのファイル選択ダイアログを開けませんでした。");
      }
      return selected ? registerZip({ path: selected }, request.signal) : new Response(null, { status: 204 });
    }

    if (path === "/api/workload/browse") {
      try {
        const selected = await pickDirectory(python, request.signal);
        if (!selected) return new Response(null, { status: 204 });
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
        for await (const line of workerEvents(python, "inspect", selected, signal)) {
          const project = JSON.parse(line);
          const { name, sources, default_source, server_entry } = project;
          const token = register({ project });
          const project_record = await resolveProject({ kind: "directory", path: project.path, identity: project.identity, name },
            request.signal);
          return json({ token, name, sources, default_source, server_entry, project_record });
        }
      } catch {
        // The operating system picker can fail without a graphical login session.
      }
      throw new WorkflowError(422, "ディレクトリを開けませんでした。Python 3.11以上とフォルダ選択ダイアログが使える環境を確認してください。");
    }

    if (path === "/api/workload/scan") {
      const { token, root, source, extra_sources: extraSources = [] } = (await readJson(request, 4096)) ?? {};
      const selection = selections.get(token);
      const project = selection?.project ?? selection?.roots?.find(item => item.root === (root ?? selection.root));
      if (!project?.sources.includes(source) || !Array.isArray(extraSources) || extraSources.length > 16 ||
          extraSources.some(item => item === "." || !project.sources.includes(item))) {
        throw new WorkflowError(400, "選択したプロジェクトと解析対象を確認してください。");
      }
      const zip = selection.zip;
      if (selection.finishing || selection.finished || (zip?.snapshot && !zip.content)) {
        throw new WorkflowError(409, "ZIPの利用を終了しました。スキャンするには取り込み直してください。");
      }
      if (selection.scanning) throw new WorkflowError(409, "進行中のスキャンが完了してから再度実行してください。");
      const input = { project, source, extra_sources: extraSources };
      const stream = Readable.from(scanEvents(python, input, zip && { ...zip }, request.signal, scanTimeout, () => {
        selection.scanned = true;
      }));
      if (zip) {
        selection.scanning = true;
        stream.once("close", () => { selection.scanning = false; });
      }
      return new Response(Readable.toWeb(stream), { headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      } });
    }
    if (path === "/api/workload/finish-zip") {
      const { token } = (await readJson(request, 4096)) ?? {};
      const selection = selections.get(token);
      if (!selection?.zip || !selection.scanned || selection.scanning) {
        throw new WorkflowError(409, "スキャンを完了したZIPの選択を確認してください。");
      }
      if (!selection.finished) {
        if (selection.zip.path) {
          const finishing = selection.finishing ??= finishLocalZip(selection.zip, trashZip);
          try {
            selection.finished = await finishing;
          } finally {
            if (selection.finishing === finishing) selection.finishing = undefined;
          }
        } else {
          releaseDownload(selection);
          selection.finished = "deleted";
        }
      }
      return json({ status: selection.finished });
    }
    if (path === "/api/workload/review") return json(await review(await readJson(request, 8192), run, request.signal, reviewTimeout));
    return json({ error: "操作を確認してください。" }, 404);
  };
}

module.exports = { createWorkloadRoutes, nativePicker };
