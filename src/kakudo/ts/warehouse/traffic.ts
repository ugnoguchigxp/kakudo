import { required } from "./_lookup";
import { compareId } from "./scenario";
import type { Leg, Links, PathPoint, Reservation, ReservedMovePlan, Wait } from "./types";

const JUNCTION_SECONDS = 2;

/** Plans a move that avoids every reservation known when the planner was made. */
export type MovePlanner = (from: string, to: string, ready: number, robotId: string) => ReservedMovePlan;

/** The part of a trip that occupies aisles and junctions. */
export interface TrafficTrip {
  readonly id: string;
  readonly robotId: string;
  readonly moves: readonly { readonly legs?: readonly Leg[] }[];
}

export interface Traffic {
  readonly planner: (now: number) => MovePlanner;
  readonly reserve: (trip: TrafficTrip) => void;
  readonly reservations: ReadonlyMap<string, readonly Reservation[]>;
}

interface Label {
  readonly arrival: number;
  readonly distance: number;
  /** Missing only for the origin. */
  readonly leg?: Leg;
}

function aisleKey(from: string, to: string): string {
  return "aisle:" + JSON.stringify([from, to].sort(compareId));
}

function junctionKey(node: string): string {
  return "junction:" + node;
}

function nextFree(slots: readonly Reservation[], earliest: number, duration: number, robotId: string): number {
  let start = earliest;
  for (const slot of slots) {
    if (slot.start >= start + duration) break;
    if (slot.robotId !== robotId && slot.end > start) start = slot.end;
  }
  return start;
}

export function createTraffic(links: Links, speed: number): Traffic {
  const adjacency = new Map(
    Array.from(links, ([node, neighbors]) => [
      node,
      neighbors
        .map((link) => ({
          ...link,
          key: aisleKey(node, link.to),
          seconds: Math.max(1, Math.ceil(link.distance / speed)),
        }))
        .sort((left, right) => compareId(left.to, right.to)),
    ]),
  );
  const reservations = new Map<string, Reservation[]>();

  // Waiting uses a bay beside the junction. With this assumption an earlier
  // arrival can always use the same departure as a later arrival.
  function findMove(
    active: ReadonlyMap<string, readonly Reservation[]>,
    from: string,
    to: string,
    ready: number,
    robotId: string,
  ): ReservedMovePlan {
    const slots = (key: string) => active.get(key) ?? [];
    const labels = new Map<string, Label>([[from, { arrival: ready, distance: 0 }]]);
    const unsettled = new Set(adjacency.keys());
    while (unsettled.size) {
      let node: string | null = null;
      let best: Label | undefined;
      for (const id of unsettled) {
        const label = labels.get(id);
        if (!label) continue;
        if (
          node === null ||
          !best ||
          label.arrival < best.arrival ||
          (label.arrival === best.arrival &&
            (label.distance < best.distance || (label.distance === best.distance && compareId(id, node) < 0)))
        ) {
          node = id;
          best = label;
        }
      }
      if (node === null || !best || node === to) break;
      unsettled.delete(node);
      const current = best;
      for (const link of required(adjacency, node)) {
        if (!unsettled.has(link.to)) continue;
        let start = current.arrival;
        while (true) {
          const departure = Math.max(
            nextFree(slots(junctionKey(node)), start, JUNCTION_SECONDS, robotId),
            nextFree(slots(link.key), start, link.seconds, robotId),
            nextFree(slots(junctionKey(link.to)), start + link.seconds, JUNCTION_SECONDS, robotId) - link.seconds,
          );
          if (departure === start) break;
          start = departure;
        }
        const arrival = start + link.seconds;
        const distance = current.distance + link.distance;
        const existing = labels.get(link.to);
        if (!existing || arrival < existing.arrival || (arrival === existing.arrival && distance < existing.distance)) {
          labels.set(link.to, {
            arrival,
            distance,
            leg: { from: node, to: link.to, start, end: arrival, distance: link.distance },
          });
        }
      }
    }

    const destination = labels.get(to);
    if (!destination) throw new RangeError(from + "から" + to + "へ移動できません。");
    const legs: Leg[] = [];
    for (let label = destination; label.leg; label = required(labels, label.leg.from)) legs.push(label.leg);
    legs.reverse();
    const waits: Wait[] = [];
    const path: PathPoint[] = [{ node: from, offset: 0 }];
    let last = ready;
    let offset = 0;
    for (const leg of legs) {
      if (leg.start > last) waits.push({ node: leg.from, start: last, end: leg.start });
      offset += leg.distance;
      path.push({ node: leg.to, offset });
      last = leg.end;
    }
    return {
      path,
      legs,
      waits,
      distance: destination.distance,
      departure: legs[0]?.start ?? ready,
      end: destination.arrival,
      duration: destination.arrival - ready,
    };
  }

  function planner(now: number): MovePlanner {
    const active = new Map<string, Reservation[]>();
    const owners = new Set<string>();
    for (const [resource, slots] of reservations) {
      const open = slots.filter((slot) => slot.end > now);
      if (open.length) {
        active.set(resource, open);
        for (const slot of open) owners.add(slot.robotId);
      }
    }
    const cache = new Map<string, ReservedMovePlan>();
    return (from, to, ready, robotId) => {
      if (from === to) {
        return {
          path: [{ node: from, offset: 0 }],
          legs: [],
          waits: [],
          distance: 0,
          departure: ready,
          end: ready,
          duration: 0,
        };
      }
      const key = JSON.stringify([from, to, ready, owners.has(robotId) ? robotId : null]);
      const cached = cache.get(key);
      if (cached) return cached;
      const move = findMove(active, from, to, ready, robotId);
      cache.set(key, move);
      return move;
    };
  }

  function reserve(trip: TrafficTrip): void {
    const touched = new Set<Reservation[]>();
    function add(resource: string, start: number, end: number): void {
      const slots = reservations.get(resource) ?? [];
      reservations.set(resource, slots);
      if (!slots.some((slot) => slot.tripId === trip.id && slot.start === start && slot.end === end)) {
        slots.push({ start, end, robotId: trip.robotId, tripId: trip.id });
        touched.add(slots);
      }
    }
    for (const move of trip.moves) {
      if (!move.legs) throw new TypeError("通路の区間がない移動は予約できません。");
      for (const leg of move.legs) {
        add(junctionKey(leg.from), leg.start, leg.start + JUNCTION_SECONDS);
        add(aisleKey(leg.from, leg.to), leg.start, leg.end);
        add(junctionKey(leg.to), leg.end, leg.end + JUNCTION_SECONDS);
      }
    }
    for (const slots of touched) slots.sort((a, b) => a.start - b.start || compareId(a.tripId, b.tripId));
  }

  return { planner, reserve, reservations };
}
