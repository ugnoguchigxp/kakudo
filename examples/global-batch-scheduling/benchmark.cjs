"use strict";

const { evaluate } = require("./analysis.js");
const { create } = require("./presets.js");

function scaleFixture() {
  const input = create("stagger");
  input.trials = 0;
  const { jobs } = input;
  input.jobs = [];
  for (const job of jobs) {
    const periods = [60, 300, 900, 1800, ...Array(6).fill(3600), ...Array(20).fill(86400)];
    periods.forEach((periodSeconds, index) => {
      input.jobs.push({
        ...job, id: job.id + "-" + index, schedule: { ...job.schedule, periodSeconds },
        currentOffsetSeconds: Math.min(periodSeconds - 1, 13 * index),
        durationSeconds: index < 2 ? 10 + index * 5 : 25 + index,
        deadlineSeconds: periodSeconds, maxFreshnessSeconds: periodSeconds, latestStartSeconds: Math.min(1200, periodSeconds),
        cpu: 0.08 + index % 4 * 0.025, memoryGb: 0.11, io: 0.025, networkGb: 0,
        usage: { "db-connections": 0.1, "db-queries": 32, api: 2 },
      });
    });
  }
  return input;
}

function benchmark(input, { repeat, profiles, map }) {
  const times = [], searches = [], heap = [];
  let report;
  for (let index = 0; index < repeat; index++) {
    const started = performance.now();
    report = evaluate(input, { map, schedules: profiles });
    times.push(performance.now() - started);
    searches.push(report.search.elapsedMs);
    heap.push(process.memoryUsage().heapUsed / 1024 ** 2);
  }
  const median = (values) => values.slice().sort((a, b) => a - b)[(values.length - 1) >> 1];
  return {
    definitions: input.jobs.length, instances: report.validation.target, trials: input.trials,
    repeat, profiles, map, medianMs: Math.round(median(times)), medianSearchMs: Math.round(median(searches)),
    maxPostRunHeapMiB: Math.round(Math.max(...heap)), explored: report.search.candidates.map(({ id }) => id), complete: report.search.complete,
  };
}

if (require.main === module) {
  console.log(JSON.stringify({
    node: process.version, platform: process.platform + " " + process.arch,
    standard: benchmark(create("stagger"), { repeat: 3, profiles: true, map: true }),
    varying: benchmark(create("variability"), { repeat: 3, profiles: false, map: false }),
    scale: benchmark(scaleFixture(), { repeat: 3, profiles: true, map: false }),
  }, null, 2));
}

module.exports = { scaleFixture };
