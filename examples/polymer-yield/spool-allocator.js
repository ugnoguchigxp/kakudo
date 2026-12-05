const polymerSpoolAllocator = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  function isSpoolUsable(spool, job, printer, currentDate = "2026-12-05") {
    if (spool.resin !== job.resin || spool.color !== job.color) {
      return { ok: false, reason: "樹脂種類・色の不一致" };
    }
    if (spool.remainingG <= 0) {
      return { ok: false, reason: "残量ゼロ" };
    }
    if (spool.expiresOn && spool.expiresOn < currentDate) {
      return { ok: false, reason: `使用期限切れ (${spool.expiresOn})` };
    }
    const maxMoist = schema.RESINS[job.resin]?.maxSafeMoisturePct ?? 0.08;
    if (spool.moisturePct != null && spool.moisturePct > maxMoist && !spool.isDried) {
      return { ok: false, reason: `吸湿超過 (${spool.moisturePct}% > ${maxMoist}%) 要乾燥` };
    }
    if (Array.isArray(spool.compatiblePrinters) && spool.compatiblePrinters.length > 0) {
      if (!spool.compatiblePrinters.includes(printer.id)) {
        return { ok: false, reason: `プリンター ${printer.id} 非対応スプール` };
      }
    }
    return { ok: true, reason: null };
  }

  /**
   * 残存重量が少ないフィラメントスプールを優先消費してジョブへ割り当てる。
   * - canMidSwap === false: 単一スプールで全必要量(>= requiredG)を賄えるスプールのみ許可。
   * - canMidSwap === true: 複数スプール連結を許可し、交換回数分の追加パージ・作業時間・失敗リスクを加算。
   * - 材料残量不足は厳密に infeasible と判定する。
   */
  function allocateSpools(jobs, spools, printers, options = {}) {
    const currentDate = options.currentDate ?? "2026-12-05";
    const swapPurgeG = Number(options.swapPurgeG ?? 14);
    const swapTimeMin = Number(options.swapTimeMin ?? 6);
    const swapFailureRisk = Number(options.swapFailureRisk ?? 0.025);
    const strategy = options.strategy ?? "remnant_first"; // "remnant_first" | "fresh_first"

    const printerById = Object.fromEntries(printers.map((p) => [p.id, p]));
    const workingSpools = spools.map((s) => ({
      ...s,
      initialG: Number(s.remainingG),
      remainingG: Number(s.remainingG),
    }));

    const assignments = [];
    const unfulfilled = [];
    let totalSwapCount = 0;
    let totalSwapPurgeG = 0;
    let totalSwapTimeMin = 0;
    let maxAddedRisk = 0;
    let totalMaterialCostYen = 0;

    // 制約が厳しいジョブ（途中交換不可プリンター向けや大重量）から先に確保
    const sortedJobs = [...jobs].sort((a, b) => {
      const pa = printerById[a.printerId]?.canMidSwap ? 1 : 0;
      const pb = printerById[b.printerId]?.canMidSwap ? 1 : 0;
      if (pa !== pb) return pa - pb;
      return Number(b.requiredG) - Number(a.requiredG);
    });

    for (const job of sortedJobs) {
      const printer = printerById[job.printerId] || printers[0];
      const requiredG = Math.max(0, Number(job.requiredG ?? 0));
      const usable = workingSpools.filter((s) => isSpoolUsable(s, job, printer, currentDate).ok);

      if (!printer.canMidSwap) {
        // 途中交換不可: 単一スプールで requiredG を満たすもののみ候補
        const singleCandidates = usable
          .filter((s) => s.remainingG + 1e-6 >= requiredG)
          .sort((a, b) =>
            strategy === "remnant_first" ? a.remainingG - b.remainingG : b.remainingG - a.remainingG
          );

        if (singleCandidates.length === 0) {
          const totalPoolG = usable.reduce((acc, s) => acc + s.remainingG, 0);
          unfulfilled.push({
            jobId: job.id,
            requiredG,
            availableOnSingleSpoolMaxG: usable.length ? Math.max(...usable.map((s) => s.remainingG)) : 0,
            totalCompatiblePoolG: totalPoolG,
            reason: `途中スプール交換不可機 (${printer.name}) で単一スプール残量 >= ${requiredG}g が不足`,
          });
          assignments.push({
            jobId: job.id,
            printerId: printer.id,
            canMidSwap: false,
            feasible: false,
            requiredG,
            spoolsUsed: [],
            swapCount: 0,
            addedSwapPurgeG: 0,
            addedSwapTimeMin: 0,
          });
          continue;
        }

        const chosen = singleCandidates[0];
        chosen.remainingG = schema.round(chosen.remainingG - requiredG, 3);
        const costYen = (requiredG / 1000) * Number(chosen.costPerKg ?? 2800);
        totalMaterialCostYen += costYen;
        assignments.push({
          jobId: job.id,
          printerId: printer.id,
          canMidSwap: false,
          feasible: true,
          requiredG,
          spoolsUsed: [{ spoolId: chosen.id, usedG: requiredG, costPerKg: chosen.costPerKg }],
          swapCount: 0,
          addedSwapPurgeG: 0,
          addedSwapTimeMin: 0,
          addedSwapRisk: 0,
          materialCostYen: schema.round(costYen, 1),
        });
      } else {
        // 途中交換可: 残量小スプールから順に消費し、不足時は交換コストを加算
        const ordered = [...usable].sort((a, b) =>
          strategy === "remnant_first" ? a.remainingG - b.remainingG : b.remainingG - a.remainingG
        );
        // まず単一で収まる最小の端材スプールがあれば交換ゼロを優先して比較、ただし remnant_first では端材消化を評価
        let needG = requiredG;
        const usedList = [];
        let swaps = 0;

        // 必要総重量（交換時の追加パージ込み）がプール合計を超える場合は事前に不可判定
        const maxPossiblePoolG = ordered.reduce((acc, s) => acc + s.remainingG, 0);
        if (maxPossiblePoolG + 1e-6 < needG) {
          unfulfilled.push({
            jobId: job.id,
            requiredG,
            totalCompatiblePoolG: maxPossiblePoolG,
            reason: `対応スプール総残量不足 (${maxPossiblePoolG}g < ${needG}g)`,
          });
          assignments.push({
            jobId: job.id,
            printerId: printer.id,
            canMidSwap: true,
            feasible: false,
            requiredG,
            spoolsUsed: [],
            swapCount: 0,
            addedSwapPurgeG: 0,
            addedSwapTimeMin: 0,
          });
          continue;
        }

        for (let idx = 0; idx < ordered.length && needG > 1e-6; idx += 1) {
          const sp = ordered[idx];
          if (sp.remainingG <= 1e-6) continue;
          const isSwap = usedList.length > 0;
          const extraNeed = isSwap ? swapPurgeG : 0;

          if (isSwap) {
            if (sp.remainingG <= extraNeed + 1e-6) continue; // パージすら賄えない極小スプールはスキップ
            swaps += 1;
          }

          const totalFromThis = Math.min(sp.remainingG, needG + extraNeed);
          const productiveTake = Math.max(0, totalFromThis - extraNeed);
          sp.remainingG = schema.round(sp.remainingG - totalFromThis, 3);
          needG = schema.round(needG - productiveTake, 3);

          const costYen = (totalFromThis / 1000) * Number(sp.costPerKg ?? 2800);
          totalMaterialCostYen += costYen;
          usedList.push({
            spoolId: sp.id,
            usedG: schema.round(totalFromThis, 2),
            swapPurgeG: extraNeed,
            costPerKg: sp.costPerKg,
          });
        }

        if (needG > 1e-3) {
          unfulfilled.push({
            jobId: job.id,
            requiredG,
            shortfallG: needG,
            reason: `途中交換時のパージを含めるとスプール残量が ${needG}g 不足`,
          });
        }

        const addedPurge = swaps * swapPurgeG;
        const addedTime = swaps * swapTimeMin;
        const addedRisk = 1 - (1 - swapFailureRisk) ** swaps;
        totalSwapCount += swaps;
        totalSwapPurgeG += addedPurge;
        totalSwapTimeMin += addedTime;
        if (addedRisk > maxAddedRisk) maxAddedRisk = addedRisk;

        assignments.push({
          jobId: job.id,
          printerId: printer.id,
          canMidSwap: true,
          feasible: needG <= 1e-3,
          requiredG,
          spoolsUsed: usedList,
          swapCount: swaps,
          addedSwapPurgeG: addedPurge,
          addedSwapTimeMin: addedTime,
          addedSwapRisk: schema.round(addedRisk, 4),
        });
      }
    }

    const totalInitialG = workingSpools.reduce((s, sp) => s + sp.initialG, 0);
    const totalSurplusG = workingSpools.reduce((s, sp) => s + sp.remainingG, 0);
    const lowRemnantSpoolsCleared = workingSpools.filter((sp) => sp.initialG > 0 && sp.initialG <= 250 && sp.remainingG < 10).length;

    return {
      feasible: unfulfilled.length === 0,
      strategy,
      assignments,
      unfulfilled,
      totalSwapCount,
      totalSwapPurgeG: schema.round(totalSwapPurgeG, 2),
      totalSwapTimeMin: schema.round(totalSwapTimeMin, 2),
      maxAddedSwapRisk: schema.round(maxAddedRisk, 4),
      totalMaterialCostYen: schema.round(totalMaterialCostYen, 1),
      totalInitialStockG: schema.round(totalInitialG, 2),
      totalSurplusStockG: schema.round(totalSurplusG, 2),
      lowRemnantSpoolsCleared,
      spoolsAfter: workingSpools,
    };
  }

  return {
    isSpoolUsable,
    allocateSpools,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerSpoolAllocator;
else globalThis.polymerSpoolAllocator = polymerSpoolAllocator;
