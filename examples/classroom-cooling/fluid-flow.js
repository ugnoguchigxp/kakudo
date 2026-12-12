(() => {
  "use strict";

  const stepSeconds = 0.15;

  function bracket(axis, value) {
    let low = 0;
    let high = axis.length - 1;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (axis[mid] <= value) low = mid;
      else high = mid;
    }
    return low;
  }

  function sampler([xs, ys, zs], units) {
    const row = 3 * xs.length;
    const slab = row * ys.length;
    const fraction = (axis, index, value) => Math.max(0, Math.min(1,
      (value - axis[index]) / (axis[index + 1] - axis[index])));
    const lerp = (a, b, t) => a + (b - a) * t;
    return (velocity, point, out) => {
      const [x, y, z] = point;
      const ix = bracket(xs, x), iy = bracket(ys, y), iz = bracket(zs, z);
      const fx = fraction(xs, ix, x), fy = fraction(ys, iy, y), fz = fraction(zs, iz, z);
      let index = iz * slab + iy * row + 3 * ix;
      for (let component = 0; component < 3; component += 1, index += 1) {
        const lower = lerp(lerp(velocity[index], velocity[index + 3], fx),
          lerp(velocity[index + row], velocity[index + row + 3], fx), fy);
        const upper = lerp(lerp(velocity[index + slab], velocity[index + slab + 3], fx),
          lerp(velocity[index + slab + row], velocity[index + slab + row + 3], fx), fy);
        out[component] = lerp(lower, upper, fz) / units;
      }
      return out;
    };
  }

  function advance(sample, velocity, point, seconds, midpoint, vector) {
    sample(velocity, point, vector);
    for (let axis = 0; axis < 3; axis += 1) midpoint[axis] = point[axis] + vector[axis] * seconds / 2;
    sample(velocity, midpoint, vector);
    for (let axis = 0; axis < 3; axis += 1) point[axis] += vector[axis] * seconds;
    return Math.hypot(...vector);
  }

  function traces(data, sample, velocity, fanOn) {
    const { width, height, depth } = data.room_m;
    const seeds = [];
    if (fanOn) {
      const { x, y } = data.supply_m;
      for (let row = 0; row < 4; row += 1) {
        for (let column = 0; column < 6; column += 1) {
          seeds.push({ supply: true, point: [x[0] + (column + 0.5) * (x[1] - x[0]) / 6,
            y[0] + (row + 0.5) * (y[1] - y[0]) / 4, data.velocity_grid_m[2][0]] });
        }
      }
    }
    for (const x of [0.08, 0.24, 0.46, 0.68, 0.88]) {
      for (const y of [0.15, 0.36, 0.68, 0.88]) {
        for (const z of [0.18, 0.45, 0.75]) {
          seeds.push({ supply: false, point: [x * width, y * height, z * depth] });
        }
      }
    }
    const result = [];
    const vector = [0, 0, 0];
    const midpoint = [0, 0, 0];
    const inside = ([x, y, z]) => x > 0 && x < width && y > 0 && y < height && z > 0 && z < depth;
    for (const { point, supply } of seeds) {
      sample(velocity, point, vector);
      if (supply ? vector[2] <= 0.08 : Math.hypot(...vector) < 0.012) continue;
      const positions = [...point];
      const speeds = [];
      let length = 0;
      for (let step = 0; step < 110 && length < 12; step += 1) {
        const speed = advance(sample, velocity, point, stepSeconds, midpoint, vector);
        if (!inside(point) || speed < 0.008) break;
        positions.push(...point);
        speeds.push(speed);
        length += speed * stepSeconds;
      }
      if (length >= 0.055) result.push({ positions, speeds, supply });
    }
    return result;
  }

  globalThis.ClassroomFlow = { sampler, advance, traces, stepSeconds };
})();
