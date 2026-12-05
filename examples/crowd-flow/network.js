const crowdNetwork = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const ledger = local ? require("./ledger-data.js") : (typeof crowdLedgerData !== "undefined" ? crowdLedgerData : null);
  const fundamental = local ? require("./fundamental.js") : crowdFundamental;

  const MAP_WIDTH = 960;
  const MAP_HEIGHT = 560;

  const ZONES = [
    {
      id: "Z1",
      name: "西観覧エリア",
      shortName: "西エリア",
      x: 195,
      y: 446,
      areaM2: 45000,
      defaultShare: 0.26,
      polygon: [[88, 398], [306, 398], [306, 492], [88, 492]],
      color: "#d4e6cf",
    },
    {
      id: "Z2",
      name: "中央観覧エリア",
      shortName: "中央エリア",
      x: 472,
      y: 446,
      areaM2: 55000,
      defaultShare: 0.38,
      polygon: [[352, 398], [592, 398], [592, 492], [352, 492]],
      color: "#cce2c6",
    },
    {
      id: "Z3",
      name: "東観覧エリア",
      shortName: "東エリア",
      x: 752,
      y: 446,
      areaM2: 40000,
      defaultShare: 0.22,
      polygon: [[636, 398], [866, 398], [866, 492], [636, 492]],
      color: "#d4e6cf",
    },
    {
      id: "Z4",
      name: "北岸観覧エリア",
      shortName: "北岸エリア",
      x: 805,
      y: 266,
      areaM2: 28000,
      defaultShare: 0.14,
      polygon: [[724, 232], [888, 232], [888, 294], [724, 294]],
      color: "#d6e8d2",
    },
  ];

  const INTERSECTIONS = [
    { id: "I1", name: "西堤防交差点", x: 185, y: 374, areaM2: 580 },
    { id: "I2", name: "桜橋南詰交差点", x: 472, y: 374, areaM2: 460 },
    { id: "I3", name: "東堤防交差点", x: 752, y: 374, areaM2: 580 },
    { id: "I4", name: "南公園ロータリー", x: 562, y: 516, areaM2: 720 },
    { id: "I5", name: "西大橋北詰交差点", x: 185, y: 262, areaM2: 640 },
    { id: "I6", name: "桜橋北詰交差点", x: 472, y: 262, areaM2: 480 },
    { id: "I7", name: "東新橋北詰交差点", x: 752, y: 204, areaM2: 640 },
    { id: "I8", name: "中央大通り交差点", x: 472, y: 158, areaM2: 620 },
    { id: "I9", name: "東大通り交差点", x: 752, y: 132, areaM2: 680 },
  ];

  const HUBS = [
    {
      id: "S1",
      name: "西川瀬駅",
      shortName: "西川瀬駅",
      mode: "rail",
      x: 185,
      y: 92,
      headwayMin: 8,
      vehicleCapacity: 1100,
      holdCapacity: 2600,
      gateRate: 4.8,
      areaM2: 1000,
    },
    {
      id: "S2",
      name: "川瀬中央駅",
      shortName: "川瀬中央駅",
      mode: "rail",
      x: 472,
      y: 78,
      headwayMin: 6,
      vehicleCapacity: 1400,
      holdCapacity: 3200,
      gateRate: 5.8,
      areaM2: 1250,
    },
    {
      id: "S3",
      name: "東川瀬駅",
      shortName: "東川瀬駅",
      mode: "rail",
      x: 842,
      y: 78,
      headwayMin: 7,
      vehicleCapacity: 1300,
      holdCapacity: 3000,
      gateRate: 5.2,
      areaM2: 1150,
    },
    {
      id: "B1",
      name: "南口バスターミナル",
      shortName: "南口バス",
      mode: "bus",
      x: 752,
      y: 520,
      headwayMin: 1.5,
      vehicleCapacity: 160,
      holdCapacity: 1800,
      gateRate: 4.2,
      areaM2: 800,
    },
  ];

  const EXCLUSIONS = [
    {
      id: "X1",
      name: "打上保安区域（西）",
      polygon: [[82, 368], [148, 368], [148, 392], [82, 392]],
      labelX: 115,
      labelY: 382,
    },
    {
      id: "X2",
      name: "打上保安区域（中洲）",
      polygon: [[332, 314], [412, 314], [412, 354], [332, 354]],
      labelX: 372,
      labelY: 336,
    },
    {
      id: "X3",
      name: "歴史公園・工事通行止",
      polygon: [[556, 178], [676, 178], [676, 240], [556, 240]],
      labelX: 616,
      labelY: 211,
    },
  ];

  const LINKS = [
    // Viewing zone exits
    { id: "L_Z1_I1", name: "西観覧→西堤防", from: "Z1", to: "I1", lengthM: 220, widthM: 10, editable: false },
    { id: "L_Z1_I2", name: "西観覧→桜橋南", from: "Z1", to: "I2", lengthM: 420, widthM: 7, editable: false },
    { id: "L_Z2_I2", name: "中央観覧→桜橋南", from: "Z2", to: "I2", lengthM: 200, widthM: 8, editable: true },
    { id: "L_Z2_I3", name: "中央観覧→東堤防", from: "Z2", to: "I3", lengthM: 420, widthM: 7, editable: false },
    { id: "L_Z2_I4", name: "中央観覧→南公園", from: "Z2", to: "I4", lengthM: 250, widthM: 8, editable: true },
    { id: "L_Z3_I3", name: "東観覧→東堤防", from: "Z3", to: "I3", lengthM: 210, widthM: 10, editable: false },
    { id: "L_Z3_I2", name: "東観覧→桜橋南", from: "Z3", to: "I2", lengthM: 430, widthM: 6, editable: false },
    { id: "L_Z3_I4", name: "東観覧→南公園", from: "Z3", to: "I4", lengthM: 320, widthM: 7, editable: false },
    { id: "L_Z4_I7", name: "北岸観覧→東新橋北", from: "Z4", to: "I7", lengthM: 210, widthM: 9, editable: false },
    { id: "L_Z4_I9", name: "北岸観覧→東大通り", from: "Z4", to: "I9", lengthM: 320, widthM: 7.5, editable: false },

    // South bank lateral connectors & bus access
    { id: "L_I1_I4", name: "南岸西通り", from: "I1", to: "I4", lengthM: 540, widthM: 8, editable: true },
    { id: "L_I2_I1", name: "南堤防西連絡", from: "I2", to: "I1", lengthM: 430, widthM: 7, editable: true },
    { id: "L_I2_I3", name: "南堤防東連絡", from: "I2", to: "I3", lengthM: 430, widthM: 7, editable: true },
    { id: "L_I2_I4", name: "桜南公園通り", from: "I2", to: "I4", lengthM: 300, widthM: 8, editable: true },
    { id: "L_I3_I4", name: "東公園連絡路", from: "I3", to: "I4", lengthM: 380, widthM: 7.5, editable: true },
    { id: "L_I4_B1", name: "バスターミナル通り", from: "I4", to: "B1", lengthM: 260, widthM: 10, editable: true },

    // Three bridges over Hotarugawa River
    { id: "BR_W", name: "西大橋", from: "I1", to: "I5", lengthM: 250, widthM: 10, isBridge: true, editable: true },
    { id: "BR_C", name: "中央桜橋", from: "I2", to: "I6", lengthM: 200, widthM: 6, isBridge: true, editable: true },
    { id: "BR_E", name: "東新橋", from: "I3", to: "I7", lengthM: 250, widthM: 12, isBridge: true, editable: true },

    // North urban road network & station approaches
    { id: "L_I5_S1", name: "西駅前通り", from: "I5", to: "S1", lengthM: 260, widthM: 9, editable: true },
    { id: "L_I5_I8", name: "西大通り", from: "I5", to: "I8", lengthM: 440, widthM: 10, editable: true },
    { id: "L_I6_I8", name: "中央駅前通り", from: "I6", to: "I8", lengthM: 240, widthM: 6.5, editable: true },
    { id: "L_I6_I5", name: "北岸西バイパス", from: "I6", to: "I5", lengthM: 420, widthM: 8, editable: true },
    { id: "L_I6_I9", name: "北岸東バイパス", from: "I6", to: "I9", lengthM: 480, widthM: 9, editable: true },
    { id: "L_I8_S2", name: "川瀬中央駅入口", from: "I8", to: "S2", lengthM: 180, widthM: 7.5, editable: true },
    { id: "L_I8_S1", name: "中央西連絡路", from: "I8", to: "S1", lengthM: 420, widthM: 7, editable: true },
    { id: "L_I8_I9", name: "中央東連絡路", from: "I8", to: "I9", lengthM: 380, widthM: 8, editable: true },
    { id: "L_I7_I9", name: "東新橋通り", from: "I7", to: "I9", lengthM: 240, widthM: 11, editable: true },
    { id: "L_I9_S3", name: "東駅前通り", from: "I9", to: "S3", lengthM: 220, widthM: 10, editable: true },
    { id: "L_I9_S2", name: "東中央連絡路", from: "I9", to: "S2", lengthM: 420, widthM: 7, editable: true },
  ];

  function est(id, fallback) {
    const entry = ledger?.estimates?.[id];
    return entry ? Number(entry.typical) : fallback;
  }

  function createDefaultSettings() {
    const totalPeople = Math.round(est("E-001", 50000));
    const zonePopulations = {};
    let allocated = 0;
    for (let i = 0; i < ZONES.length; i += 1) {
      const z = ZONES[i];
      if (i === ZONES.length - 1) {
        zonePopulations[z.id] = totalPeople - allocated;
      } else {
        const pop = Math.round(totalPeople * z.defaultShare);
        zonePopulations[z.id] = pop;
        allocated += pop;
      }
    }

    const roadWidths = {};
    const closedRoads = {};
    for (const link of LINKS) {
      roadWidths[link.id] = link.id === "BR_C" ? est("E-014", link.widthM) : link.widthM;
      closedRoads[link.id] = false;
    }

    const busHourly = est("E-013", 6400);
    const hubs = {};
    for (const h of HUBS) {
      if (h.id === "S2") {
        hubs[h.id] = {
          headwayMin: est("E-011", h.headwayMin),
          vehicleCapacity: h.vehicleCapacity,
          holdCapacity: Math.round(est("E-012", h.holdCapacity)),
          gateRate: h.gateRate,
        };
      } else if (h.id === "B1") {
        hubs[h.id] = {
          headwayMin: h.headwayMin,
          vehicleCapacity: Math.round((busHourly * h.headwayMin) / 60),
          holdCapacity: h.holdCapacity,
          gateRate: h.gateRate,
          busHourlyCapacity: busHourly,
        };
      } else {
        hubs[h.id] = {
          headwayMin: h.headwayMin,
          vehicleCapacity: h.vehicleCapacity,
          holdCapacity: h.holdCapacity,
          gateRate: h.gateRate,
        };
      }
    }

    return {
      totalPeople,
      zonePopulations,
      v0: est("E-002", 1.34),
      rhoMax: est("E-003", 5.4),
      gamma: est("E-004", 1.913),
      alphaDrop: est("E-005", 0.25),
      crossFriction: est("E-006", 0.35),
      departureMeanMin: est("E-007", 10),
      departureSpreadMin: est("E-008", 8),
      complianceRate: est("E-009", 75) / 100,
      modeShiftAcceptance: est("E-010", 55) / 100,
      highDensityThreshold: est("E-015", 2.5),
      transitBoostPct: est("E-016", 135),
      seed: 20261205,
      roadWidths,
      closedRoads,
      hubs,
    };
  }

  function cloneSettings(settings) {
    return JSON.parse(JSON.stringify(settings));
  }

  const PRESETS = [
    {
      id: "standard",
      label: "標準5万人",
      description: "5万人・中央桜橋6m・平常ダイヤ。最短経路の集中による橋詰と駅入場規制を確認できます。",
      apply: () => createDefaultSettings(),
    },
    {
      id: "widen-bridge",
      label: "中央桜橋を拡幅",
      description: "中央桜橋だけを6m→14mに拡幅。橋の渋滞は減る一方、下流の中央駅前通りや駅へ混雑が移動するか検証できます。",
      apply: () => {
        const s = createDefaultSettings();
        s.roadWidths.BR_C = 14;
        return s;
      },
    },
    {
      id: "rail-delay",
      label: "鉄道ダイヤ遅延",
      description: "3駅の発車間隔を1.5倍に延長。駅構内の滞留上限がボトルネックとなり道路改善の効果が限定される例を確認できます。",
      apply: () => {
        const s = createDefaultSettings();
        s.hubs.S1.headwayMin = 12;
        s.hubs.S2.headwayMin = 9;
        s.hubs.S3.headwayMin = 10.5;
        return s;
      },
    },
    {
      id: "bridge-closed",
      label: "中央桜橋を通行止",
      description: "中央桜橋を緊急封鎖。東西の橋梁や南口バスターミナルへの迂回誘導が不可欠になる条件です。",
      apply: () => {
        const s = createDefaultSettings();
        s.closedRoads.BR_C = true;
        return s;
      },
    },
  ];

  function buildGraph(settings, options = {}) {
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
        const modeBias = hub.id === "S2" ? 1.55 : hub.mode === "bus" ? 0.55 : 1.0;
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

  return {
    MAP_WIDTH,
    MAP_HEIGHT,
    ZONES,
    INTERSECTIONS,
    HUBS,
    EXCLUSIONS,
    LINKS,
    PRESETS,
    createDefaultSettings,
    cloneSettings,
    buildGraph,
  };
})();

if (typeof module === "object" && module.exports) module.exports = crowdNetwork;
