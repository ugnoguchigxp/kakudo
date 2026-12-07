"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

// Minimal DOM stub covering what dom.js uses.
class StubElement {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.className = ""; this.textContent = ""; this.value = ""; }
  setAttribute(key, value) { this.attrs[key] = value; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
}
globalThis.document = { createElement: (tag) => new StubElement(tag) };
const dom = require("./dom.js");

test("elはテキスト・クラス・属性・子要素を設定する", () => {
  const child = dom.el("span", { text: "子" });
  const node = dom.el("div", { text: "本文", className: "box", attrs: { id: "a" }, children: [child] });
  assert.equal(node.textContent, "本文");
  assert.equal(node.className, "box");
  assert.equal(node.attrs.id, "a");
  assert.deepEqual(node.children, [child]);
});

test("setOptionsは現在の値を保持する", () => {
  const select = new StubElement("select");
  select.value = "b";
  dom.setOptions(select, [["a", "A"], ["b", "B"]]);
  assert.equal(select.children.length, 2);
  assert.equal(select.value, "b");
  dom.setOptions(select, [["c", "C"]]);
  assert.equal(select.children[0].value, "c");
});

test("createPlaybackは再生と停止を切り替える", () => {
  let ticks = 0;
  const playback = dom.createPlayback({ intervalMs: 5, onTick: () => ticks++ });
  assert.equal(playback.playing, false);
  playback.play();
  assert.equal(playback.playing, true);
  playback.pause();
  assert.equal(playback.playing, false);
  assert.equal(playback.toggle(), true);
  playback.pause();
});
