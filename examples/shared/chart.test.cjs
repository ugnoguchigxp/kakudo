"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

function fakeCanvas(width = 0, height = 0, clientWidth = 0, clientHeight = 0) {
  const calls = [];
  const ctx = {
    calls,
    save() { calls.push(["save"]); },
    scale(x, y) { calls.push(["scale", x, y]); },
    setTransform(...args) { calls.push(["setTransform", ...args]); },
    clearRect(...args) { calls.push(["clearRect", ...args]); },
  };
  return { width, height, clientWidth, clientHeight, getContext: () => ctx, ctx };
}

test("setupCanvasはDPRで拡縮し論理寸法を返す", () => {
  globalThis.window = { devicePixelRatio: 2 };
  const chart = require("./chart.js");
  const canvas = fakeCanvas();
  const result = chart.setupCanvas(canvas, 440, 210);
  assert.equal(canvas.width, 880);
  assert.equal(canvas.height, 420);
  assert.equal(result.w, 440);
  assert.equal(result.h, 210);
  assert.deepEqual(canvas.ctx.calls, [["save"], ["scale", 2, 2], ["clearRect", 0, 0, 440, 210]]);
});

test("niceDomainとticksForRangeは既存の目盛計算と一致する", () => {
  const chart = require("./chart.js");
  const domain = chart.niceDomain(0.12, 0.87);
  assert.ok(domain.lower <= 0.12 && domain.upper >= 0.87);
  assert.equal(domain.ticks[0], domain.lower);
  assert.deepEqual(chart.ticksForRange(18.3, 29.7), [18, 21, 24, 27, 30]);
  assert.deepEqual(chart.ticksForRange(0, 4), [0, 1, 2, 3, 4]);
});

test("surfaceはクライアント寸法を使い空ならnullを返す", () => {
  globalThis.window = { devicePixelRatio: 1 };
  const chart = require("./chart.js");
  assert.equal(chart.surface(fakeCanvas(0, 0, 0, 50)), null);
  const canvas = fakeCanvas(0, 0, 300, 100);
  const result = chart.surface(canvas);
  assert.equal(canvas.width, 300);
  assert.equal(result.width, 300);
  assert.equal(result.ctx.font, "11px system-ui, sans-serif");
});
