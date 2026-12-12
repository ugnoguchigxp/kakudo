(function (algorithms) {
  "use strict";

  const { STATUS } = algorithms;
  const order = { finish: 0, start: 1, decision: 2, note: 3 };

  function createPlayback(result) {
    const { timeline, schedule, status } = result;
    const events = [];
    const byMachine = schedule.equipment.map(() => []);
    for (const test of timeline.tests) {
      events.push({ time: test.start, type: "start", data: test }, { time: test.end, type: "finish", data: test });
      byMachine[test.machine].push(test);
    }
    for (const mark of timeline.marks) events.push({ time: mark.time, type: "decision", data: mark });
    for (const note of timeline.notes) events.push({ time: note.time, type: "note", data: note });
    events.sort((a, b) => a.time - b.time || order[a.type] - order[b.type]);

    const active = new Uint16Array(status.length);
    const decision = new Uint8Array(status.length);
    const observation = new Uint8Array(status.length);
    const series = [];
    const running = new Set();
    let position = 0;
    let time = 0;
    let started = false;
    let finished = false;
    let tests = 0;
    let detections = 0;
    let latest = null;

    function reset() {
      active.fill(0);
      decision.fill(0);
      observation.fill(0);
      series.length = 0;
      series.push({ time: 0, tests: 0, detections: 0 });
      running.clear();
      position = 0;
      time = 0;
      started = false;
      finished = false;
      tests = 0;
      detections = 0;
      latest = null;
    }

    function advance(target) {
      const next = Math.min(schedule.time, Math.max(0, target));
      if (next < time) reset();
      started = true;
      while (position < events.length && events[position].time <= next) {
        const { time: eventTime, type, data } = events[position++];
        if (type === "start") {
          running.add(data);
          for (const id of data.items) active[id]++;
          latest = { type, data };
        } else if (type === "finish") {
          running.delete(data);
          for (const id of data.items) {
            active[id]--;
            observation[id] = data.positive ? STATUS.positive : STATUS.negative;
          }
          tests++;
          latest = { type, data };
        } else if (type === "decision") {
          for (const id of data.items) {
            if (decision[id] === STATUS.defective) detections--;
            decision[id] = data.next;
            if (data.next === STATUS.defective) detections++;
          }
          if (data.next === STATUS.defective && data.reason.includes("推論")) latest = { type, data };
        } else {
          latest = { type, data };
        }
        const last = series[series.length - 1];
        if (last.tests !== tests || last.detections !== detections) {
          if (last.time === eventTime) Object.assign(last, { tests, detections });
          else series.push({ time: eventTime, tests, detections });
        }
      }
      time = next;
      finished = time >= schedule.time;
    }

    function step() {
      if (!finished) advance(events[position]?.time ?? schedule.time);
    }

    function stateOf(id) {
      if (decision[id] === STATUS.defective || decision[id] === STATUS.negative) return decision[id];
      if (active[id]) return STATUS.testing;
      return decision[id] || observation[id];
    }

    reset();
    return {
      advance, reset, step, stateOf, series, byMachine, running,
      get time() { return time; },
      get started() { return started; },
      get finished() { return finished; },
      get tests() { return tests; },
      get detections() { return detections; },
      get latest() { return latest; },
    };
  }

  const api = { createPlayback };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingPlayback = api;
})(typeof module === "object" && module.exports ? require("../../src/kakudo/js/group-testing/algorithms.js") : globalThis.Kakudo.groupTesting.algorithms);
