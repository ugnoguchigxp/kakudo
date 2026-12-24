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
  eyeSpacing: 0.1,
  liftHeight: 0.15,
  loadHeight: 1.1,
  pallet: 1.1,
  clearance: 0.2,
} as const;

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

/** Boxes that can hide something from the driver, in the vehicle's own axes. The gaps between posts stay open. */
export function vehicleParts({ loadHeight }: Pick<VehicleSettings, "loadHeight">): VehiclePart[] {
  const half = CATALOG.width / 2;
  const [back, front] = [-CATALOG.bodyLength / 2, CATALOG.bodyLength / 2];
  const { mastHeight, guardHeight, forkLength, forkWidth, forkThickness } = CATALOG;
  const lift = ASSUMED.liftHeight;
  const roof = guardHeight - 0.05;
  const parts: Record<Exclude<PartName, "steer">, Box[]> = {
    body: [
      box([-half, half], [0.08, 0.6], [back, 0.72]),
      box([-half, half], [0.6, 1], [back, -0.5]),
      box([-0.4, 0.4], [0.6, 0.85], [-0.5, -0.05]),
      box([-0.4, 0.4], [0.6, 1], [0.45, 0.65]),
      ...mirrored(0.45, 0.5, [0.6, roof], [0.55, 0.6]),
      ...mirrored(0.45, 0.5, [1, roof], [-0.85, -0.8]),
      box([-0.5, 0.5], [roof, guardHeight], [-0.85, 0.6]),
    ],
    mast: [
      ...mirrored(0.26, 0.34, [0.05, mastHeight], [0.75, 0.9]),
      box([-0.34, 0.34], [mastHeight - 0.08, mastHeight], [0.75, 0.9]),
    ],
    forks: [
      box([-0.45, 0.45], [lift, lift + 0.4], [0.9, front]),
      ...mirrored(0.2, 0.2 + forkWidth, [lift - forkThickness, lift], [front, front + forkLength]),
    ],
    load:
      loadHeight === null
        ? []
        : [
            box(
              [-ASSUMED.pallet / 2, ASSUMED.pallet / 2],
              [lift, lift + positive(loadHeight, "積荷の高さ")],
              [front, front + ASSUMED.pallet],
            ),
          ],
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
