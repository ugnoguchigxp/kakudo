const containerGroupSecuring = (() => {
  "use strict";

  const { transportCases } = typeof module === "object" && module.exports ? require("./securing.js") : containerSecuring;
  const gravity = 9.81;
  const tolerance = 1e-8;
  const empty = { directions: [], blocks: [], belts: [], groups: [], grams: 0, volume: 0, method: "group" };
  const sum = (items, read) => items.reduce((total, item) => total + read(item), 0);

  function overlaps(a, b) {
    return a.x < b.x + b.length && b.x < a.x + a.length && a.y < b.y + b.width && b.y < a.y + a.width;
  }

  function areas(type) {
    const { bayCount, bayGapMm, endClearanceMm, sideClearanceMm } = type.restraint;
    const length = Math.floor((type.length - 2 * endClearanceMm - (bayCount - 1) * bayGapMm) / bayCount);
    const width = type.width - 2 * sideClearanceMm;
    return Array.from({ length: bayCount }, (_, bay) => ({
      bay, x: endClearanceMm + bay * (length + bayGapMm), y: sideClearanceMm, length, width,
    })).filter((area) => !type.materials.some((item) => overlaps(area, item)));
  }

  function contained(area, item) {
    return item.x >= area.x && item.y >= area.y && item.x + item.length <= area.x + area.length
      && item.y + item.width <= area.y + area.width;
  }

  function insideFrame(area, postMm) {
    return { bay: area.bay, x: area.x + postMm, y: area.y + postMm,
      length: area.length - 2 * postMm, width: area.width - 2 * postMm };
  }

  function cargoAreas(type) {
    return areas(type).map((area) => insideFrame(area, type.restraint.postMm));
  }

  function manifest(type, placements) {
    const bays = new Map(areas(type).map((area) => [area.bay, { area, inside: insideFrame(area, type.restraint.postMm), pieces: [] }]));
    const missing = [];
    for (const [index, item] of placements.entries()) {
      const bay = bays.get(item.bay);
      const abovePallet = item.support === null ? item.z === type.restraint.baseMm : item.z > type.restraint.baseMm;
      if (bay && abovePallet && contained(bay.inside, item)) bay.pieces.push(item);
      else missing.push(index + 1);
    }
    return { occupied: [...bays.values()].filter(({ pieces }) => pieces.length), missing };
  }

  function groupLoad({ area, pieces }, restraint) {
    const highest = pieces.reduce((top, item) => Math.max(top, item.z + item.height), 0);
    const cap = { ...area, z: highest + restraint.capGapMm, height: restraint.capMm };
    const top = cap.z + cap.height;
    const { baseMm, postMm, kitGrams } = restraint;
    const posts = [area.x, area.x + area.length - postMm].flatMap((x) => [area.y, area.y + area.width - postMm].map((y) =>
      ({ x, y, z: baseMm, length: postMm, width: postMm, height: cap.z - baseMm })));
    const kit = { ...area, z: 0, height: baseMm, grams: kitGrams, posts };
    const grams = sum(pieces, ({ grossGrams }) => grossGrams) + restraint.kitGrams;
    const center = Object.fromEntries(["x", "y", "z"].map((axis) => {
      const dim = { x: "length", y: "width", z: "height" }[axis];
      const kitCenter = axis === "z" ? top : area[axis] + area[dim] / 2;
      return [axis, (kitCenter * restraint.kitGrams + sum(pieces, (item) =>
        (item[axis] + item[dim] / 2) * item.grossGrams)) / grams];
    }));
    return { id: area.bay + 1, area, top, kit, cap, grams, center, packages: pieces.length,
      stacks: pieces.filter(({ support }) => support === null).length };
  }

  function strapOptions(type, group) {
    const { area, top, id } = group;
    const equipment = type.restraint;
    const vertical = top - equipment.anchorHeightMm;
    const nearY = equipment.anchorInsetMm;
    const farY = type.width - nearY;
    const sideDistance = area.y - nearY;
    const leg = Math.hypot(vertical, sideDistance);
    const lengthMm = 2 * leg + area.width;
    const capacityKn = Math.min(equipment.anchorKn, equipment.beltKn);
    const clearance = equipment.beltWidthMm / 2;
    if (vertical <= 0 || lengthMm > equipment.beltLengthMm || equipment.stfKn > capacityKn) return [];
    const sine = vertical / leg;
    return equipment.anchorXsMm.flatMap((x) => {
      if (x - clearance < area.x || x + clearance > area.x + area.length) return [];
      // A side leg stays outside the group until its contact with the platen.
      // Reject the whole pair if the reserved belt path crosses fixed equipment.
      const path = { x: x - clearance, y: nearY, length: 2 * clearance, width: farY - nearY };
      if (type.materials.some((item) => item.z < top && item.z + item.height > equipment.anchorHeightMm
        && overlaps(path, item))) return [];
      const anchor = { x, y: nearY, z: equipment.anchorHeightMm };
      const lug = { x, y: area.y, z: top };
      const farLug = { x, y: area.y + area.width, z: top };
      const farAnchor = { x, y: farY, z: equipment.anchorHeightMm };
      return [{ anchor, lug, farLug, farAnchor, points: [anchor, lug, farLug, farAnchor], lengthMm,
        capacityKn, stfKn: equipment.stfKn, verticalKn: 1.8 * equipment.stfKn * sine,
        maximumCompressionKn: 2 * equipment.stfKn * sine, widthMm: equipment.beltWidthMm,
        unit: id, grams: equipment.beltGrams }];
    });
  }

  function supports(group, normal, momentX, momentY) {
    const { area } = group;
    if (normal <= 0) return null;
    const rx = momentX / normal / area.length;
    const ry = momentY / normal / area.width;
    if (rx < -tolerance || rx > 1 + tolerance || ry < -tolerance || ry > 1 + tolerance) return null;
    return { x: rx, y: ry };
  }

  function assess(group, equipment, cases, ties) {
    const { area, center, grams } = group;
    const weight = grams / 1e6 * gravity;
    const preload = sum(ties, ({ verticalKn }) => verticalKn);
    const compression = sum(ties, ({ maximumCompressionKn }) => maximumCompressionKn);
    if (compression > equipment.capKn + tolerance) return null;
    const preloadX = sum(ties, ({ anchor, verticalKn }) => (anchor.x - area.x) * verticalKn);
    const preloadY = preload * area.width / 2;
    const cx = center.x - area.x;
    const cy = center.y - area.y;
    const lift = weight * equipment.liftG;
    if (!supports(group, preload - lift, preloadX - lift * cx, preloadY - lift * cy)) return null;
    let limiting = null;

    // Check sliding without relying on a yaw moment from the walls. Crossing
    // loads are split between the two bearing edges to pass through the CG.
    for (const condition of cases) {
      for (const axis of ["x", "y"]) {
        const downward = weight * (axis === "x" ? condition.downX : condition.downY);
        const force = weight * (axis === "x" ? condition.longitudinal : condition.transverse);
        const across = axis === "x" ? "y" : "x";
        const inertialMoment = force * center.z;
        const normal = downward + preload;
        const crossFraction = axis === "x" ? cy / area.width : cx / area.length;
        for (const sign of [-1, 1]) {
          const bearing = supports(group, normal,
            downward * cx + preloadX + (axis === "x" ? sign * inertialMoment : 0),
            downward * cy + preloadY + (axis === "y" ? sign * inertialMoment : 0));
          if (!bearing) return null;
          const friction = equipment.friction * normal;
          const sliding = Math.min(friction * bearing[across] / crossFraction,
            friction * (1 - bearing[across]) / (1 - crossFraction));
          const tipping = normal * (axis === "x" ? area.length : area.width)
            * (sign < 0 ? bearing[axis] : 1 - bearing[axis]) / center.z + force;
          const holdingKn = Math.min(sliding, tipping, equipment.unitKn);
          if (force > holdingKn + tolerance) return null;
          const factor = holdingKn / force;
          if (!limiting || factor < limiting.factor) limiting = { factor, demandKn: force, holdingKn, transport: condition.name,
            direction: (axis === "x" ? ["奥", "扉"] : ["左", "右"])[Number(sign > 0)] };
        }
      }
    }
    return { limiting, preloadKn: preload, compressionKn: compression };
  }

  function chooseBelts(group, equipment, cases, options) {
    if (options.length < 2) return null;
    // Parallel over-top belts on a group all have the same angle and vertical force.
    const { maximumCompressionKn, verticalKn } = options[0];
    const maxCount = Math.min(options.length, Math.floor((equipment.capKn + tolerance) / maximumCompressionKn));
    const weight = group.grams / 1e6 * gravity;
    const minPreload = weight * Math.max(equipment.liftG, ...cases.flatMap((condition) => [
      condition.longitudinal / equipment.friction - condition.downX, condition.transverse / equipment.friction - condition.downY,
    ]));
    function search(start, remaining, ties) {
      if (!remaining) {
        const check = assess(group, equipment, cases, ties);
        return check ? { ties, check } : null;
      }
      for (let index = start; index <= options.length - remaining; index += 1) {
        const result = search(index + 1, remaining - 1, [...ties, options[index]]);
        if (result) return result;
      }
      return null;
    }
    for (let count = Math.max(2, Math.ceil((minPreload - tolerance) / verticalKn)); count <= maxCount; count += 1) {
      const ties = search(0, count, []);
      if (ties) return ties;
    }
    return null;
  }

  function plan(type, placements, mode, seaArea) {
    const equipment = type.restraint;
    const cases = transportCases(mode, seaArea);
    const { occupied, missing } = manifest(type, placements);
    const issues = missing.length ? [`梱包${missing.join("、")}が一体化パレットの区画外`] : [];
    const groups = [];
    const belts = [];
    for (const bay of occupied) {
      const group = groupLoad(bay, equipment);
      if (group.grams > equipment.unitGrams || group.top > Math.min(type.height, type.doorHeight)) {
        issues.push(`荷まとめ ${group.id}の質量または天板を含む高さが仕様外`);
        continue;
      }
      const maxInertia = group.grams / 1e6 * gravity * Math.max(...cases.map(({ longitudinal, transverse }) => Math.max(longitudinal, transverse)));
      if (maxInertia > equipment.unitKn + tolerance) {
        issues.push(`荷まとめ ${group.id}の枠・内部固定の水平耐力が不足`);
        continue;
      }
      const options = strapOptions(type, group);
      if (options.length < 2) {
        issues.push(`荷まとめ ${group.id}で使える床リングの対が2組未満。位置、許容張力、ベルト長さを確認`);
        continue;
      }
      const solution = chooseBelts(group, equipment, cases, options);
      if (!solution) {
        issues.push(`荷まとめ ${group.id}はベルトの押付力、摩擦または天板の耐力が滑り・転倒の照合条件を満たさない`);
        continue;
      }
      groups.push({ ...group, ...solution.check });
      belts.push(...solution.ties);
    }
    const design = { blocks: 0, belts: belts.length, units: occupied.length, calculatedUnits: groups.length };
    const grams = groups.length * equipment.kitGrams + sum(belts, (belt) => belt.grams);
    if (sum(belts, (belt) => belt.stfKn) > equipment.sideRailKn + tolerance) issues.push("側面レール全体の許容張力が不足");
    if (grams > equipment.reserveGrams) issues.push("一体化資材とベルトの質量が重量予約を超える");
    if (issues.length) return { ...empty, status: "insufficient", design, issues };
    const weight = sum(groups, (group) => group.grams) / 1e6 * gravity;
    const longitudinal = weight * Math.max(...cases.map((condition) => condition.longitudinal));
    const transverse = weight * Math.max(...cases.map((condition) => condition.transverse));
    const limiting = groups.reduce((weakest, { id, limiting }) => !weakest || limiting.factor < weakest.factor
      ? { ...limiting, unit: id } : weakest, null);
    return { ...empty, status: "calculated", design, groups, belts, grams, issues, limiting,
      directions: ["奥", "扉", "左", "右"].map((label, index) => ({ label, horizontalKn: index < 2 ? longitudinal : transverse })),
      volume: sum(groups, ({ kit, cap }) => kit.length * kit.width * (kit.height + cap.height)
        + sum(kit.posts, ({ length, width, height }) => length * width * height)) };
  }

  return { areas, cargoAreas, plan };
})();

if (typeof module === "object" && module.exports) module.exports = containerGroupSecuring;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).groupSecuring = containerGroupSecuring;
