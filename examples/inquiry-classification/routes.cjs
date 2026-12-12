"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { demoPython, runWorker, runWorkerLines } = require("../shared/python-worker.cjs");

const prefix = "/api/inquiry-classification/";
const worker = join(__dirname, "worker.py");
const dataset = join(__dirname, "dataset.json");
const methods = new Set(["lexical", "ruri", "hybrid"]);
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function* classificationEvents(python, method, signal) {
  let terminal = false;
  try {
    for await (const line of runWorkerLines(python, worker, method, {}, signal)) {
      const event = JSON.parse(line);
      if (event.type === "result" || event.type === "error") terminal = true;
      yield Buffer.from(line + "\n");
    }
  } catch {
    // The worker may have reported a diagnostic before exiting.
  }
  if (!terminal) {
    yield Buffer.from(JSON.stringify({ type: "error", message: signal.aborted
      ? "計測を時間内に完了できませんでした。もう一度実行してください。"
      : "比較処理が終了しました。KakudoのPython環境を確認してください。" }) + "\n");
  }
}

function createInquiryClassificationRoutes({ origin, readJson, python = demoPython() }) {
  return async function route(request, pathname) {
    const action = pathname.slice(prefix.length);
    if (action === "dataset" && request.method === "GET") {
      const data = JSON.parse(await readFile(dataset, "utf8"));
      return json({
        classes: data.classes,
        reference_count: data.references.length,
        inquiries: data.inquiries.map(({ id, text }) => ({ id, text })),
      });
    }
    if (action !== "classify" && action !== "pair") return json({ error: "操作を確認してください。" }, 404);
    if (request.method !== "POST") return json({ error: "POSTで実行してください。" }, 405);
    if (request.headers.get("origin") !== origin) {
      return json({ error: "Kakudoのデモ画面から実行してください。" }, 403);
    }
    if (action === "pair") {
      const body = await readJson(request, 512);
      if (typeof body?.inquiry !== "string" || typeof body?.reference !== "string"
          || !/^Q\d{3}$/.test(body.inquiry) || !/^R\d{3}$/.test(body.reference)) {
        return json({ error: "比較する問い合わせと教師例を指定してください。" }, 400);
      }
      return json(await runWorker(python, worker, "pair", { inquiry: body.inquiry, reference: body.reference },
        AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])));
    }
    const method = new URL(request.url).searchParams.get("method");
    if (!methods.has(method)) return json({ error: "分類方式を指定してください。" }, 400);
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(180_000)]);
    const stream = Readable.from(classificationEvents(python, method, signal), { objectMode: false });
    stream.once("close", () => controller.abort());
    return new Response(Readable.toWeb(stream), {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
}

module.exports = { createInquiryClassificationRoutes, prefix };
