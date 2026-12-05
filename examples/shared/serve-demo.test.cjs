"use strict";

const assert = require("node:assert/strict");
const { globSync, readFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const test = require("node:test");
const { sdkState } = require("./codex-status.cjs");
const { demoGroups, demos } = require("./demo-navigation.js");
const { createApp: fermi } = require("../fermi-estimation/serve.cjs");
const { createApp: detective } = require("../answer-detective/serve.cjs");

test("CommonJSエントリのないSDKを導入済みとして扱い、未導入と区別する", () => {
  const resolverFailingWith = (code) => () => { throw Object.assign(new Error(), { code }); };
  assert.equal(sdkState(resolverFailingWith("ERR_PACKAGE_PATH_NOT_EXPORTED")), "installed");
  assert.equal(sdkState(resolverFailingWith("MODULE_NOT_FOUND")), "missing");
});

test("READMEとデモ一覧でグループとリンクの順序が一致する", () => {
  const readme = readFileSync(resolve(__dirname, "../../README.md"), "utf8");
  const [, browserDemos] = readme.split(/^## ブラウザデモ$/m);
  assert.ok(browserDemos, "READMEにブラウザデモの節が必要です");
  const [, ...sections] = browserDemos.split(/^## /m, 1)[0].split(/^### /m);
  const demoLink = /^\| \[[^\]]+\]\((?:examples\/|http:\/\/127\.0\.0\.1:\d+\/)([a-z0-9-]+)\/index\.html\)/gm;
  assert.deepEqual(sections.map((section) => ({
    label: section.split("\n", 1)[0].trimEnd(),
    ids: Array.from(section.matchAll(demoLink), ([, id]) => id),
  })), demoGroups.map(({ label, demos: entries }) => ({ label, ids: entries.map(({ id }) => id) })));
});

test("双方のローカル版から一覧の全画面と資材を取得できる", async () => {
  const pages = globSync("*/index.html", { cwd: resolve(__dirname, "..") });
  assert.deepEqual(demos.map(({ id }) => id).sort(), pages.map(dirname).sort());
  for (const [port, app] of [[4178, fermi()], [4179, detective()]]) {
    const base = "http://127.0.0.1:" + port;
    for (const { id } of demos) {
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
