(function (factory, assays, schedulerModule, algorithms) {
  "use strict";

  const { STATUS, methodById } = algorithms;

  function prepare(config) {
    const layout = factory.makeLayout(config);
    const equipment = schedulerModule.makeEquipment(config);
    const designs = new Map();
    function designFor(method, size) {
      if (!method.design) return null;
      const key = `${method.design}:${size}`;
      if (!designs.has(key)) designs.set(key, algorithms.makeDesign(layout.ids, size, method.design, config.seed, config.assumptions.randomPasses));
      return designs.get(key);
    }
    return { layout, equipment, designFor };
  }

  // This boundary takes only observations and public design information.
  function executePlan(config, prepared, plan, observe, record = false) {
    const { layout, equipment } = prepared;
    const method = methodById[plan.method];
    if (!method || !algorithms.methodAvailable(method, config)) {
      throw new RangeError("この検査方式は現在の不良数・精度の条件では実行できません。");
    }
    const size = Math.min(plan.size, config.maxPool, config.count);
    const design = prepared.designFor(method, size);
    const scheduler = schedulerModule.createScheduler(config, equipment, observe, record);
    const status = new Uint8Array(config.count);
    const timeline = record ? {
      tests: scheduler.trace, marks: [], notes: [], matrix: design ? {
        rows: design, revealed: new Float64Array(design.length).fill(Infinity),
      } : null,
    } : null;

    const api = Object.freeze({
      request: scheduler.request,
      mark(items, next, reason, dependencies = []) {
        if (!items.length) return;
        for (const id of items) status[id] = next;
        if (timeline) timeline.marks.push({ time: scheduler.now(), items, next, reason, dependencies });
      },
      note(items, reason, dependencies, depth) {
        if (timeline) timeline.notes.push({ time: scheduler.now(), items, reason, dependencies, depth });
      },
      matrixRow(row) {
        if (timeline) timeline.matrix.revealed[row] = scheduler.now();
      },
      matrixResult(evidence, outcomes, pending) {
        if (timeline) Object.assign(timeline.matrix, { evidence, outcomes, pending, decodedAt: scheduler.now() });
      },
    });

    const finish = algorithms.startPlan(api, method, layout.ids, size, design, {
      ideal: config.ideal,
      verify: config.verify,
      knownDefectives: method.hwang === "known" ? config.knownDefectives : null,
      priorRate: config.rate / 100,
    });
    scheduler.run();
    finish();

    const held = record ? [] : null;
    for (let id = 0; id < status.length; id++) {
      if (status[id] !== STATUS.negative && status[id] !== STATUS.defective) {
        status[id] = STATUS.unresolved;
        if (held) held.push(id);
      }
    }
    if (held?.length) api.mark(held, STATUS.unresolved, "検査終了時点で判定が未確定");
    return { status, timeline, schedule: scheduler.summary() };
  }

  function evaluate(status, truth) {
    let defectives = 0;
    let detected = 0;
    let missed = 0;
    let falseRejected = 0;
    let unresolved = 0;
    let heldDefects = 0;
    let released = 0;
    let rejected = 0;
    for (let id = 0; id < truth.length; id++) {
      const defective = truth[id];
      defectives += defective;
      switch (status[id]) {
        case STATUS.negative:
          released++;
          missed += defective;
          break;
        case STATUS.defective:
          rejected++;
          detected += defective;
          falseRejected += 1 - defective;
          break;
        default:
          unresolved++;
          heldDefects += defective;
      }
    }
    return {
      defectives, detected, missed, falseRejected, unresolved, heldDefects, released, rejected,
      detectionRate: defectives ? detected / defectives : null,
      escaped: missed > 0,
      allFound: detected === defectives,
      exact: detected === defectives && falseRejected === 0 && unresolved === 0,
    };
  }

  function runDay(config, prepared, plan, seed, day = factory.drawDay(config, prepared.layout, seed), record = false) {
    const observe = assays.createAssay(config, day.truth, seed);
    const result = executePlan(config, prepared, plan, observe, record);
    return {
      ...result,
      evaluation: evaluate(result.status, day.truth),
      day: record ? day : undefined,
    };
  }

  const api = { evaluate, executePlan, prepare, runDay };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).groupTesting ??= {}).simulation = api;
})(
  typeof module === "object" && module.exports ? require("./factory.js") : globalThis.Kakudo.groupTesting.factory,
  typeof module === "object" && module.exports ? require("./assay.js") : globalThis.Kakudo.groupTesting.assay,
  typeof module === "object" && module.exports ? require("./scheduler.js") : globalThis.Kakudo.groupTesting.scheduler,
  typeof module === "object" && module.exports ? require("./algorithms.js") : globalThis.Kakudo.groupTesting.algorithms,
);
