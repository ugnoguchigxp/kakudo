const containerPacking = (() => {
  "use strict";

  const securing = typeof module === "object" && module.exports ? require("./securing.js") : containerSecuring;
  const grouped = typeof module === "object" && module.exports ? require("./group-securing.js") : containerGroupSecuring;
  const isGrouped = (type) => type.restraint?.method === "group";
  const rootHeight = (type) => isGrouped(type) ? type.restraint.baseMm : 0;
  const cargoCeiling = (type) => isGrouped(type) ? Math.min(type.height, type.doorHeight) - type.restraint.capMm - type.restraint.capGapMm : type.height;

  function compare(left, right) {
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
  }

  function overlaps(a, b) {
    return a.x < b.x + b.length && b.x < a.x + a.length
      && a.y < b.y + b.width && b.y < a.y + a.width;
  }

  function contains(outer, inner) {
    return outer.x <= inner.x && outer.y <= inner.y
      && inner.x + inner.length <= outer.x + outer.length
      && inner.y + inner.width <= outer.y + outer.width;
  }

  function freeAfter(free, position) {
    const remaining = [];
    for (const rect of free) {
      if (!overlaps(rect, position)) {
        remaining.push(rect);
        continue;
      }
      const right = rect.x + rect.length;
      const upper = rect.y + rect.width;
      const endX = position.x + position.length;
      const endY = position.y + position.width;
      // Each free rectangle excludes the positions already occupied on this surface.
      if (rect.x < position.x) remaining.push({ ...rect, length: position.x - rect.x });
      if (endX < right) remaining.push({ ...rect, x: endX, length: right - endX });
      if (rect.y < position.y) remaining.push({ ...rect, width: position.y - rect.y });
      if (endY < upper) remaining.push({ ...rect, y: endY, width: upper - endY });
    }
    return remaining.filter((rect, index) => !remaining.some((other, otherIndex) => otherIndex !== index
      && contains(other, rect) && (otherIndex < index || !contains(rect, other))));
  }

  function orientations(type, part) {
    if (part.height > type.doorHeight) return [];
    const fits = (length, width) => length <= type.length && width <= type.doorWidth;
    const result = [];
    if (fits(part.length, part.width)) result.push({ length: part.length, width: part.width });
    if (part.rotate && part.length !== part.width && fits(part.width, part.length)) {
      result.push({ length: part.width, width: part.length });
    }
    return result;
  }

  function payload(type, route) {
    return Math.min(type.payloadGrams, route.loadGrams);
  }

  function cargoLimit(type, route, otherSecuringGrams) {
    return payload(type, route) - otherSecuringGrams - type.materialGrams - securingReserve(type);
  }

  function securingReserve(type) {
    return type.restraint?.reserveGrams ?? 0;
  }

  function margin(type) {
    return type.restraint?.clearanceMm ?? 0;
  }

  function reservedFloor(type, position) {
    const gap = margin(type);
    return { x: position.x - gap, y: position.y - gap, length: position.length + 2 * gap, width: position.width + 2 * gap };
  }

  function floorSpace(type) {
    if (isGrouped(type)) return grouped.cargoAreas(type);
    return type.materials.reduce(freeAfter, [{ x: 0, y: 0, length: type.length, width: type.width }]);
  }

  function canLoad(type, route, part, otherSecuringGrams) {
    if (rootHeight(type) + part.height > cargoCeiling(type)) return false;
    if (isGrouped(type) && part.grossGrams + type.restraint.kitGrams > type.restraint.unitGrams) return false;
    return part.grossGrams <= cargoLimit(type, route, otherSecuringGrams) && orientations(type, part).some((size) =>
      floorSpace(type).some((rect) => rect.length >= size.length + 2 * margin(type) && rect.width >= size.width + 2 * margin(type)));
  }

  function makePool(types, route, otherSecuringGrams, counts = route.slots, maxVolume = Infinity) {
    const offers = types.flatMap((type, index) => counts[index] ? [{
      remaining: counts[index],
      template: { type, index, limitGrams: payload(type, route), securingGrams: otherSecuringGrams + type.materialGrams,
        grams: 0, volume: 0, maxVolume, counts: new Map(), bayGrams: new Map(), placements: [], free: floorSpace(type) },
    }] : []);
    return { bins: [], offers };
  }

  function stackingProblem(placements, support, part, layer) {
    if (part.floorOnly) return "床置き指定";
    if (part.grossGrams > placements[support].part.grossGrams) return "下の梱包より重い上段";
    for (let index = support; index !== null; index = placements[index].support) {
      const base = placements[index];
      if (base.partId !== part.id && !base.part.mixedStack) return "異品目の段積み";
      if (layer - base.layer >= base.part.stack) return "段積み上限";
      if (base.loadAboveGrams + part.grossGrams > base.part.maxTopGrams) return "許容上載荷重";
    }
    return "";
  }

  function findPlacement(bin, part) {
    if (part.grossGrams > bin.limitGrams - bin.securingGrams - securingReserve(bin.type) - bin.grams) return null;
    if (bin.volume + part.volume > bin.maxVolume) return null;
    const floorZ = rootHeight(bin.type);
    const ceiling = cargoCeiling(bin.type);
    if (floorZ + part.height > ceiling) return null;
    const equipment = isGrouped(bin.type) ? bin.type.restraint : null;
    const sizes = orientations(bin.type, part);
    if (!sizes.length) return null;
    let placement = null;

    function consider(free, z, support, layer) {
      const gap = support === null ? margin(bin.type) : 0;
      for (const size of sizes) {
        for (const rect of free) {
          const bay = support === null ? rect.bay : bin.placements[support].bay;
          if (equipment && (bin.bayGrams.get(bay) ?? 0) + part.grossGrams + equipment.kitGrams > equipment.unitGrams) continue;
          const lengthLeft = rect.length - size.length - 2 * gap;
          const widthLeft = rect.width - size.width - 2 * gap;
          if (lengthLeft < 0 || widthLeft < 0) continue;
          const rating = [Number(support === null), Number(equipment && !bin.bayGrams.has(bay)),
            Math.min(lengthLeft, widthLeft), Math.max(lengthLeft, widthLeft), z, rect.x, rect.y];
          if (!placement || compare(rating, placement.rating) < 0) {
            placement = { position: { x: rect.x + gap, y: rect.y + gap, z, ...size, height: part.height, support, layer }, rating };
            if (equipment) placement.position.bay = bay;
          }
        }
      }
    }
    for (const [index, base] of bin.placements.entries()) {
      const z = base.z + base.height;
      const layer = base.layer + 1;
      if (z + part.height <= ceiling && !stackingProblem(bin.placements, index, part, layer)) {
        consider(base.free, z, index, layer);
      }
    }
    consider(bin.free, floorZ, null, 1);
    return placement;
  }

  function addPlacement(bin, position, part, factoryId) {
    const { support } = position;
    const surface = support === null ? bin : bin.placements[support];
    surface.free = freeAfter(surface.free, support === null ? reservedFloor(bin.type, position) : position);
    const { x, y, length, width } = position;
    bin.placements.push({ ...position, part, partId: part.id, factoryId, loadAboveGrams: 0,
      free: [{ x, y, length, width }] });
    for (let index = support; index !== null; index = bin.placements[index].support) {
      bin.placements[index].loadAboveGrams += part.grossGrams;
    }
    bin.grams += part.grossGrams;
    if (isGrouped(bin.type)) bin.bayGrams.set(position.bay, (bin.bayGrams.get(position.bay) ?? 0) + part.grossGrams);
    bin.volume += part.volume;
    bin.counts.set(part.id, (bin.counts.get(part.id) ?? 0) + 1);
  }

  function placePackage(pool, part, factoryId, mode) {
    let selected = null;
    function consider(bin, offer) {
      const space = findPlacement(bin, part);
      if (!space) return;
      // Prefer a new SKU in each bin during a mix pass. In the compact passes, only open a bin as needed.
      const rating = mode === "mix"
        ? [bin.counts.get(part.id) ?? 0, bin.counts.size, ...space.rating]
        : [Number(Boolean(offer)), offer ? bin.type.volume * (mode === "large" ? -1 : 1) : 0, ...space.rating];
      if (!selected || compare(rating, selected.rating) < 0) selected = { bin, offer, space, rating };
    }
    for (const bin of pool.bins) consider(bin, null);
    if (!selected || mode === "mix") {
      for (const offer of pool.offers) {
        if (offer.remaining) consider(offer.template, offer);
      }
    }
    if (!selected) return null;

    let { bin } = selected;
    const { offer, space } = selected;
    if (offer) {
      offer.remaining -= 1;
      bin = { ...bin, placements: [], counts: new Map(), bayGrams: new Map() };
      pool.bins.push(bin);
    }
    addPlacement(bin, space.position, part, factoryId);
    return bin;
  }

  function retainLoad(bin, keep) {
    const selected = bin.placements.map(keep);
    if (selected.every(Boolean)) return bin;
    // Descendants of a removed package settle on their closest retained support.
    // Their footprints are contained in each original supporting footprint.
    const remap = [];
    const retained = { ...bin, grams: 0, volume: 0, counts: new Map(), bayGrams: new Map(), placements: [], free: floorSpace(bin.type) };
    for (const [index, item] of bin.placements.entries()) {
      const { part, factoryId, x, y, length, width, height } = item;
      const support = item.support === null ? null : remap[item.support];
      if (!selected[index]) {
        remap.push(support);
        continue;
      }
      const base = support === null ? null : retained.placements[support];
      remap.push(retained.placements.length);
      const position = { x, y, length, width, height, support, z: base ? base.z + base.height : rootHeight(bin.type),
        layer: base ? base.layer + 1 : 1 };
      if (isGrouped(bin.type)) position.bay = item.bay;
      addPlacement(retained, position, part, factoryId);
    }
    return retained;
  }

  function overlaps3d(a, b) {
    return overlaps(a, b) && a.z < b.z + b.height && b.z < a.z + a.height;
  }

  function layoutCenter(placements, grams) {
    const moments = placements.reduce((total, item) => {
      total.x += (item.x + item.length / 2) * item.grossGrams;
      total.y += (item.y + item.width / 2) * item.grossGrams;
      total.z += (item.z + item.height / 2) * item.grossGrams;
      return total;
    }, { x: 0, y: 0, z: 0 });
    return { x: moments.x / grams, y: moments.y / grams, z: moments.z / grams };
  }

  function footprint(placements) {
    return placements.reduce((bounds, item) => ({
      x: { min: Math.min(bounds.x.min, item.x), max: Math.max(bounds.x.max, item.x + item.length) },
      y: { min: Math.min(bounds.y.min, item.y), max: Math.max(bounds.y.max, item.y + item.width) },
    }), { x: { min: Infinity, max: 0 }, y: { min: Infinity, max: 0 } });
  }

  function nearestOffset(placements, materials, axis, size, bounds, target, otherOffset) {
    const lower = -bounds.min;
    const upper = size - bounds.max;
    const alongSize = axis === "x" ? "length" : "width";
    const otherAxis = axis === "x" ? "y" : "x";
    const otherSize = axis === "x" ? "width" : "length";
    const forbidden = [];
    for (const item of placements) {
      const otherStart = item[otherAxis] + otherOffset;
      for (const material of materials) {
        if (item.z + item.height <= material.z || material.z + material.height <= item.z
          || otherStart + item[otherSize] <= material[otherAxis] || material[otherAxis] + material[otherSize] <= otherStart) continue;
        forbidden.push([material[axis] - item[axis] - item[alongSize], material[axis] + material[alongSize] - item[axis]]);
      }
    }
    // The closest clear offset is the target itself or the boundary of an obstruction.
    let best = 0;
    for (const offset of [target, ...forbidden.flat()]) {
      if (offset < lower || offset > upper || Math.abs(target - offset) >= Math.abs(target - best)) continue;
      if (forbidden.every(([from, to]) => offset <= from || offset >= to)) best = offset;
    }
    return best;
  }

  function centeringOffset(size, coordinate, { min, max }) {
    return Math.max(-min, Math.min(size - max, Math.round(size / 2 - coordinate)));
  }

  function centerGroups(type, placements) {
    const offsets = new Map();
    for (const area of grouped.cargoAreas(type)) {
      const pieces = placements.filter(({ bay }) => bay === area.bay);
      if (!pieces.length) continue;
      const center = layoutCenter(pieces, pieces.reduce((grams, item) => grams + item.grossGrams, 0));
      const bounds = footprint(pieces);
      offsets.set(area.bay, {
        x: centeringOffset(area.length, center.x - area.x, { min: bounds.x.min - area.x, max: bounds.x.max - area.x }),
        y: centeringOffset(area.width, center.y - area.y, { min: bounds.y.min - area.y, max: bounds.y.max - area.y }),
      });
    }
    return placements.map((item) => ({ ...item, x: item.x + offsets.get(item.bay).x, y: item.y + offsets.get(item.bay).y }));
  }

  function balanceGroups(type, placements, mode, seaArea) {
    const centered = centerGroups(type, placements);
    const original = { placements: centered, plan: grouped.plan(type, centered, mode, seaArea) };
    if (original.plan.status !== "calculated") return original;
    const mass = new Map(original.plan.groups.map(({ area, grams }) => [area.bay, grams]));
    const moment = original.plan.groups.reduce((total, { center, grams }) => total + (center.x - type.length / 2) * grams, 0);
    let deviation = Math.abs(moment);
    let best = original;
    const areas = grouped.areas(type);
    for (const [index, first] of areas.entries()) {
      for (const second of areas.slice(index + 1)) {
        const dx = second.x - first.x;
        const change = dx * ((mass.get(first.bay) ?? 0) - (mass.get(second.bay) ?? 0));
        if (Math.abs(moment + change) >= deviation) continue;
        const swapped = centered.map((item) => {
          if (item.bay === first.bay) return { ...item, bay: second.bay, x: item.x + dx };
          if (item.bay === second.bay) return { ...item, bay: first.bay, x: item.x - dx };
          return item;
        });
        const plan = grouped.plan(type, swapped, mode, seaArea);
        if (plan.status === "calculated" && plan.belts.length <= original.plan.belts.length) {
          best = { placements: swapped, plan };
          deviation = Math.abs(moment + change);
        }
      }
    }
    return best;
  }

  function balanceCargo(type, placements, materials, grams) {
    const center = layoutCenter(placements, grams);
    const occupied = type.restraint ? placements.filter(({ support }) => support === null)
      .map((item) => ({ ...reservedFloor(type, item), z: 0, height: item.height })) : placements;
    const bounds = footprint(occupied);
    if (bounds.x.min < 0 || bounds.x.max > type.length || bounds.y.min < 0 || bounds.y.max > type.width
      || occupied.some((item) => materials.some((material) => overlaps3d(item, material)))) return placements;
    const goal = { x: centeringOffset(type.length, center.x, bounds.x), y: centeringOffset(type.width, center.y, bounds.y) };
    const shift = ({ x, y }) => placements.map((item) => ({ ...item, x: item.x + x, y: item.y + y }));
    if (occupied.every((item) => materials.every((material) =>
      !overlaps3d({ ...item, x: item.x + goal.x, y: item.y + goal.y }, material)))) return shift(goal);

    const moveX = (dy) => nearestOffset(occupied, materials, "x", type.length, bounds.x, goal.x, dy);
    const moveY = (dx) => nearestOffset(occupied, materials, "y", type.width, bounds.y, goal.y, dx);
    const x = moveX(0);
    const y = moveY(0);
    const deviation = ({ x, y }) => Math.hypot((center.x + x) / type.length - 0.5, (center.y + y) / type.width - 0.5);
    const candidates = [{ x, y: moveY(x) }, { x: moveX(y), y }];
    return shift(candidates.sort((a, b) => deviation(a) - deviation(b))[0]);
  }

  function securingReview(type, placements, materials, status) {
    const bounds = footprint(placements);
    const touching = (item, material) => {
      if (item.z + item.height <= material.z || material.z + material.height <= item.z) return false;
      const alongX = item.x + item.length === material.x || material.x + material.length === item.x;
      const alongY = item.y + item.width === material.y || material.y + material.width === item.y;
      return (alongX && item.y < material.y + material.width && material.y < item.y + item.width)
        || (alongY && item.x < material.x + material.length && material.x < item.x + item.length);
    };
    return {
      status,
      frontGapMm: bounds.x.min,
      doorGapMm: type.length - bounds.x.max,
      nearSideGapMm: bounds.y.min,
      farSideGapMm: type.width - bounds.y.max,
      contactingMaterials: materials.filter((material) => placements.some((item) => touching(item, material))).length,
    };
  }

  function securingPlanFor(type, placements, mode, seaArea) {
    return isGrouped(type) ? grouped.plan(type, placements, mode, seaArea) : securing.plan(type, placements, type.materials, mode, seaArea);
  }

  function report(bin, centerCargo = false, { mode = "truck", seaArea = "C" } = {}) {
    let placements = bin.placements.map(({ part, free, ...item }) => ({
      ...item, grossGrams: part.grossGrams, packagingGrams: part.packagingGrams, maxTopGrams: part.maxTopGrams,
    }));
    const materials = bin.type.materials.map((material) => ({ ...material }));
    let securingPlan;
    if (centerCargo && isGrouped(bin.type)) {
      ({ placements, plan: securingPlan } = balanceGroups(bin.type, placements, mode, seaArea));
    } else {
      if (centerCargo) placements = balanceCargo(bin.type, placements, materials, bin.grams);
      securingPlan = securingPlanFor(bin.type, placements, mode, seaArea);
    }
    return { placements, materials, center: layoutCenter(placements, bin.grams),
      floorArea: placements.reduce((area, item) => area + (item.support === null ? item.length * item.width : 0), 0),
      securingPlan, securingReview: securingReview(bin.type, placements, materials, securingPlan.status) };
  }

  function inspect(type, layout, partsById, assert, id, { mode = "truck", seaArea = "C" } = {}) {
    const { placements, materials } = layout;
    assert(Array.isArray(placements) && placements.length > 0 && Array.isArray(materials) && materials.length === type.materials.length
      && type.materials.every((item, index) => Object.entries(item).every(([key, value]) => materials[index]?.[key] === value)),
    `${id}の固定材`);
    const placed = [];
    const counts = new Map();
    let grams = 0;
    let volume = 0;
    let floorArea = 0;
    const bays = isGrouped(type) ? floorSpace(type) : null;
    for (const item of placements) {
      const part = partsById.get(item.partId);
      const { x, y, z, length, width, height, support, layer } = item;
      assert(part && height === part.height && orientations(type, part).some((size) => length === size.length && width === size.width),
        `${id}の梱包外寸・向き・開口`);
      assert([x, y, z].every((value) => Number.isSafeInteger(value) && value >= 0)
        && x + length <= type.length && y + width <= type.width && z + height <= cargoCeiling(type), `${id}の内寸`);
      if (bays) assert(bays.some((area) => area.bay === item.bay && contains(area, item)), `${id}の荷まとめ区画`);
      assert(placed.every((other) => !overlaps3d(item, other)), `${id}の梱包同士の重なり`);
      assert(type.materials.every((material) => !overlaps3d(item, material)), `${id}の固定材との重なり`);
      if (support === null) {
        assert(z === rootHeight(type) && layer === 1, `${id}の床面支持`);
        floorArea += length * width;
      } else {
        const base = placed[support];
        assert(Number.isSafeInteger(support) && base && base.bay === item.bay && z === base.z + base.height && contains(base, item)
          && layer === base.layer + 1, `${id}の支持面`);
        const problem = stackingProblem(placed, support, part, layer);
        assert(!problem, `${id}の${problem}`);
      }
      assert(item.grossGrams === part.grossGrams && item.packagingGrams === part.packagingGrams
        && item.maxTopGrams === part.maxTopGrams, `${id}の梱包重量と許容荷重`);
      placed.push({ ...item, part, loadAboveGrams: 0 });
      for (let index = support; index !== null; index = placed[index].support) placed[index].loadAboveGrams += part.grossGrams;
      counts.set(part.id, (counts.get(part.id) ?? 0) + 1);
      grams += part.grossGrams;
      volume += part.volume;
    }
    const center = layoutCenter(placements, grams);
    assert(placed.every((item, index) => item.loadAboveGrams === placements[index].loadAboveGrams)
      && layout.floorArea === floorArea && Object.keys(center).every((key) => center[key] === layout.center?.[key]),
    `${id}の上載荷重・床面積・重心集計`);
    const plan = securingPlanFor(type, placements, mode, seaArea);
    assert(securing.matches(plan, layout.securingPlan), `${id}の荷締め設計`);
    assert(Object.entries(securingReview(type, placements, materials, plan.status)).every(([key, value]) => layout.securingReview?.[key] === value),
      `${id}の荷締め確認情報`);
    return { grams, volume, packages: placements.length, counts };
  }

  return { compare, canLoad, payload, cargoLimit, securingReserve, makePool, placePackage, inspect, report, retainLoad,
    place: (pool, part, factoryId, mode) => Boolean(placePackage(pool, part, factoryId, mode)) };
})();

if (typeof module === "object" && module.exports) module.exports = containerPacking;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).packing = containerPacking;
