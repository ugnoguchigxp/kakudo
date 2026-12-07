"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const table = require("./table.js");

test("cardは既存デモと同じマークアップを返す", () => {
  assert.equal(table.card("見出し", "本文 <b>強調</b>"), '<article class="card"><h3>見出し</h3><p>本文 <b>強調</b></p></article>');
});

test("tableHtmlは既存の文字列組み立てと同じ表を返す", () => {
  assert.equal(
    table.tableHtml(["倍率", "原価"], [[1, "100"], [2, "90"]]),
    "<table><tr><th>倍率</th><th>原価</th></tr><tr><td>1</td><td>100</td></tr><tr><td>2</td><td>90</td></tr></table>",
  );
  assert.equal(table.tableHtml(["a"], []), "<table><tr><th>a</th></tr></table>");
});

test("escapeHtmlは特殊文字を無害化する", () => {
  assert.equal(table.escapeHtml('<a href="x">&\''), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  assert.equal(table.escapeHtml(null), "");
});
