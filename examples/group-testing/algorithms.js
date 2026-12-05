(function (configModule, factory) {
  "use strict";

  const STATUS = Object.freeze({
    untested: 0, testing: 1, negative: 2, positive: 3, candidate: 4, defective: 5, unresolved: 6,
  });
  const methods = [
    { id: "individual", label: "全数個別検査", short: "個別" },
    { id: "dorfman", label: "Dorfman法", short: "Dorfman" },
    { id: "binary", label: "二分探索", short: "二分探索" },
    { id: "hwang-known", label: "Hwang法（既知数）", hwang: "known" },
    { id: "hwang-unknown", label: "Hwang型（未知数）", hwang: "unknown" },
    { id: "matrix-comp", label: "行・列プール + COMP", short: "行列 COMP", design: "matrix", decoder: "comp" },
    { id: "matrix-dd", label: "行・列プール + DD", short: "行列 DD", design: "matrix", decoder: "dd" },
    { id: "random-comp", label: "ランダム行列 + COMP", short: "乱数 COMP", design: "random", decoder: "comp" },
    { id: "random-dd", label: "ランダム行列 + DD", short: "乱数 DD", design: "random", decoder: "dd" },
  ];
  const methodById = Object.fromEntries(methods.map((method) => [method.id, method]));

  function methodAvailable(method, config) {
    if (!method.hwang) return true;
    return config.ideal && (method.hwang === "unknown" || config.defectiveCountMode === "known");
  }

  function individual(api, items, options = {}) {
    for (const item of items) {
      const sample = [item];
      api.request(sample, { ...options, label: options.rework ? "個別の追加検査" : "個別検査" }, (positive, evidence) => {
        api.mark(sample, positive ? STATUS.defective : STATUS.negative, "個別測定の判定", evidence);
      });
    }
  }

  function dorfman(api, ids, size) {
    for (const group of factory.partition(ids, size)) {
      if (group.length === 1) {
        individual(api, group);
      } else {
        api.request(group, { label: "一次プール" }, (positive, evidence) => {
          if (positive) individual(api, group, { dependencies: evidence, depth: 1, rework: true });
          else api.mark(group, STATUS.negative, "一次プールの陰性判定", evidence);
        });
      }
    }
  }

  function binary(api, ids, size, ideal) {
    function measure(group, dependencies, depth, label) {
      api.request(group, { dependencies, depth, rework: depth > 0, label }, (positive, evidence) => {
        if (positive) descend(group, evidence, depth, false);
        else api.mark(group, STATUS.negative, "プールまたは個別測定の陰性判定", evidence);
      });
    }

    function descend(group, evidence, depth, inferred) {
      if (group.length === 1) {
        api.mark(group, STATUS.defective, inferred ? "陽性の親と陰性の左半分から推論" : "個別測定の陽性判定", evidence);
        return;
      }
      const middle = Math.floor(group.length / 2);
      const left = group.slice(0, middle);
      const right = group.slice(middle);
      if (!ideal) {
        measure(left, evidence, depth + 1, "左半分");
        measure(right, evidence, depth + 1, "右半分");
        return;
      }
      api.request(left, { dependencies: evidence, depth: depth + 1, rework: true, label: "左半分" }, (positive, proof) => {
        if (positive) {
          descend(left, proof, depth + 1, false);
          // A positive left child tells us nothing about the right child.
          measure(right, proof, depth + 1, "右半分");
        } else {
          api.mark(left, STATUS.negative, "左半分の陰性判定", proof);
          const inference = [...evidence, ...proof];
          api.note(right, "親が陽性かつ左が陰性のため、右の陽性を推論", inference, depth + 1);
          descend(right, inference, depth + 1, true);
        }
      });
    }

    for (const group of factory.partition(ids, size)) measure(group, [], 0, group.length === 1 ? "個別検査" : "一次プール");
  }

  function hwang(api, ids, capacity, knownDefectives, priorRate) {
    const known = knownDefectives !== null;
    const maxPowerOfTwo = 2 ** Math.floor(Math.log2(capacity));
    let defectivesLeft = knownDefectives;
    let head = 0;
    let sampledThrough = 0;

    function requestRange(start, end, options, done) {
      const retestSamples = Math.max(0, Math.min(sampledThrough, end) - start);
      sampledThrough = Math.max(sampledThrough, end);
      api.request(ids.slice(start, end), { ...options, retestSamples }, done);
    }

    function locateFirst(start, end, evidence, depth, selection, inferred) {
      if (end - start === 1) {
        const reason = inferred ? "陽性の範囲が1個に絞れたため不良と推論" : "個別測定の陽性判定";
        api.mark(ids.slice(start, end), STATUS.defective, reason, evidence);
        // Everything to the right of the first defective remains in the search.
        head = end;
        if (known) defectivesLeft--;
        next(evidence);
        return;
      }
      const middle = (start + end) / 2;
      requestRange(start, middle, { label: "左半分", depth, dependencies: evidence, selection }, (positive, proof) => {
        if (positive) {
          locateFirst(start, middle, proof, depth + 1, selection, false);
        } else {
          api.mark(ids.slice(start, middle), STATUS.negative, "左半分の陰性判定", proof);
          const inference = [...evidence, ...proof];
          api.note(ids.slice(middle, end), "親が陽性かつ左が陰性のため、右の陽性を推論", inference, depth);
          locateFirst(middle, end, inference, depth + 1, selection, true);
        }
      });
    }

    function next(dependencies = []) {
      const remaining = ids.length - head;
      if (remaining === 0) return;
      const count = known ? defectivesLeft : Math.max(1, Math.ceil(remaining * priorRate));
      if (known && (count === 0 || count === remaining)) {
        const good = count === 0;
        const items = ids.slice(head);
        const reason = good ? "残りの不良数が0個のため、残る製品の陰性を推論" : "残りの製品数と不良数が等しいため、全てを不良と推論";
        api.mark(items, good ? STATUS.negative : STATUS.defective, reason, dependencies);
        api.note(items, reason, dependencies, 0);
        return;
      }
      if (remaining <= 2 * count - 2) {
        const firstNew = Math.max(head, sampledThrough);
        const selection = { remaining, count, known, size: 1, individual: true };
        individual(api, ids.slice(head, firstNew), { dependencies, rework: true, selection });
        individual(api, ids.slice(firstNew), { dependencies, selection });
        return;
      }
      const exponent = Math.floor(Math.log2((remaining - count + 1) / count));
      const size = Math.min(maxPowerOfTwo, 2 ** exponent);
      const end = head + size;
      const selection = { remaining, count, known, size, individual: false };
      if (known && remaining - size < count) {
        api.note(ids.slice(head, end), "既知の残り不良数から選んだプールの陽性を推論", dependencies, 0);
        locateFirst(head, end, dependencies, 1, selection, true);
        return;
      }
      requestRange(head, end, { label: size === 1 ? "個別検査" : "次のプール", dependencies, selection }, (positive, evidence) => {
        if (positive) {
          locateFirst(head, end, evidence, 1, selection, false);
        } else {
          api.mark(ids.slice(head, end), STATUS.negative, "選んだプールの陰性判定", evidence);
          head = end;
          next(evidence);
        }
      });
    }

    next();
  }

  function makeDesign(ids, size, type, seed) {
    const rows = [];
    function add(items, label) {
      rows.push({ items, label });
    }
    if (size === 1) {
      for (const id of ids) add([id], `個別 ${id + 1}`);
    } else if (type === "matrix") {
      let block = 0;
      for (const tile of factory.partition(ids, size * size)) {
        block++;
        const seen = new Set();
        function addUnique(items, label) {
          const key = items.join(",");
          if (seen.has(key)) return;
          seen.add(key);
          add(items, `区画${block} ${label}`);
        }
        const lines = factory.partition(tile, size);
        lines.forEach((items, row) => addUnique(items, `行${row + 1}`));
        for (let column = 0; column < Math.min(size, tile.length); column++) {
          const items = [];
          for (let offset = column; offset < tile.length; offset += size) items.push(tile[offset]);
          addUnique(items, `列${column + 1}`);
        }
      }
    } else {
      for (let pass = 0; pass < configModule.assumptions.randomPasses; pass++) {
        const shuffled = ids.slice();
        const passSeed = factory.mixSeed(seed, pass + 0x16cd1caf);
        for (let index = shuffled.length - 1; index > 0; index--) {
          const swap = Math.floor(factory.randomAt(passSeed, index) * (index + 1));
          [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
        }
        factory.partition(shuffled, size).forEach((items, row) => {
          add(items.sort((a, b) => a - b), `割当${pass + 1} 群${row + 1}`);
        });
      }
    }
    return rows;
  }

  function decode(rows, outcomes, count, ideal, decoder) {
    const covered = new Uint8Array(count);
    const excludedBy = new Int32Array(count).fill(-1);
    const definiteBy = new Int32Array(count).fill(-1);
    const directBy = new Int32Array(count).fill(-1);
    const directVotes = new Int8Array(count);
    const positiveBy = new Int32Array(count).fill(-1);
    const residualCounts = new Int32Array(rows.length).fill(-1);
    for (let row = 0; row < rows.length; row++) {
      const result = outcomes[row];
      if (result === -1) continue;
      const { items } = rows[row];
      for (const id of items) {
        covered[id] = 1;
        if (result === 1 && positiveBy[id] < 0) positiveBy[id] = row;
        if (result === 0 && ideal && excludedBy[id] < 0) excludedBy[id] = row;
        if (items.length === 1) {
          directBy[id] = row;
          directVotes[id] += result === 1 ? 1 : -1;
        }
      }
    }
    if (ideal) {
      for (let row = 0; row < rows.length; row++) {
        if (outcomes[row] !== 1) continue;
        let residual = 0;
        let possible;
        for (const id of rows[row].items) {
          if (excludedBy[id] !== -1) continue;
          residual++;
          possible = id;
        }
        residualCounts[row] = residual;
        if (residual === 1 && (decoder === "dd" || rows[row].items.length === 1) && definiteBy[possible] < 0) {
          definiteBy[possible] = row;
        }
      }
    }
    return { covered, excludedBy, definiteBy, directBy, directVotes, positiveBy, residualCounts, ideal, decoder };
  }

  function nonAdaptive(api, rows, count, ideal, decoder, verify) {
    const outcomes = new Int8Array(rows.length).fill(-1);
    let remaining = rows.length;
    let stage = 0;
    function publish(confirmed) {
      const evidence = decode(rows, outcomes, count, ideal, decoder);
      const candidates = [];
      const extra = [];
      for (let id = 0; id < count; id++) {
        if (evidence.directVotes[id]) {
          api.mark([id], evidence.directVotes[id] > 0 ? STATUS.defective : STATUS.negative, "個別の行の判定");
        } else if (evidence.excludedBy[id] !== -1) {
          api.mark([id], STATUS.negative, "陰性プールに含まれるため除外");
        } else if (evidence.definiteBy[id] !== -1) {
          api.mark([id], STATUS.defective, "陽性プールに残る候補が1個");
        } else {
          if (evidence.positiveBy[id] !== -1 && evidence.excludedBy[id] === -1) candidates.push(id);
          extra.push(id);
        }
      }
      api.matrixResult(evidence, outcomes, extra.length);
      api.mark(candidates, STATUS.candidate, ideal ? "陰性の証拠がない陽性プール内の候補" : "陽性プール内の追加検査候補");
      if (verify && confirmed) {
        individual(api, extra, { dependencies: [{ stage, label: "初回の全プール" }], depth: 1, rework: true });
      }
    }

    rows.forEach(({ items, label }, row) => {
      api.request(items, { label }, (positive, evidence) => {
        stage = Math.max(stage, evidence[0].stage);
        outcomes[row] = Number(positive);
        api.matrixRow(row);
        remaining--;
        if (!remaining) publish(true);
      });
    });
    return () => {
      if (remaining) publish(false);
    };
  }

  function startPlan(api, method, ids, size, rows, { ideal, verify, knownDefectives, priorRate }) {
    if (method.design) return nonAdaptive(api, rows, ids.length, ideal, method.decoder, verify);
    if (method.id === "individual") individual(api, ids);
    if (method.id === "dorfman") dorfman(api, ids, size);
    if (method.id === "binary") binary(api, ids, size, ideal);
    if (method.hwang) hwang(api, ids, size, knownDefectives, priorRate);
    return () => {};
  }

  const api = { STATUS, decode, makeDesign, methodAvailable, methodById, methods, startPlan };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingAlgorithms = api;
})(
  typeof module === "object" && module.exports ? require("./config.js") : globalThis.GroupTestingConfig,
  typeof module === "object" && module.exports ? require("./factory.js") : globalThis.GroupTestingFactory,
);
