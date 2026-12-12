const containerSecuring = (() => {
  "use strict";

  const gravity = 9.81;
  const tolerance = 1e-8;
  const beltHalfWidthMm = 6;
  const road = { name: "道路", longitudinal: 0.8, transverse: 0.5, downX: 1, downY: 1 };
  const rail = { name: "鉄道（短時間衝撃）", longitudinal: 1, transverse: 0.5, downX: 0.7, downY: 0.7 };
  const seas = {
    A: { name: "海域A", longitudinal: 0.3, transverse: 0.5, downX: 0.5, downY: 1 },
    B: { name: "海域B", longitudinal: 0.3, transverse: 0.7, downX: 0.3, downY: 1 },
    C: { name: "海域C", longitudinal: 0.4, transverse: 0.8, downX: 0.2, downY: 1 },
  };
  const directions = [
    { axis: "x", sign: -1, label: "奥" }, { axis: "x", sign: 1, label: "扉" },
    { axis: "y", sign: -1, label: "左" }, { axis: "y", sign: 1, label: "右" },
  ];
  const extent = { x: "length", y: "width" };
  const add = (items, measure) => items.reduce((total, item) => total + measure(item), 0);
  const emptyReport = { directions: [], blocks: [], belts: [], grams: 0, volume: 0 };

  function transportCases(mode, seaArea) {
    return mode === "sea" ? [road, seas[seaArea]] : mode === "rail" ? [road, rail] : [road];
  }

  function cargoUnits(placements) {
    const units = [];
    const byPlacement = [];
    for (const [index, item] of placements.entries()) {
      const unit = item.support === null
        ? { base: item, index, grams: 0, height: 0, moment: { x: 0, y: 0, z: 0 } }
        : byPlacement[item.support];
      if (item.support === null) units.push(unit);
      byPlacement.push(unit);
      unit.grams += item.grossGrams;
      unit.height = Math.max(unit.height, item.z + item.height);
      for (const [axis, size] of Object.entries({ ...extent, z: "height" })) {
        unit.moment[axis] += (item[axis] + item[size] / 2) * item.grossGrams;
      }
    }
    return units.map(({ moment, ...unit }) => ({
      ...unit, center: Object.fromEntries(Object.entries(moment).map(([axis, value]) => [axis, value / unit.grams])),
    }));
  }

  function loadsFor(unit, cases) {
    const weight = unit.grams / 1e6 * gravity;
    return directions.map(({ axis, sign, label }) => {
      const pivot = unit.base[axis] + (sign > 0 ? unit.base[extent[axis]] : 0);
      const gravityArm = sign * (pivot - unit.center[axis]);
      const forces = cases.map((condition) => {
        const horizontal = axis === "x" ? condition.longitudinal : condition.transverse;
        const downward = axis === "x" ? condition.downX : condition.downY;
        const force = weight * horizontal;
        return { name: condition.name, force, moment: Math.max(0, force * unit.center.z - weight * downward * gravityArm) };
      });
      return { axis, sign, label, pivot, forces, force: Math.max(...forces.map(({ force }) => force)),
        moment: Math.max(...forces.map(({ moment }) => moment)) };
    });
  }

  function blockRow(unit, direction, equipment) {
    const { axis, sign, pivot, force } = direction;
    const across = axis === "x" ? "y" : "x";
    const width = equipment.blockWidthMm;
    const depth = equipment.blockDepthMm;
    const start = sign < 0 ? pivot - depth : pivot;
    const anchorAlong = Math.ceil((start + 1) / equipment.pitchMm) * equipment.pitchMm;
    if (anchorAlong >= start + depth) return null;
    const halfWidth = width / 2;
    const first = Math.ceil((unit.base[across] + halfWidth + beltHalfWidthMm) / equipment.pitchMm) * equipment.pitchMm;
    const last = unit.base[across] + unit.base[extent[across]] - halfWidth - beltHalfWidthMm;
    const stride = Math.ceil(width / equipment.pitchMm) * equipment.pitchMm;
    const points = [];
    for (let position = first; position <= last; position += stride) points.push(position);
    const center = unit.center[across];
    const capacity = Math.min(equipment.blockKn, equipment.anchorKn, equipment.baseStopKn);
    const blocks = [];
    function addBlock(position, loadKn, anchorAcross = position) {
      const box = axis === "x"
        ? { x: start, y: position - halfWidth, length: depth, width }
        : { x: position - halfWidth, y: start, length: width, width: depth };
      const anchor = axis === "x" ? { x: anchorAlong, y: anchorAcross, z: 0 } : { x: anchorAcross, y: anchorAlong, z: 0 };
      blocks.push({ ...box, z: 0, height: equipment.blockHeightMm, anchor, loadKn, capacityKn: capacity,
        unit: unit.index + 1, direction: direction.label, grams: equipment.blockGrams });
    }
    const centerAnchor = Math.round(center / equipment.pitchMm) * equipment.pitchMm;
    if (force <= capacity + tolerance && center - halfWidth - beltHalfWidthMm >= unit.base[across]
      && center + halfWidth + beltHalfWidthMm <= unit.base[across] + unit.base[extent[across]]
      && Math.abs(centerAnchor - center) <= Math.min(equipment.blockOffsetMm, halfWidth - 1)) {
      addBlock(center, force, centerAnchor);
      return blocks;
    }
    let remaining = force;
    const centered = points.findIndex((position) => Math.abs(position - center) <= tolerance);
    if (centered !== -1) {
      addBlock(points.splice(centered, 1)[0], Math.min(remaining, capacity));
      remaining -= capacity;
    }

    // A pair straddles the transverse centre of gravity. Split its reaction
    // so the horizontal load is balanced without a turning moment in plan.
    const left = points.filter((position) => position < center);
    const right = points.filter((position) => position > center);
    while (remaining > tolerance && left.length && right.length) {
      const a = left.shift();
      const b = right.pop();
      const fraction = (b - center) / (b - a);
      const carried = Math.min(remaining, capacity / Math.max(fraction, 1 - fraction));
      addBlock(a, carried * fraction);
      addBlock(b, carried * (1 - fraction));
      remaining -= carried;
    }
    return remaining <= tolerance ? blocks : null;
  }

  function cornerBelts(unit, equipment) {
    const { x, y, length, width } = unit.base;
    const pitch = equipment.pitchMm;
    const lo = (position) => Math.floor((position - 1) / pitch) * pitch;
    const hi = (position) => Math.ceil((position + 1) / pitch) * pitch;
    const capacityKn = Math.min(equipment.beltKn, equipment.anchorKn, equipment.lugKn);
    return [[x, y, lo(x), lo(y)], [x + length, y, hi(x + length), lo(y)],
      [x, y + width, lo(x), hi(y + width)], [x + length, y + width, hi(x + length), hi(y + width)]]
      .map(([cornerX, cornerY, anchorX, anchorY]) => ({
        anchor: { x: anchorX, y: anchorY, z: 0 }, lug: { x: anchorX, y: anchorY, z: equipment.lugHeightMm },
        corner: { x: cornerX, y: cornerY, z: equipment.lugHeightMm },
        lengthMm: equipment.lugHeightMm, capacityKn, unit: unit.index + 1, grams: equipment.beltGrams,
      }));
  }

  function lever(belt, direction) {
    // The vertical tie can counter rotation when it is on the lifting side.
    // Credit the lever to the base corner, inside the lug's actual position.
    return Math.max(0, direction.sign * (direction.pivot - belt.corner[direction.axis]));
  }

  function holdsLift(force, unit, corners, chosen) {
    const capacities = corners.map((belt) => chosen.includes(belt) ? belt.capacityKn : 0);
    const highX = force * (unit.center.x - corners[0].anchor.x) / (corners[1].anchor.x - corners[0].anchor.x);
    const highY = force * (unit.center.y - corners[0].anchor.y) / (corners[2].anchor.y - corners[0].anchor.y);
    // The fourth corner's tension determines the other three by equilibrium.
    const lower = Math.max(0, highX - capacities[1], highY - capacities[2], highX + highY - force);
    const upper = Math.min(capacities[3], highX, highY, capacities[0] + highX + highY - force);
    return lower <= upper + tolerance;
  }

  function selectBelts(unit, equipment, loads) {
    if (equipment.lugHeightMm > unit.base.height || equipment.lugHeightMm > equipment.beltLengthMm) return null;
    const corners = cornerBelts(unit, equipment);
    const lift = unit.grams / 1e6 * gravity * equipment.liftG;
    const subsets = Array.from({ length: 15 }, (_, index) => corners.filter((_, bit) => ((index + 1) & (1 << bit)) !== 0));
    return subsets.sort((a, b) => a.length - b.length).find((selection) =>
      selection.length >= 2 && holdsLift(lift, unit, corners, selection)
      && loads.every((direction) => add(selection, (belt) => belt.capacityKn * lever(belt, direction)) + tolerance >= direction.moment)) ?? null;
  }

  function verticalForMoment(belts, direction, moment) {
    if (moment <= 0) return 0;
    const supporting = belts.filter((belt) => lever(belt, direction) > 0);
    const fraction = moment / add(supporting, (belt) => belt.capacityKn * lever(belt, direction));
    return fraction * add(supporting, (belt) => belt.capacityKn);
  }

  function overlaps(a, b) {
    return a.x < b.x + b.length && b.x < a.x + a.length
      && a.y < b.y + b.width && b.y < a.y + a.width
      && a.z < b.z + b.height && b.z < a.z + a.height;
  }

  function clearEquipment(type, placements, materials, blocks, belts) {
    const solids = [...placements, ...materials];
    for (const block of blocks) {
      if (block.x < 0 || block.x + block.length > type.length || block.y < 0 || block.y + block.width > type.width
        || solids.some((item) => overlaps(item, block))) return false;
      solids.push(block);
    }
    const used = new Set();
    for (const { anchor } of [...blocks, ...belts]) {
      const key = `${anchor.x}/${anchor.y}`;
      if (used.has(key) || anchor.x <= 0 || anchor.x >= type.length || anchor.y <= 0 || anchor.y >= type.width) return false;
      used.add(key);
    }
    for (const { anchor, lug, corner, unit } of belts) {
      // Reserve the full corner bracket and tie path, including their thickness.
      const gap = beltHalfWidthMm;
      const path = { x: Math.min(corner.x, anchor.x) - gap, y: Math.min(corner.y, anchor.y) - gap,
        z: 0, length: Math.abs(corner.x - anchor.x) + 2 * gap, width: Math.abs(corner.y - anchor.y) + 2 * gap,
        height: lug.z + gap };
      if (path.x < 0 || path.x + path.length > type.length || path.y < 0 || path.y + path.width > type.width
        || path.height > type.height || solids.some((item, index) => index !== unit - 1 && overlaps(item, path))) return false;
      solids.push(path);
    }
    return true;
  }

  function floorLoads(cases, units) {
    return directions.map((direction, directionIndex) => {
      const forces = cases.map((condition, index) => {
        let horizontal = 0;
        let vertical = 0;
        for (const { loads, belts } of units) {
          const load = loads[directionIndex];
          const { force, moment } = load.forces[index];
          horizontal += force;
          vertical += verticalForMoment(belts, load, moment);
        }
        return { name: condition.name, horizontal, vertical };
      });
      return { label: direction.label, horizontalKn: Math.max(...forces.map(({ horizontal }) => horizontal)), forces };
    });
  }

  function plan(type, placements, materials, mode, seaArea) {
    const equipment = type.restraint;
    if (!equipment) return { ...emptyReport, status: "unconfigured", issues: ["固定床・当て木・ベルトの仕様が未登録"] };
    const cases = transportCases(mode, seaArea);
    const groups = cargoUnits(placements);
    const units = [];
    const blocks = [];
    const belts = [];
    const issues = [];
    for (const unit of groups) {
      const name = `積み山 ${unit.index + 1}`;
      if (unit.grams > equipment.unitGrams || equipment.blockHeightMm > unit.base.height) {
        issues.push(`${name}は一体化した荷姿の質量または当て木の接触高さが仕様外`);
        continue;
      }
      const loads = loadsFor(unit, cases);
      if (loads.some((load) => load.force > equipment.unitKn) || unit.grams / 1e6 * gravity * equipment.liftG > equipment.unitKn) {
        issues.push(`${name}の一体化荷姿に加わる力が仕様外`);
        continue;
      }
      const stops = loads.map((load) => blockRow(unit, load, equipment));
      stops.forEach((row, index) => { if (!row) issues.push(`${name}の${loads[index].label}側に必要な当て木の面・固定力が不足`); });
      const ties = selectBelts(unit, equipment, loads);
      if (!ties) issues.push(`${name}は浮き上がり・転倒を抑えるベルトまたは取付点の耐力が不足`);
      if (ties && loads.some((direction) => direction.forces.some(({ force, moment }) =>
        Math.hypot(force, verticalForMoment(ties, direction, moment)) > equipment.unitKn + tolerance))) {
        issues.push(`${name}の水平力とベルトによる力の組み合わせが荷姿の許容力を超える`);
        continue;
      }
      if (stops.every(Boolean) && ties) {
        blocks.push(...stops.flat());
        belts.push(...ties);
        units.push({ loads, belts: ties });
      }
    }
    const design = { blocks: blocks.length, belts: belts.length, units: groups.length, calculatedUnits: units.length };
    if (issues.length) return { ...emptyReport, status: "insufficient", design, issues };
    const directional = floorLoads(cases, units);
    const upliftKn = add(groups, ({ grams }) => grams / 1e6 * gravity * equipment.liftG);
    if (upliftKn > equipment.deckVerticalKn + tolerance || directional.some(({ forces }) => forces.some(({ horizontal, vertical }) =>
      horizontal / equipment.deckHorizontalKn + vertical / equipment.deckVerticalKn > 1 + tolerance))) {
      issues.push("固定床全体の水平・鉛直の合成耐力が不足");
    }
    if (!clearEquipment(type, placements, materials, blocks, belts)) issues.push("固定具の位置・取付点が重なるか、寸法内に収まらない");
    const grams = add([...blocks, ...belts], (item) => item.grams);
    if (grams > equipment.reserveGrams) issues.push("当て木・ベルトの総質量が荷締め具用の重量予約を超える");
    if (issues.length) return { ...emptyReport, status: "insufficient", design, issues };
    return {
      status: "calculated", design, directions: directional.map(({ label, horizontalKn }) => ({ label, horizontalKn })),
      blocks, belts, grams, issues, volume: add(blocks, ({ length, width, height }) => length * width * height),
    };
  }

  function matches(expected, actual) {
    if (expected === null || typeof expected !== "object") return expected === actual;
    return actual !== null && typeof actual === "object" && Array.isArray(actual) === Array.isArray(expected)
      && Object.keys(expected).length === Object.keys(actual).length
      && Object.entries(expected).every(([key, value]) => matches(value, actual[key]));
  }

  return { plan, matches, transportCases, seaAreas: Object.keys(seas) };
})();

if (typeof module === "object" && module.exports) module.exports = containerSecuring;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).securing = containerSecuring;
