(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { buildGraph } = node ? require("./network.js") : globalThis.Kakudo.crowd.network;
  const model = node ? require("./ctm.js") : globalThis.Kakudo.crowd.ctm;

  function createOptimizer(geometry, {
    staggerSchedules = [{ name: "時差なし", staggerMin: {} }], quickStagger = staggerSchedules,
    compositeLevels = [{ tag: "無", map: {} }], quickComposite = compositeLevels,
    extraFindings = () => [],
  } = {}) {
    if ([staggerSchedules, quickStagger, compositeLevels, quickComposite].some(list => !Array.isArray(list) || !list.length)) {
      throw new RangeError("比較する退場時刻の候補を指定してください。");
    }
    const ctm = { ...model, simulate: (settings, policy, options) => model.simulate(settings, policy, { geometry, ...options }) };

    const OBJECTIVES = [
      {
        id: "balanced",
        label: "バランス重視（時間・密度・公平性）",
        weights: { completionMin: 0.25, meanMin: 0.25, p95Min: 0.15, maxDensity: 0.20, highDensityMin: 0.08, burden: 0.07 },
      },
      {
        id: "fastest",
        label: "帰宅時間最小（完了・平均優先）",
        weights: { completionMin: 0.45, meanMin: 0.35, p95Min: 0.12, maxDensity: 0.04, highDensityMin: 0.02, burden: 0.02 },
      },
      {
        id: "low-density",
        label: "最大混雑の抑制（密度・滞留優先）",
        weights: { completionMin: 0.06, meanMin: 0.08, p95Min: 0.06, maxDensity: 0.45, highDensityMin: 0.25, burden: 0.10 },
      },
      {
        id: "fairness",
        label: "公平性重視（95%ile・滞留時間抑制）",
        weights: { completionMin: 0.16, meanMin: 0.20, p95Min: 0.44, maxDensity: 0.10, highDensityMin: 0.05, burden: 0.05 },
      },
      {
        id: "low-burden",
        label: "観客負担の軽減（迂回・待機最小）",
        weights: { completionMin: 0.12, meanMin: 0.22, p95Min: 0.12, maxDensity: 0.14, highDensityMin: 0.05, burden: 0.35 },
      },
    ];

    const POLICY_META = [
      { id: "free", label: "自由帰宅", shortLabel: "自由帰宅" },
      { id: "route", label: "経路分散", shortLabel: "経路分散" },
      { id: "stagger", label: "時差退場", shortLabel: "時差退場" },
      { id: "adaptive", label: "混雑連動型誘導", shortLabel: "混雑連動" },
      { id: "transit", label: "輸送能力増強", shortLabel: "輸送増強" },
      { id: "composite", label: "複合施策", shortLabel: "複合施策" },
    ];

    function scoreCandidate(metrics, ranges, objectiveId) {
      const obj = OBJECTIVES.find((o) => o.id === objectiveId) ?? OBJECTIVES[0];
      const w = obj.weights;
      const norm = (val, key) => {
        const { min, max } = ranges[key];
        if (max - min <= 1e-6) return 0;
        return (val - min) / (max - min);
      };
      const burden = metrics.extraWalkM / 120 + metrics.guidanceWaitMin;
      return (
        w.completionMin * norm(metrics.completionMin, "completionMin") +
        w.meanMin * norm(metrics.meanMin, "meanMin") +
        w.p95Min * norm(metrics.p95Min, "p95Min") +
        w.maxDensity * norm(metrics.maxDensity, "maxDensity") +
        w.highDensityMin * norm(metrics.highDensityMin, "highDensityMin") +
        w.burden * norm(burden, "burden")
      );
    }

    function computeRanges(list) {
      const keys = ["completionMin", "meanMin", "p95Min", "maxDensity", "highDensityMin", "burden"];
      const ranges = {};
      for (const k of keys) ranges[k] = { min: Infinity, max: -Infinity };
      for (const item of list) {
        const m = item.metrics;
        const burden = m.extraWalkM / 120 + m.guidanceWaitMin;
        const vals = { ...m, burden };
        for (const k of keys) {
          if (vals[k] < ranges[k].min) ranges[k].min = vals[k];
          if (vals[k] > ranges[k].max) ranges[k].max = vals[k];
        }
      }
      return ranges;
    }

    function computeParetoFrontier(candidates) {
      // Non-dominated over (meanMin, maxDensity, p95Min, burden)
      const dominated = new Array(candidates.length).fill(false);
      for (let i = 0; i < candidates.length; i += 1) {
        const a = candidates[i].metrics;
        const aBurden = a.extraWalkM / 120 + a.guidanceWaitMin;
        for (let j = 0; j < candidates.length; j += 1) {
          if (i === j) continue;
          const b = candidates[j].metrics;
          const bBurden = b.extraWalkM / 120 + b.guidanceWaitMin;
          const noWorse =
            b.meanMin <= a.meanMin + 1e-4 &&
            b.maxDensity <= a.maxDensity + 1e-4 &&
            b.p95Min <= a.p95Min + 1e-4 &&
            bBurden <= aBurden + 1e-4;
          const strictlyBetter =
            b.meanMin < a.meanMin - 1e-3 ||
            b.maxDensity < a.maxDensity - 1e-3 ||
            b.p95Min < a.p95Min - 1e-3 ||
            bBurden < aBurden - 1e-3;
          if (noWorse && strictlyBetter) {
            dominated[i] = true;
            break;
          }
        }
      }
      return candidates.map((c, idx) => ({ ...c, isPareto: !dominated[idx] }));
    }

    function comparePolicies(settings, objectiveId = "balanced", options = {}) {
      const dt = options.dt ?? 15;
      const cellLength = options.cellLength ?? 50;
      const horizonMin = options.horizonMin ?? 240;
      const recordFrames = options.recordFrames !== false;
      const numSteps = Math.round((horizonMin * 60) / dt);

      // Pre-build shared base graph and identical natural departure schedule for strict fairness
      const baseGraph = buildGraph(geometry, settings, { cellLength, transitMultiplier: 1 });
      const sharedRng = ctm.mulberry32(settings.seed ?? 20261205);
      const sharedNatural = ctm.buildNaturalSchedule(baseGraph, settings, numSteps, dt, sharedRng);

      // 1. Free Egress (baseline)
      const freeRes = ctm.simulate(
        settings,
        { id: "free", label: "自由帰宅", routeWeight: 0, adaptive: false, transitBoost: false, staggerMin: {} },
        { dt, cellLength, horizonMin, recordFrames, customGraph: baseGraph, naturalSchedule: sharedNatural }
      );
      const baselineWalk = freeRes.metrics.avgWalkM;

      // 2. Route Dispersion
      const routeRes = ctm.simulate(
        settings,
        { id: "route", label: "経路分散", routeWeight: 0.95, adaptive: false, transitBoost: false, staggerMin: {} },
        { dt, cellLength, horizonMin, recordFrames, customGraph: baseGraph, naturalSchedule: sharedNatural }
      );

      // 3. Staggered Egress (search candidate schedules without frames, then replay best with frames)
      const staggerOptions = options.fastSearch ? quickStagger : staggerSchedules;
      const staggerTrials = staggerOptions.map((opt) => {
        const res = ctm.simulate(
          settings,
          { id: "stagger", label: "時差退場", routeWeight: 0, adaptive: false, transitBoost: false, staggerMin: opt.staggerMin },
          { dt, cellLength, horizonMin, recordFrames: false, customGraph: baseGraph, naturalSchedule: sharedNatural }
        );
        res.metrics.extraWalkM = Math.max(0, res.metrics.avgWalkM - baselineWalk);
        return { opt, res };
      });
      const staggerRanges = computeRanges([freeRes, ...staggerTrials.map((t) => t.res)]);
      staggerTrials.sort((a, b) => scoreCandidate(a.res.metrics, staggerRanges, objectiveId) - scoreCandidate(b.res.metrics, staggerRanges, objectiveId));
      const bestStagger = staggerTrials[0].opt;
      const staggerRes = ctm.simulate(
        settings,
        {
          id: "stagger",
          label: "時差退場",
          routeWeight: 0,
          adaptive: false,
          transitBoost: false,
          staggerMin: bestStagger.staggerMin,
          scheduleName: bestStagger.name,
        },
        { dt, cellLength, horizonMin, recordFrames, customGraph: baseGraph, naturalSchedule: sharedNatural }
      );

      // 4. Congestion-Responsive Guidance (Dynamic Network Flow)
      const adaptiveRes = ctm.simulate(
        settings,
        {
          id: "adaptive",
          label: "混雑連動型誘導",
          routeWeight: 0.45,
          adaptive: true,
          adaptiveBeta: 2.1,
          congestionPenalty: 2.4,
          queueWeight: 1.25,
          adaptiveHubShift: 0.55,
          transitBoost: false,
          staggerMin: {},
        },
        { dt, cellLength, horizonMin, recordFrames, customGraph: baseGraph, naturalSchedule: sharedNatural }
      );

      // 5. Transit Capacity Reinforcement
      const transitRes = ctm.simulate(
        settings,
        { id: "transit", label: "輸送能力増強", routeWeight: 0, adaptive: false, transitBoost: true, staggerMin: {} },
        { dt, cellLength, horizonMin, recordFrames, naturalSchedule: sharedNatural }
      );

      // 6. Composite Multi-Objective Search (coarse fast grid, then full-resolution replay of winner)
      const searchDt = Math.max(dt, 20);
      const searchDx = Math.max(cellLength, 65);
      const searchSteps = Math.round((horizonMin * 60) / searchDt);
      const searchBaseGraph = buildGraph(geometry, settings, { cellLength: searchDx, transitMultiplier: 1 });
      const searchBoostedGraph = buildGraph(geometry, settings, {
        cellLength: searchDx,
        transitMultiplier: Number(settings.transitBoostPct ?? 135) / 100,
      });
      const searchNatural = ctm.buildNaturalSchedule(
        searchBaseGraph,
        settings,
        searchSteps,
        searchDt,
        ctm.mulberry32(settings.seed ?? 20261205)
      );
      const boostedGraph = buildGraph(geometry, settings, {
        cellLength,
        transitMultiplier: Number(settings.transitBoostPct ?? 135) / 100,
      });
      const compositeGrid = [];
      const staggerLevels = options.fastSearch ? quickComposite : compositeLevels;
      const routeWeights = [0.5, 0.95];
      const adaptiveStrengths = options.fastSearch
        ? [{ tag: "動的", adaptive: true, beta: 2.2, shift: 0.6 }]
        : [
            { tag: "静的", adaptive: false, beta: 1.2, shift: 0 },
            { tag: "動的", adaptive: true, beta: 2.2, shift: 0.6 },
          ];
      const transitFlags = [false, true];

      for (const stag of staggerLevels) {
        for (const rw of routeWeights) {
          for (const ad of adaptiveStrengths) {
            for (const tb of transitFlags) {
              const cfg = {
                id: "composite",
                label: "複合施策",
                routeWeight: rw,
                adaptive: ad.adaptive,
                adaptiveBeta: ad.beta,
                congestionPenalty: 2.3,
                queueWeight: 1.2,
                adaptiveHubShift: ad.shift,
                transitBoost: tb,
                staggerMin: stag.map,
                desc: `時差:${stag.tag} / 分散:${Math.round(rw * 100)}% / ${ad.tag} / 増強:${tb ? "あり" : "なし"}`,
              };
              const sim = ctm.simulate(settings, cfg, {
                dt: searchDt,
                cellLength: searchDx,
                horizonMin,
                recordFrames: false,
                customGraph: tb ? searchBoostedGraph : searchBaseGraph,
                naturalSchedule: searchNatural,
              });
              sim.metrics.extraWalkM = Math.max(0, sim.metrics.avgWalkM - baselineWalk);
              compositeGrid.push({ cfg, metrics: sim.metrics, policyId: "composite" });
            }
          }
        }
      }

      const withPareto = computeParetoFrontier(compositeGrid);
      const compRanges = computeRanges(withPareto);
      const paretoOnly = withPareto.filter((c) => c.isPareto);
      const pool = paretoOnly.length > 0 ? paretoOnly : withPareto;
      pool.sort((a, b) => scoreCandidate(a.metrics, compRanges, objectiveId) - scoreCandidate(b.metrics, compRanges, objectiveId));
      const bestCompCfg = pool[0].cfg;

      const compositeRes = ctm.simulate(settings, bestCompCfg, {
        dt,
        cellLength,
        horizonMin,
        recordFrames,
        customGraph: bestCompCfg.transitBoost ? boostedGraph : baseGraph,
        naturalSchedule: sharedNatural,
      });

      const allPolicies = [freeRes, routeRes, staggerRes, adaptiveRes, transitRes, compositeRes];
      for (const p of allPolicies) {
        p.metrics.extraWalkM = Math.max(0, p.metrics.avgWalkM - baselineWalk);
      }
      const overallRanges = computeRanges(allPolicies);
      for (const p of allPolicies) {
        p.score = scoreCandidate(p.metrics, overallRanges, objectiveId);
      }

      const ranked = [...allPolicies].sort((a, b) => a.score - b.score);
      const bestPolicyId = ranked[0].policyId;

      const comparison = {
        objectiveId,
        policies: allPolicies,
        byId: Object.fromEntries(allPolicies.map((p) => [p.policyId, p])),
        bestPolicyId,
        compositeConfig: bestCompCfg,
        staggerConfig: bestStagger,
        paretoCandidates: withPareto.map((c) => ({
          desc: c.cfg.desc,
          isPareto: c.isPareto,
          meanMin: c.metrics.meanMin,
          maxDensity: c.metrics.maxDensity,
          completionMin: c.metrics.completionMin,
          p95Min: c.metrics.p95Min,
          extraWalkM: c.metrics.extraWalkM,
          guidanceWaitMin: c.metrics.guidanceWaitMin,
        })),
      };

      comparison.explanations = buildPolicyExplanations(comparison, settings);
      comparison.findings = analyzeFindings(comparison, settings);
      return comparison;
    }

    function buildPolicyExplanations(comparison, settings) {
      const free = comparison.byId.free.metrics;
      const out = {};
      for (const p of comparison.policies) {
        const m = p.metrics;
        const dTime = m.completionMin - free.completionMin;
        const dMean = m.meanMin - free.meanMin;
        const dRho = m.maxDensity - free.maxDensity;
        const statusNote =
          m.completionStatus === "unreachable"
            ? "【警告】すべての目的地が通行止等により到達不能です。"
            : m.completionStatus === "partial_unreachable"
            ? `【注意】${Math.round(m.unreachableCount).toLocaleString("ja")}人が通行止等で目的地に到達できません。`
            : m.completionStatus === "incomplete"
            ? `【注意】計算時間内に完了せず、${Math.round(m.remainingCount).toLocaleString("ja")}人が滞留しています。`
            : "";

        if (p.policyId === "free") {
          out[p.policyId] =
            `${statusNote}全観客が平常時の最短経路と自然な出発時刻で移動します。追加歩行や誘導待機がない一方、主要橋梁と川瀬中央駅へ需要が集中し、最大密度 ${m.maxDensity.toFixed(2)} 人/m² に達します。`;
        } else if (p.policyId === "route") {
          out[p.policyId] =
            `${statusNote}従属率 ${(settings.complianceRate * 100).toFixed(0)}%・変更承諾 ${(settings.modeShiftAcceptance * 100).toFixed(0)}% の範囲で東西橋や南口バスへ分散します。平均歩行距離は +${Math.round(m.extraWalkM)} m 増えますが、最大密度は ${dRho <= 0 ? dRho.toFixed(2) : "+" + dRho.toFixed(2)} 人/m²、完了時刻は ${dTime <= 0 ? dTime.toFixed(1) : "+" + dTime.toFixed(1)} 分変化しました。`;
        } else if (p.policyId === "stagger") {
          out[p.policyId] =
            `${statusNote}探索された時差パターン（${comparison.staggerConfig.name}）で退場を分散します。平均待機 ${m.guidanceWaitMin.toFixed(1)} 分の負担と引き換えに、最大密度 ${m.maxDensity.toFixed(2)} 人/m²（基準比 ${dRho >= 0 ? "+" : ""}${dRho.toFixed(2)}）と高密度継続 ${m.highDensityMin.toFixed(1)} 分を抑制します。`;
        } else if (p.policyId === "adaptive") {
          out[p.policyId] =
            `${statusNote}3分ごとに道路密度と駅構内滞留を監視し、混雑経路から迂回誘導します。追加歩行 +${Math.round(m.extraWalkM)} m で、平均帰宅時間は ${dMean >= 0 ? "+" : ""}${dMean.toFixed(1)} 分、最大密度は ${m.maxDensity.toFixed(2)} 人/m² となりました。`;
        } else if (p.policyId === "transit") {
          out[p.policyId] =
            `${statusNote}鉄道・バスの処理能力を ${settings.transitBoostPct}% に増強し、駅構内の入場規制波及を抑えます。行動変更を求めずに完了時刻 ${m.completionMin.toFixed(1)} 分（基準比 ${dTime >= 0 ? "+" : ""}${dTime.toFixed(1)} 分）を達成します。`;
        } else {
          out[p.policyId] =
            `${statusNote}パレート最適化で選ばれた組合せ（${comparison.compositeConfig.desc}）です。完了 ${m.completionMin.toFixed(1)} 分、平均 ${m.meanMin.toFixed(1)} 分、最大密度 ${m.maxDensity.toFixed(2)} 人/m² と各指標のバランスを図っています。`;
        }
      }
      return out;
    }

    function analyzeFindings(comparison, settings) {
      const free = comparison.byId.free.metrics;
      const route = comparison.byId.route.metrics;
      const stagger = comparison.byId.stagger.metrics;
      const adaptive = comparison.byId.adaptive.metrics;
      const transit = comparison.byId.transit.metrics;
      const composite = comparison.byId.composite.metrics;
      const findings = [];

      if (adaptive.meanMin < free.meanMin - 0.5 || route.meanMin < free.meanMin - 0.5) {
        const faster = adaptive.meanMin <= route.meanMin ? "混雑連動型誘導" : "経路分散";
        const val = Math.min(adaptive.meanMin, route.meanMin);
        findings.push(
          `最短経路が最速とは限らない：歩行距離が伸びる「${faster}」の平均帰宅時間（${val.toFixed(1)}分）が、最短経路の自由帰宅（${free.meanMin.toFixed(1)}分）を下回りました。`
        );
      }

      if (stagger.completionMin <= free.completionMin - 0.5 || stagger.meanMin < free.meanMin - 0.2) {
        findings.push(
          `時差退場による完了短縮：一斉出発よりも時差退場（${comparison.staggerConfig.name}）の方が過密による速度低下を防ぎ、全体完了が ${free.completionMin.toFixed(1)}分 → ${stagger.completionMin.toFixed(1)}分 へ短縮されました。`
        );
      } else {
        findings.push(
          `時間と混雑の競合：時差退場は最大密度を ${free.maxDensity.toFixed(2)} → ${stagger.maxDensity.toFixed(2)} 人/m² に下げましたが、待機時間（平均 ${stagger.guidanceWaitMin.toFixed(1)}分）により平均帰宅時間は ${stagger.meanMin.toFixed(1)}分 となりました。`
        );
      }

      if (transit.completionMin < route.completionMin - 2 && transit.maxDensity > route.maxDensity) {
        findings.push(
          `駅の処理能力が支配的ボトルネック：輸送能力増強は完了時刻を大きく短縮（${transit.completionMin.toFixed(1)}分）しましたが、誘導なしでは道路上の最大密度（${transit.maxDensity.toFixed(2)} 人/m²）が残ります。`
        );
      }

      findings.push(...extraFindings(settings));

      if (composite.policyId && comparison.bestPolicyId === "composite") {
        findings.push(
          `複合最適化の優位：単独施策ではなく複数施策を同時探索した複合施策（${comparison.compositeConfig.desc}）が選択指標で最良スコアを獲得しました。`
        );
      }

      return findings.slice(0, 4);
    }

    function runSensitivityAnalysis(settings, objectiveId = "balanced", options = {}) {
      const trials = Math.max(6, Number(options.trials ?? 12));
      const rng = ctm.mulberry32((settings.seed ?? 20261205) + 997);

      const winCounts = Object.fromEntries(POLICY_META.map((p) => [p.id, 0]));
      const compStats = Object.fromEntries(POLICY_META.map((p) => [p.id, []]));
      const rhoStats = Object.fromEntries(POLICY_META.map((p) => [p.id, []]));
      const records = [];

      for (let t = 0; t < trials; t += 1) {
        const s = JSON.parse(JSON.stringify(settings));
        const popFactor = 0.82 + 0.36 * rng();
        const speedFactor = 0.85 + 0.30 * rng();
        const compDelta = -0.22 + 0.44 * rng();

        s.seed = (settings.seed ?? 20261205) + t * 131;
        for (const z of geometry.zones) {
          s.zonePopulations[z.id] = Math.max(500, Math.round((settings.zonePopulations[z.id] ?? 0) * popFactor));
        }
        s.totalPeople = Object.values(s.zonePopulations).reduce((a, b) => a + b, 0);
        s.v0 = Math.max(0.85, Math.min(1.75, settings.v0 * speedFactor));
        s.complianceRate = Math.max(0.15, Math.min(0.98, settings.complianceRate + compDelta));

        // Fast sensitivity comparison using dt=20s, dx=65m, compact search grid
        const cmp = comparePolicies(s, objectiveId, { dt: 20, cellLength: 65, horizonMin: 240, recordFrames: false, fastSearch: true });
        winCounts[cmp.bestPolicyId] = (winCounts[cmp.bestPolicyId] ?? 0) + 1;
        for (const p of cmp.policies) {
          compStats[p.policyId].push(p.metrics.completionMin);
          rhoStats[p.policyId].push(p.metrics.maxDensity);
        }
        records.push({
          trial: t + 1,
          popFactor,
          v0: s.v0,
          complianceRate: s.complianceRate,
          winner: cmp.bestPolicyId,
          bestCompletion: cmp.byId[cmp.bestPolicyId].metrics.completionMin,
          freeCompletion: cmp.byId.free.metrics.completionMin,
          bestMaxDensity: cmp.byId[cmp.bestPolicyId].metrics.maxDensity,
        });
      }

      const summary = POLICY_META.map((meta) => {
        const comps = compStats[meta.id];
        const rhos = rhoStats[meta.id];
        const avg = (arr) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
        return {
          policyId: meta.id,
          label: meta.label,
          wins: winCounts[meta.id],
          winRate: winCounts[meta.id] / trials,
          meanCompletion: avg(comps),
          minCompletion: Math.min(...comps),
          maxCompletion: Math.max(...comps),
          meanMaxDensity: avg(rhos),
        };
      });

      // Identify where ranking flips
      const winners = Object.entries(winCounts).filter(([, c]) => c > 0);
      let flipNote = "全試行で最良施策が一致しました。";
      if (winners.length > 1) {
        const sorted = [...winners].sort((a, b) => b[1] - a[1]);
        const primary = POLICY_META.find((m) => m.id === sorted[0][0])?.label;
        const secondary = POLICY_META.find((m) => m.id === sorted[1][0])?.label;
        const lowCompWinners = records.filter((r) => r.complianceRate < 0.65).map((r) => r.winner);
        const highPopWinners = records.filter((r) => r.popFactor > 1.05).map((r) => r.winner);
        flipNote = `条件変動により1位が「${primary}」（${sorted[0][1]}/${trials}回）と「${secondary}」（${sorted[1][1]}/${trials}回）の間で入れ替わりました。`;
        if (lowCompWinners.includes("transit")) {
          flipNote += " 誘導従属率が下がる試行では、行動変容に依存しない輸送増強側が相対的に優位になりやすい傾向があります。";
        } else if (highPopWinners.includes("composite")) {
          flipNote += " 来場者が増加する条件ほど、複合施策の優位が顕著になります。";
        }
      }

      return { trials, objectiveId, summary, records, flipNote };
    }

    return {
      OBJECTIVES,
      POLICY_META,
      comparePolicies,
      runSensitivityAnalysis,
      computeParetoFrontier,
    };
  }

  const api = { createOptimizer };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).crowd ??= {}).optimizer = api;
})();
