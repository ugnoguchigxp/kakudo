const containerPacking = (() => {
  "use strict";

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
      // The rectangles may overlap each other but each excludes every occupied column.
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

  function canLoad(type, route, part, securingGrams) {
    return part.grossGrams <= payload(type, route) - securingGrams && orientations(type, part).length > 0;
  }

  function makePool(types, route, securingGrams, counts = route.slots, maxVolume = Infinity) {
    const offers = types.flatMap((type, index) => counts[index] ? [{
      remaining: counts[index],
      template: { type, index, limitGrams: payload(type, route), securingGrams, grams: 0, volume: 0, maxVolume,
        counts: new Map(), columns: [], free: [{ x: 0, y: 0, length: type.length, width: type.width }] },
    }] : []);
    return { bins: [], offers };
  }

  function findPlacement(bin, part) {
    if (part.grossGrams > bin.limitGrams - bin.securingGrams - bin.grams) return null;
    if (bin.volume + part.volume > bin.maxVolume) return null;
    const maxLayers = Math.min(part.stack, Math.floor(bin.type.height / part.height));
    const stack = bin.columns.find((column) => column.partId === part.id && column.sources.length < maxLayers);
    if (stack) return { stack, rating: [0, 0, 0] };

    let placement = null;
    for (const size of orientations(bin.type, part)) {
      for (const rect of bin.free) {
        const lengthLeft = rect.length - size.length;
        const widthLeft = rect.width - size.width;
        if (lengthLeft < 0 || widthLeft < 0) continue;
        const rating = [1, Math.min(lengthLeft, widthLeft), Math.max(lengthLeft, widthLeft), rect.x, rect.y];
        if (!placement || compare(rating, placement.rating) < 0) {
          placement = { position: { x: rect.x, y: rect.y, ...size }, rating };
        }
      }
    }
    return placement;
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
      bin = { ...bin, columns: [], counts: new Map() };
      pool.bins.push(bin);
    }
    if (space.stack) {
      space.stack.sources.push(factoryId);
    } else {
      bin.free = freeAfter(bin.free, space.position);
      bin.columns.push({ ...space.position, partId: part.id, sources: [factoryId] });
    }
    bin.grams += part.grossGrams;
    bin.volume += part.volume;
    bin.counts.set(part.id, (bin.counts.get(part.id) ?? 0) + 1);
    return bin;
  }

  function centerCargo(bin, partsById) {
    const moments = bin.columns.reduce(({ x, y, endX, endY }, column) => {
      const mass = partsById.get(column.partId).grossGrams * column.sources.length;
      return { x: x + (column.x + column.length / 2) * mass, y: y + (column.y + column.width / 2) * mass,
        endX: Math.max(endX, column.x + column.length), endY: Math.max(endY, column.y + column.width) };
    }, { x: 0, y: 0, endX: 0, endY: 0 });
    const x = moments.x / bin.grams;
    const y = moments.y / bin.grams;
    const dx = Math.max(0, Math.min(bin.type.length - moments.endX, Math.round(bin.type.length / 2 - x)));
    const dy = Math.max(0, Math.min(bin.type.width - moments.endY, Math.round(bin.type.width / 2 - y)));
    return { center: { x: x + dx, y: y + dy }, columns: bin.columns.map((column) => ({ ...column, x: column.x + dx, y: column.y + dy })) };
  }

  function inspect(type, columns, partsById, assert, id) {
    const placed = [];
    const counts = new Map();
    let grams = 0;
    let volume = 0;
    let packages = 0;
    for (const column of columns) {
      const part = partsById.get(column.partId);
      const { x, y, length, width, sources } = column;
      assert(part && ((length === part.length && width === part.width)
        || (part.rotate && length === part.width && width === part.length)), `${id}の梱包向き`);
      assert(Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0 && x + length <= type.length
        && y + width <= type.width && width <= type.doorWidth && part.height <= type.doorHeight, `${id}の内寸・開口`);
      assert(Array.isArray(sources) && sources.length > 0 && sources.length <= part.stack
        && sources.length * part.height <= type.height, `${id}の段積み`);
      assert(placed.every((other) => x + length <= other.x || other.x + other.length <= x
        || y + width <= other.y || other.y + other.width <= y), `${id}の梱包同士の重なり`);
      placed.push(column);
      counts.set(part.id, (counts.get(part.id) ?? 0) + sources.length);
      grams += sources.length * part.grossGrams;
      volume += sources.length * part.volume;
      packages += sources.length;
    }
    return { grams, volume, packages, counts };
  }

  return { compare, canLoad, payload, makePool, placePackage, inspect,
    place: (pool, part, factoryId, mode) => Boolean(placePackage(pool, part, factoryId, mode)), centerCargo };
})();

if (typeof module === "object" && module.exports) module.exports = containerPacking;
