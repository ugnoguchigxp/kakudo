"use strict";

const { createServer } = require("node:http");
const { Readable } = require("node:stream");
const { createDemoFiles } = require("../shared/serve-demo.cjs");
const { logModelFailure, sdkState } = require("../shared/codex-status.cjs");
const { rejectCrossOrigin } = require("../shared/request-guard.cjs");
const { DEFAULT_MODEL, SEARCH_TIMEOUT_MS, KnowledgeError, parseRequest, searchKnowledge } = require("./knowledge.cjs");

const defaultOrigin = "http://127.0.0.1:4179";
const homepage = "/answer-detective/index.html";

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readSearchRequest(request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) {
    throw new KnowledgeError(415, "回答をJSONで送信してください。");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > 98304) throw new KnowledgeError(413, "リクエストが大きすぎます。");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new KnowledgeError(400, "回答のJSONを読み取れませんでした。");
  }
  return parseRequest(body);
}

const staticFile = createDemoFiles(homepage);

function searchWithinDeadline(run, requestSignal, timeoutMs) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([requestSignal, deadline.signal]);
  let timer;
  let cleanupTimer;
  let onAbort;
  const interrupted = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new KnowledgeError(504, "Web検索が時間内に終わりませんでした。");
      reject(error);
      deadline.abort(error);
    }, timeoutMs);
    // Give the canceled SDK request a moment to close before another lookup starts.
    onAbort = () => { cleanupTimer = setTimeout(() => reject(new KnowledgeError(499, "検索を中止しました。")), 500); };
    requestSignal.addEventListener("abort", onAbort, { once: true });
  });
  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return run(signal);
  });
  return Promise.race([pending, interrupted]).finally(() => {
    clearTimeout(timer);
    clearTimeout(cleanupTimer);
    requestSignal.removeEventListener("abort", onAbort);
  });
}

function createApp({
  origin = defaultOrigin,
  model = DEFAULT_MODEL,
  loadSdk,
  search = (query, options) => searchKnowledge(query, { ...options, loadSdk }),
  timeoutMs = SEARCH_TIMEOUT_MS,
  sdk = () => sdkState(require.resolve),
  reportFailure = logModelFailure,
} = {}) {
  let activeSearch = null;
  return async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return json({ error: "魔法瓶の魔人のローカルURLを開いてください。" }, 403);
    const crossOrigin = rejectCrossOrigin(request, origin);
    if (crossOrigin) return crossOrigin;
    try {
      if (url.pathname === "/api/knowledge/status" && request.method === "GET") {
        return json({ model, extendedClues: true, adaptiveQuestions: true, sdk: sdk() });
      }
      if (url.pathname !== "/api/knowledge/search" || request.method !== "POST") {
        return await staticFile(url.pathname, request.method);
      }
      if (request.headers.get("origin") !== origin) return json({ error: "魔法瓶の魔人の画面から検索してください。" }, 403);
      const query = await readSearchRequest(request);
      if (activeSearch?.signal.aborted) await activeSearch.result.catch(() => {});
      if (request.signal.aborted) throw new KnowledgeError(499, "検索を中止しました。");
      if (activeSearch) return json({ error: "別の検索が進行中です。完了してからもう一度お試しください。" }, 429);
      const pending = searchWithinDeadline((signal) => search(query, { model, signal }), request.signal, timeoutMs);
      activeSearch = { signal: request.signal, result: pending };
      try {
        const result = await pending;
        return json(Array.isArray(result) ? { candidates: result } : result);
      } finally {
        activeSearch = null;
      }
    } catch (error) {
      if (error instanceof KnowledgeError) {
        const code = error.code ?? ({ 499: "canceled", 504: "timeout" })[error.status];
        if (code) reportFailure("answer-detective", "search", code);
        return json({ error: error.message, ...(code ? { code } : {}) }, error.status);
      }
      return json({ error: "ローカルアプリでエラーが発生しました。" }, 500);
    }
  };
}

function startServer() {
  const port = Number(process.env.KAKUDO_DETECTIVE_PORT ?? new URL(defaultOrigin).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("KAKUDO_DETECTIVE_PORTには1〜65535を指定してください。");
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const handle = createApp({ origin, model: process.env.KAKUDO_SEARCH_MODEL?.trim() || DEFAULT_MODEL });
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.headers.host !== host || !incoming.url?.startsWith("/") || incoming.url.startsWith("//")) {
      outgoing.writeHead(403).end();
      return;
    }
    const controller = new AbortController();
    outgoing.once("close", () => controller.abort());
    try {
      const options = { method: incoming.method, headers: incoming.headers, signal: controller.signal };
      if (incoming.method !== "GET" && incoming.method !== "HEAD") {
        options.body = Readable.toWeb(incoming);
        options.duplex = "half";
      }
      const response = await handle(new Request(origin + incoming.url, options));
      const body = Buffer.from(await response.arrayBuffer());
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
    } catch {
      if (!outgoing.destroyed) outgoing.writeHead(400).end();
    }
  });
  server.listen(port, "127.0.0.1", () => process.stdout.write(`魔法瓶の魔人 ${origin}${homepage}\n`));
}

if (require.main === module) startServer();
module.exports = { createApp };
