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

test("replaceRowsは既存の行を置き換え、行見出しと列ラベルを付けられる", t => {
  class Element {
    constructor(tagName) {
      this.tagName = tagName;
      this.dataset = {};
      this.textContent = "";
      this.children = [];
    }
    append(child) {
      if (child.parentNode) {
        child.parentNode.children = child.parentNode.children.filter(node => node !== child);
      }
      child.parentNode = this;
      this.children.push(child);
    }
  }
  const original = globalThis.document;
  const originalNode = globalThis.Node;
  globalThis.document = { createElement: tag => new Element(tag), createDocumentFragment: () => new Element("fragment") };
  globalThis.Node = Element;
  t.after(() => {
    globalThis.document = original;
    globalThis.Node = originalNode;
  });
  const body = {
    rows: ["old"],
    replaceChildren(fragment) { this.rows = fragment.children; },
  };
  table.replaceRows(body, [["S07", 0]], { rowHeaderColumn: 0, columnLabels: [undefined, "在庫"] });
  assert.equal(body.rows.length, 1);
  assert.deepEqual(body.rows[0].children.map(({ tagName, dataset, textContent, scope }) => [tagName, dataset, textContent, scope]), [
    ["th", {}, "S07", "row"],
    ["td", { label: "在庫" }, 0, undefined],
  ]);

  const previous = body.rows;
  const button = new Element("button");
  const originalCell = previous[0].children[1];
  originalCell.append(button);
  assert.throws(() => table.replaceRows(body, [[button], ["S09"]], {
    rowClass(index) { if (index === 1) throw new Error("row class failed"); return ""; },
  }), /row class failed/);
  assert.equal(body.rows, previous);
  assert.equal(button.parentNode, originalCell);

  table.replaceRows(body, [[button]]);
  assert.equal(body.rows[0].children[0].children[0], button);
});

test("renderMetricsはdlのメトリクス行を生成して差し替える", t => {
  class Element {
    constructor(tagName) {
      this.tagName = tagName;
      this.textContent = "";
      this.className = "";
      this.children = [];
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
  }
  const original = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag) };
  t.after(() => { globalThis.document = original; });

  const dl = new Element("dl");
  table.renderMetrics(dl, [
    ["総件数", "120件", "前月比 +10%"],
    { label: "稼働率", value: "98.5%", valueClass: "headline" },
  ], { valueClass: "val" });

  assert.equal(dl.children.length, 2);
  assert.deepEqual(dl.children[0].children.map(c => [c.tagName, c.textContent, c.className]), [
    ["dt", "総件数", ""],
    ["dd", "120件", "val"],
    ["dd", "前月比 +10%", "metric-note"],
  ]);
  assert.deepEqual(dl.children[1].children.map(c => [c.tagName, c.textContent, c.className]), [
    ["dt", "稼働率", ""],
    ["dd", "98.5%", "headline"],
  ]);
});
