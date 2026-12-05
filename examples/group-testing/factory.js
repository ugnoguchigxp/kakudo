(function (configModule) {
  "use strict";

  const { assumptions } = configModule;

  // Separate streams use different tags, with the same simulated day shared by all plans.
  function mixSeed(seed, key) {
    let value = (seed ^ key) >>> 0;
    value = Math.imul(value ^ (value >>> 16), 0x21f0aaad);
    value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
    return (value ^ (value >>> 15)) >>> 0;
  }

  function randomAt(seed, key) {
    return mixSeed(seed, key) / 4294967296;
  }

  function partition(items, size) {
    const groups = [];
    for (let index = 0; index < items.length; index += size) groups.push(items.slice(index, index + size));
    return groups;
  }

  function makeLayout(config) {
    const ids = Array.from({ length: config.count }, (_, id) => id);
    const lines = [];
    const lots = [];
    const lotAt = new Uint8Array(config.count);
    const lineCount = Math.min(config.count, config.lines);
    let start = 0;
    for (let line = 0; line < lineCount; line++) {
      const count = Math.floor(config.count / lineCount) + Number(line < config.count % lineCount);
      const lotCount = Math.min(count, config.lotsPerLine);
      const lineLots = [];
      for (let index = 0; index < lotCount; index++) {
        const size = Math.floor(count / lotCount) + Number(index < count % lotCount);
        const lot = { id: lots.length, line, start, end: start + size, label: `${String.fromCharCode(65 + line)}${index + 1}` };
        lotAt.fill(lot.id, lot.start, lot.end);
        lots.push(lot);
        lineLots.push(lot);
        start += size;
      }
      lines.push({ label: `ライン ${String.fromCharCode(65 + line)}`, lots: lineLots });
    }
    return { ids, lines, lots, lotAt };
  }

  function drawDay(config, layout, seed) {
    const eventSeed = mixSeed(seed, 0x8fada211);
    const line = Math.floor(randomAt(eventSeed, 1) * layout.lines.length);
    const lot = Math.floor(randomAt(eventSeed, 2) * layout.lots.length);
    const fault = randomAt(eventSeed, 3) < config.faultChance / 100;
    const drawSeed = mixSeed(seed, 0xb51031a8);
    const priorSeed = mixSeed(config.seed, 0xa94a4784);
    const base = config.rate / 100;
    const fixed = config.defectiveCountMode === "known";
    const target = config.knownDefectives;
    const truth = new Uint8Array(config.count);
    if (fixed && (target === 0 || target === config.count)) {
      truth.fill(Number(target > 0));
    } else if (!fixed && (base === 0 || base === 1)) {
      truth.fill(base);
    } else {
      const ranked = fixed ? [] : null;
      for (const current of layout.lots) {
        let multiplier = 1;
        if (config.defectModel === "line" && current.line === line) multiplier = assumptions.lineMultiplier;
        if (config.defectModel === "lot" && current.id === lot) multiplier = assumptions.lotMultiplier;
        if (config.defectModel === "fault" && fault && current.id === lot) multiplier = assumptions.faultMultiplier;
        if (config.defectModel === "prior" && layout.lines.length > 1) {
          multiplier += assumptions.priorSpread * (2 * current.line / (layout.lines.length - 1) - 1);
        }
        for (let id = current.start; id < current.end; id++) {
          const individual = config.defectModel === "prior"
            ? 1 + assumptions.priorSpread * (2 * randomAt(priorSeed, id) - 1)
            : 1;
          const draw = randomAt(drawSeed, id);
          if (ranked) {
            // Exponential clocks give a weighted sample without replacement.
            ranked.push({ id, rank: -Math.log1p(-draw) / (multiplier * individual) });
          } else {
            truth[id] = Number(draw < Math.min(1, base * multiplier * individual));
          }
        }
      }
      if (ranked) {
        ranked.sort((a, b) => a.rank - b.rank);
        for (let index = 0; index < target; index++) truth[ranked[index].id] = 1;
      }
    }
    return {
      truth,
      affected: {
        line: config.defectModel === "line" ? line : null,
        lot: config.defectModel === "lot" || (config.defectModel === "fault" && fault) ? lot : null,
      },
    };
  }

  const api = { drawDay, makeLayout, mixSeed, partition, randomAt };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingFactory = api;
})(typeof module === "object" && module.exports ? require("./config.js") : globalThis.GroupTestingConfig);
