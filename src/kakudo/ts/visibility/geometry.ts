/** Meters. y points up. On the floor the origin is the middle of the site. */
export interface Point3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Box {
  readonly min: Point3;
  readonly max: Point3;
}

/** Position on the floor and the direction the front faces. */
export interface Pose {
  readonly x: number;
  readonly z: number;
  /** Radians around the vertical axis. 0 faces +z and a left turn is positive, toward +x. */
  readonly heading: number;
}

/** Shorter passages through a box count as touching it. */
const TOUCH = 1e-9;

export function box(x: readonly [number, number], y: readonly [number, number], z: readonly [number, number]): Box {
  return { min: { x: x[0], y: y[0], z: z[0] }, max: { x: x[1], y: y[1], z: z[1] } };
}

/**
 * Whether the straight line between two points passes through the inside of a box.
 * Touching a face or an edge does not block the line.
 */
export function blocks({ min, max }: Box, from: Point3, to: Point3): boolean {
  let enter = 0;
  let leave = 1;
  const crosses = (start: number, end: number, low: number, high: number) => {
    const length = end - start;
    if (Math.abs(length) < 1e-12) return start > low && start < high;
    const first = (low - start) / length;
    const second = (high - start) / length;
    enter = Math.max(enter, Math.min(first, second));
    leave = Math.min(leave, Math.max(first, second));
    return leave - enter > TOUCH;
  };
  return (
    crosses(from.x, to.x, min.x, max.x) && crosses(from.y, to.y, min.y, max.y) && crosses(from.z, to.z, min.z, max.z)
  );
}

/** From the vehicle's own axes to the floor. */
export function toWorld(pose: Pose, point: Point3): Point3 {
  const [sin, cos] = [Math.sin(pose.heading), Math.cos(pose.heading)];
  return { x: pose.x + point.x * cos + point.z * sin, y: point.y, z: pose.z - point.x * sin + point.z * cos };
}

/** From the floor to the vehicle's own axes. */
export function toLocal(pose: Pose, point: Point3): Point3 {
  const [sin, cos] = [Math.sin(pose.heading), Math.cos(pose.heading)];
  const [x, z] = [point.x - pose.x, point.z - pose.z];
  return { x: x * cos - z * sin, y: point.y, z: x * sin + z * cos };
}
