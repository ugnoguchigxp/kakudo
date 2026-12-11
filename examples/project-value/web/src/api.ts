import type { Activity, Dimension, Evaluation, Improvements, JudgeSelection, Profile, Result, Selection, Status } from "./contracts";

const base = "/api/project-value/";

async function request(action: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(base + action, body === undefined ? { signal } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(error.error || `リクエストが失敗しました (${response.status})`);
  }
  return response;
}

export async function status(signal?: AbortSignal): Promise<Status> {
  return (await request("codex/status", undefined, signal)).json();
}

export async function browse(signal: AbortSignal): Promise<Selection | null> {
  const response = await request("browse", {}, signal);
  return response.status === 204 ? null : response.json();
}

type Message = { type: "activity"; activity: Activity } |
  { type: "result"; result: Evaluation } | { type: "error"; message: string };

export async function evaluate(selection: Selection, profile: Profile, judge: JudgeSelection, basis: string | undefined,
  onActivity: (activity: Activity) => void, signal: AbortSignal): Promise<Evaluation> {
  const response = await request("evaluate/stream", {
    source_token: selection.source_token, profile, judge, baseline_artifact_id: basis,
  }, signal);
  if (!response.body) throw new Error("評価の応答を読み取れませんでした。");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let result: Evaluation | undefined;
  function receive(line: string) {
    if (!line.trim()) return;
    const message = JSON.parse(line) as Message;
    if (message.type === "error") throw new Error(message.message);
    if (message.type === "activity") onActivity(message.activity);
    if (message.type === "result") result = message.result;
  }
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const lines = (buffer + chunk.value).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) receive(line);
    }
    receive(buffer);
    if (!result) throw new Error("完了した評価が返りませんでした。");
    return result;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function generate(evaluation: Evaluation, dimensionKeys: Dimension[], judge: JudgeSelection,
  signal: AbortSignal): Promise<Improvements> {
  return (await request("improvements", { evaluation, dimension_keys: dimensionKeys, judge }, signal)).json();
}

export async function openFile(file: File, signal: AbortSignal): Promise<Result> {
  if (file.size > 2 * 1024 * 1024) throw new Error("2 MiB 以下の評価または改善案の JSON を選んでください。");
  const payload: unknown = JSON.parse(await file.text());
  return (await request("read", payload, signal)).json();
}

export function download(payload: Result) {
  const link = document.createElement("a");
  link.download = `${payload.schema_version}-${payload.run_id}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2) + "\n"], { type: "application/json" }));
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
