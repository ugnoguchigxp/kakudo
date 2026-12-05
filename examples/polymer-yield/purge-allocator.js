const polymerPurgeAllocator = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  /**
   * 最小費用最大流 (SPFA / Bellman-Ford 最短増加路) によるパージ樹脂割当ソルバー。
   * 制約:
   * - 異種樹脂混入禁止 (areResinsCompatible)
   * - 色透過・外観制約（内部充填専用かつ外壁厚要件、または暗色受入可否）
   * - 時間整合性（パージ発生時刻が対象造形ジョブの完了以前、あるいは事前バッファ利用可）
   * - 機械的特性要件（強度低下許容かつ安全認証不要）
   * - プリンター・スライサーの「Flush into infill」対応能力
   * - ダミー廃棄移転品 (isDummyPurgeObject / demand <= 0) は新品削減として計上禁止
   */
  function checkCompatibility(purgeEvent, targetJob) {
    const reasons = [];

    if (!schema.areResinsCompatible(purgeEvent.resin, targetJob.resin)) {
      reasons.push(`異種材料混入禁止 (${purgeEvent.resin} → ${targetJob.resin})`);
    }
    if (purgeEvent.safetyVerified === false || targetJob.safetyCritical === true) {
      reasons.push("安全性・強度保証対象のため混合不可");
    }
    if (!targetJob.supportsFlushIntoInfill) {
      reasons.push("プリンター/スライサーがパージ充填転用非対応");
    }
    if (Number(targetJob.demandQty ?? 0) <= 0 || targetJob.isDummyPurgeObject) {
      reasons.push("既存需要製品ではない（不要品造形による廃棄移転を禁止）");
    }
    if (Number(targetJob.infillCapacityPerPartG ?? 0) <= 0) {
      reasons.push("内部充填受入容量なし");
    }
    if (
      targetJob.minMechanicalRetentionPct != null &&
      Number(purgeEvent.expectedRetentionPct ?? 92) < Number(targetJob.minMechanicalRetentionPct)
    ) {
      reasons.push("機械的特性要件未達");
    }
    if (
      targetJob.lightColorShellOnly &&
      !targetJob.allowDarkInfill &&
      (schema.COLORS[purgeEvent.color]?.lightness ?? 50) < 55 &&
      Number(targetJob.wallLoops ?? 2) < 4
    ) {
      reasons.push("外壁透過による色移りリスク（壁厚不足）");
    }
    if (
      purgeEvent.availableAtMin != null &&
      targetJob.latestWindowEndMin != null &&
      Number(purgeEvent.availableAtMin) > Number(targetJob.latestWindowEndMin)
    ) {
      reasons.push("造形時間窓の不整合");
    }

    return { compatible: reasons.length === 0, reasons };
  }

  function allocatePurgeMinCostFlow(purgeEvents, targetJobs, _options = {}) {
    const scale = 100; // 0.01g 精度の整数流量に変換
    const nPurge = purgeEvents.length;
    const nTarget = targetJobs.length;
    const S = 0;
    const purgeOffset = 1;
    const targetOffset = 1 + nPurge;
    const T = targetOffset + nTarget;
    const numNodes = T + 1;

    const graph = Array.from({ length: numNodes }, () => []);
    function addEdge(u, v, cap, cost, meta = null) {
      const fwd = { to: v, rev: graph[v].length, cap, initCap: cap, cost, meta };
      const bwd = { to: u, rev: graph[u].length, cap: 0, initCap: 0, cost: -cost, meta: null };
      graph[u].push(fwd);
      graph[v].push(bwd);
      return fwd;
    }

    const totalAvailableG = purgeEvents.reduce((s, e) => s + Math.max(0, Number(e.availablePurgeG ?? 0)), 0);
    for (let i = 0; i < nPurge; i += 1) {
      const cap = Math.round(Math.max(0, Number(purgeEvents[i].availablePurgeG ?? 0)) * scale);
      addEdge(S, purgeOffset + i, cap, 0);
    }

    const targetCapacitiesG = targetJobs.map((job) => {
      if (job.isDummyPurgeObject || Number(job.demandQty ?? 0) <= 0) return 0;
      return Math.max(0, Number(job.demandQty)) * Math.max(0, Number(job.infillCapacityPerPartG ?? 0));
    });

    for (let j = 0; j < nTarget; j += 1) {
      const cap = Math.round(targetCapacitiesG[j] * scale);
      addEdge(targetOffset + j, T, cap, 0);
    }

    const flowEdges = [];
    const rejectedPairs = [];

    for (let i = 0; i < nPurge; i += 1) {
      const ev = purgeEvents[i];
      for (let j = 0; j < nTarget; j += 1) {
        const job = targetJobs[j];
        const compat = checkCompatibility(ev, job);
        if (!compat.compatible) {
          rejectedPairs.push({ purgeId: ev.id, targetId: job.id, reasons: compat.reasons });
          continue;
        }
        const edgeCap = Math.round(
          Math.min(Math.max(0, Number(ev.availablePurgeG ?? 0)), targetCapacitiesG[j]) * scale
        );
        if (edgeCap <= 0) continue;

        // 費用設定: 同じ色・同じ設備であれば最小コスト（優先割当）、異色や移送ありは微コスト増
        const sameColor = ev.color === job.color;
        const samePrinter = ev.printerId && job.printerId && ev.printerId === job.printerId;
        const cost = 10 - (sameColor ? 5 : 0) - (samePrinter ? 3 : 0);
        const edge = addEdge(purgeOffset + i, targetOffset + j, edgeCap, cost, {
          purgeIndex: i,
          targetIndex: j,
          purgeId: ev.id,
          targetId: job.id,
        });
        flowEdges.push(edge);
      }
    }

    // SPFA による最小費用最大流
    const INF = 1e15;
    while (true) {
      const dist = new Array(numNodes).fill(INF);
      const inQueue = new Array(numNodes).fill(false);
      const prevNode = new Array(numNodes).fill(-1);
      const prevEdge = new Array(numNodes).fill(-1);
      const queue = [S];
      dist[S] = 0;
      inQueue[S] = true;

      for (let head = 0; head < queue.length; head += 1) {
        const u = queue[head];
        inQueue[u] = false;
        const adj = graph[u];
        for (let idx = 0; idx < adj.length; idx += 1) {
          const e = adj[idx];
          if (e.cap > 0 && dist[u] + e.cost < dist[e.to]) {
            dist[e.to] = dist[u] + e.cost;
            prevNode[e.to] = u;
            prevEdge[e.to] = idx;
            if (!inQueue[e.to]) {
              queue.push(e.to);
              inQueue[e.to] = true;
            }
          }
        }
      }

      if (!Number.isFinite(dist[T]) || dist[T] >= INF) break;

      let add = Infinity;
      for (let v = T; v !== S; v = prevNode[v]) {
        const u = prevNode[v];
        const e = graph[u][prevEdge[v]];
        if (e.cap < add) add = e.cap;
      }
      for (let v = T; v !== S; v = prevNode[v]) {
        const u = prevNode[v];
        const e = graph[u][prevEdge[v]];
        e.cap -= add;
        graph[v][e.rev].cap += add;
      }
    }

    const allocations = [];
    const targetAssignedG = new Array(nTarget).fill(0);
    const purgeAllocatedG = new Array(nPurge).fill(0);
    let totalRedirectedG = 0;

    for (const edge of flowEdges) {
      const sent = (edge.initCap - edge.cap) / scale;
      if (sent > 1e-6) {
        const { purgeIndex, targetIndex, purgeId, targetId } = edge.meta;
        allocations.push({
          purgeId,
          targetId,
          resin: purgeEvents[purgeIndex].resin,
          fromColor: purgeEvents[purgeIndex].color,
          toColor: targetJobs[targetIndex].color,
          amountG: schema.round(sent, 2),
        });
        targetAssignedG[targetIndex] += sent;
        purgeAllocatedG[purgeIndex] += sent;
        totalRedirectedG += sent;
      }
    }

    // 不要品への廃棄移転試行があった場合でも、削減量には計上しない
    const dummyAttemptsG = targetJobs
      .filter((j) => j.isDummyPurgeObject || Number(j.demandQty ?? 0) <= 0)
      .reduce((s, j) => s + Math.max(0, Number(j.requestedDummyG ?? 0)), 0);

    return {
      totalAvailablePurgeG: schema.round(totalAvailableG, 2),
      totalRedirectedToInfillG: schema.round(totalRedirectedG, 2),
      virginReductionG: schema.round(totalRedirectedG, 2), // 既存需要製品への転用のみ計上
      remainingDischargedPurgeG: schema.round(Math.max(0, totalAvailableG - totalRedirectedG), 2),
      blockedWasteTransferG: schema.round(dummyAttemptsG, 2),
      allocations,
      targetSummary: targetJobs.map((j, idx) => ({
        id: j.id,
        name: j.name,
        maxCapacityG: schema.round(targetCapacitiesG[idx], 2),
        assignedG: schema.round(targetAssignedG[idx], 2),
        withinCapacity: targetAssignedG[idx] <= targetCapacitiesG[idx] + 1e-6,
      })),
      rejectedPairs,
    };
  }

  return {
    checkCompatibility,
    allocatePurgeMinCostFlow,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerPurgeAllocator;
else globalThis.polymerPurgeAllocator = polymerPurgeAllocator;
