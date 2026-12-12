const assert = require("node:assert/strict");
const test = require("node:test");
const { mountain, presets } = require("./scenarios.js");
const routes = require("../../src/kakudo/js/search/routes.js");
const spatial = require("../../src/kakudo/js/search/spatial.js");
const planner = require("../../src/kakudo/js/search/planner.js");
const simulation = require("../../src/kakudo/js/search/simulation.js");
const scout = require("../../src/kakudo/js/search/scout.js");

const cases = Object.fromEntries(presets.map((preset) => [preset.id, preset]));
const compare = (preset, changes) => planner.compare(mountain, { ...preset.settings, ...changes }, preset);
const plan = (result, id) => result.plans.find((option) => option.id === id);

function close(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) < tolerance, actual + " ≠ " + expected);
}

function massOf(result, distribution, area) {
  return result.grid.cells.reduce((sum, cell, i) => sum + (cell.area === area ? distribution[i] : 0), 0);
}

function assertSeparateLines({ human, end }) {
  const tracks = human.map((path) => spatial.searchLines(path, end));
  for (const [i, segments] of tracks.entries()) {
    for (const other of tracks.slice(i + 1)) {
      for (const a of segments) for (const b of other) {
        if (a.line.key !== b.line.key) continue;
        const axis = (segment) => [segment.from, segment.to]
          .map(({ x, y }) => a.line.x * x + a.line.y * y).sort((x, y) => x - y);
        const [x0, x1] = axis(a);
        const [y0, y1] = axis(b);
        assert.ok(Math.min(x1, y1) - Math.max(x0, y0) < 1e-7, "two teams share the same search line");
      }
    }
  }
}

test("two areas and two pairs: an exhaustive comparison agrees with hand calculation", () => {
  const valley = { id: "valley", full: [0.25, 1] };
  const fork = { id: "fork", full: [1, 0.5] };
  const candidates = [valley, fork];
  const [best] = planner.allocate(
    [candidates, candidates], Float64Array.of(0.55, 0.45), "full", { exactLimit: 4, beamWidth: 1 },
  );
  assert.deepEqual(best.actions, [valley, fork]);
  close(1 - best.remaining, 0.55 * 0.75 + 0.45 * 0.5);
  assert.ok(1 - best.remaining > 0.55 * (1 - 0.25 ** 2));
});

test("allocation rejects overlapping sections of a line in either direction", () => {
  const forward = routes.searchLeg({ x: 0, y: 5 }, { x: 8, y: 5 });
  const overlapping = routes.searchLeg({ x: 10, y: 5 }, { x: 4, y: 5 });
  const adjacent = routes.searchLeg({ x: 8, y: 5 }, { x: 12, y: 5 });
  assert.equal(forward.line.key, overlapping.line.key);
  assert.equal(forward.line.key, adjacent.line.key);
  const assignment = (id, leg, full) => ({
    id, full, reserved: new Map([[leg.line.key, [[Math.min(leg.from.x, leg.to.x), Math.max(leg.from.x, leg.to.x)]]]]),
  });
  const first = assignment("first", forward, [0.5, 1]);
  const duplicate = assignment("overlapping", overlapping, [0.1, 0.1]);
  const different = assignment("adjacent", adjacent, [1, 0.6]);
  for (const exactLimit of [0, 2]) {
    const [best] = planner.allocate([[first], [duplicate, different]], Float64Array.of(0.5, 0.5), "full", { exactLimit, beamWidth: 1 });
    assert.deepEqual(best.actions, [first, different]);
    close(best.remaining, 0.55);
  }
});

test("staffing forms two-person teams and preserves a visual confirmation team", () => {
  assert.deepEqual(planner.staffing({ people: 5, dogs: 3 }), { pairs: 2, availableDogs: 1, idlePeople: 1 });
  assert.deepEqual(planner.staffing({ people: 3, dogs: 3 }), { pairs: 1, availableDogs: 0, idlePeople: 1 });
  assert.deepEqual(planner.staffing({ people: 1, dogs: 3 }), { pairs: 0, availableDogs: 0, idlePeople: 1 });
  const result = compare(cases.cue, { people: 8, dogs: 3 });
  for (const candidate of result.plans) {
    assert.equal(candidate.first.length + candidate.scoutCount, 4);
    assert.ok(candidate.first.length > 0);
  }
  assert.equal(plan(result, "adaptive").scoutCount, 3);
});

test("route search covers distance around the line; transit and dog patrol generate no discovery", () => {
  const segment = { from: { x: 0, y: 0 }, to: { x: 10, y: 0 }, start: 0, end: 10, mode: "route" };
  close(spatial.minutesInRange(segment, { x: 5, y: 0 }, 2), 4);
  close(spatial.minutesInRange(segment, { x: 5, y: 1.2 }, 2), 3.2);
  close(spatial.minutesInRange(segment, { x: 5, y: 3 }, 2), 0);
  const local = { ...mountain, routeRadius: 2, detectionRate: 0.5 };
  const near = { x: 5, y: 0 };
  close(spatial.doseAt(local, { segments: [segment] }, near, 10, 1), 2);
  close(spatial.doseAt(local, { segments: [segment] }, { x: 5, y: 3 }, 10, 1), 0);
  for (const mode of ["move", "recon"]) {
    close(spatial.doseAt(local, { segments: [{ ...segment, mode }] }, near, 10, 1), 0);
  }
});

test("both visual methods use half-width bands in the detection calculation", () => {
  for (const [mode, radius] of [["route", 12], ["sweep", 18]]) {
    close(spatial.radius(mountain, mode), radius);
    const path = { segments: [{ from: { x: 0, y: 0 }, to: { x: 60, y: 0 }, start: 0, end: 6, mode }] };
    assert.ok(spatial.doseAt(mountain, path, { x: 30, y: radius - 1 }, 6, 1) > 0);
    const outside = { x: 30, y: 1.5 * radius };
    close(spatial.doseAt(mountain, path, outside, 6, 1), 0);
    const previous = { ...mountain, routeRadius: 24, sweepRadius: 36 };
    assert.ok(spatial.doseAt(previous, path, outside, 6, 1) > 0);
  }
});

test("parallel sweeps bound the distance to the nearest pass across a roadless tile", () => {
  const points = spatial.sweep({ left: 0, right: 80, top: 0, bottom: 34 }, 10, false, null);
  assert.equal(points.length, 8);
  for (let y = 0; y <= 34; y += 1) {
    const offsets = points.filter((_, index) => index % 2 === 0).map((point) => Math.abs(point.y - y));
    assert.ok(Math.min(...offsets) <= 5);
  }
  assert.ok(spatial.tasksFor(mountain).some((task) => task.mode === "sweep" && task.name === "北西斜面"));
});

test("moving from a point on a forest road charges only the remaining distance on the road", () => {
  const nodes = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 } };
  const graph = routes.network({
    nodes, edges: [{ from: "a", to: "b", surface: "road" }], speeds: { cross: 5, road: 20 },
  }, 1);
  close(graph.travel({ x: 60, y: 0 }, nodes.a).minutes, 3);
  close(graph.travel({ x: 60, y: 0 }, nodes.b).minutes, 2);
});

test("three teams cover separate strips and keep working from their current positions", () => {
  const result = compare(cases.grass);
  const adaptive = plan(result, "adaptive");
  const run = simulation.trial(mountain, cases.grass.settings, result, adaptive, { x: 2, y: 509 }, 401);
  run.through(125);
  const [first, second, third] = run.rounds;
  const grass = mountain.areas.findIndex(({ node }) => node === "clearing");
  const forest = mountain.areas.findIndex(({ node }) => node === "forest");
  for (const round of run.rounds) close(spatial.sum(round.prior), 1);
  assert.equal(third.start, 60);
  assert.ok(result.grid.cells.every(({ x, y }) => x > 0 && y > 0 && x < mountain.width && y < mountain.height));
  assert.equal(first.human.filter(({ task }) => task.name === "草地" && task.mode === "sweep").length, 3);
  assert.equal(new Set(first.human.map(({ task }) => task.label)).size, 3);
  run.rounds.forEach(assertSeparateLines);
  const [initialGrass, secondGrass, thirdGrass] = run.rounds.map(({ prior }) => massOf(result, prior, grass));
  assert.ok(initialGrass > 0.6);
  assert.ok(initialGrass - secondGrass > 0.1);
  assert.ok(thirdGrass > 0 && thirdGrass < secondGrass && thirdGrass < 0.4);
  assert.ok(massOf(result, second.prior, forest) > massOf(result, first.prior, forest));
  const destinations = [];
  for (const [i, path] of second.human.entries()) {
    assert.equal(path.task, first.human[i].task);
    assert.deepEqual(path.position, routes.positionAt(first.human[i], mountain.checkpoint));
    const followUp = path.followUp ?? third.human[i].followUp;
    assert.ok(followUp);
    assert.notEqual(followUp.task.name, path.task.name);
    close(followUp.available, first.human[i].segments.at(-1).end);
    assert.ok(followUp.begin < followUp.available + mountain.checkpoint);
    destinations.push(followUp.task.name);
  }
  assert.equal(new Set(destinations).size, first.human.length);
  assert.equal(second.human.filter(({ followUp }) => followUp && followUp.begin < second.end).length, 2);
  assert.deepEqual(Array.from(run.rounds[3].expanded), [1, 1, 1]);

  const fixed = simulation.trial(mountain, cases.grass.settings, result, { ...adaptive, fixed: true }, { x: 2, y: 509 }, 401);
  fixed.through(90);
  for (const i of [2, 3]) assert.ok(spatial.sum(run.rounds[i].seen) > spatial.sum(fixed.rounds[i].seen));
  for (const [i, round] of run.rounds.entries()) {
    if (i) assert.ok(round.seen.every((seen, index) => seen >= run.rounds[i - 1].seen[index]));
  }
});

test("a different team can finish an interrupted line without walking its searched part", () => {
  const result = compare(cases.grass);
  const adaptive = plan(result, "adaptive");
  const run = simulation.trial(mountain, cases.grass.settings, result, adaptive, { x: 2, y: 509 }, 401);
  const checkpoint = mountain.checkpoint;
  run.through(checkpoint);
  const [first, second] = run.rounds;
  const [initial] = first.human;
  const interrupted = initial.segments.find(({ line, start, end }) => line && start < checkpoint && end > checkpoint);
  assert.ok(interrupted);
  const position = routes.positionAt(initial, checkpoint);
  const relief = { position, available: checkpoint, entry: initial.entry, task: null, segments: [] };
  const [options] = result.terrain.followOptions([relief], checkpoint, 2 * checkpoint, false, second.progress);
  const resumed = options.flatMap(({ path }) => path.segments).filter(({ line }) => line?.key === interrupted.line.key);
  assert.ok(resumed.length > 0);
  for (const segment of resumed) {
    const endpoints = [segment.from.x, segment.to.x].sort((a, b) => a - b);
    const unchecked = [position.x, interrupted.to.x].sort((a, b) => a - b);
    close(endpoints[0], unchecked[0]);
    close(endpoints[1], unchecked[1]);
  }
});

test("dog reach and scent reactions stay independent of visual search width", () => {
  const previous = { ...mountain, routeRadius: 24, sweepRadius: 36 };
  const reach = 115.2;
  close(spatial.radius(mountain, "recon"), reach);
  close(spatial.radius(previous, "recon"), reach);
  const segment = { from: { x: 20, y: 200 }, to: { x: 145, y: 200 }, start: 0, end: 5, mode: "recon" };
  const window = spatial.scentWindow(mountain, segment);
  const point = { x: 80, y: 300 };
  const exposure = spatial.minutesInRange(segment, point, reach);
  assert.ok(exposure > 0);
  const outcome = spatial.reportDistribution(mountain, 25, window, point);
  close(outcome.at(-1), Math.exp(-0.29296875 * exposure) * (1 - window.noise));
  assert.deepEqual(outcome, spatial.reportDistribution(previous, 25, window, point));
});

test("scent observations depend on the surveyed strip even if the dog has moved elsewhere", () => {
  const start = { x: 200, y: 255 };
  const path = {
    available: 0, position: start,
    segments: [
      { from: start, to: { x: 450, y: 255 }, start: 0, end: 10, mode: "recon" },
      { from: { x: 450, y: 255 }, to: { x: 850, y: 255 }, start: 10, end: 30, mode: "move" },
    ],
  };
  const window = spatial.scentWindow(mountain, path.segments[0]);
  assert.equal(window.time, 10);
  close(window.origin.x, 450);
  const nearPatrol = { x: 250, y: 330 };
  const nearTransfer = { x: 800, y: 255 };
  const distribution = (point) => spatial.reportDistribution(mountain, 25, window, point);
  assert.ok(Math.abs(nearPatrol.y - start.y) > mountain.sweepRadius);
  assert.ok(distribution(nearPatrol).at(-1) < distribution(nearTransfer).at(-1));
  close(distribution(nearTransfer).at(-1), 1 - window.noise);
  assert.ok(distribution(nearTransfer)[2] > 0);
});

test("each dog observation has a normalized, coarse and noisy likelihood", () => {
  const path = {
    available: 0, position: { x: 200, y: 255 },
    segments: [
      { from: { x: 200, y: 255 }, to: { x: 450, y: 255 }, start: 0, end: 10, mode: "recon" },
      { from: { x: 450, y: 255 }, to: { x: 700, y: 255 }, start: 10, end: 20, mode: "recon" },
    ],
  };
  const window = spatial.scentWindow(mountain, path.segments[0]);
  const points = [{ x: 480, y: 255 }, { x: 525, y: 255 }, { x: 800, y: 500 }, window.origin];
  for (const point of points) {
    const probabilities = spatial.reportDistribution(mountain, 25, window, point);
    assert.equal(probabilities.length, 9);
    assert.ok(probabilities.every((p) => p >= 0 && p <= 1));
    close(spatial.sum(probabilities), 1);
  }
  const [near, far] = points.map((point) => spatial.reportDistribution(mountain, 25, { ...window, noise: 0 }, point));
  const bearing = (outcomes, direction) => outcomes[direction] / (1 - outcomes.at(-1));
  close(bearing(near, 2), bearing(far, 2));
  close(bearing(near, 2), bearing(near, 1));
  assert.ok(bearing(near, 2) > bearing(near, 6));
  assert.ok(bearing(near, 6) > 0);
  assert.ok(bearing(near, 2) < 0.2);
});

test("withholding the bearing keeps the likelihood of the scent reaction", () => {
  const model = mountain;
  const { settings } = cases.cue;
  const segment = { from: { x: 20, y: 200 }, to: { x: 95, y: 200 }, start: 0, end: 3, mode: "recon" };
  const window = spatial.scentWindow(model, segment);
  const cells = [{ x: 80, y: 200 }, { x: 300, y: 200 }];
  const mass = Float64Array.of(0.4, 0.6);
  const seen = spatial.applyReports(model, settings, { cells }, mass, [{ window, outcome: "signal", direction: "signal" }]);
  for (const [i, point] of cells.entries()) {
    const distribution = spatial.reportDistribution(model, settings.reliability, window, point);
    close(seen[i], mass[i] * spatial.sum(distribution.slice(0, model.directionCount)));
  }
  assert.ok(seen[0] / mass[0] > seen[1] / mass[1]);
});

test("the dog scenarios start uniformly, with a fixed roster and no favored zone", () => {
  for (const preset of [cases.cue, cases.late]) {
    const result = compare(preset);
    assert.equal(new Set(result.grid.prior).size, 1);
    close(spatial.sum(result.grid.prior), 1);
    assert.deepEqual(plan(result, "adaptive").first.map(({ entry }) => entry), ["west", "east"]);
    assert.equal(plan(result, "valley"), undefined);
  }
});

test("a dog follows a bearing after two compatible readings", () => {
  const route = (directions) => scout.patrols(mountain, cases.cue.settings, 1, 0, 0, 15, [], (window) =>
    ({ window, direction: directions.shift() ?? "quiet", origin: window.origin, time: window.time }));
  const { scouts: [path], reports } = route([2, 2]);
  const [first, second, third, fourth] = path.segments;
  assert.equal(first.following, false);
  assert.equal(reports[0].time, first.end);
  assert.deepEqual(reports[0].origin, first.to);
  assert.deepEqual(second.from, first.to);
  assert.equal(second.following, false);
  assert.equal(second.checking, true);
  assert.equal(reports[0].confirmed, false);
  assert.equal(reports[1].confirmed, true);
  assert.equal(third.following, true);
  assert.ok([1, 2, 3].includes(third.bearing));
  assert.ok(third.to.x > third.from.x);
  assert.equal(fourth.following, false);

  const track = ({ scouts }) => scouts[0].segments.map(({ from, to }) => [from, to]);
  assert.deepEqual(track(route([2, 6])), track(route([])));
  const back = route([4, 4]);
  assert.equal(back.reports[1].confirmed, true);
  assert.notEqual(back.scouts[0].segments[2].bearing, 4);
});

test("the same scent probe can continue through a human reporting checkpoint", () => {
  const sense = (window) => ({ window, direction: "quiet", origin: window.origin, time: window.time });
  const first = scout.patrols(mountain, cases.cue.settings, 1, 2, 0, 30, [], sense);
  const next = scout.patrols(mountain, cases.cue.settings, 1, 2, 30, 60, first.scouts, sense);
  const [last] = first.scouts;
  const [ongoing] = next.scouts[0].segments;
  assert.equal(last.pending.start, 29);
  assert.equal(last.pending.end, 32);
  assert.deepEqual(last.segments.at(-1).to, ongoing.from);
  assert.equal(last.segments.at(-1).bearing, ongoing.bearing);
  assert.equal(next.reports[0].time, 32);
  assert.equal(next.reports[0].window.segments[0].start, 29);
});

test("a quiet dog patrol remembers its earlier circuit beyond one reporting interval", () => {
  const path = [];
  let previous = [];
  for (let start = 0; start < 180; start += mountain.checkpoint) {
    const round = scout.patrols(mountain, cases.cue.settings, 1, 0, start, start + mountain.checkpoint, previous, (window) =>
      ({ window, direction: "quiet", origin: window.origin, time: window.time }));
    previous = round.scouts;
    for (const leg of previous[0].segments) {
      assert.ok(!path.some((old) => leg.end - old.end > mountain.scoutWindow && routes.distance(leg.to, old.to) < 1e-6));
      path.push(leg);
    }
  }
});

test("dog patrols use observations as they happen and stay separate from visual search", () => {
  const result = compare(cases.cue);
  const adaptive = plan(result, "adaptive");
  const front = simulation.trial(mountain, cases.cue.settings, result, adaptive, { x: 650, y: 135 }, 401, { threshold: Infinity });
  const back = simulation.trial(mountain, cases.cue.settings, result, adaptive, { x: 2, y: 509 }, 401, { threshold: Infinity });
  front.through(120);
  back.through(120);
  assert.deepEqual(front.rounds[0].scouts[0].segments[0], back.rounds[0].scouts[0].segments[0]);
  for (const run of [front, back]) {
    const paths = run.rounds.map(({ scouts }) => scouts[0]);
    for (let i = 1; i < paths.length; i += 1) {
      assert.deepEqual(paths[i].position, routes.positionAt(paths[i - 1], i * mountain.checkpoint));
      assert.equal(paths[i].task.mode, "recon");
    }
    assert.ok(run.rounds.flatMap(({ human }) => human).every(({ task }) => task.mode !== "recon"));
    close(spatial.doseAt(mountain, paths[2], paths[2].position, 90, 1), 0);
  }
});

test("a coarse dog observation informs the human assignments after the regular checkpoint", () => {
  const { settings, seed } = cases.cue;
  const result = compare(cases.cue);
  const run = simulation.trial(mountain, settings, result, plan(result, "adaptive"), null, seed);
  run.through(30);
  const [before, after] = run.rounds;
  const report = after.reports.find(({ confirmed }) => confirmed);
  assert.ok(report);
  assert.ok(report.time <= after.start);
  assert.deepEqual(report.origin, routes.positionAt(before.scouts[0], report.time));
  assert.notDeepEqual(after.prior, after.beforeCue);
  assert.equal(after.human.filter((path, i) => path.task !== before.human[i].task).length, 1);
  const withoutReports = planner.next(mountain, settings, result, plan(result, "adaptive"), before, []);
  assert.deepEqual(withoutReports.human.map(({ task }) => task), before.human.map(({ task }) => task));
});

test("full-area coverage is assigned to the nearest team and starts on a nearby lane", () => {
  const result = compare(cases.cue);
  const closed = (x, y, entry) => ({ position: { x, y }, available: 90, entry, task: null, segments: [] });
  const count = Math.ceil(mountain.height / (2 * mountain.sweepRadius * mountain.spacing));
  const laneY = mountain.height / (2 * count);
  const nearby = closed(850, laneY - 0.5, "west");
  const choices = result.terrain.followOptions([closed(860, 0, "east"), nearby], 90, 120, false);
  assert.equal(choices[1].length, 1);
  const path = choices[1][0].path;
  assert.equal(path.task.name, "全域ローラー");
  close(path.travel, 0.5 / mountain.speeds.cross);
  assert.deepEqual(path.position, nearby.position);
  assert.deepEqual(path.task.points[0], { x: 850, y: laneY });
  assert.ok(choices[0].length > 1);
});

test("an unarrived dog does not supply negative evidence and can later join the patrol", () => {
  const result = compare(cases.late);
  const adaptive = plan(result, "adaptive");
  const run = simulation.trial(mountain, cases.late.settings, result, adaptive, { x: 2, y: 509 }, 401);
  run.through(65);
  const [first, second, third] = run.rounds;
  const [report] = second.reports;
  assert.equal(report.arrived, false);
  assert.equal(report.direction, null);
  const { prior: noReport } = planner.searchResults(mountain, result.grid, first, second.start);
  second.prior.forEach((value, i) => close(value, noReport[i]));
  assert.ok(third.scouts[0].segments.some(({ mode }) => mode === "recon"));
  assert.ok(plan(result, "human").score > adaptive.score);
});

test("forecasted initial scores are deterministic and keep the finite comparison separate", () => {
  const result = compare(cases.cue, { dogs: 3, people: 8 });
  const repeat = compare(cases.cue, { dogs: 3, people: 8 });
  assert.deepEqual(result.plans.map(({ id, score }) => [id, score]), repeat.plans.map(({ id, score }) => [id, score]));
  for (const candidate of result.plans) {
    assert.ok(candidate.early >= 0 && candidate.end <= 1);
    assert.ok(candidate.end >= candidate.early);
    close(candidate.score, candidate.early * mountain.earlyWeight + candidate.end * (1 - mountain.earlyWeight));
  }
});

test("the replay crosses 30 and 60 without stopping, sweeps the map edge and stops at actual discovery", () => {
  const result = compare(cases.grass);
  const adaptive = plan(result, "adaptive");
  const target = { x: 2, y: 509 };
  const run = simulation.trial(mountain, cases.grass.settings, result, adaptive, target, 401);
  const time60 = run.through(60);
  assert.equal(time60.clock, 60);
  assert.equal(time60.round.start, 60);
  assert.equal(run.foundAt, null);
  run.through(150);
  const patrol = run.rounds[3].human.find(({ task }) => task.systematic);
  assert.ok(patrol);
  assert.ok(patrol.travel < 3);
  const final = run.through(1500);
  assert.ok(run.foundAt > 60 && run.foundAt < 1500);
  assert.equal(final.clock, run.foundAt);
  assert.ok(final.round.human.some((path) => spatial.doseAt(mountain, path, target, final.clock, 1) > 0));
  assert.equal(run.through(2000).clock, final.clock);
});

test("the full-area sweep covers all corners within one circuit with one two-person team", () => {
  const settings = { ...cases.grass.settings, people: 2, dogs: 3 };
  const result = compare(cases.grass, settings);
  const fixed = plan(result, "fixed");
  const lanes = Math.ceil(mountain.height / (2 * mountain.sweepRadius * mountain.spacing));
  const circuit = ((lanes + 1) * mountain.width + 2 * mountain.height) / mountain.speeds.sweep;
  for (const x of [0, mountain.width]) {
    for (const y of [0, mountain.height]) {
      const run = simulation.trial(mountain, settings, result, fixed, { x, y }, 1, { threshold: 0.1 });
      const { round } = run.through(mountain.systematicAfter);
      const [patrol] = round.human;
      assert.ok(patrol.task.systematic);
      const finish = patrol.begin + circuit;
      run.through(finish);
      assert.ok(run.foundAt !== null && run.foundAt < finish);
    }
  }
});

test("a continuous pin changes the outcome without changing the first assignment", () => {
  const result = compare(cases.grass);
  const adaptive = plan(result, "adaptive");
  const snapshot = adaptive.first.map(({ entry, task }) => [entry, task.name]);
  const near = simulation.trial(mountain, cases.grass.settings, result, adaptive, mountain.nodes.clearing, 401);
  const far = simulation.trial(mountain, cases.grass.settings, result, adaptive, { x: 2, y: 509 }, 401);
  near.through(60);
  far.through(60);
  assert.ok(near.foundAt > 0 && near.foundAt < 30);
  assert.equal(far.foundAt, null);
  assert.deepEqual(adaptive.first.map(({ entry, task }) => [entry, task.name]), snapshot);
});

test("the estimate includes discoveries beyond the old deadline", async () => {
  const model = { ...mountain, estimateTrials: 4 };
  const result = planner.compare(model, cases.grass.settings, cases.grass);
  const input = { x: 0, y: 509 };
  const outcome = await simulation.estimate(model, cases.grass.settings, result, plan(result, "adaptive"), input);
  assert.equal(outcome.times.length, 4);
  assert.ok(outcome.median > 60);
  assert.equal(outcome.early, 0);
});

test("dog comparison matches each discovery with the same pin, staff count and seed", async () => {
  const model = { ...mountain, estimateTrials: 2 };
  const { settings } = cases.cue;
  const result = planner.compare(model, settings, cases.cue);
  const dogPlan = plan(result, "adaptive");
  const footPlan = plan(result, "human");
  const point = { x: 450, y: 187 };
  const progress = [];
  const compared = await simulation.compareDogs(model, settings, result, cases.cue, point, { progress: (count) => progress.push(count) });
  assert.deepEqual(progress, [1, 2]);
  assert.equal(compared.walkersWithDog + compared.scouts, compared.walkers);
  assert.equal(2 * compared.walkers, settings.people);

  const expected = [dogPlan, footPlan, dogPlan].map((policy, i) => Array.from({ length: model.estimateTrials }, (_, index) => {
    const seed = Math.imul(1 + index, 2654435761);
    const run = simulation.trial(model, settings, result, policy, point, seed, { useBearings: i !== 2 });
    run.through(1500);
    assert.deepEqual(run.point, point);
    assert.ok(run.foundAt > 0);
    return run.foundAt;
  }));
  for (const [i, key] of ["dog", "foot", "signalOnly"].entries()) {
    assert.deepEqual(compared[key], simulation.summary(expected[i], model.comparisonTime));
  }
  assert.equal(compared.dogEffect.earlier, expected[0].filter((time, i) => time < expected[1][i] - 1e-6).length);
  assert.equal(compared.bearingEffect.earlier, expected[0].filter((time, i) => time < expected[2][i] - 1e-6).length);
  assert.equal(await simulation.compareDogs(model, { ...settings, people: 3 }, result, cases.cue, point), null);
});

test("the spatial plan compares concentration against dispersal", () => {
  const result = compare(cases.spread);
  assert.ok(plan(result, "fixed").end > plan(result, "valley").end);
});
