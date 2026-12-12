(() => {
  "use strict";

  const connectionError = "ローカルアプリとの通信に失敗しました。";

  async function request(action, signal, body = {}) {
    const response = await fetch(`/api/workload/${action}`, { method: "POST", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(error => {
      if (signal?.aborted) throw error;
      throw new Error(connectionError, { cause: error });
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const detail = typeof payload?.error === "string" && payload.error.trim();
      throw new Error(detail || connectionError);
    }
    return response;
  }

  async function select(action, input, signal) {
    const response = await request(action, signal, input);
    return response.status === 204 ? null : response.json();
  }

  async function scan(input, signal, onProgress) {
    const response = await request("scan", signal, input);
    const noResult = "スキャン結果を受信できませんでした。";
    if (!response.body) throw new Error(noResult);
    let pending = "";
    let result;
    function readLine(line) {
      if (!line.trim()) return;
      signal.throwIfAborted();
      const event = JSON.parse(line);
      if (event.progress) onProgress(event.progress);
      if (event.error) throw new Error(event.error);
      if (event.result) result = event.result;
    }
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) readLine(line);
    }
    readLine(pending);
    if (!result) throw new Error(noResult);
    return result;
  }

  async function releaseZip(token) {
    const response = await request("finish-zip", undefined, { token });
    const payload = await response.json().catch(() => null);
    if (!["trashed", "deleted", "missing"].includes(payload?.status)) {
      throw new Error("ZIP の処理結果を確認できませんでした。");
    }
    return payload.status;
  }

  function createSimulation(createWorker = () => new Worker("simulation-worker.js")) {
    let active;

    function cancel() {
      active?.terminate();
      active = undefined;
    }

    function start(input, complete) {
      cancel();
      const worker = createWorker();
      active = worker;
      function settle(result) {
        if (active !== worker) return;
        cancel();
        complete(result);
      }
      worker.onmessage = ({ data }) => settle(data);
      worker.onerror = () => settle({ error: "負荷の試算を開始できませんでした。" });
      try {
        worker.postMessage(input);
      } catch (error) {
        cancel();
        throw error;
      }
    }

    return { cancel, start, get running() { return Boolean(active); } };
  }

  const api = { request, select, scan, releaseZip, createSimulation };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.WorkloadSession = api;
})();
