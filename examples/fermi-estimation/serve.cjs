"use strict";

const { createServer } = require("node:http");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { WorkflowError } = require("./luna.cjs");
const { createPlanner } = require("./planner.cjs");
const { createResearcher } = require("./research.cjs");
const { limits } = require("./engine.js");
const { createApp: createAnswerDetectiveApp } = require("../answer-detective/serve.cjs");

const DEFAULT_ORIGIN = "http://127.0.0.1:4178";
const HOME = "/fermi-estimation/index.html";
const CONTENT_TYPES = { html: "text/html", css: "text/css", js: "text/javascript" };
const STATIC_PATH = /^\/([a-z0-9-]+)\/([a-z0-9-]+)\.(html|css|js)$/;

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

async function readJson(request, maxBytes) {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || !request.body) {
    throw new WorkflowError(415, "入力をJSONで送信してください。");
  }
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new WorkflowError(413, "リクエストが大きすぎます。");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new WorkflowError(400, "入力のJSONを読み取れませんでした。");
  }
}

function readQuestion(body) {
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (question.length === 0 || question.length > 1200) {
    throw new WorkflowError(400, "推定したい問いを1〜1200文字で入力してください。");
  }
  return question;
}

function readUnavailable(body) {
  const entries = body.unavailable ?? [];
  if (!Array.isArray(entries) || entries.length > limits.lookups) throw new WorkflowError(400, "取得できなかった統計の指定を確認してください。");
  return entries.map((entry) => {
    const target = {};
    for (const field of ["metric", "geography", "period", "unit"]) {
      const value = entry?.target?.[field];
      if (typeof value !== "string" || !value.trim() || value.length > 100) {
        throw new WorkflowError(400, "取得できなかった統計の指定を確認してください。");
      }
      target[field] = value;
    }
    return { target, note: typeof entry.note === "string" ? entry.note.slice(0, 400) : "" };
  });
}

async function staticFile(path, method) {
  if (path === "/") return new Response(null, { status: 302, headers: { Location: HOME } });
  const match = STATIC_PATH.exec(path);
  if (!match || (method !== "GET" && method !== "HEAD")) return new Response("Not found", { status: 404 });
  const [, directory, filename, extension] = match;
  const headers = { "Content-Type": `${CONTENT_TYPES[extension]}; charset=utf-8`, "X-Content-Type-Options": "nosniff" };
  if (directory === "fermi-estimation" && extension === "html") {
    headers["Content-Security-Policy"] = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
  }
  try {
    const bytes = await readFile(join(__dirname, "..", directory, `${filename}.${extension}`));
    return new Response(method === "HEAD" ? null : bytes, { headers });
  } catch (error) {
    if (error.code === "ENOENT") return new Response("Not found", { status: 404 });
    throw error;
  }
}

function createApp({ origin = DEFAULT_ORIGIN, run } = {}) {
  const planQuestion = createPlanner(run);
  const researchPlan = createResearcher(run);
  const handleAnswerDetective = createAnswerDetectiveApp({ origin });
  const reviewKey = randomBytes(32);
  const signPlan = (plan) => createHmac("sha256", reviewKey).update(JSON.stringify(plan)).digest();

  return async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return json({ error: "ローカルのアプリURLを開いてください。" }, 403);
    try {
      if (url.pathname.startsWith("/answer-detective/") || url.pathname.startsWith("/api/knowledge/")) {
        return await handleAnswerDetective(request);
      }
      if (url.pathname === "/api/status" && request.method === "GET") {
        return json({ connected: true });
      }
      if (request.method === "POST" && (url.pathname === "/api/plan" || url.pathname === "/api/research")) {
        if (request.headers.get("origin") !== origin) {
          return json({ error: "フェルミ推定の画面から実行してください。" }, 403);
        }
        if (url.pathname === "/api/plan") {
          const body = await readJson(request, 20000);
          const reviewed = await planQuestion(readQuestion(body), request.signal, readUnavailable(body));
          return json({ ...reviewed, approval: signPlan(reviewed.plan).toString("hex") });
        }
        const body = await readJson(request, 96000);
        if (!body?.plan || typeof body.approval !== "string" || !/^[a-f0-9]{64}$/.test(body.approval)
          || !timingSafeEqual(Buffer.from(body.approval, "hex"), signPlan(body.plan))) {
          throw new WorkflowError(400, "調査前に、問いから推定計画を作成して検査してください。");
        }
        return json({ findings: await researchPlan(body.plan, request.signal) });
      }
      return await staticFile(url.pathname, request.method);
    } catch (error) {
      if (error instanceof WorkflowError) return json({ error: error.message }, error.status);
      return json({ error: "ローカルアプリでエラーが発生しました。" }, 500);
    }
  };
}

function startServer() {
  const port = Number(process.env.FERMI_PORT ?? new URL(DEFAULT_ORIGIN).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("FERMI_PORTには1〜65535を指定してください。");
  const { origin, host } = new URL(`http://127.0.0.1:${port}`);
  const handle = createApp({ origin });
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.headers.host !== host || !incoming.url?.startsWith("/")) {
      outgoing.writeHead(403).end();
      return;
    }
    try {
      const controller = new AbortController();
      outgoing.once("close", () => controller.abort());
      const options = { method: incoming.method, headers: incoming.headers, signal: controller.signal };
      if (incoming.method !== "GET" && incoming.method !== "HEAD") {
        options.body = Readable.toWeb(incoming);
        options.duplex = "half";
      }
      const response = await handle(new Request(origin + incoming.url, options));
      const body = Buffer.from(await response.arrayBuffer());
      if (!outgoing.destroyed) outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
    } catch {
      if (!outgoing.destroyed) outgoing.writeHead(400).end();
    }
  });
  server.listen(port, "127.0.0.1", () => process.stdout.write(`Kakudo フェルミ推定 ${origin}${HOME}\n`));
}

if (require.main === module) startServer();
module.exports = { createApp };
