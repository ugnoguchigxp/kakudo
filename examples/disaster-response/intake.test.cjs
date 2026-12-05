"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createApp } = require("../fermi-estimation/serve.cjs");

const origin = "http://127.0.0.1:4178";
const endpoint = `${origin}/api/disaster-response/intake`;

function post(data, from = origin) {
  return new Request(endpoint, { method: "POST", headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

test("AIが未確認の運用項目を順番に質問し、全項目が揃うと完了する", async () => {
  const answers = {};
  const requests = [];
  const app = createApp({ run: async ({ input, search, signal }) => {
    assert.equal(search, false);
    assert.equal(signal.aborted, false);
    requests.push(input);
    const field = input.missing[0].id;
    return { finalResponse: JSON.stringify({ field, question: "どのくらいですか？", hint: "訓練上の運用条件を見積もってください。" }), queries: [] };
  } });

  const first = await app(post({ answers }));
  assert.equal(first.status, 200);
  assert.equal((await first.json()).field, "capacity");
  answers.capacity = 15;
  const second = await app(post({ answers }));
  assert.equal((await second.json()).field, "arrivalDelay");
  assert.deepEqual(requests[1].confirmed.find(({ id }) => id === "capacity"), {
    id: "capacity", title: "基準の救急ベッド", unit: "床", value: 15,
  });
  answers.arrivalDelay = 0;
  assert.deepEqual(await (await app(post({ answers }))).json(), { complete: true });
  assert.equal(requests.length, 2);
});

test("数値以外の入力や別オリジンを拒み、AIが質問できる項目を未確認の仮定に限定する", async () => {
  let calls = 0;
  const app = createApp({ run: async () => {
    calls += 1;
    return { finalResponse: JSON.stringify({ field: "capacity", question: "どのくらいですか？", hint: "同時処置枠を数えてください。" }), queries: [] };
  } });
  assert.equal((await app(post({ answers: {} }, "http://example.com"))).status, 403);
  assert.equal((await app(post({ answers: { capacity: "自由記述" } }))).status, 400);
  assert.equal((await app(post({ answers: { criticalShare: 44 } }))).status, 400);
  assert.equal((await app(post({ answers: {}, notes: "自由記述" }))).status, 400);
  assert.equal(calls, 0);
  assert.equal((await app(post({ answers: { capacity: 10 } }))).status, 502);
  assert.equal(calls, 1);
});

test("フェルミ推定と同じローカルアプリでデモと初期台帳を配信する", async () => {
  const app = createApp();
  const page = await app(new Request(`${origin}/disaster-response/index.html`));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  const html = await page.text();
  assert.match(html, /医療的な妥当性は検証していません/);
  assert.match(html, /200人が救急外来に/);
  assert.match(html, /20人の担当/);
  assert.match(html, /術後監視・経過観察/);
  assert.match(html, /期待生存数の内訳/);
  assert.equal((await app(new Request(`${origin}/disaster-response/ledger.yaml`))).status, 200);
  assert.equal((await app(new Request(`${origin}/order-shipping/ledger.yaml`))).status, 404);
});
