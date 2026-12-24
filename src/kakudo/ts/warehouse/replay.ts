import { itemAt } from "./_lookup";
import { compareId } from "./scenario";
import type {
  Graph,
  Leg,
  Move,
  Point,
  Replay,
  ReplayCarry,
  ReplaySegment,
  RobotState,
  Scenario,
  Scene,
  SceneRobot,
  SimulationResult,
  Trip,
} from "./types";

// The simulation assumes that waiting and parked robots are beside the aisle but does not say where.
// This module is the only place that decides it. All distances are meters from the junction.

/** Used to draw maps whose sections have different scales. */
const ASSUMED_SCALE = 2;
/** Same as the time a junction stays reserved around an arrival or a departure. */
const EASE_SECONDS = 2;
const OVERLAP_METERS = 1;

/** Where things stop, for the views that need to know how much room there is. */
export const LAYOUT = {
  shelfHome: { x: 3, z: 3 },
  bays: [1.9, 3.4],
  stationSide: 2.6,
  queuePitch: 3.2,
  queueLength: 7,
  queueColumn: 2.4,
} as const;

const NONE: Point = { x: 0, z: 0 };

const distanceBetween = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.z - b.z);
const between = (a: Point, b: Point, share: number): Point => ({
  x: a.x + share * (b.x - a.x),
  z: a.z + share * (b.z - a.z),
});
const placeOf = (places: Readonly<Record<string, Point>>, node: string): Point => {
  const place = places[node];
  if (!place) throw new RangeError("地点 " + node + " が通路にありません。");
  return place;
};

/** Meters per map unit, or null when the aisles have different scales. */
export function mapScale(graph: Graph): number | null {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  let scale: number | null = null;
  for (const { from, to, distance } of graph.edges) {
    const a = nodes.get(from);
    const b = nodes.get(to);
    const length = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    if (!length) return null;
    scale ??= distance / length;
    if (Math.abs(distance / length - scale) > 1e-9) return null;
  }
  return scale;
}

interface Draft {
  readonly state: RobotState;
  readonly from: string;
  readonly to: string;
  readonly start: number;
  readonly end: number;
  readonly tripId: string | null;
  readonly shelfId: string | null;
  /** Where to be by the end. Stays get theirs once all of them are known. */
  after: Point | null;
}

interface ParkedDraft extends Draft {
  /** The robot returned a shelf here, or is the first of those that start here. */
  readonly mayUseHome: boolean;
}

interface HomeUse {
  readonly robotId: string;
  readonly start: number;
  readonly end: number;
}

function sections(move: Move): readonly Leg[] {
  if (move.legs) return move.legs;
  const seconds = (move.end - move.start) / move.distance;
  return move.path.slice(1).map((point, index) => {
    const previous = itemAt(move.path, index);
    return {
      from: previous.node,
      to: point.node,
      start: move.start + previous.offset * seconds,
      end: move.start + point.offset * seconds,
      distance: point.offset - previous.offset,
    };
  });
}

function draftTrip(scenario: Scenario, trip: Trip): Draft[] {
  const drafts: Draft[] = [];
  for (const [index, move] of trip.moves.entries()) {
    const shared = { tripId: trip.id, shelfId: index ? trip.podId : null };
    const legs = sections(move);
    let time = move.start;
    for (const [step, leg] of legs.entries()) {
      if (leg.start > time) {
        // A robot that waits with the shelf it has just picked up stays where the shelf stands.
        const after = index === 1 && step === 0 ? LAYOUT.shelfHome : null;
        const stay = { from: leg.from, to: leg.from, start: time, end: leg.start };
        drafts.push({ ...shared, ...stay, state: "aisle-wait", after });
      }
      const atShelf = (index === 0 || index === trip.moves.length - 1) && step === legs.length - 1;
      const run = { from: leg.from, to: leg.to, start: leg.start, end: leg.end };
      drafts.push({ ...shared, ...run, state: "run", after: atShelf ? LAYOUT.shelfHome : NONE });
      time = leg.end;
    }
    const visit = trip.visits[index - 1];
    if (visit) {
      const node = scenario.stations[visit.station];
      const place = { ...shared, from: node, to: node, after: null };
      if (visit.start > visit.arrive) {
        drafts.push({ ...place, state: "queue", start: visit.arrive, end: visit.start });
      }
      drafts.push({ ...place, state: "work", start: visit.start, end: visit.end });
    }
  }
  return drafts;
}

/** Place number `slot` in the bays at the corners of a junction. The shelf's corner is left free. */
function bay(slot: number, stationSide: number | undefined): Point {
  const corners = stationSide
    ? [
        { x: -stationSide, z: -1 },
        { x: -stationSide, z: 1 },
      ]
    : [
        { x: -1, z: 1 },
        { x: 1, z: -1 },
        { x: -1, z: -1 },
      ];
  const corner = itemAt(corners, slot % corners.length);
  const depth = Math.floor(slot / corners.length) % 4;
  return {
    x: corner.x * itemAt(LAYOUT.bays, depth % 2),
    z: corner.z * itemAt(LAYOUT.bays, Math.floor(depth / 2)),
  };
}

function queuePlace(slot: number, side: number): Point {
  const column = Math.floor(slot / LAYOUT.queueLength);
  return {
    x: side * (LAYOUT.stationSide + LAYOUT.queueColumn * column),
    z: -LAYOUT.queuePitch * (1 + (slot % LAYOUT.queueLength)),
  };
}

/** Gives every stay the lowest place number that is free for its whole duration. */
function assignPlaces(drafts: ReadonlyMap<string, readonly Draft[]>, sides: ReadonlyMap<string, number>): void {
  const groups = new Map<string, { robotId: string; draft: Draft }[]>();
  for (const [robotId, list] of drafts) {
    for (const draft of list) {
      // Parking that takes no time needs no place, except the one where a robot starts.
      if (draft.after || (draft.start === draft.end && draft !== list[0])) continue;
      const side = sides.get(draft.from);
      if (draft.state === "work") {
        draft.after = { x: (side ?? 1) * LAYOUT.stationSide, z: 0 };
        continue;
      }
      const key = (draft.state === "queue" ? "queue " : "bay ") + draft.from;
      const group = groups.get(key) ?? [];
      groups.set(key, group);
      group.push({ robotId, draft });
    }
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.draft.start - b.draft.start || compareId(a.robotId, b.robotId));
    const freeAt: number[] = [];
    for (const { draft } of group) {
      const free = freeAt.findIndex((time) => time <= draft.start);
      const slot = free < 0 ? freeAt.length : free;
      freeAt[slot] = draft.end + EASE_SECONDS;
      const side = sides.get(draft.from);
      draft.after = draft.state === "queue" ? queuePlace(slot, side ?? 1) : bay(slot, side);
    }
  }
}

/** Seconds to move aside by a distance, without going faster than along the aisle. */
const easeSeconds = (distance: number, speed: number) => (distance ? Math.max(EASE_SECONDS, distance / speed) : 0);

/** How far the robot is drawn from the calculated point. */
function offsetAt(segment: Omit<ReplaySegment, "heading">, time: number, speed: number): Point {
  const { before, after, start, end } = segment;
  if (segment.state !== "run") {
    const seconds = easeSeconds(distanceBetween(before, after), speed);
    return time - start >= seconds ? after : between(before, after, (time - start) / seconds);
  }
  const leaving = easeSeconds(distanceBetween(before, NONE), speed);
  const arriving = easeSeconds(distanceBetween(after, NONE), speed);
  const limit = leaving && arriving ? (end - start) / 2 : end - start;
  const out = Math.min(limit, leaving);
  const into = Math.min(limit, arriving);
  if (out && time < start + out) return between(before, NONE, (time - start) / out);
  if (into && time > end - into) return between(NONE, after, Math.min(1, (time - end + into) / into));
  return NONE;
}

function finish(drafts: readonly Draft[], places: Replay["places"], speed: number): ReplaySegment[] {
  const segments: ReplaySegment[] = [];
  let before = drafts[0]?.after ?? NONE;
  let heading = 0;
  for (const draft of drafts) {
    // A trip that starts the moment the last one ended leaves no time to park.
    if (draft.end === draft.start) continue;
    if (draft.from !== draft.to) {
      const from = placeOf(places, draft.from);
      const to = placeOf(places, draft.to);
      heading = Math.atan2(to.x - from.x, to.z - from.z);
    }
    const segment = { ...draft, before, after: draft.after ?? NONE, heading };
    segments.push(segment);
    before = offsetAt(segment, draft.end, speed);
  }
  return segments;
}

/** Decides where every robot and shelf is during the whole result. */
export function prepareReplay(scenario: Scenario, result: Pick<SimulationResult, "horizon" | "trips">): Replay {
  const { graph, speed, stations } = scenario;
  const scale = mapScale(graph);
  const xs = graph.nodes.map((node) => node.x);
  const ys = graph.nodes.map((node) => node.y);
  const middle = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
  const [middleX, middleY] = [middle(xs), middle(ys)];
  const meters = scale ?? ASSUMED_SCALE;
  const places = Object.fromEntries(
    graph.nodes.map((node) => [node.id, { x: (node.x - middleX) * meters, z: (node.y - middleY) * meters }]),
  );
  // Robots work and queue on the outer side of a station.
  const outerSide = (node: string) => (placeOf(places, node).x < 0 ? -1 : 1);
  const sides = new Map([stations.pick, stations.replenish].map((node) => [node, outerSide(node)]));

  const approach = easeSeconds(distanceBetween(LAYOUT.shelfHome, NONE), speed);
  const homeUses = new Map<string, HomeUse[]>();
  const robots = [...scenario.robots].sort((a, b) => compareId(a.id, b.id));
  const drafts = new Map<string, Draft[]>();
  const parked: { robotId: string; draft: ParkedDraft }[] = [];
  const startNodes = new Set<string>();
  for (const { id, node: startNode } of robots) {
    const list: Draft[] = [];
    let node = startNode;
    let time = 0;
    let mayUseHome = !startNodes.has(node);
    startNodes.add(node);
    const park = (end: number) => {
      const place = { from: node, to: node, start: time, end };
      const draft: ParkedDraft = { ...place, state: "parked", tripId: null, shelfId: null, after: null, mayUseHome };
      list.push(draft);
      parked.push({ robotId: id, draft });
    };
    for (const trip of result.trips) {
      if (trip.robotId !== id) continue;
      park(trip.start);
      list.push(...draftTrip(scenario, trip));
      const first = itemAt(trip.moves, 0);
      node = first.to;
      time = trip.end;
      mayUseHome = true;
      const uses = homeUses.get(node) ?? [];
      homeUses.set(node, uses);
      uses.push({ robotId: id, start: first.end - approach, end: trip.departure + approach });
      uses.push({ robotId: id, start: trip.end - approach, end: trip.end + approach });
    }
    park(Infinity);
    drafts.set(id, list);
  }
  const homes = new Set(scenario.shelves.map((shelf) => shelf.node));
  for (const { robotId, draft } of parked) {
    const needed = homeUses
      .get(draft.from)
      ?.some((use) => use.robotId !== robotId && use.start < draft.end && use.end > draft.start);
    if (draft.mayUseHome && homes.has(draft.from) && !needed) draft.after = LAYOUT.shelfHome;
  }
  assignPlaces(drafts, sides);

  const replayRobots = robots.map(({ id }) => ({ id, segments: finish(drafts.get(id) ?? [], places, speed) }));
  const homeOf = (node: string): Point => {
    const place = placeOf(places, node);
    return { x: place.x + LAYOUT.shelfHome.x, z: place.z + LAYOUT.shelfHome.z };
  };
  const shelves = scenario.shelves.map((shelf) => {
    const home = homeOf(shelf.node);
    const carries = result.trips.flatMap((trip): ReplayCarry[] => {
      if (trip.podId !== shelf.id) return [];
      const start = itemAt(trip.moves, 0).end;
      const robot = robots.findIndex(({ id }) => id === trip.robotId);
      const position = positionOf(places, itemAt(replayRobots, robot).segments, start, speed);
      return [{ start, end: trip.end, robot, gap: { x: home.x - position.x, z: home.z - position.z } }];
    });
    return { id: shelf.id, home, carries };
  });
  const station = (node: string) => {
    const junction = placeOf(places, node);
    return { node, junction, work: { x: junction.x + (sides.get(node) ?? 1) * LAYOUT.stationSide, z: junction.z } };
  };
  return {
    horizon: result.horizon,
    speed,
    scale,
    places,
    aisles: graph.edges.map(({ from, to }) => ({ from, to })),
    stations: { pick: station(stations.pick), replenish: station(stations.replenish) },
    robots: replayRobots,
    shelves,
  };
}

/** The last entry that has started. */
function current<T extends { readonly start: number }>(list: readonly T[], time: number): T | undefined {
  let before = 0;
  let after = list.length;
  while (before < after) {
    const middle = Math.floor((before + after) / 2);
    if (itemAt(list, middle).start <= time) before = middle + 1;
    else after = middle;
  }
  return list[before - 1];
}

function positionOf(
  places: Replay["places"],
  segments: readonly ReplaySegment[],
  time: number,
  speed: number,
): Point & { readonly segment: ReplaySegment } {
  const segment = current(segments, time) ?? itemAt(segments, 0);
  const offset = offsetAt(segment, time, speed);
  const from = placeOf(places, segment.from);
  const share = segment.state === "run" ? Math.min(1, (time - segment.start) / (segment.end - segment.start)) : 0;
  const point = between(from, placeOf(places, segment.to), share);
  return { x: point.x + offset.x, z: point.z + offset.z, segment };
}

/** Where everything is at a time. The same arguments always give the same scene. */
export function sceneAt(replay: Replay, time: number): Scene {
  const { places, speed } = replay;
  const robots = replay.robots.map(({ id, segments }): SceneRobot => {
    const { x, z, segment } = positionOf(places, segments, time, speed);
    const { state, heading, tripId, shelfId } = segment;
    return { id, x, z, state, heading, node: state === "run" ? null : segment.from, tripId, shelfId };
  });
  const shelves = replay.shelves.map(({ id, home, carries }) => {
    const carry = current(carries, time);
    if (!carry || time >= carry.end) return { id, x: home.x, z: home.z, robotId: null };
    const robot = itemAt(robots, carry.robot);
    const seconds = easeSeconds(distanceBetween(carry.gap, NONE), speed);
    const left = seconds ? Math.max(0, 1 - (time - carry.start) / seconds) : 0;
    return { id, x: robot.x + carry.gap.x * left, z: robot.z + carry.gap.z * left, robotId: robot.id };
  });
  return { time, robots, shelves };
}

/**
 * Seconds in which the centers of two robots are drawn less than 1 m apart, checked `perSecond` times a second.
 * A range lets a page split the work into short parts.
 */
export function overlapSeconds(replay: Replay, perSecond = 1, start = 0, end = replay.horizon): number {
  let count = 0;
  for (let step = Math.ceil(start * perSecond); step < end * perSecond; step += 1) {
    if (hasOverlap(sceneAt(replay, step / perSecond).robots)) count += 1;
  }
  return count / perSecond;
}

function hasOverlap(robots: readonly SceneRobot[]): boolean {
  for (const [index, robot] of robots.entries()) {
    for (let other = index + 1; other < robots.length; other += 1) {
      if (distanceBetween(robot, itemAt(robots, other)) < OVERLAP_METERS) return true;
    }
  }
  return false;
}
