import { box } from "./geometry";
import type { Box, Pose } from "./geometry";
import { CATALOG, FRONT_AXLE, palletLoad } from "./vehicle";
import type { PalletLoad } from "./vehicle";

/** How high the goods stand on each shelf level. The gap above decides whether one can see through a rack. */
export type RackLoads = "high" | "low" | "none";

export interface SiteSettings {
  readonly aisleWidth: number;
  readonly rackLoads: RackLoads;
}

export const DEFAULT_SITE: SiteSettings = { aisleWidth: 3.5, rackLoads: "high" };

/**
 * Assumed sizes of a rack. Two racks stand in each row with the cross aisle between them.
 * A post stands at each end of a bay, one at the front and one at the back, and neighboring bays share them.
 */
export const RACK = {
  rows: 4,
  depth: 1.1,
  /** Six bays and one more post. */
  length: 8.06,
  levels: 3,
  levelPitch: 1.9,
  bays: 6,
  bayPitch: 1.33,
  loadWidth: 1.1,
  beamHeight: 0.12,
  beamDepth: 0.05,
  postWidth: 0.08,
  postDepth: 0.07,
  postHeight: 4,
} as const;

const LOAD_HEIGHT: Readonly<Record<RackLoads, number>> = { high: 1.7, low: 1.35, none: 0 };
/** Radius on which the middle of the front axle turns at a corner. */
const CORNER_RADIUS = 1.5;
/** From the edge of the floor to the front axle where the road starts and ends. */
const ROAD_MARGIN = 2.5;

export interface Rack {
  /** Outline of the whole rack, up to the top of its goods or posts. */
  readonly bounds: Box;
  readonly loads: readonly PalletLoad[];
  readonly beams: readonly Box[];
  readonly posts: readonly Box[];
}

interface Straight {
  readonly kind: "straight";
  readonly length: number;
  readonly x: number;
  readonly z: number;
  readonly heading: number;
}

interface Corner {
  readonly kind: "corner";
  readonly length: number;
  /** Center of the turn. */
  readonly x: number;
  readonly z: number;
  /** Heading when entering. */
  readonly heading: number;
  /** 1 to the left, -1 to the right. */
  readonly turn: 1 | -1;
}

export interface Site {
  /** Along x. */
  readonly width: number;
  /** Along z. */
  readonly length: number;
  readonly aisleWidth: number;
  readonly racks: readonly Rack[];
  readonly road: readonly (Straight | Corner)[];
  readonly roadLength: number;
}

export interface RoadPose extends Pose {
  /** Direction of the rear wheels, from straight ahead. */
  readonly steer: number;
}

function rack(x: number, z: number, rackLoads: RackLoads): Rack {
  const { depth, length, levels, levelPitch, bays, bayPitch, loadWidth, beamHeight, beamDepth } = RACK;
  const { postWidth, postDepth, postHeight } = RACK;
  // The goods stand in the middle of a bay, between the middles of its posts.
  const firstLoad = (postWidth + bayPitch - loadWidth) / 2;
  const loads: PalletLoad[] = [];
  const beams: Box[] = [];
  const posts: Box[] = [];
  const height = LOAD_HEIGHT[rackLoads];
  for (let level = 0; level < levels; level += 1) {
    const base = level * levelPitch;
    if (height) {
      for (let bay = 0; bay < bays; bay += 1) {
        const start = z + firstLoad + bay * bayPitch;
        loads.push(palletLoad([x, x + depth], base, height, [start, start + loadWidth]));
      }
    }
    if (level) {
      for (const face of [x, x + depth - beamDepth]) {
        beams.push(box([face, face + beamDepth], [base - beamHeight, base], [z, z + length]));
      }
    }
  }
  for (let post = 0; post <= bays; post += 1) {
    const start = z + post * bayPitch;
    for (const face of [x, x + depth - postDepth]) {
      posts.push(box([face, face + postDepth], [0, postHeight], [start, start + postWidth]));
    }
  }
  const top = Math.max(postHeight, (levels - 1) * levelPitch + height);
  return { bounds: box([x, x + depth], [0, top], [z, z + length]), loads, beams, posts };
}

/** Four rows of racks, a cross aisle in the middle, and a road that turns left and then right through it. */
export function createSite({ aisleWidth, rackLoads }: SiteSettings): Site {
  if (!Number.isFinite(aisleWidth) || aisleWidth < 2.5 || aisleWidth > 6) {
    throw new RangeError("通路の幅は2.5〜6 mで指定してください。");
  }
  if (!Object.hasOwn(LOAD_HEIGHT, rackLoads)) throw new RangeError("棚の荷を選択してください。");
  const width = RACK.rows * RACK.depth + (RACK.rows + 1) * aisleWidth;
  const length = 2 * RACK.length + 3 * aisleWidth;
  const rowPitch = RACK.depth + aisleWidth;
  const racks: Rack[] = [];
  for (let row = 0; row < RACK.rows; row += 1) {
    const x = -width / 2 + aisleWidth + row * rowPitch;
    racks.push(rack(x, -aisleWidth / 2 - RACK.length, rackLoads), rack(x, aisleWidth / 2, rackLoads));
  }

  const quarter = (Math.PI / 2) * CORNER_RADIUS;
  const run = length / 2 - ROAD_MARGIN - CORNER_RADIUS;
  // From the aisle left of the middle to the one right of it, two rows apart.
  const [startX, endX] = [-rowPitch, rowPitch];
  const road: (Straight | Corner)[] = [
    { kind: "straight", length: run, x: startX, z: -length / 2 + ROAD_MARGIN, heading: 0 },
    { kind: "corner", length: quarter, x: startX + CORNER_RADIUS, z: -CORNER_RADIUS, heading: 0, turn: 1 },
    {
      kind: "straight",
      length: endX - startX - 2 * CORNER_RADIUS,
      x: startX + CORNER_RADIUS,
      z: 0,
      heading: Math.PI / 2,
    },
    { kind: "corner", length: quarter, x: endX - CORNER_RADIUS, z: CORNER_RADIUS, heading: Math.PI / 2, turn: -1 },
    { kind: "straight", length: run, x: endX, z: CORNER_RADIUS, heading: 0 },
  ];
  const roadLength = road.reduce((total, part) => total + part.length, 0);
  return { width, length, aisleWidth, racks, road, roadLength };
}

/**
 * The vehicle after driving a distance along the road.
 * The middle of the front axle follows the road and faces along it, as on a truck that steers with its rear wheels.
 */
export function roadPose(site: Site, distance: number): RoadPose {
  let left = Math.min(site.roadLength, Math.max(0, distance));
  let axle = { x: 0, z: 0, heading: 0, steer: 0 };
  for (const part of site.road) {
    const along = Math.min(left, part.length);
    if (part.kind === "straight") {
      const { x, z, heading } = part;
      axle = { x: x + along * Math.sin(heading), z: z + along * Math.cos(heading), heading, steer: 0 };
    } else {
      const heading = part.heading + (part.turn * along) / CORNER_RADIUS;
      // The center of a left turn lies on the +x side of a vehicle that faces +z.
      axle = {
        x: part.x - part.turn * CORNER_RADIUS * Math.cos(heading),
        z: part.z + part.turn * CORNER_RADIUS * Math.sin(heading),
        heading,
        steer: -part.turn * Math.atan(CATALOG.wheelbase / CORNER_RADIUS),
      };
    }
    left -= along;
    if (left <= 0) break;
  }
  return {
    ...axle,
    x: axle.x - FRONT_AXLE * Math.sin(axle.heading),
    z: axle.z - FRONT_AXLE * Math.cos(axle.heading),
  };
}
