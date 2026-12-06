"use strict";

function sdkState(resolve) {
  try {
    resolve("@openai/codex-sdk");
    return "installed";
  } catch (error) {
    // The SDK can be installed with an ESM-only export, while this resolver uses CommonJS.
    return error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ? "installed" : "missing";
  }
}

function modelFailure(error, signal) {
  const reason = signal?.aborted ? signal.reason : error;
  if (reason?.name === "TimeoutError" || reason?.status === 504) {
    return { code: "timeout", status: 504, message: "処理が時間内に終わりませんでした。入力を確認して再試行できます。" };
  }
  if (signal?.aborted || reason?.name === "AbortError") {
    return { code: "canceled", status: 499, message: "処理を中止しました。" };
  }
  if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND") {
    return { code: "sdk_missing", status: 503, message: "Codex SDKが見つかりません。リポジトリのルートで uv run dev を実行して起動してください。" };
  }
  const message = typeof error?.message === "string" ? error.message : "";
  if (error?.status === 401 || /(?:\b401\b|unauthorized|not logged in|authentication required|(?:access|refresh) token.{0,80}(?:expired|refresh))/i.test(message)) {
    return { code: "login_required", status: 401, message: "Codexにログインしてから、もう一度実行してください。" };
  }
  if (error?.status === 403 || /model.{0,80}(?:not supported|not found|unavailable|access denied)/i.test(message)) {
    return { code: "model_unavailable", status: 503, message: "設定したモデルを利用できません。モデル名と利用権限を確認してください。" };
  }
  return { code: "model_request_failed", status: 502, message: "Codexから結果を取得できませんでした。接続を確認してもう一度実行してください。" };
}

function logModelFailure(demo, phase, code) {
  process.stderr.write(JSON.stringify({ demo, phase, code }) + "\n");
}

module.exports = { sdkState, modelFailure, logModelFailure };
