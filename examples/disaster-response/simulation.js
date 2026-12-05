((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const simulation = factory(common ? require("./scenarios.js") : root.disasterScenarios,
    common ? require("./joint-solver.js") : root.disasterJointSolver);
  if (common) module.exports = simulation;
  else root.disasterSimulation = simulation;
})(globalThis, (scenarios, jointSolver) => {
  "use strict";

  const { solvePacking } = jointSolver;
  const { phases, staffing, dispositions, intakeTypes, arrivals, horizon, duration, initialDuration, seed, scale,
    generatePatients, validateSettings } = scenarios;
  const tick = initialDuration;
  const teamCount = Object.fromEntries(staffing.map(({ id, teams }) => [id, teams]));
  const outcomePhases = ["aid", "stabilize", "surgery", "observe"];
  const methods = [
    { id: "optimal", name: "全工程を同時に配分", shortName: "同時最適化", note: "再評価後の安定化・手術・監視まで合わせて選ぶ" },
    { id: "staged", name: "段階ごとに配分", shortName: "段階ごとの配分", note: "応急処置を効果順で先に決め、後続工程を最適化" },
    { id: "arrival", name: "各工程を受付順に配分", shortName: "受付順", note: "工程の開始条件を満たした症例から受付順に" },
  ];

  function admit(patients) {
    const nextFree = Array(teamCount.triage).fill(0);
    return patients.map((patient) => {
      const lane = nextFree.indexOf(Math.min(...nextFree));
      const start = Math.max(patient.arrival, nextFree[lane]);
      const end = start + phases.triage.minutes;
      nextFree[lane] = end;
      return { ...patient, triage: { phase: "triage", start, end } };
    });
  }

  function firstStage(patient) {
    if (patient.earlyGain) return "aid";
    if (patient.gain) return "stabilize";
    if (patient.observeGain) return "observe";
    return null;
  }

  function nextStage(patient, phase, gain) {
    if (phase === "aid") {
      if (patient.responseThreshold && gain >= patient.responseThreshold) return "observe";
      if (patient.surgeryGain && !patient.needsStabilization) return "surgery";
      if (patient.gain) return "stabilize";
    }
    if (phase === "stabilize" && patient.surgeryGain) return "surgery";
    if ((phase === "stabilize" || phase === "aid") && patient.observeGain) return "observe";
    return null;
  }

  function initialState(patient, arrivalDelay) {
    const burden = patient.breathing + patient.compression + 2 * patient.bleeding + patient.instability;
    const decay = patient.decay + Math.round(burden / 36);
    const ready = patient.triage.end;
    return {
      ready, phase: firstStage(patient), units: patient.base, decay,
      penalty: decay * (patient.elapsed + arrivalDelay + ready - patient.arrival),
    };
  }

  function effect(patient, state, start) {
    const penalty = state.penalty + state.decay * (start - state.ready);
    const aidDecay = 65 + Math.round((2 * patient.breathing + patient.compression + patient.bleeding + patient.instability) / 4);
    // Stabilization can close the gap left by an incomplete brief response.
    const responseGap = patient.responseThreshold ? patient.base + patient.responseThreshold - state.units : scale;
    const remaining = state.phase === "aid" ? patient.earlyGain - aidDecay * (start - patient.arrival)
      : state.phase === "stabilize" ? Math.min(patient.gain - penalty, responseGap)
      : state.phase === "surgery" ? patient.surgeryGain - penalty
      : state.phase === "observe" ? Math.round(patient.observeGain * Math.max(0, Math.min(1, (horizon - start) / phases.observe.minutes)))
      : 0;
    return Math.max(0, Math.min(scale - state.units, remaining));
  }

  function advance(patient, state, { phase, start, end }) {
    const gain = effect(patient, state, start);
    // Credit the gain at completion. The slower decay applies from then onwards.
    const relief = Math.min(.45, gain / scale);
    return {
      units: state.units + gain, ready: end, phase: nextStage(patient, phase, gain),
      decay: Math.round(state.decay * (1 - relief)),
      penalty: state.penalty + state.decay * (end - state.ready),
    };
  }

  function classify(patient, state) {
    if (patient.type === "minor" || state.phase === "observe" || (!state.phase && state.units > patient.base)) return "observe";
    if (!state.phase) return "support";
    const immediate = effect(patient, state, state.ready);
    const later = effect(patient, state, state.ready + duration);
    return immediate - later >= 750 ? "urgent" : "delayed";
  }

  function createCalendar(settings, count) {
    const capacities = {
      bed: Math.floor(settings.capacity * settings.operability / 100),
      aidBed: settings.initialCapacity, aidTeam: teamCount.aid,
      stabilizationBed: 2, stabilizationNurse: teamCount.stabilize, medicationTeam: 1,
      theater: settings.surgeryRooms, surgicalTeam: teamCount.surgery,
      monitor: settings.monitors, recoveryBed: settings.recoveryBeds, observationBed: 1,
      observationNurse: teamCount.observe, blood: settings.bloodStock,
    };
    const labels = {
      bed: "救急ベッド", aidBed: "応急処置用ベッド", aidTeam: "応急チーム",
      stabilizationBed: "安定化ベッド", stabilizationNurse: "安定化担当", medicationTeam: "薬剤準備・処置開始担当",
      theater: "手術室", surgicalTeam: "手術チーム", monitor: "共用モニター",
      recoveryBed: "術後監視ベッド", observationBed: "経過観察ベッド", observationNurse: "監視担当", blood: "血液備蓄",
    };
    const requirements = {
      aid: ["bed", "aidBed", "aidTeam"],
      stabilize: ["bed", "stabilizationBed", "stabilizationNurse", "monitor"],
      surgery: ["theater", "surgicalTeam"],
      recovery: ["bed", "recoveryBed", "observationNurse", "monitor"],
      observe: ["bed", "observationBed", "observationNurse", "monitor"],
    };
    const limits = Array(count).fill(1);
    const rowLabels = Array(count).fill("");
    const rowOffset = {};
    const slots = (horizon + Math.max(phases.recovery.minutes, phases.observe.minutes)) / tick;
    for (const [resource, limit] of Object.entries(capacities)) {
      rowOffset[resource] = limits.length;
      const rows = resource === "blood" ? 1 : slots;
      limits.push(...Array(rows).fill(limit));
      rowLabels.push(...Array(rows).fill(labels[resource]));
    }
    function occupiedRows(phase, start, end) {
      return requirements[phase].flatMap((resource) =>
        Array.from({ length: (end - start) / tick }, (_, index) => rowOffset[resource] + start / tick + index));
    }
    const bookings = {};
    for (const phase of outcomePhases) {
      const length = phases[phase].minutes ?? settings.surgeryMinutes;
      const lastStart = phase === "observe" ? horizon - tick : horizon - length;
      bookings[phase] = [];
      for (let start = 0; start <= lastStart; start += tick) {
        const end = start + length;
        const rows = occupiedRows(phase, start, end);
        const recovery = phase === "surgery" ? { phase: "recovery", start: end, end: end + phases.recovery.minutes } : null;
        if (recovery) rows.push(...occupiedRows("recovery", recovery.start, recovery.end));
        if (phase === "stabilize") rows.push(rowOffset.medicationTeam + start / tick);
        const base = { phase, start, end, rows, recovery, blood: 0 };
        const withBlood = { ...base, rows: [...rows, rowOffset.blood], blood: 1 };
        bookings[phase].push({ base, withBlood });
      }
    }
    return { capacities, rowLabels, limits, bookings };
  }

  function bookingAt(calendar, patient, phase, start) {
    const slots = calendar.bookings[phase]?.[start / tick];
    return slots?.[patient.bloodAt === phase ? "withBlood" : "base"];
  }

  function fits(rows, room) {
    return rows.every((row) => room[row] > 0);
  }

  function reserve(rows, room) {
    for (const row of rows) {
      room[row] -= 1;
      if (room[row] < 0) throw new Error("配分が担当者・設備・血液の制約を超えています。");
    }
  }

  function orderedPaths(patients, initial, calendar, aidOnly) {
    const states = initial.slice();
    const paths = patients.map(() => []);
    const room = calendar.limits.slice();
    for (let start = 0; start < horizon; start += tick) {
      const candidates = [];
      states.forEach((state, index) => {
        if (state.ready > start || !state.phase || (aidOnly && state.phase !== "aid")) return;
        const booking = bookingAt(calendar, patients[index], state.phase, start);
        if (booking) candidates.push({ index, booking, gain: effect(patients[index], state, start) });
      });
      if (aidOnly) candidates.sort((left, right) => right.gain - left.gain);
      for (const { index, booking } of candidates) {
        if (!fits(booking.rows, room)) continue;
        reserve(booking.rows, room);
        paths[index].push(booking);
        states[index] = advance(patients[index], states[index], booking);
      }
    }
    return paths;
  }

  async function optimizePaths(patients, initial, calendar, fixed, reference) {
    const limits = calendar.limits.slice();
    fixed.forEach((path) => path.forEach(({ rows }) => reserve(rows, limits)));
    const choices = [];
    const incumbent = [];
    patients.forEach((patient, index) => {
      const stateAtStart = fixed[index].reduce((state, booking) => advance(patient, state, booking), initial[index]);
      const referencePath = reference?.paths[index] ?? [];
      let lastGain = 0;
      referencePath.reduce((state, booking, step) => {
        const next = advance(patient, state, booking);
        if (next.units > state.units) lastGain = step + 1;
        return next;
      }, stateAtStart);
      const target = referencePath.slice(0, lastGain);
      function explore(state, path, rows, matches) {
        if (!state.phase) return;
        for (let start = Math.ceil(state.ready / tick) * tick; start < horizon; start += tick) {
          const booking = bookingAt(calendar, patient, state.phase, start);
          if (!booking) break;
          if (!fits(booking.rows, limits)) continue;
          const next = advance(patient, state, booking);
          const route = [...path, booking];
          const use = [...rows, ...booking.rows];
          const matching = matches && target[path.length] === booking;
          const gain = next.units - stateAtStart.units;
          if (gain > 0) {
            if (matching && target.length === route.length) incumbent.push(choices.length);
            choices.push({ rows: use, gain, index, route });
          }
          if (next.units < scale) explore(next, route, use, matching);
        }
      }
      explore(stateAtStart, [], [index], target.length > 0);
    });
    if (reference && incumbent.reduce((sum, index) => sum + choices[index].gain, 0) !== reference.gain) {
      throw new Error("比較案の経路を同時最適化のモデルに変換できませんでした。");
    }
    // Only the sparse resource rows and objective enter the worker.
    const solved = await solvePacking(limits, choices.map(({ rows, gain }) => ({ rows, gain })), incumbent);
    const paths = fixed.map((path) => path.slice());
    for (const selected of solved.selected) {
      const choice = choices[selected];
      if (!choice) throw new Error("配分に不明な処置経路があります。");
      reserve(choice.rows, limits);
      paths[choice.index].push(...choice.route);
    }
    return { paths, optimal: solved.optimal, bound: solved.bound };
  }

  function describePlan(patients, initial, paths) {
    let blood = 0;
    let changed = 0;
    const outcomes = Object.fromEntries(outcomePhases.map((phase) => [phase, { units: 0, zeroGain: 0 }]));
    const requests = [];
    const cases = patients.map((patient, index) => {
      let state = initial[index];
      const steps = [];
      const arrivalDisposition = classify(patient, state);
      let disposition = arrivalDisposition;
      requests.push({ patient, ...patient.triage, ready: patient.arrival, gain: 0, blood: 0 });
      for (const booking of paths[index]) {
        const next = advance(patient, state, booking);
        const step = {
          phase: booking.phase, start: booking.start, end: booking.end, ready: state.ready,
          gain: next.units - state.units, blood: booking.blood,
        };
        const outcome = outcomes[step.phase];
        outcome.units += step.gain;
        outcome.zeroGain += Number(step.gain === 0);
        steps.push(step);
        requests.push({ patient, ...step });
        if (booking.recovery) {
          const recovery = { ...booking.recovery, ready: booking.end, gain: 0, blood: 0 };
          steps.push(recovery);
          requests.push({ patient, ...recovery });
        }
        if (booking.phase === "aid" || booking.phase === "stabilize") disposition = classify(patient, next);
        state = next;
        blood += step.blood;
      }
      if (state.phase) requests.push({ patient, phase: state.phase, ready: state.ready });
      changed += Number(arrivalDisposition !== disposition);
      return { ...patient, arrivalDisposition, disposition, steps, next: state.phase, survivorUnits: state.units };
    });
    const gain = Object.values(outcomes).reduce((total, { units }) => total + units, 0);
    return { cases, requests, gain, blood, changed, outcomes };
  }

  function summarizeWaves(requests, calendar, paths) {
    const room = calendar.limits.slice();
    for (const path of paths) for (const booking of path) reserve(booking.rows, room);
    return arrivals.map(({ time: start, count }) => {
      const end = start + duration;
      const phaseStats = Object.keys(phases).map((phase) => {
        const queue = requests.filter((request) => request.phase === phase);
        const started = queue.filter((request) => request.start >= start && request.start < end);
        const waiting = queue.filter((request) => request.ready < end && (request.start ?? Infinity) >= end);
        const reasons = new Map();
        for (const request of queue) {
          const stop = Math.min(end, request.start ?? horizon);
          const blocked = new Set();
          if (phase === "triage" && Math.max(request.ready, start) < stop) blocked.add("受付担当");
          if (phase !== "triage" && phase !== "recovery") {
            const original = bookingAt(calendar, request.patient, phase, request.start);
            for (let time = Math.ceil(Math.max(start, request.ready) / tick) * tick; time < stop; time += tick) {
              const booking = bookingAt(calendar, request.patient, phase, time);
              if (!booking) {
                blocked.add("120分の評価時刻");
                continue;
              }
              for (const row of booking.rows) {
                if (!room[row] && !original?.rows.includes(row)) blocked.add(calendar.rowLabels[row]);
              }
            }
          }
          for (const label of blocked) reasons.set(label, (reasons.get(label) ?? 0) + 1);
        }
        return {
          phase, started: started.length, waiting: waiting.length,
          meanWait: started.length ? started.reduce((total, request) => total + request.start - request.ready, 0) / started.length : null,
          constraints: [...reasons].sort((left, right) => right[1] - left[1]),
        };
      });
      const bloodUsed = requests.filter((request) => request.start < end).reduce((sum, request) => sum + request.blood, 0);
      return { start, end, count, phaseStats, bloodLeft: calendar.capacities.blood - bloodUsed };
    });
  }

  function formatPlan(method, run, calendar, paths, baseline) {
    const { cases, requests, gain, blood, changed, outcomes } = run;
    return {
      ...method, patients: cases, waves: summarizeWaves(requests, calendar, paths), changed,
      bloodUsed: blood, survivorUnits: baseline + gain, outcomes,
      started: Object.fromEntries(Object.keys(phases).map((phase) => [
        phase, requests.filter((request) => request.phase === phase && request.start < horizon).length,
      ])),
    };
  }

  async function comparePatients(input, settings) {
    const values = validateSettings(settings);
    const patients = admit(input.slice().sort((left, right) => left.arrival - right.arrival));
    const calendar = createCalendar(values, patients.length);
    const initial = patients.map((patient) => initialState(patient, values.arrivalDelay));
    const baseline = patients.reduce((sum, { base }) => sum + base, 0);

    const fifoPaths = orderedPaths(patients, initial, calendar, false);
    const fifo = describePlan(patients, initial, fifoPaths);
    const fixedAid = orderedPaths(patients, initial, calendar, true);
    const staged = await optimizePaths(patients, initial, calendar, fixedAid);
    const stagedRun = describePlan(patients, initial, staged.paths);
    const reference = stagedRun.gain >= fifo.gain ? { paths: staged.paths, gain: stagedRun.gain } : { paths: fifoPaths, gain: fifo.gain };
    const joint = await optimizePaths(patients, initial, calendar, patients.map(() => []), reference);
    const jointRun = describePlan(patients, initial, joint.paths);
    if (jointRun.gain < reference.gain || (joint.optimal && jointRun.gain !== Math.round(joint.bound))) {
      throw new Error("配分を再計算した期待生存数が一致しません。");
    }
    const plans = [
      formatPlan(methods[0], jointRun, calendar, joint.paths, baseline),
      formatPlan(methods[1], stagedRun, calendar, staged.paths, baseline),
      formatPlan(methods[2], fifo, calendar, fifoPaths, baseline),
    ];
    plans[0].proof = { optimal: joint.optimal, upperUnits: baseline + (joint.optimal ? jointRun.gain : Math.ceil(joint.bound)) };
    plans[1].proof = { optimal: staged.optimal };
    return {
      patients: patients.map((patient, index) => ({ ...patient, arrivalDisposition: classify(patient, initial[index]) })),
      plans, resources: calendar.capacities, baselineUnits: baseline,
    };
  }

  async function simulate(settings, seedValue = seed) {
    const values = validateSettings(settings);
    const result = await comparePatients(generatePatients(seedValue, values.criticalShare), values);
    const groups = dispositions.map((group) => ({
      ...group, count: result.patients.filter(({ arrivalDisposition }) => arrivalDisposition === group.id).length,
    }));
    const mix = Object.fromEntries(Object.keys(intakeTypes).map((type) => [type, result.patients.filter((patient) => patient.type === type).length]));
    return { ...result, groups, mix, arrivals, total: result.patients.length, seed: seedValue };
  }

  function summarize(result, settings) {
    return {
      schemaVersion: 1,
      model: "合成症例を用いた災害救急訓練",
      assumptions: "disaster-response/ledger.yaml",
      seed: result.seed,
      horizonMinutes: horizon,
      expectedSurvivorScale: scale,
      conditions: validateSettings(settings),
      patientCount: result.total,
      baselineUnits: result.baselineUnits,
      plans: result.plans.map(({ id, name, survivorUnits, outcomes, bloodUsed, started, proof }) => ({
        id, name, survivorUnits, outcomes, bloodUsed, started, proof,
      })),
    };
  }

  return { simulate, comparePatients, summarize, scale, outcomePhases };
});
