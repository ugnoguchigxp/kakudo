"use strict";

const assert = require("node:assert/strict");
const { globSync, readFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const test = require("node:test");
const { sdkState } = require("./codex-status.cjs");
const { demoGroups, demos, allDemos } = require("./demo-navigation.js");
const { createApp: fermi } = require("../fermi-estimation/serve.cjs");
const { createApp: detective } = require("../answer-detective/serve.cjs");
const { createDemoFiles } = require("./serve-demo.cjs");

test("SDK scripts are served from a fixed list", async () => {
  const staticFile = createDemoFiles();
  const url = "/src/kakudo/js/statistics/probability.js";
  const response = await staticFile(url, "GET");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/javascript/);
  assert.match(await response.text(), /function randomGenerator/);
  const head = await staticFile(url, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await staticFile(url, "POST")).status, 404);
  assert.equal((await staticFile("/src/kakudo/sdk.py", "GET")).status, 404);
  assert.equal((await staticFile("/src/kakudo/js/package.json", "GET")).status, 404);
});

test("CommonJSエントリのないSDKを導入済みとして扱い、未導入と区別する", () => {
  const resolverFailingWith = (code) => () => { throw Object.assign(new Error(), { code }); };
  assert.equal(sdkState(resolverFailingWith("ERR_PACKAGE_PATH_NOT_EXPORTED")), "installed");
  assert.equal(sdkState(resolverFailingWith("MODULE_NOT_FOUND")), "missing");
});

test("READMEとデモ一覧の文書が、画面のデモ一覧と同じ分類・名前・順番で並ぶ", () => {
  const readme = readFileSync(resolve(__dirname, "../../README.md"), "utf8");
  const catalog = readFileSync(resolve(__dirname, "../../docs/demos.md"), "utf8");
  const localLink = /\]\((?:(?:\.\.\/)?examples\/[a-z0-9-]+\/index\.html|https?:\/\/(?:127\.0\.0\.1|localhost)(?=[:/)]))/;
  assert.doesNotMatch(readme, localLink);
  assert.doesNotMatch(catalog, localLink);
  const guideSections = {
    "ごみ収集ルートのデモ": "waste-collection", "山岳捜索計画のデモ": "mountain-search",
    "フェルミ推定のデモ": "fermi-estimation", "魔法瓶の魔人のデモ": "answer-detective", "閲覧数の見積もりデモ": "hyperloglog",
  };
  const tableRow = /^\| \[([^\]\n]+)\]\(([^)]+)\) \| /gm;
  const [, ...sections] = catalog.split(/^## /m);
  const documented = sections.map((section) => ({
    label: section.split("\n", 1)[0].trimEnd(),
    demos: Array.from(section.matchAll(tableRow), ([, label, target]) => {
      const [file, anchor] = target.split("#");
      const id = file === "guide.md" ? guideSections[anchor] : /^\.\.\/examples\/([a-z0-9-]+)\/README\.md$/.exec(file)?.[1];
      return { id, label };
    }),
  }));
  assert.deepEqual(documented, demoGroups.map(({ label, demos: entries }) => ({
    label, demos: entries.map(({ id, label }) => ({ id, label })),
  })));
  const summary = (text) => Array.from(text.matchAll(/^\| \[([^\]\n]+)\]\([^)]*#[^)]+\) \| (\d+) \| ([^|\n]+) \|$/gm),
    ([, label, count, description]) => ({ label, count: Number(count), description: description.trim() }));
  const expected = demoGroups.map(({ label, description, demos: entries }) => ({ label, count: entries.length, description }));
  assert.deepEqual(summary(catalog), expected);
  assert.deepEqual(summary(readme), expected);
  assert.match(readme, new RegExp(`${demos.length} 件のデモ`));
});

test("ローカル版のサーバーは、画面以外から送られた更新や実行の依頼をどのAPIでも入口で断る", async () => {
  const base = "http://127.0.0.1:4178";
  const apps = { fermi: fermi(), detective: detective({ origin: base }) };
  const paths = ["/api/plan", "/api/reoptimize", "/api/workload/browse", "/api/test-optimization/browse", "/api/projects/artifacts",
    "/api/disaster-response/intake", "/api/knowledge/search", "/api/unknown-route", "/fermi-estimation/index.html"];
  for (const [name, app] of Object.entries(apps)) {
    for (const path of paths) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const headers of [{}, { Origin: "https://example.org" }, { Origin: "null" }]) {
          const response = await app(new Request(base + path, { method, headers }));
          assert.equal(response.status, 403, `${name} ${method} ${path} ${JSON.stringify(headers)}`);
          assert.equal(response.headers.get("cache-control"), "no-store");
        }
      }
    }
  }
});

test("共通ローカル版のルートからデモ一覧と全プレビューを取得できる", async () => {
  const base = "http://127.0.0.1:4178";
  const app = fermi();
  const home = await app(new Request(base + "/"));
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("location"), null);
  assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await home.text();
  assert.match(html, /<title>デモ一覧 \| Kakudo<\/title>/);
  assert.doesNotMatch(html, /transaction-reconciliation/);

  const index = await app(new Request(base + "/index.html"));
  assert.equal(index.status, 200);
  assert.equal(await index.text(), html);
  const head = await app(new Request(base + "/", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.deepEqual(Object.fromEntries(head.headers), Object.fromEntries(home.headers));
  assert.equal(await head.text(), "");
  assert.equal((await app(new Request(base + "/", { method: "POST" }))).status, 403);
  assert.equal((await app(new Request(base + "/", { method: "POST", headers: { Origin: base } }))).status, 404);

  const css = await app(new Request(base + "/shared/demo-catalog.css", { method: "HEAD" }));
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  for (const { id, description } of demos) {
    assert.ok(description.trim(), id);
    const path = `/demo-previews/${id}.webp`;
    assert.ok(html.includes(`src="${path}"`), id);
    const image = await app(new Request(base + path));
    assert.equal(image.status, 200, id);
    assert.equal(image.headers.get("content-type"), "image/webp");
    assert.equal(Buffer.from(await image.arrayBuffer()).toString("ascii", 8, 12), "WEBP");
  }
  const standalone = await detective()(new Request("http://127.0.0.1:4179/"));
  assert.equal(standalone.status, 302);
  assert.equal(standalone.headers.get("location"), "/answer-detective/index.html");
});

test("双方のローカル版から全デモの画面と資材を直接取得できる", async () => {
  const pages = globSync("*/index.html", { cwd: resolve(__dirname, "..") });
  assert.deepEqual(allDemos.map(({ id }) => id).sort(), pages.map(dirname).sort());
  for (const [port, app] of [[4178, fermi()], [4179, detective()]]) {
    const base = "http://127.0.0.1:" + port;
    for (const { id } of allDemos) {
      const path = base + "/" + id + "/";
      const screen = await app(new Request(path + "index.html"));
      assert.equal(screen.status, 200, path);
      const html = await screen.text();
      assert.ok(html.includes('data-demo="' + id + '"'));
      for (const [, src] of html.matchAll(/<(?:script|link)[^>]*(?:src|href)="([^":]+)"/g)) {
        const file = await app(new Request(new URL(src, path), { method: "HEAD" }));
        assert.equal(file.status, 200, path + src);
        assert.equal(await file.text(), "");
      }
      for (const [, document] of html.matchAll(/<a [^>]*href="(ledger\.yaml|README\.md)"/g)) {
        assert.equal((await app(new Request(path + document))).status, 200, path + document);
      }
    }
    assert.equal((await app(new Request(base + "/order-shipping/ledger.yaml"))).status, 404);
    assert.equal((await app(new Request(base + "/disaster-response/README.md"))).status, 404);
    assert.equal((await app(new Request(base + "/fermi-estimation/serve.cjs"))).status, 404);
    assert.equal((await app(new Request(base + "/disaster-response/ledger.yaml"))).status, 200);
  }
});

test("双方のローカル版でデータ配置の HTML に CSP を適用する", async () => {
  for (const [port, app] of [[4178, fermi()], [4179, detective()]]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await app(new Request(`http://127.0.0.1:${port}/data-architecture/index.html`, { method }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Security-Policy"),
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    }
  }
});

test("共通のローカル版で異種システム連携の再最適化と仮想実行を行える", async t => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const records = mkdtempSync(resolve(require("node:os").tmpdir(), "semantic-records-"));
  const before = process.env.KAKUDO_DATA_DIR;
  process.env.KAKUDO_DATA_DIR = records;
  t.after(() => {
    if (before === undefined) delete process.env.KAKUDO_DATA_DIR;
    else process.env.KAKUDO_DATA_DIR = before;
    rmSync(records, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:4178";
  const app = fermi();
  const post = (action, body, from = origin) => app(new Request(`${origin}/api/${action}`, {
    method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body),
  }));

  assert.equal((await post("reoptimize", {}, "https://example.org")).status, 403);
  assert.equal((await post("execute", [])).status, 400);
  assert.equal((await post("reoptimize", { weights: { nonexistent: true } })).status, 400);

  const optimization = await post("reoptimize", { allow_confirmations: false });
  assert.equal(optimization.status, 200);
  const optimized = await optimization.json();
  assert.equal(optimized.status, "PARTIAL");
  assert.equal(optimized.optimality_proof, "PROVEN_OPTIMAL");

  assert.equal((await post("execute", { order_no: "ORD-2026-0001" })).status, 400);
  const { project_id, design_id, artifact_id } = await (await post("reoptimize", {})).json();
  const ref = { project_id, design_id, artifact_id };
  assert.equal((await (await post("execute", ref)).json()).success, false);
  const execution = await post("execute", { ...ref, order_no: "ORD-2026-0001", assumptions: { warehouse_id: "WH-TOKYO-01" } });
  assert.equal(execution.status, 200);
  const replay = await execution.json();
  assert.equal(replay.success, true);
  assert.equal(replay.design_id, design_id);
  assert.equal(replay.adoption, "HOLD");
  assert.equal(replay.outbound_id, "OUT-2026-0001");
  assert.deepEqual(replay.transformed_payload.lines.map((line) => line.quantity_pcs), [36, 12]);
});
