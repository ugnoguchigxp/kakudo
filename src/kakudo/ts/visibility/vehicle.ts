import { box } from "./geometry";
import type { Box, Point3 } from "./geometry";

// The vehicle's origin is on the floor, in the middle of the body without its forks. +z is the front.
// Catalog: Toyota 8FBE15, a three-wheel electric counterbalance truck.
// https://www.toyota-lf.com/pdf/02007001.pdf
export const CATALOG = {
  length: 2.795,
  bodyLength: 1.875,
  width: 1.075,
  wheelbase: 1.31,
  /** From the front axle to the front face of the forks. */
  frontOverhang: 0.35,
  turningRadius: 1.515,
  mastHeight: 1.97,
  guardHeight: 1.98,
  forkLength: 0.92,
  forkWidth: 0.1,
  forkThickness: 0.035,
} as const;

/** Values that no public source gives. The page shows them as assumptions. */
export const ASSUMED = {
  /** Up from the seat reference point to the eyes: the upper row of lamps in a visibility test (NIST, figure 14). */
  seatToEye: 0.6875,
  eyeBehindCenter: 0.3,
  seatHeight: 0.95,
  /** The two lamps of the forward test with a screen are this far apart (ISO 13564-1:2012, 6.3.2 b). Used here between neighbors. */
  eyeSpacing: 0.075,
  /** From the floor to the underside of the pallet. */
  liftHeight: 0.15,
  loadHeight: 1.1,
  pallet: 1.1,
  palletHeight: 0.144,
  /** How much smaller the goods are than the pallet, on each of the four sides. */
  goodsInset: 0.025,
  clearance: 0.2,
} as const;

/**
 * How far the forks are raised from their lowest position to carry a pallet at `liftHeight`.
 * They enter the pallet 0.1 m above its underside, and their tops lie at 0.035 m when lowered.
 */
export const FORK_RAISE: number = ASSUMED.liftHeight + 0.1 - CATALOG.forkThickness;

export const FRONT_AXLE = CATALOG.bodyLength / 2 - CATALOG.frontOverhang;
export const REAR_AXLE = FRONT_AXLE - CATALOG.wheelbase;

/** The names a detailed model has to use to replace the boxes. */
export type PartName = "body" | "mast" | "forks" | "steer" | "load";

export interface VehiclePart {
  readonly name: PartName;
  readonly box: Box;
}

export interface VehicleSettings {
  /** Height of the seat reference point. */
  readonly seatHeight: number;
  /** Between neighboring eyes, from left to right. */
  readonly eyeSpacing: number;
  /** From the bottom of the pallet to the top of the goods. null without a load. */
  readonly loadHeight: number | null;
}

export const DEFAULT_VEHICLE: VehicleSettings = {
  seatHeight: ASSUMED.seatHeight,
  eyeSpacing: ASSUMED.eyeSpacing,
  loadHeight: ASSUMED.loadHeight,
};

function positive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(label + "は正の数値で指定してください。");
  return value;
}

/** Five eye positions side by side, in the vehicle's own axes. The third is the middle. */
export function eyePoints({ seatHeight, eyeSpacing }: VehicleSettings): Point3[] {
  const y = positive(seatHeight, "座席の高さ") + ASSUMED.seatToEye;
  const spacing = positive(eyeSpacing, "目の間隔");
  return [-2, -1, 0, 1, 2].map((step) => ({ x: step * spacing, y, z: -ASSUMED.eyeBehindCenter }));
}

const mirrored = (low: number, high: number, y: readonly [number, number], z: readonly [number, number]) => [
  box([low, high], y, z),
  box([-high, -low], y, z),
];

/** A pair of leaning posts as a stack of boxes. The ranges of z at the bottom and the top describe the lean. */
function leaning(
  x: readonly [number, number],
  y: readonly [number, number],
  bottom: readonly [number, number],
  top: readonly [number, number],
  steps: number,
): Box[] {
  const height = (y[1] - y[0]) / steps;
  return Array.from({ length: steps }, (_, step) => {
    const share = (step + 0.5) / steps;
    const at = (low: number, high: number) => low + (high - low) * share;
    const base = y[0] + step * height;
    return mirrored(x[0], x[1], [base, base + height], [at(bottom[0], top[0]), at(bottom[1], top[1])]);
  }).flat();
}

export interface PalletLoad {
  readonly pallet: Box;
  /** null when the height leaves no room above the pallet. */
  readonly goods: Box | null;
}

/** The taller goods come first, since they hide more. */
export function loadBoxes({ pallet, goods }: PalletLoad): Box[] {
  return goods ? [goods, pallet] : [pallet];
}

/** A pallet and the goods on it. `x` and `z` are the outline of the pallet, `height` includes the pallet. */
export function palletLoad(
  x: readonly [number, number],
  base: number,
  height: number,
  z: readonly [number, number],
): PalletLoad {
  const { palletHeight, goodsInset } = ASSUMED;
  const pallet = box(x, [base, base + Math.min(height, palletHeight)], z);
  if (height <= palletHeight) return { pallet, goods: null };
  const inside = ([low, high]: readonly [number, number]): readonly [number, number] => [
    low + goodsInset,
    high - goodsInset,
  ];
  return { pallet, goods: box(inside(x), [base + palletHeight, base + height], inside(z)) };
}

/** What stands on the forks, in the vehicle's own axes. null without a load. */
export function carriedLoad({ loadHeight }: Pick<VehicleSettings, "loadHeight">): PalletLoad | null {
  if (loadHeight === null) return null;
  const front = CATALOG.bodyLength / 2;
  const side = ASSUMED.pallet / 2;
  return palletLoad([-side, side], ASSUMED.liftHeight, positive(loadHeight, "積荷の高さ"), [
    front,
    front + ASSUMED.pallet,
  ]);
}

/**
 * Boxes that can hide something from the driver, in the vehicle's own axes. The gaps between posts stay open.
 * Posts, mast and forks follow the 3D model that the demo draws, so that the picture and the answers agree.
 */
export function vehicleParts(settings: Pick<VehicleSettings, "loadHeight">): VehiclePart[] {
  const load = carriedLoad(settings);
  const half = CATALOG.width / 2;
  const [back, front] = [-CATALOG.bodyLength / 2, CATALOG.bodyLength / 2];
  const { mastHeight, guardHeight, forkLength, forkWidth, forkThickness } = CATALOG;
  const raise = FORK_RAISE;
  const roof = guardHeight - 0.05;
  const parts: Record<Exclude<PartName, "steer">, Box[]> = {
    body: [
      box([-half, half], [0.08, 0.6], [back, 0.72]),
      box([-half, half], [0.6, 0.91], [back, -0.5]),
      box([-0.4, 0.4], [0.6, 0.85], [-0.5, -0.05]),
      box([-0.4, 0.4], [0.6, 1], [0.45, 0.65]),
      ...leaning([0.393, 0.455], [0.78, roof], [0.576, 0.643], [0.366, 0.435], 4),
      ...leaning([0.393, 0.455], [0.92, roof], [-0.64, -0.571], [-0.577, -0.508], 2),
      box([-0.5, 0.5], [roof, guardHeight], [-0.62, 0.47]),
    ],
    mast: [
      ...mirrored(0.168, 0.352, [0.08, mastHeight], [0.71, 0.85]),
      box([-0.352, 0.352], [1.87, 1.96], [0.694, 0.774]),
    ],
    forks: [
      ...mirrored(0.404, 0.436, [raise + 0.18, raise + 0.92], [0.86, 0.893]),
      box([-0.436, 0.436], [raise + 0.89, raise + 0.92], [0.86, 0.893]),
      box([-0.436, 0.436], [raise + 0.18, raise + 0.45], [0.86, front]),
      ...mirrored(0.19, 0.19 + forkWidth, [raise, raise + forkThickness], [front, front + forkLength]),
    ],
    load: load ? loadBoxes(load) : [],
  };
  const named = (name: Exclude<PartName, "steer">) => parts[name].map((shape) => ({ name, box: shape }));
  return [...named("body"), ...named("mast"), ...named("forks"), ...named("load")];
}

/** The rear wheels, before steering. The body covers them from above, so they are only drawn. */
export const STEER_WHEEL: Box = box([-0.16, 0.16], [0, 0.4], [REAR_AXLE - 0.2, REAR_AXLE + 0.2]);

/**
 * Aisle width needed to turn 90 degrees and store a pallet, by the catalog's formula.
 * Rounded down to a millimeter as in the catalog, which gives 3.265 m for a 1.1 m pallet and 0.2 m clearance.
 */
export function requiredAisle(
  palletLength: number = ASSUMED.pallet,
  palletWidth: number = ASSUMED.pallet,
  clearance: number = ASSUMED.clearance,
): number {
  const reach = Math.hypot(CATALOG.frontOverhang + palletLength, palletWidth / 2);
  return Math.floor((CATALOG.turningRadius + reach + clearance) * 1000 + 1e-6) / 1000;
}
