const mountainScenarios = (() => {
  "use strict";

  const ledger = typeof module === "object" && module.exports ? require("./ledger-data.js") : mountainLedger;
  const value = (id) => ledger[id][1];
  const ratio = (id) => value(id) / 100;
  const nodes = {
    west: { name: "西口", x: 102, y: 382 },
    south: { name: "南口", x: 440, y: 460 },
    east: { name: "東口", x: 804, y: 366 },
    saddle: { name: "鞍部", x: 438, y: 322 },
    valley: { name: "谷", x: 252, y: 275 },
    fork: { name: "尾根の分岐", x: 432, y: 126 },
    forest: { name: "林道の森", x: 647, y: 306 },
    clearing: { name: "草地", x: 671, y: 135 },
  };
  const areas = [
    ["valley", "E-017", "E-019"], ["fork", "E-022", "E-024"],
    ["forest", "E-027", "E-029"], ["clearing", "E-032", "E-034"],
  ].map(([node, known, visibility]) => ({
    node, name: nodes[node].name, lastKnown: value(known), visibility: ledger[visibility],
  }));
  const edges = [
    ["west", "valley", "trail"], ["south", "saddle", "trail"], ["east", "forest", "road"],
    ["saddle", "valley", "trail"], ["saddle", "fork", "trail"], ["saddle", "forest", "road"],
    ["saddle", "clearing", "trail"], ["forest", "clearing", "road"],
  ].map(([from, to, surface]) => ({ from, to, surface }));
  const tracks = [
    ["西口の登山道", ["west", "valley", "saddle", "fork"]],
    ["南口から草地の登山道", ["south", "saddle", "clearing"]],
    ["東の林道", ["east", "forest", "saddle"]],
    ["草地へ上がる林道", ["east", "forest", "clearing"]],
  ];
  const mountain = {
    width: 900, height: 510, columns: value("E-059"), rows: value("E-060"),
    sampleColumns: value("E-044"), sampleRows: value("E-045"),
    nodes, edges, tracks, areas, entrances: ["west", "south", "east"],
    lastKnown: { x: 435, y: 219 }, grassKnown: { x: value("E-050"), y: value("E-051") },
    sighting: { x: 724, y: 100 }, sightingWeight: ratio("E-016"),
    priorSpread: value("E-038"), uniformWeight: ratio("E-037"), grassWeight: ratio("E-039"), grassSpread: value("E-040"),
    comparisonTime: value("E-001"), checkpoint: value("E-002"),
    lateChance: ratio("E-007"), lateMinutes: value("E-008"),
    observationMinutes: value("E-009"), noiseChance: ratio("E-011"),
    routeRadius: value("E-014"), sweepRadius: value("E-015"), scoutRadius: value("E-041"),
    detectionRate: value("E-020"), spacing: ratio("E-025"),
    speeds: { road: value("E-026"), trail: value("E-030"), cross: value("E-031"), route: value("E-035"), sweep: value("E-036"), recon: value("E-012") },
    scentRate: value("E-058"), directionCount: value("E-042"), earlyWeight: ratio("E-043"),
    exactLimit: value("E-046"), beamWidth: value("E-048"), firstChoices: value("E-049"),
    systematicAfter: value("E-053"), estimateTrials: value("E-054"), forecastDraws: value("E-055"),
    scoutWindow: value("E-056"),
  };
  const limits = {
    people: ledger["E-003"], dogs: ledger["E-004"], arrival: ledger["E-005"],
    reliability: ledger["E-010"], travel: ledger["E-013"],
  };
  const defaults = {
    ...Object.fromEntries(Object.entries(limits).map(([key, values]) => [key, values[1]])),
    visibility: areas.map((area) => area.visibility[1]),
  };
  const presets = [
    { id: "grass", name: "草地が本命", grass: true, settings: { ...defaults, dogs: 0 } },
    { id: "spread", name: "谷に集中する？", settings: { ...defaults, dogs: 0 } },
    { id: "cue", name: "犬の反応で見直す", uninformed: true, seed: value("E-057"), settings: { ...defaults, arrival: value("E-052"), reliability: value("E-047") } },
    { id: "late", name: "犬の到着が遅い", uninformed: true, settings: { ...defaults, arrival: value("E-006"), reliability: value("E-047") } },
  ];

  return { mountain, limits, presets };
})();

if (typeof module === "object" && module.exports) module.exports = mountainScenarios;
