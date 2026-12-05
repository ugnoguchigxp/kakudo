const polymerSequenceOptimizer = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  /**
   * 樹脂×色の非対称切替パージ量行列(g)と切替所要時間行列(分)を生成する。
   * - 同一樹脂・同一色: 0g / 0分
   * - 濃色→淡色（黒→白）は淡色→濃色（白→黒）より大幅に大きなパージ量が必要
   * - 異種樹脂（PLA↔PETG↔ABS）は洗浄パージ＋ノズル温度安定時間が必要
   */
  function createDefaultChangeoverMatrices(overrides = {}) {
    const blackToWhiteG = Number(overrides.blackToWhiteG ?? 105);
    const whiteToBlackG = Number(overrides.whiteToBlackG ?? 18);
    const crossResinBaseG = Number(overrides.crossResinBaseG ?? 135);

    const states = [];
    for (const resin of ["PLA", "PETG", "ABS"]) {
      for (const color of schema.COLOR_ORDER) {
        states.push(schema.stateKey(resin, color));
      }
    }

    const purgeG = {};
    const timeMin = {};

    for (const fromKey of states) {
      purgeG[fromKey] = {};
      timeMin[fromKey] = {};
      const from = schema.parseStateKey(fromKey);
      const fromL = schema.COLORS[from.color]?.lightness ?? 50;
      const fromResin = schema.RESINS[from.resin];

      for (const toKey of states) {
        if (fromKey === toKey) {
          purgeG[fromKey][toKey] = 0;
          timeMin[fromKey][toKey] = 0;
          continue;
        }
        const to = schema.parseStateKey(toKey);
        const toL = schema.COLORS[to.color]?.lightness ?? 50;
        const toResin = schema.RESINS[to.resin];

        const diffL = toL - fromL; // >0 なら暗→明（洗い流し困難）, <0 なら明→暗
        const maxSpan = 84; // white(96) - black(12)
        let colorPurge;
        if (diffL > 0) {
          // 暗色から明色への切り替え（高コスト）
          colorPurge = 22 + ((blackToWhiteG - 22) * diffL) / maxSpan;
        } else if (diffL < 0) {
          // 明色から暗色への切り替え（低コスト）
          colorPurge = 12 + ((whiteToBlackG - 12) * (-diffL)) / maxSpan;
        } else {
          colorPurge = 35;
        }
        // 同色相外の色違い（赤↔シアン等）には色相転移補正
        if (from.color !== to.color && Math.abs(diffL) < 25) {
          colorPurge += 20;
        }

        const sameResin = from.resin === to.resin;
        const resinPenaltyG = sameResin ? 0 : crossResinBaseG + Math.abs(toResin.nozzleTempC - fromResin.nozzleTempC) * 0.4;
        const g = Math.round((colorPurge + resinPenaltyG) * 10) / 10;
        const t = Math.round((2.5 + g * 0.08 + (sameResin ? 0 : 7.5)) * 10) / 10;

        purgeG[fromKey][toKey] = g;
        timeMin[fromKey][toKey] = t;
      }
    }

    return { states, purgeG, timeMin };
  }

  function transitionCost(fromState, toState, matrices) {
    if (!fromState || !toState || fromState === toState) return { purgeG: 0, timeMin: 0 };
    const g = matrices.purgeG?.[fromState]?.[toState];
    const t = matrices.timeMin?.[fromState]?.[toState];
    if (typeof g === "number" && typeof t === "number") {
      return { purgeG: g, timeMin: t };
    }
    // 未登録状態ペアの安全なフォールバック
    const a = schema.parseStateKey(fromState);
    const b = schema.parseStateKey(toState);
    if (a.resin !== b.resin) return { purgeG: 145, timeMin: 18 };
    const la = schema.COLORS[a.color]?.lightness ?? 50;
    const lb = schema.COLORS[b.color]?.lightness ?? 50;
    const fg = lb > la ? 75 : 22;
    return { purgeG: fg, timeMin: 2.5 + fg * 0.08 };
  }

  function evaluateSequence(jobs, order, matrices, options = {}) {
    const initialState = options.initialState ?? (jobs[0]?.stateKey || "PLA:white");
    const endState = options.endState ?? null;
    const deadlinePenaltyPerMin = Number(options.deadlinePenaltyPerMin ?? 2.5);
    const enforceDeadlines = Boolean(options.enforceDeadlines ?? false);

    let currentState = initialState;
    let currentTime = Number(options.startTimeMin ?? 0);
    let totalPurgeG = 0;
    let totalChangeoverMin = 0;
    let totalTardinessMin = 0;
    let maxTardinessMin = 0;
    let lateJobsCount = 0;
    const steps = [];

    for (const idx of order) {
      const job = jobs[idx];
      const { purgeG, timeMin } = transitionCost(currentState, job.stateKey, matrices);
      totalPurgeG += purgeG;
      totalChangeoverMin += timeMin;
      currentTime += timeMin + Number(job.durationMin ?? 60);
      const due = job.dueMin ?? Infinity;
      const tardiness = Number.isFinite(due) ? Math.max(0, currentTime - due) : 0;
      if (tardiness > 0) {
        totalTardinessMin += tardiness;
        if (tardiness > maxTardinessMin) maxTardinessMin = tardiness;
        lateJobsCount += 1;
      }
      steps.push({
        jobId: job.id,
        jobIndex: idx,
        fromState: currentState,
        toState: job.stateKey,
        purgeG,
        changeoverMin: timeMin,
        completionMin: currentTime,
        dueMin: due,
        tardinessMin: tardiness,
      });
      currentState = job.stateKey;
    }

    let endTransition = { purgeG: 0, timeMin: 0 };
    if (endState) {
      endTransition = transitionCost(currentState, endState, matrices);
      totalPurgeG += endTransition.purgeG;
      totalChangeoverMin += endTransition.timeMin;
      currentTime += endTransition.timeMin;
    }

    const feasible = !enforceDeadlines || lateJobsCount === 0;
    const objectiveScore = totalPurgeG + deadlinePenaltyPerMin * totalTardinessMin;

    return {
      order: [...order],
      initialState,
      endState,
      totalPurgeG: schema.round(totalPurgeG, 2),
      totalChangeoverMin: schema.round(totalChangeoverMin, 2),
      completionMin: schema.round(currentTime, 2),
      totalTardinessMin: schema.round(totalTardinessMin, 2),
      maxTardinessMin: schema.round(maxTardinessMin, 2),
      lateJobsCount,
      endTransition,
      feasible,
      objectiveScore,
      steps,
    };
  }

  /**
   * 小規模問題向け厳密全探索 (n <= 8)。Held-Karp との厳密一致検証に使用する。
   */
  function solveBruteForce(jobs, matrices, options = {}) {
    const n = jobs.length;
    if (n === 0) return evaluateSequence(jobs, [], matrices, options);
    if (n > 8) throw new RangeError("solveBruteForce は n <= 8 のみ対応します。");

    const indices = Array.from({ length: n }, (_, i) => i);
    const enforceDeadlines = Boolean(options.enforceDeadlines ?? false);
    const deadlinePenaltyPerMin = Number(options.deadlinePenaltyPerMin ?? 0);
    const initialState = options.initialState ?? jobs[0].stateKey;
    const endState = options.endState ?? null;
    const startTimeMin = Number(options.startTimeMin ?? 0);

    let bestOrder = null;
    let bestScore = Infinity;

    function permute(depth, state, time, cost) {
      if (cost >= bestScore) return;
      if (depth === n) {
        const endCost = endState ? transitionCost(state, endState, matrices).purgeG : 0;
        const total = cost + endCost;
        if (total < bestScore) {
          bestScore = total;
          bestOrder = indices.slice();
        }
        return;
      }
      for (let i = depth; i < n; i += 1) {
        [indices[depth], indices[i]] = [indices[i], indices[depth]];
        const job = jobs[indices[depth]];
        const tr = transitionCost(state, job.stateKey, matrices);
        const nextTime = time + tr.timeMin + Number(job.durationMin ?? 60);
        const due = job.dueMin ?? Infinity;
        const tardy = Number.isFinite(due) ? Math.max(0, nextTime - due) : 0;
        if (!enforceDeadlines || tardy === 0) {
          const stepCost = tr.purgeG + deadlinePenaltyPerMin * tardy;
          permute(depth + 1, job.stateKey, nextTime, cost + stepCost);
        }
        [indices[depth], indices[i]] = [indices[i], indices[depth]];
      }
    }

    permute(0, initialState, startTimeMin, 0);
    if (!bestOrder) {
      // 納期制約が厳しすぎて実行可能解が存在しない場合
      const fallback = evaluateSequence(jobs, Array.from({ length: n }, (_, i) => i), matrices, {
        ...options,
        enforceDeadlines: false,
      });
      return {
        ...fallback,
        feasible: false,
        infeasibleReason: "指定された開始・終了状態および納期制約をすべて満たす製造順序が存在しません。",
        solver: "brute_force",
      };
    }
    return { ...evaluateSequence(jobs, bestOrder, matrices, options), solver: "brute_force" };
  }

  /**
   * Held-Karp 型のビット集合動的計画法による厳密解法 (n <= 14)。
   * 純粋な切替コスト最小化では状態 (mask, last) がマルコフ性を満たし大域最適を保証する。
   */
  function solveHeldKarp(jobs, matrices, options = {}) {
    const n = jobs.length;
    if (n === 0) return evaluateSequence(jobs, [], matrices, options);
    if (n > 14) return solveLocalSearch(jobs, matrices, options);

    const initialState = options.initialState ?? jobs[0].stateKey;
    const endState = options.endState ?? null;
    const startTimeMin = Number(options.startTimeMin ?? 0);
    const enforceDeadlines = Boolean(options.enforceDeadlines ?? false);
    const deadlinePenaltyPerMin = Number(options.deadlinePenaltyPerMin ?? 0);

    // 納期制約が実質ある場合、状態依存で終了時刻が効くため n <= 8 は厳密全探索、9..14 は DP + 局所探索を併用
    const hasFiniteDue = jobs.some((j) => Number.isFinite(j.dueMin));
    if ((enforceDeadlines || deadlinePenaltyPerMin > 0) && hasFiniteDue && n <= 8) {
      const bf = solveBruteForce(jobs, matrices, options);
      return { ...bf, solver: "held_karp_exact" };
    }

    const size = 1 << n;
    const dpCost = Array.from({ length: size }, () => new Float64Array(n).fill(Infinity));
    const dpTime = Array.from({ length: size }, () => new Float64Array(n).fill(Infinity));
    const parent = Array.from({ length: size }, () => new Int16Array(n).fill(-1));

    for (let i = 0; i < n; i += 1) {
      const mask = 1 << i;
      const tr = transitionCost(initialState, jobs[i].stateKey, matrices);
      const t = startTimeMin + tr.timeMin + Number(jobs[i].durationMin ?? 60);
      const due = jobs[i].dueMin ?? Infinity;
      const tardy = Number.isFinite(due) ? Math.max(0, t - due) : 0;
      if (!enforceDeadlines || tardy === 0) {
        dpCost[mask][i] = tr.purgeG + deadlinePenaltyPerMin * tardy;
        dpTime[mask][i] = t;
      }
    }

    for (let mask = 1; mask < size; mask += 1) {
      for (let last = 0; last < n; last += 1) {
        if (!(mask & (1 << last))) continue;
        const baseCost = dpCost[mask][last];
        if (!Number.isFinite(baseCost)) continue;
        const baseTime = dpTime[mask][last];
        const lastState = jobs[last].stateKey;

        for (let next = 0; next < n; next += 1) {
          if (mask & (1 << next)) continue;
          const tr = transitionCost(lastState, jobs[next].stateKey, matrices);
          const nextTime = baseTime + tr.timeMin + Number(jobs[next].durationMin ?? 60);
          const due = jobs[next].dueMin ?? Infinity;
          const tardy = Number.isFinite(due) ? Math.max(0, nextTime - due) : 0;
          if (enforceDeadlines && tardy > 0) continue;

          const nextCost = baseCost + tr.purgeG + deadlinePenaltyPerMin * tardy;
          const nextMask = mask | (1 << next);
          if (nextCost < dpCost[nextMask][next]) {
            dpCost[nextMask][next] = nextCost;
            dpTime[nextMask][next] = nextTime;
            parent[nextMask][next] = last;
          }
        }
      }
    }

    const fullMask = size - 1;
    let bestLast = -1;
    let bestTotal = Infinity;
    for (let last = 0; last < n; last += 1) {
      if (!Number.isFinite(dpCost[fullMask][last])) continue;
      const endPurge = endState ? transitionCost(jobs[last].stateKey, endState, matrices).purgeG : 0;
      const cand = dpCost[fullMask][last] + endPurge;
      if (cand < bestTotal) {
        bestTotal = cand;
        bestLast = last;
      }
    }

    if (bestLast === -1) {
      const fallback = solveLocalSearch(jobs, matrices, { ...options, enforceDeadlines: false });
      return {
        ...fallback,
        feasible: false,
        infeasibleReason: "すべてのジョブを納期内に完了できる製造順序が見つかりません。",
        solver: "held_karp",
      };
    }

    const order = [];
    let curMask = fullMask;
    let cur = bestLast;
    while (cur !== -1) {
      order.push(cur);
      const prev = parent[curMask][cur];
      curMask ^= 1 << cur;
      cur = prev;
    }
    order.reverse();

    return { ...evaluateSequence(jobs, order, matrices, options), solver: "held_karp" };
  }

  /**
   * 大規模問題向け 2-opt / Or-opt 局所探索。
   */
  function solveLocalSearch(jobs, matrices, options = {}) {
    const n = jobs.length;
    if (n === 0) return evaluateSequence(jobs, [], matrices, options);
    const initialState = options.initialState ?? jobs[0].stateKey;

    // 複数開始解（FIFO, 納期順, 最寄法）から探索
    const seeds = [
      Array.from({ length: n }, (_, i) => i),
      Array.from({ length: n }, (_, i) => i).sort((a, b) => (jobs[a].dueMin ?? Infinity) - (jobs[b].dueMin ?? Infinity)),
    ];

    // Nearest-neighbor seed
    const nn = [];
    const used = new Set();
    let curState = initialState;
    while (nn.length < n) {
      let bestIdx = -1;
      let bestCost = Infinity;
      for (let i = 0; i < n; i += 1) {
        if (used.has(i)) continue;
        const c = transitionCost(curState, jobs[i].stateKey, matrices).purgeG;
        if (c < bestCost) {
          bestCost = c;
          bestIdx = i;
        }
      }
      used.add(bestIdx);
      nn.push(bestIdx);
      curState = jobs[bestIdx].stateKey;
    }
    seeds.push(nn);

    let globalBest = null;
    for (const seedOrder of seeds) {
      let current = seedOrder.slice();
      let currentEval = evaluateSequence(jobs, current, matrices, options);
      let improved = true;
      let iter = 0;

      while (improved && iter < 80) {
        improved = false;
        iter += 1;

        // Or-opt (単一要素の移動) & 2-opt (部分反転)
        for (let i = 0; i < n; i += 1) {
          for (let j = 0; j < n; j += 1) {
            if (i === j) continue;
            const cand = current.slice();
            const [item] = cand.splice(i, 1);
            cand.splice(j, 0, item);
            const ev = evaluateSequence(jobs, cand, matrices, options);
            const betterFeasibility = !currentEval.feasible && ev.feasible;
            const sameFeasibility = currentEval.feasible === ev.feasible;
            if (betterFeasibility || (sameFeasibility && ev.objectiveScore + 1e-6 < currentEval.objectiveScore)) {
              current = cand;
              currentEval = ev;
              improved = true;
            }
          }
        }
      }

      if (
        !globalBest ||
        (!globalBest.feasible && currentEval.feasible) ||
        (globalBest.feasible === currentEval.feasible && currentEval.objectiveScore < globalBest.objectiveScore)
      ) {
        globalBest = currentEval;
      }
    }

    return { ...globalBest, solver: "local_search" };
  }

  /**
   * 5つの製造順序決定方式を同一条件で比較する:
   * 1. 受注順 (fifo)
   * 2. 同色まとめ (group_color)
   * 3. 明るい色→暗い色 (light_to_dark)
   * 4. 切替行列に基づく最適順序 (matrix_optimal)
   * 5. 納期・在庫・設備制約を含めた最適順序 (constrained_optimal)
   */
  function compareSequenceStrategies(jobs, matrices, options = {}) {
    const n = jobs.length;
    const baseOpts = {
      initialState: options.initialState,
      endState: options.endState,
      startTimeMin: options.startTimeMin ?? 0,
    };

    // 1. 受注順
    const fifoOrder = Array.from({ length: n }, (_, i) => i);
    const fifo = {
      id: "fifo",
      label: "1. 受注順 (FIFO)",
      ...evaluateSequence(jobs, fifoOrder, matrices, { ...baseOpts, deadlinePenaltyPerMin: 0 }),
    };

    // 2. 同色（同樹脂×同色）まとめ
    const groupedOrder = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const ka = jobs[a].stateKey;
      const kb = jobs[b].stateKey;
      return ka === kb ? a - b : ka.localeCompare(kb);
    });
    const groupColor = {
      id: "group_color",
      label: "2. 同色・同材質まとめ",
      ...evaluateSequence(jobs, groupedOrder, matrices, { ...baseOpts, deadlinePenaltyPerMin: 0 }),
    };

    // 3. 明るい色から暗い色へ（樹脂別にまとめて明度降順）
    const lightToDarkOrder = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const sa = schema.parseStateKey(jobs[a].stateKey);
      const sb = schema.parseStateKey(jobs[b].stateKey);
      if (sa.resin !== sb.resin) return sa.resin.localeCompare(sb.resin);
      const la = schema.COLORS[sa.color]?.lightness ?? 50;
      const lb = schema.COLORS[sb.color]?.lightness ?? 50;
      return lb - la || a - b;
    });
    const lightToDark = {
      id: "light_to_dark",
      label: "3. 明るい色→暗い色",
      ...evaluateSequence(jobs, lightToDarkOrder, matrices, { ...baseOpts, deadlinePenaltyPerMin: 0 }),
    };

    // 4. 切替コスト行列のみを最小化する最適順序
    const matrixSolver = n <= 14 ? solveHeldKarp : solveLocalSearch;
    const matrixOptimal = {
      id: "matrix_optimal",
      label: "4. 切替コスト行列最適",
      ...matrixSolver(jobs, matrices, {
        ...baseOpts,
        enforceDeadlines: false,
        deadlinePenaltyPerMin: 0,
      }),
    };

    // 5. 納期・設備・開始終了制約を含めた最適順序
    const constrainedOptimal = {
      id: "constrained_optimal",
      label: "5. 納期・設備制約付き最適",
      ...matrixSolver(jobs, matrices, {
        ...baseOpts,
        enforceDeadlines: Boolean(options.strictDeadlines ?? false),
        deadlinePenaltyPerMin: Number(options.deadlinePenaltyPerMin ?? 3.5),
      }),
    };

    return {
      strategies: [fifo, groupColor, lightToDark, matrixOptimal, constrainedOptimal],
      byId: { fifo, group_color: groupColor, light_to_dark: lightToDark, matrix_optimal: matrixOptimal, constrained_optimal: constrainedOptimal },
    };
  }

  /**
   * 多色製品内の層ごとの材料切り替え問題（単色ジョブ間切替とは別問題）。
   * スライサー出力の層別材料リスト (layerSequence) の Z 層順序は絶対に維持し、
   * 物理的に不可能な層順序変更を行わない。
   * 同色層の連続通過（層内開始色を前層終了色に合わせる）およびバッチ集約による按分を評価する。
   */
  function analyzeMultiColorLayers(product, batchSize, matrices) {
    const layers = product.layerSequence || [];
    const qty = Math.max(1, Math.round(batchSize || 1));
    const singleFlushG = Number(product.singleSwitchFlushG ?? 14);
    const towerPerLayerG = Number(product.towerPerLayerG ?? 0.45);

    if (layers.length === 0) {
      return {
        validZOrder: true,
        layerCount: 0,
        naiveSwitchesPerBatch: 0,
        optimizedSwitchesPerBatch: 0,
        naivePurgePerPartG: 0,
        optimizedPurgePerPartG: 0,
        towerPerPartG: 0,
        optimizedLayerPlan: [],
      };
    }

    // 単純順序（各層で固定パレット順に出力）
    let naiveSwitches = 0;
    let naivePurgeG = 0;
    let prevNaive = layers[0].materials[0];

    // Z層順序を維持したまま、各層内の材料順のみを前層最終色と一致させる最適化
    let optSwitches = 0;
    let optPurgeG = 0;
    let prevOpt = layers[0].materials[0];
    const optimizedLayerPlan = [];

    for (let z = 0; z < layers.length; z += 1) {
      const layer = layers[z];
      const mats = [...new Set(layer.materials)]; // 1層内は同色領域をまとめて造形

      // 単純側
      for (const m of mats) {
        if (m !== prevNaive) {
          naiveSwitches += 1;
          naivePurgeG += Math.max(singleFlushG, transitionCost(prevNaive, m, matrices).purgeG * 0.28);
          prevNaive = m;
        }
      }

      // 最適化側: Z層 z は絶対に動かさず、この層に含まれる色集合の訪問順のみを調整
      let orderedMats;
      if (mats.length <= 1) {
        orderedMats = mats;
      } else if (mats.includes(prevOpt)) {
        // 前層の最終色を先頭に置くことで層境界のパージをゼロにする
        orderedMats = [prevOpt, ...mats.filter((m) => m !== prevOpt)];
      } else {
        // 先頭色を最小切替コストで選択
        let bestFirst = mats[0];
        let bestCost = Infinity;
        for (const cand of mats) {
          const c = transitionCost(prevOpt, cand, matrices).purgeG;
          if (c < bestCost) {
            bestCost = c;
            bestFirst = cand;
          }
        }
        orderedMats = [bestFirst, ...mats.filter((m) => m !== bestFirst)];
      }

      for (const m of orderedMats) {
        if (m !== prevOpt) {
          optSwitches += 1;
          optPurgeG += Math.max(singleFlushG, transitionCost(prevOpt, m, matrices).purgeG * 0.28);
          prevOpt = m;
        }
      }

      optimizedLayerPlan.push({
        layerIndex: layer.z ?? z + 1,
        originalOrder: mats,
        optimizedOrder: orderedMats,
      });
    }

    const totalTowerG = layers.length * towerPerLayerG;
    // 1バッチ内に qty 個並べることで、層ごとの色切替パージとタワーが 1/qty に按分される
    return {
      validZOrder: true, // Z 層は必ず 1..L の昇順で保持
      batchSize: qty,
      layerCount: layers.length,
      naiveSwitchesPerBatch: naiveSwitches,
      optimizedSwitchesPerBatch: optSwitches,
      naivePurgeTotalBatchG: schema.round(naivePurgeG + totalTowerG, 2),
      optimizedPurgeTotalBatchG: schema.round(optPurgeG + totalTowerG, 2),
      naivePurgePerPartG: schema.round((naivePurgeG + totalTowerG) / 1, 2),
      optimizedPurgePerPartG: schema.round((optPurgeG + totalTowerG) / qty, 2),
      towerPerBatchG: schema.round(totalTowerG, 2),
      optimizedLayerPlan,
    };
  }

  return {
    createDefaultChangeoverMatrices,
    transitionCost,
    evaluateSequence,
    solveBruteForce,
    solveHeldKarp,
    solveLocalSearch,
    compareSequenceStrategies,
    analyzeMultiColorLayers,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerSequenceOptimizer;
else globalThis.polymerSequenceOptimizer = polymerSequenceOptimizer;
