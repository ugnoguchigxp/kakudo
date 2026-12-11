"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");

const venv = join(__dirname, "../../.venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
const MAX_RESPONSE = 96 * 1024 * 1024;

function demoPython(override) {
  return override || process.env.KAKUDO_DEMO_PYTHON || (existsSync(venv) ? venv : "python3");
}

async function runWorker(python, script, action, input, signal, env = process.env) {
  const child = spawn(python, ["-I", "-B", script, action], { stdio: ["pipe", "pipe", "ignore"], signal, env });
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
    if (payload.error) throw new WorkflowError(payload.status ?? 422, payload.error);
    return payload.result;
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(signal.aborted ? 504 : 502, "解析を完了できませんでした。KakudoのPython環境を確認してください。");
  } finally {
    child.kill();
  }
}

async function* runWorkerLines(python, script, action, input, signal, env = process.env) {
  signal.throwIfAborted();
  const detached = process.platform !== "win32";
  const child = spawn(python, ["-I", "-B", script, action], {
    detached, stdio: ["pipe", "pipe", "ignore"], env,
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  let finished = false;
  const closed = new Promise(resolve => child.once("close", code => {
    finished = true;
    resolve(code);
  }));
  function stop(signalName) {
    if (finished || !child.pid) return;
    try {
      if (detached) process.kill(-child.pid, signalName);
      else child.kill(signalName);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  let stopping;
  function abort() {
    if (finished || stopping) return;
    stop("SIGTERM");
    stopping = setTimeout(() => stop("SIGKILL"), 1500);
    stopping.unref();
  }
  signal.addEventListener("abort", abort, { once: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    child.stdin.end(JSON.stringify(input));
    let size = 0;
    for await (const line of lines) {
      size += Buffer.byteLength(line) + 1;
      if (size > MAX_RESPONSE) throw new WorkflowError(413, "結果が画面の上限を超えました。");
      yield line;
    }
    if (await closed !== 0) throw new WorkflowError(502, "Python の処理が終了しました。");
  } finally {
    lines.close();
    abort();
    await closed;
    clearTimeout(stopping);
    signal.removeEventListener("abort", abort);
  }
}

module.exports = { demoPython, runWorker, runWorkerLines };
