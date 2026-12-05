"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { arrivals, cohorts, defaults, horizon, phases, seed, staffing, generatePatients, exportLedger } = require("./scenarios.js");
const { simulate, comparePatients, scale } = require("./simulation.js");
const { solvePacking } = require("./joint-solver.js");

function totalFor(limits, choices, selected) {
  const used = Array(limits.length).fill(0);
  let total = 0;
  for (const index of selected) {
    for (const row of choices[index].rows) {
      used[row] += 1;
      if (used[row] > limits[row]) return -Infinity;
    }
    total += choices[index].gain;
  }
  return total;
}

test("応急処置と後続の組み合わせを小規模な全列挙と照合する", async () => {
  const limits = [1, 1, 1, 1, 1, 1];
  const choices = [
    { gain: 8, rows: [0, 2] }, { gain: 5, rows: [0, 3] },
    { gain: 7, rows: [1, 2] }, { gain: 3, rows: [1, 3] },
    { gain: 17, rows: [1, 2, 4, 5] },
  ];
  const feasible = Array.from({ length: 1 << choices.length }, (_, subset) => {
    const selected = choices.flatMap((_, index) => subset & (1 << index) ? [index] : []);
    return totalFor(limits, choices, selected);
  });
  const result = await solvePacking(limits, choices, [0, 3]);
  assert.deepEqual(result, { selected: [1, 4], optimal: true, bound: 22 });
  assert.equal(totalFor(limits, choices, result.selected), Math.max(...feasible));
  assert.equal(totalFor(limits, choices, [0, 3]), 11);
});

test("20人で、外傷180人・内科急変10人・軽症10人を4回に分けて受け入れる", () => {
  assert.equal(staffing.reduce((total, { count }) => total + count, 0), 20);
  for (const value of [seed, seed + 1, 0, 0xffffffff]) {
    const patients = generatePatients(value);
    assert.equal(patients.length, 200);
    assert.equal(new Set(patients.map(({ id }) => id)).size, 200);
    assert.deepEqual(arrivals.map(({ time }) => patients.filter(({ arrival }) => arrival === time).length), [24, 56, 72, 48]);
    assert.deepEqual(["trauma", "medical", "minor"].map((type) => patients.filter((patient) => patient.type === type).length), [180, 10, 10]);
    assert.equal(patients.filter(({ cohort }) => cohort.startsWith("glucose-")).length, 3);
    assert.equal(patients.filter(({ cohort }) => cohort.startsWith("seizure-")).length, 2);
  }
  for (const [share, critical, serious, minor] of [[0, 0, 190, 10], [44, 88, 102, 10], [65, 130, 60, 10], [100, 200, 0, 0]]) {
    const cases = generatePatients(seed, share);
    assert.deepEqual(["critical", "serious", "minor"].map((key) => cases.filter(({ severity }) => severity === key).length), [
      critical, serious, minor,
    ]);
  }
  const patients = generatePatients(seed);
  assert.equal(new Set(patients.map(({ site, symptoms, breathing, compression, bleeding, instability, elapsed }) =>
    [site, ...symptoms, breathing, compression, bleeding, instability, elapsed].join("/"))).size, 200);
  assert.deepEqual(generatePatients(seed), patients);
  const profileCounts = (cases) => cohorts.map(({ id }) => cases.filter(({ cohort }) => cohort === id).length);
  assert.notDeepEqual(profileCounts(generatePatients(seed + 1)), profileCounts(patients));
});

function fixture(id, medical = {}) {
  return {
    id, type: "trauma", arrival: 0, elapsed: 0, base: 1000, earlyGain: 1500, surgeryGain: 3000, gain: 0,
    decay: 0, breathing: 0, compression: 0, bleeding: 0, instability: 0, observeGain: 0, ...medical,
  };
}

test("手計算どおり10分から手術を2件行い、120分をまたぐ術後監視も予約する", async () => {
  const patients = [fixture("A"), fixture("B")];
  const result = await comparePatients(patients, defaults);
  const joint = result.plans[0];
  // Each case gains 1500 - 65 × 5 through first aid and 3000 through surgery.
  assert.equal(joint.survivorUnits, 2 * (1000 + 1175 + 3000));
  assert.deepEqual(joint.proof, { optimal: true, upperUnits: 10350 });
  assert.deepEqual(joint.outcomes, {
    aid: { units: 2350, zeroGain: 0 }, stabilize: { units: 0, zeroGain: 0 },
    surgery: { units: 6000, zeroGain: 0 }, observe: { units: 0, zeroGain: 0 },
  });
  const steps = joint.patients.flatMap((patient) => patient.steps);
  assert.deepEqual(steps.filter(({ phase }) => phase === "surgery").map(({ start, end }) => [start, end]).sort(), [[10, 65], [65, 120]]);
  assert.deepEqual(steps.filter(({ phase }) => phase === "recovery").map(({ start, end }) => [start, end]).sort((a, b) => a[0] - b[0]), [[65, 90], [120, 145]]);
  for (const settings of [{ ...defaults, recoveryBeds: 0 }, { ...defaults, surgeryRooms: 0 }, { ...defaults, monitors: 0 }]) {
    const blocked = await comparePatients(patients, settings);
    for (const plan of blocked.plans) {
      assert.equal(plan.started.surgery, 0);
      assert.equal(plan.survivorUnits, 2 * (1000 + 1175));
    }
  }
});

test("同じ内科症例でも応急処置後の反応で観察か安定化に進む", async () => {
  const patient = fixture("B", { type: "medical", base: 4000, earlyGain: 2700, gain: 1200,
    observeGain: 500, responseThreshold: 2200, surgeryGain: 0 });
  const quick = await comparePatients([patient], { ...defaults, initialCapacity: 1 });
  const quickCase = quick.plans[2].patients[0];
  assert.deepEqual(quickCase.steps.map(({ phase }) => phase), ["aid", "observe"]);
  assert.equal(quickCase.survivorUnits, 4000 + 2375 + 500);
  const occupied = await comparePatients([fixture("A", { surgeryGain: 0 }), patient], { ...defaults, initialCapacity: 1 });
  const laterCase = occupied.plans[2].patients[1];
  assert.deepEqual(laterCase.steps.map(({ phase }) => phase), ["aid", "stabilize", "observe"]);
  assert.equal(laterCase.steps[0].start, 10);
  assert.equal(laterCase.survivorUnits, 4000 + 2050 + 150 + 500);
  assert.ok(laterCase.survivorUnits < quickCase.survivorUnits);
});

let standardResult;
function standard() {
  return standardResult ??= simulate(defaults);
}

test("同じ200症例で全工程を配分し、既定例では段階配分より手術を1件多く組める", async () => {
  const result = await standard();
  const [joint, staged, fifo] = result.plans;
  assert.equal(result.baselineUnits, 693136);
  assert.deepEqual(result.plans.map(({ survivorUnits }) => survivorUnits), [806024, 801008, 749554]);
  assert.deepEqual(joint.proof, { optimal: true, upperUnits: 806024 });
  assert.equal(joint.started.surgery, 2);
  assert.equal(staged.started.surgery, 1);
  assert.equal(fifo.started.surgery, 1);
  assert.deepEqual(Object.fromEntries(Object.keys(joint.outcomes).map((phase) => [
    phase, joint.outcomes[phase].units - fifo.outcomes[phase].units,
  ])), { aid: 41614, stabilize: 9524, surgery: 5332, observe: 0 });
  assert.equal(fifo.outcomes.aid.zeroGain, 35);
  assert.equal(joint.outcomes.aid.zeroGain, 4);
  for (const plan of result.plans) {
    assert.deepEqual(plan.patients.map(({ disposition, steps, next, survivorUnits, ...arrival }) => arrival), result.patients);
  }
});

function checkResources(result) {
  const { resources } = result;
  for (const plan of result.plans) {
    const steps = plan.patients.flatMap((patient) => patient.steps);
    const bloodUsed = steps.reduce((sum, { blood }) => sum + blood, 0);
    assert.equal(plan.bloodUsed, bloodUsed);
    assert.ok(bloodUsed <= resources.blood);
    assert.equal(plan.survivorUnits, result.baselineUnits + steps.reduce((sum, { gain }) => sum + gain, 0));
    assert.equal(plan.survivorUnits, result.baselineUnits + Object.values(plan.outcomes).reduce((sum, { units }) => sum + units, 0));
    for (const [phase, outcome] of Object.entries(plan.outcomes)) {
      const performed = steps.filter((step) => step.phase === phase);
      assert.equal(outcome.units, performed.reduce((sum, { gain }) => sum + gain, 0));
      assert.equal(outcome.zeroGain, performed.filter(({ gain }) => gain === 0).length);
    }
    assert.ok(plan.survivorUnits <= result.total * scale);
    const admissions = plan.patients.map(({ triage }) => triage);
    for (let minute = 0; minute < horizon; minute += 1) {
      assert.ok(admissions.filter(({ start, end }) => start <= minute && minute < end).length <= 2);
    }
    for (const patient of plan.patients) {
      let ready = patient.triage.end;
      assert.ok(patient.triage.start >= patient.arrival);
      assert.equal(new Set(patient.steps.map(({ phase }) => phase)).size, patient.steps.length);
      for (const [index, step] of patient.steps.entries()) {
        assert.ok(step.start >= ready);
        assert.equal(step.start % 5, 0);
        if (step.phase === "surgery") {
          assert.ok(step.end <= horizon);
          const after = patient.steps[index + 1];
          assert.equal(after.phase, "recovery");
          assert.equal(after.start, step.end);
          assert.equal(after.end, step.end + phases.recovery.minutes);
        }
        ready = step.end;
      }
    }
    for (let time = 0; time < horizon + phases.recovery.minutes; time += 5) {
      const active = steps.filter(({ start, end }) => start <= time && time < end);
      const count = (phase) => active.filter((step) => step.phase === phase).length;
      const monitors = count("stabilize") + count("recovery") + count("observe");
      assert.ok(count("aid") <= Math.min(resources.aidBed, resources.aidTeam));
      assert.ok(monitors <= resources.monitor);
      assert.ok(monitors + count("aid") <= resources.bed);
      assert.ok(count("stabilize") <= resources.stabilizationNurse);
      assert.ok(count("recovery") <= resources.recoveryBed);
      assert.ok(count("observe") <= resources.observationBed);
      assert.ok(count("recovery") + count("observe") <= resources.observationNurse);
      assert.ok(count("surgery") <= Math.min(resources.theater, resources.surgicalTeam));
      assert.ok(active.filter((step) => step.phase === "stabilize" && step.start === time).length <= resources.medicationTeam);
    }
  }
}

test("各案が担当者、救急ベッド、共用モニター、手術室、血液を時刻ごとに守る", async () => {
  const normal = await standard();
  checkResources(normal);
  const constrained = await simulate({ ...defaults, monitors: 1, bloodStock: 2, operability: 50 });
  checkResources(constrained);
  assert.ok(constrained.plans[0].survivorUnits < normal.plans[0].survivorUnits);
  assert.ok(constrained.plans[0].waves.some(({ phaseStats }) => phaseStats.some(({ constraints }) =>
    constraints.some(([label, count]) => label === "共用モニター" && count > 0))));
  const stopped = await simulate({ ...defaults, capacity: 0 });
  checkResources(stopped);
  assert.ok(stopped.plans.every(({ survivorUnits }) => survivorUnits === stopped.baselineUnits));
});

test("再生成で3案が変わり、同じシードと条件から症例・配分・結果を再現できる", async () => {
  const previous = await standard();
  const rerolled = await simulate(defaults, seed + 1);
  assert.equal(rerolled.seed, seed + 1);
  assert.deepEqual(rerolled.arrivals, previous.arrivals);
  for (const [index, plan] of rerolled.plans.entries()) {
    assert.notEqual(plan.survivorUnits, previous.plans[index].survivorUnits);
  }
  assert.deepEqual(await simulate(defaults, seed), previous);
  await assert.rejects(simulate({ ...defaults, surgeryMinutes: 56 }), /5刻み/);
  const yaml = exportLedger({ ...defaults, monitors: 2 }, "2026-12-05", seed + 1);
  assert.match(yaml, /乱数シード 1206/);
  assert.match(yaml, /statement: "共用モニター"[^]*?low: 0\n    typical: 2\n    high: 4/);
});
