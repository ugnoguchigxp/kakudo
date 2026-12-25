import { blocks, toLocal, toWorld } from "./geometry";
import type { Box, Point3, Pose } from "./geometry";
import type { Site } from "./site";
import { eyePoints, loadBoxes, vehicleParts } from "./vehicle";
import type { VehicleSettings } from "./vehicle";

/** Size of a floor cell in meters. */
export const CELL = 0.25;
/** Heights checked on a pedestrian: at the floor, 900 mm and 1,500 mm. */
export const HEIGHTS = [0, 0.9, 1.5] as const;

/** Things that stand together. The outline is checked first to save time. */
export interface Obstacle {
  readonly bounds: Box;
  readonly boxes: readonly Box[];
}

export interface Observer {
  readonly pose: Pose;
  /** In the vehicle's own axes, like `parts`. */
  readonly eyes: readonly Point3[];
  readonly parts: readonly Box[];
  /** On the floor's axes. */
  readonly obstacles: readonly Obstacle[];
}

export function createObserver(site: Site, pose: Pose, vehicle: VehicleSettings): Observer {
  return {
    pose,
    eyes: eyePoints(vehicle),
    parts: vehicleParts(vehicle).map((part) => part.box),
    obstacles: site.racks.map(({ bounds, loads, beams, posts }) => ({
      bounds,
      boxes: [...loads.flatMap(loadBoxes), ...beams, ...posts],
    })),
  };
}

interface Blocker {
  readonly shape: Box;
  /** Whether the box is on the vehicle's own axes. */
  readonly onVehicle: boolean;
}

/** The first box that blocks the line from an eye to a point, given on both sets of axes. */
function findBlocker(
  { parts, obstacles }: Observer,
  eye: Point3,
  worldEye: Point3,
  local: Point3,
  point: Point3,
): Blocker | null {
  for (const shape of parts) if (blocks(shape, eye, local)) return { shape, onVehicle: true };
  for (const { bounds, boxes } of obstacles) {
    if (!blocks(bounds, worldEye, point)) continue;
    for (const shape of boxes) if (blocks(shape, worldEye, point)) return { shape, onVehicle: false };
  }
  return null;
}

/**
 * Answers whether each eye has a clear line to a point.
 * Neighboring points are mostly hidden by the same box, so the last one found for an eye is tried first.
 */
function sightLines(observer: Observer): ((point: Point3) => boolean)[] {
  const { pose, eyes } = observer;
  return eyes.map((eye) => {
    const worldEye = toWorld(pose, eye);
    let last: Blocker | null = null;
    return (point) => {
      const local = toLocal(pose, point);
      if (last && (last.onVehicle ? blocks(last.shape, eye, local) : blocks(last.shape, worldEye, point))) return false;
      const found = findBlocker(observer, eye, worldEye, local, point);
      if (found) last = found;
      return !found;
    };
  });
}

/** How many of the eyes have a clear line to a point. */
export function clearEyes(observer: Observer, point: Point3): number {
  return sightLines(observer).filter((isClear) => isClear(point)).length;
}

/** A point is hidden only when none of the eyes can see it. */
export function isVisible(observer: Observer, point: Point3): boolean {
  return sightLines(observer).some((isClear) => isClear(point));
}

export interface FloorGrid {
  readonly columns: number;
  readonly rows: number;
}

export function floorGrid(site: Site): FloorGrid {
  return { columns: Math.floor(site.width / CELL + 1e-9), rows: Math.floor(site.length / CELL + 1e-9) };
}

export interface FloorPlace {
  readonly x: number;
  readonly z: number;
}

/** Center of a cell. Column 0 is at the lowest x and row 0 at the lowest z. */
export function cellCenter(site: Site, column: number, row: number): FloorPlace {
  return { x: -site.width / 2 + (column + 0.5) * CELL, z: -site.length / 2 + (row + 0.5) * CELL };
}

function insideRack(site: Site, { x, z }: FloorPlace): boolean {
  return site.racks.some(({ bounds: { min, max } }) => x > min.x && x < max.x && z > min.z && z < max.z);
}

/** Center of the cell under a place, or null outside the floor and under a rack. */
export function snapToCell(site: Site, { x, z }: FloorPlace): FloorPlace | null {
  const { columns, rows } = floorGrid(site);
  const column = Math.floor((x + site.width / 2) / CELL);
  const row = Math.floor((z + site.length / 2) / CELL);
  if (!(column >= 0 && column < columns && row >= 0 && row < rows)) return null;
  const center = cellCenter(site, column, row);
  return insideRack(site, center) ? null : center;
}

/** Values in `FloorView.cells`. */
export const FLOOR = { rack: 0, visible: 1, hidden: 2 } as const;

export interface FloorView extends FloorGrid {
  readonly height: number;
  /** Row by row, from the lowest z. */
  readonly cells: Uint8Array;
  /** Hidden cells divided by the cells that are not under a rack. */
  readonly hiddenShare: number;
}

/** Which cells cannot be seen at one height. */
export function floorView(site: Site, observer: Observer, height: number): FloorView {
  const { columns, rows } = floorGrid(site);
  const cells = new Uint8Array(columns * rows);
  const lines = sightLines(observer);
  let open = 0;
  let hidden = 0;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const place = cellCenter(site, column, row);
      if (insideRack(site, place)) continue;
      open += 1;
      const point = { ...place, y: height };
      const visible = lines.some((isClear) => isClear(point));
      if (!visible) hidden += 1;
      cells[row * columns + column] = visible ? FLOOR.visible : FLOOR.hidden;
    }
  }
  return { columns, rows, height, cells, hiddenShare: open ? hidden / open : 0 };
}

export interface PersonView {
  /** One answer for each of `HEIGHTS`. */
  readonly visible: readonly boolean[];
  readonly state: "visible" | "partly" | "hidden";
}

/** Whether the driver can see a pedestrian at a place. */
export function personView(observer: Observer, { x, z }: FloorPlace): PersonView {
  const visible = HEIGHTS.map((y) => isVisible(observer, { x, y, z }));
  const count = visible.filter(Boolean).length;
  return { visible, state: count === HEIGHTS.length ? "visible" : count ? "partly" : "hidden" };
}
