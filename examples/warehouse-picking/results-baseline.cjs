"use strict";

// 倉庫の計算結果のハッシュ。計算を書き直しても結果が変わらないことを確かめる。
//   node examples/warehouse-picking/results-baseline.cjs --check   記録と照合する（全560通りと追加の条件）
//   node examples/warehouse-picking/results-baseline.cjs --write   計算を意図して変えたときだけ、記録を作り直す

const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { DEFAULT_SEED, PRESETS, createScenario } = require("./scenario.js");
const { simulate } = require("../../src/kakudo/js/warehouse/engine.js");
const { POLICIES } = require("../../src/kakudo/js/warehouse/policies.js");

const FILE = join(__dirname, "results-baseline.json");
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const WORKERS = 4;
const policyIds = POLICIES.map(policy => policy.id);

// JSON は undefined の項目を落とすので、印に替えて残す。項目の順番もハッシュに入る。
function digest(result) {
  const text = JSON.stringify(result, (_, value) => value === undefined ? "<undefined>" : value);
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const cases = [true, false].flatMap(avoidCongestion => Object.keys(PRESETS).flatMap(key => policyIds.map(policyId => ({
  name: [key, policyId, avoidCongestion ? "reserved" : "shortest"].join(" "), key, policyId, avoidCongestion,
}))));

function main(seeds) {
  return Object.fromEntries(cases.map(({ name, key, policyId, avoidCongestion }) => [
    name, seeds.map(seed => digest(simulate(createScenario(key, { seed, avoidCongestion }), policyId))),
  ]));
}

// 種ごとに分けて並べて計算する。
async function mainInParallel() {
  const columns = new Map();
  const queue = [...SEEDS];
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (queue.length) {
      const seed = queue.shift();
      columns.set(seed, await new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { seed } });
        worker.once("message", resolve);
        worker.once("error", reject);
      }));
    }
  }));
  return Object.fromEntries(cases.map(({ name }) => [name, SEEDS.map(seed => columns.get(seed)[name][0])]));
}

const invalid = {
  "horizon": scenario => { scenario.horizon = 1.5; },
  "speed": scenario => { scenario.speed = 0; },
  "avoidCongestion": scenario => { scenario.avoidCongestion = "yes"; },
  "duplicate shelf": scenario => { scenario.shelves.push(scenario.shelves[0]); },
  "no robots": scenario => { scenario.robots = []; },
  "same stations": scenario => { scenario.stations.replenish = scenario.stations.pick; },
  "stock over capacity": scenario => { scenario.shelves[0].capacity = 1; },
  "due before arrival": scenario => { scenario.orders[0].due = -1; },
  "empty order": scenario => { scenario.orders[0].items = {}; },
  "unknown shelf": scenario => { scenario.receipts[0].shelfId = "S99"; },
  "unknown node": scenario => { scenario.robots[0].node = "nowhere"; },
  "broken aisle": scenario => { scenario.graph.edges[0].distance = 0; },
  "separated aisles": scenario => { scenario.graph.edges = []; },
};

function extra() {
  const rows = {};
  const run = (name, key, options) => {
    for (const policyId of policyIds) rows[name + " " + policyId] = digest(simulate(createScenario(key, options), policyId));
  };
  run("default seed", "standard", { seed: DEFAULT_SEED });
  run("1 robot", "standard", { robotCount: 1 });
  run("12 robots", "standard", { robotCount: 12 });
  run("12 robots shortest", "standard", { robotCount: 12, avoidCongestion: false });
  run("replenishment at 660", "standard", { replenishmentReadyAt: 660 });
  for (const [name, change] of Object.entries(invalid)) {
    const scenario = createScenario("standard");
    change(scenario);
    try {
      simulate(scenario, "adaptive");
      rows["invalid " + name] = "no error";
    } catch (error) {
      rows["invalid " + name] = error.name + ": " + error.message;
    }
  }
  try {
    simulate(createScenario("standard"), "unknown");
  } catch (error) {
    rows["invalid policy"] = error.name + ": " + error.message;
  }
  return rows;
}

function recorded() {
  return JSON.parse(readFileSync(FILE, "utf8"));
}

async function run() {
  const mode = process.argv[2];
  if (mode !== "--check" && mode !== "--write") {
    console.error("--check か --write を指定してください。");
    process.exit(2);
  }
  const actual = { seeds: SEEDS, main: await mainInParallel(), extra: extra() };
  if (mode === "--write") {
    writeFileSync(FILE, JSON.stringify(actual, null, 2).replace(/\[\s+([^\]]+?)\s+\]/g, (_, items) =>
      "[" + items.replace(/\s+/g, " ") + "]") + "\n");
  } else {
    const expected = recorded();
    const different = [];
    for (const [name, hashes] of Object.entries(expected.main)) {
      hashes.forEach((hash, index) => {
        if (actual.main[name]?.[index] !== hash) different.push(name + " seed " + expected.seeds[index]);
      });
    }
    for (const [name, value] of Object.entries(expected.extra)) if (actual.extra[name] !== value) different.push(name);
    const total = Object.values(expected.main).flat().length + Object.keys(expected.extra).length;
    if (different.length) {
      console.error(different.length + " / " + total + " 件が記録と違います。\n" + different.slice(0, 20).join("\n"));
      process.exit(1);
    }
    console.log(total + " 件が記録と一致しました。");
  }
}

if (!isMainThread && workerData?.seed !== undefined) parentPort.postMessage(main([workerData.seed]));
else if (require.main === module) run();
else module.exports = { extra, main, recorded };
