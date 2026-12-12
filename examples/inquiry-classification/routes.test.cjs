"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createApp } = require("../fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const api = origin + "/api/inquiry-classification";
const app = createApp({ origin });

test("開始前のAPIからは50件の原文を取得でき、正解データは公開されない", async () => {
  const response = await app(new Request(api + "/dataset"));
  assert.equal(response.status, 200);
  const sample = await response.json();
  assert.equal(sample.reference_count, 60);
  assert.equal(sample.inquiries.length, 50);
  assert.equal(new Set(sample.inquiries.map(({ id }) => id)).size, 50);
  for (const inquiry of sample.inquiries) {
    assert.deepEqual(Object.keys(inquiry).sort(), ["id", "text"]);
  }
  assert.equal((await app(new Request(origin + "/inquiry-classification/answer-key.json"))).status, 404);
});

test("選んだ文字列方式だけを実行し、50件を採点する", async () => {
  const post = (method, from = origin) => app(new Request(api + "/classify?method=" + method, {
    method: "POST", headers: { Origin: from },
  }));
  assert.equal((await post("other")).status, 400);
  assert.equal((await post("lexical", "http://localhost:4178")).status, 403);
  const response = await post("lexical");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/x-ndjson/);
  const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ["start", "phase", "timing", "result"]);
  const result = events.at(-1);
  assert.equal(result.id, "lexical");
  assert.equal(result.correct, 16);
  assert.equal(result.count, 50);
  assert.equal(result.model, null);
  assert.deepEqual(Object.keys(result.timings.stages), ["lexical"]);
  assert.equal(result.timings.total_ms, result.timings.classify_ms);
  assert.equal(result.predictions.length, result.count);
  assert.ok(result.predictions.every(item => item.cosine_similarity === null));
  assert.deepEqual(
    result.predictions.map(({ id }) => id),
    Array.from({ length: 50 }, (_, index) => "Q" + String(index + 1).padStart(3, "0")),
  );
  const cancellation = result.predictions.find(({ id }) => id === "Q020");
  assert.equal(cancellation.label, "DEL-04");
  assert.equal(cancellation.expected, "ORD-01");
});
