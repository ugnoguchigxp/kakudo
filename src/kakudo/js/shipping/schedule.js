const containerSchedule = (() => {
  "use strict";

  const packing = typeof module === "object" && module.exports ? require("./packing.js") : containerPacking;

  function solve(batches, days, capacity, nodeLimit = 12000) {
    const pending = batches.filter(({ options }) => options.length).sort((a, b) => a.options.length - b.options.length
      || b.required - a.required || b.packages.length - a.packages.length);
    // Scores are additive. Minimize the negated delivered counts before cost and expected late containers.
    const suffix = Array.from({ length: pending.length + 1 }, () => [0, 0, 0, 0]);
    const add = (left, right) => left.map((value, index) => value + right[index]);
    const scoreOf = (batch, option) => [-batch.required, -batch.packages.length, option.cost, option.risk];
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const batch = pending[i];
      suffix[i] = add(suffix[i + 1], [-batch.required, -batch.packages.length, Math.min(...batch.options.map(({ cost }) => cost)),
        Math.min(...batch.options.map(({ risk }) => risk))]);
    }

    const occupied = Array(days).fill(0);
    const booked = new Map();
    const chosen = [];
    let score = [0, 0, 0, 0];
    let allocations = [];
    let visited = 0;
    let exhausted = false;
    function visit(index, partial) {
      if (packing.compare(partial, score) < 0) {
        score = partial;
        allocations = [...chosen];
      }
      if (packing.compare(add(partial, suffix[index]), score) >= 0) return;
      if (visited >= nodeLimit) {
        exhausted = true;
        return;
      }
      visited += 1;
      const batch = pending[index];
      for (const option of batch.options) {
        const used = booked.get(option.slot.id) ?? 0;
        if (used >= option.slot.slots || option.space.some(([day, volume]) => occupied[day] + volume > capacity)) continue;
        booked.set(option.slot.id, used + 1);
        for (const [day, volume] of option.space) occupied[day] += volume;
        chosen.push({ batch, option });
        visit(index + 1, add(partial, scoreOf(batch, option)));
        chosen.pop();
        for (const [day, volume] of option.space) occupied[day] -= volume;
        booked.set(option.slot.id, used);
        if (exhausted) return;
      }
      visit(index + 1, partial);
    }
    visit(0, [0, 0, 0, 0]);
    return { allocations, proven: !exhausted, visited };
  }

  return { solve };
})();

if (typeof module === "object" && module.exports) module.exports = containerSchedule;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).schedule = containerSchedule;
