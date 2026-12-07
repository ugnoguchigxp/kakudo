"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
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

module.exports = { demoPython, runWorker };
