"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

// Minimal DOM stub covering what dom.js uses.
class StubElement {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.className = "";
    this.textContent = "";
    this.value = "";
    this.hidden = false;
    this.tabIndex = 0;
    this.focused = false;
    this.clicked = 0;
    this.listeners = new Map();
    this.files = [];
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((item) => item !== fn));
  }
  dispatch(type, event = {}) {
    const evt = { preventDefault() {}, ...event };
    const handlers = [...(this.listeners.get(type) || [])];
    return Promise.all(handlers.map((fn) => fn(evt)));
  }
  focus() { this.focused = true; }
  click() { this.clicked++; }
}
const stubById = new Map();
globalThis.document = {
  createElement: (tag) => new StubElement(tag),
  getElementById: (id) => stubById.get(id) ?? null,
};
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

test("フレーム再生は時刻を渡し、描画中の停止でも次フレームを取り消す", t => {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const pending = new Map();
  let sequence = 0;
  globalThis.requestAnimationFrame = callback => {
    pending.set(++sequence, callback);
    return sequence;
  };
  globalThis.cancelAnimationFrame = id => pending.delete(id);
  t.after(() => {
    globalThis.requestAnimationFrame = originalRequest;
    globalThis.cancelAnimationFrame = originalCancel;
  });

  const timestamps = [];
  const playback = dom.createPlayback({
    animationFrame: true,
    onTick(timestamp) {
      timestamps.push(timestamp);
      playback.pause();
    },
  });
  playback.play();
  playback.play();
  assert.equal(pending.size, 1);
  const callback = pending.get(1);
  pending.delete(1);
  callback(17.5);
  assert.deepEqual(timestamps, [17.5]);
  assert.equal(playback.playing, false);
  assert.equal(pending.size, 0);
});

test("bindTabsはクリックとキーボードでタブとパネルを切り替える", async (t) => {
  stubById.clear();
  t.after(() => stubById.clear());
  const tabA = new StubElement("button");
  tabA.id = "tab-a";
  tabA.setAttribute("aria-controls", "panel-a");
  tabA.setAttribute("aria-selected", "true");
  const tabB = new StubElement("button");
  tabB.id = "tab-b";
  tabB.setAttribute("aria-controls", "panel-b");
  tabB.setAttribute("aria-selected", "false");
  const panelA = new StubElement("section");
  const panelB = new StubElement("section");
  panelB.hidden = true;
  stubById.set("panel-a", panelA);
  stubById.set("panel-b", panelB);

  const changes = [];
  const controller = dom.bindTabs([tabA, tabB], {
    onChange(tab, panel, index) { changes.push([tab.id, index, panel.hidden]); },
  });
  await tabA.dispatch("keydown", { key: "End" });
  assert.equal(tabB.getAttribute("aria-selected"), "true");
  assert.equal(tabA.getAttribute("aria-selected"), "false");
  assert.equal(tabB.tabIndex, 0);
  assert.equal(tabA.tabIndex, -1);
  assert.equal(tabB.focused, true);
  assert.equal(panelA.hidden, true);
  assert.equal(panelB.hidden, false);

  await tabB.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(tabA.getAttribute("aria-selected"), "true");
  assert.equal(panelA.hidden, false);
  assert.deepEqual(changes, [["tab-b", 1, false], ["tab-a", 0, false]]);

  controller.destroy();
});

test("bindFilePickerは読み込み・サイズ上限・値クリアを扱う", async () => {
  const input = new StubElement("input");
  const trigger = new StubElement("button");
  const seen = [];
  const errors = [];
  const picker = dom.bindFilePicker(input, {
    trigger,
    maxBytes: 10,
    readAs: "json",
    onFile(data, file) { seen.push([data.ok, file.name]); },
    onError(err) { errors.push(err.message); },
  });

  await trigger.dispatch("click");
  assert.equal(trigger.clicked, 0); // trigger click calls input.click()
  assert.equal(input.clicked, 1);

  input.value = "chosen.json";
  input.files = [{ name: "a.json", size: 8, text: async () => '{"ok":1}' }];
  await input.dispatch("change");
  assert.deepEqual(seen, [[1, "a.json"]]);
  assert.equal(input.value, "");

  input.files = [{ name: "big.json", size: 99, text: async () => "{}" }];
  await input.dispatch("change");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /上限/);
  picker.destroy();
});
