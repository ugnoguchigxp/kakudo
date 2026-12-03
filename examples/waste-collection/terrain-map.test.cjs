const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const routing = require("./routing.js");

test("the focused trip draws a continuous path from the unloading facility and back", () => {
  const source = readFileSync(`${__dirname}/terrain-map.js`, "utf8");
  const { COLORS, draw } = runInNewContext(`${source}\nwasteMap;`, {
    wasteRouting: routing,
    window: { devicePixelRatio: 1 },
  });
  const strokes = [];
  let points = [];
  const context = {
    beginPath() { points = []; },
    moveTo(x, y) { points.push([x, y]); },
    lineTo(x, y) { points.push([x, y]); },
    stroke() { strokes.push({ color: this.strokeStyle, opacity: this.globalAlpha, points }); },
    createLinearGradient() { return { addColorStop() {} }; },
  };
  for (const method of ["arc", "clip", "closePath", "bezierCurveTo", "fill", "fillRect", "strokeRect",
    "save", "restore", "translate", "rotate", "setLineDash", "setTransform"]) {
    context[method] = () => {};
  }
  const canvas = {
    getBoundingClientRect: () => ({ width: routing.AREA.width, height: routing.AREA.height }),
    getContext: () => context,
  };
  const result = routing.plan();
  draw(canvas, result, 0);

  const highlighted = strokes.filter(({ color, opacity }) => color === COLORS[0] && opacity === 1);
  const waypointIds = [routing.DEPOT.id, ...result.trips[0].steps.map((step) => step.to)];
  assert.deepEqual(highlighted.map((stroke) => stroke.points), [
    waypointIds.map((id) => [routing.NODES[id].x, routing.NODES[id].y]),
  ]);
});
