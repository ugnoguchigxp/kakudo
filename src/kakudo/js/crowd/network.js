(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const fundamental = node ? require("./fundamental.js") : globalThis.Kakudo.crowd.fundamental;

  function buildGraph(geometry, settings, options = {}) {
    if (!Array.isArray(geometry?.zones) || !Array.isArray(geometry.hubs) || geometry.hubs.length === 0 ||
        !Array.isArray(geometry.links)) {
      throw new TypeError("地区、交通拠点、道路の一覧を指定してください。");
    }
    const { zones: ZONES, intersections: INTERSECTIONS = [], hubs: HUBS, links: LINKS,
      width: MAP_WIDTH, height: MAP_HEIGHT, exclusions: EXCLUSIONS = [], hubBiases = {} } = geometry;
    const cellLength = Math.max(15, Number(options.cellLength ?? 50));
    const transitMultiplier = Math.max(0.5, Number(options.transitMultiplier ?? 1));

    const nodes = new Map();
    const zoneList = ZONES.map((z) => ({
      ...z,
      kind: "zone",
      population: Math.max(0, Math.round(settings.zonePopulations?.[z.id] ?? 0)),
      outLinks: [],
      inLinks: [],
    }));
    zoneList.forEach((z) => nodes.set(z.id, z));

    const intersectionList = INTERSECTIONS.map((n) => ({
      ...n,
      kind: "intersection",
      outLinks: [],
      inLinks: [],
    }));
    intersectionList.forEach((n) => nodes.set(n.id, n));

    const hubList = HUBS.map((h) => {
      const cfg = settings.hubs?.[h.id] ?? h;
      const headwayMin = Math.max(0.5, Number(cfg.headwayMin ?? h.headwayMin) / transitMultiplier);
      const busHourly = cfg.busHourlyCapacity ?? (Number(cfg.vehicleCapacity ?? h.vehicleCapacity) * 60) / Math.max(0.5, cfg.headwayMin ?? h.headwayMin);
      const vehicleCapacity = h.mode === "bus"
        ? Math.max(20, (busHourly * transitMultiplier * headwayMin) / 60)
        : Math.max(50, Number(cfg.vehicleCapacity ?? h.vehicleCapacity));
      return {
        ...h,
        kind: "hub",
        headwayMin,
        headwaySec: headwayMin * 60,
        vehicleCapacity,
        holdCapacity: Math.max(100, Number(cfg.holdCapacity ?? h.holdCapacity)),
        gateRate: Math.max(0.5, Number(cfg.gateRate ?? h.gateRate) * (transitMultiplier > 1 ? Math.sqrt(transitMultiplier) : 1)),
        serviceRatePerSec: vehicleCapacity / (headwayMin * 60),
        outLinks: [],
        inLinks: [],
      };
    });
    hubList.forEach((h) => nodes.set(h.id, h));

    const linkList = LINKS.map((l, idx) => {
      const widthM = Math.max(2, Number(settings.roadWidths?.[l.id] ?? l.widthM));
      const closed = Boolean(settings.closedRoads?.[l.id]);
      const numCells = Math.max(2, Math.round(l.lengthM / cellLength));
      const dx = l.lengthM / numCells;
      const fromNode = nodes.get(l.from);
      const toNode = nodes.get(l.to);
      if (!fromNode || !toNode || !Number.isFinite(l.lengthM) || l.lengthM <= 0) {
        throw new RangeError("道路の両端と長さを確認してください。");
      }
      const link = {
        ...l,
        index: idx,
        widthM,
        closed,
        numCells,
        dx,
        cellAreaM2: widthM * dx,
        x1: fromNode.x,
        y1: fromNode.y,
        x2: toNode.x,
        y2: toNode.y,
        freeTravelSec: l.lengthM / Math.max(0.2, settings.v0 ?? 1.34),
      };
      fromNode.outLinks.push(link);
      toNode.inLinks.push(link);
      return link;
    });

    const nodeList = [...zoneList, ...intersectionList, ...hubList];
    const linkById = new Map(linkList.map((l) => [l.id, l]));

    // Shortest path travel times to each hub (backward Dijkstra on open links)
    const distToHub = {};
    const nextLinksToHub = {};
    for (const hub of hubList) {
      const dist = {};
      for (const n of nodeList) dist[n.id] = Infinity;
      dist[hub.id] = 0;
      const visited = new Set();
      while (visited.size < nodeList.length) {
        let bestId = null;
        let bestD = Infinity;
        for (const n of nodeList) {
          if (!visited.has(n.id) && dist[n.id] < bestD) {
            bestD = dist[n.id];
            bestId = n.id;
          }
        }
        if (!bestId) break;
        visited.add(bestId);
        const cur = nodes.get(bestId);
        for (const inLink of cur.inLinks) {
          if (inLink.closed) continue;
          const cand = dist[bestId] + inLink.freeTravelSec;
          if (cand < dist[inLink.from]) {
            dist[inLink.from] = cand;
          }
        }
      }
      distToHub[hub.id] = dist;

      // For each node, sort feasible outgoing links by total free-flow travel time to hub
      const nodeChoices = {};
      for (const n of nodeList) {
        const candidates = [];
        for (const outLink of n.outLinks) {
          if (outLink.closed) continue;
          const downstreamDist = dist[outLink.to];
          if (!Number.isFinite(downstreamDist)) continue;
          candidates.push({
            linkId: outLink.id,
            to: outLink.to,
            costSec: outLink.freeTravelSec + downstreamDist,
          });
        }
        candidates.sort((a, b) => a.costSec - b.costSec);
        nodeChoices[n.id] = candidates;
      }
      nextLinksToHub[hub.id] = nodeChoices;
    }

    // Baseline hub demand distribution from each zone (preferring closer main hubs, zeroing unreachable hubs)
    const zoneHubDemand = {};
    for (const zone of zoneList) {
      const weights = {};
      let sumW = 0;
      for (const hub of hubList) {
        const d = distToHub[hub.id][zone.id];
        if (!Number.isFinite(d)) {
          weights[hub.id] = 0;
          continue;
        }
        // Natural preference biases toward central rail hubs & shortest path
        const modeBias = hubBiases[hub.id] ?? (hub.mode === "bus" ? 0.55 : 1);
        const w = modeBias * Math.exp(-d / 260);
        weights[hub.id] = w;
        sumW += w;
      }
      const shares = {};
      for (const hub of hubList) {
        shares[hub.id] = sumW > 0 ? weights[hub.id] / sumW : 0;
      }
      zoneHubDemand[zone.id] = shares;
    }

    const totalPeople = zoneList.reduce((acc, z) => acc + z.population, 0);
    const fundamentalParams = fundamental.normalizeParams(settings);

    return {
      width: MAP_WIDTH,
      height: MAP_HEIGHT,
      cellLength,
      zones: zoneList,
      intersections: intersectionList,
      hubs: hubList,
      exclusions: EXCLUSIONS,
      nodes,
      nodeList,
      links: linkList,
      linkById,
      distToHub,
      nextLinksToHub,
      zoneHubDemand,
      totalPeople,
      fundamentalParams,
    };
  }

  const api = { buildGraph };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).crowd ??= {}).network = api;
})();
