(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND, EPSILON, normalize, milliseconds } = node ? require("./model.js") : globalThis.Kakudo.batch.model;
  const { prepare } = node ? require("./calendar.js") : globalThis.Kakudo.batch.calendar;
  const { dispatch, plannedDuration, offsetVariants, greedy, compare } = node ? require("./scheduler.js") : globalThis.Kakudo.batch.scheduler;
  const { collect, verify } = node ? require("./loads.js") : globalThis.Kakudo.batch.loads;
  const placement = node ? require("./architecture.js") : globalThis.Kakudo.batch.architecture;
  const recovery = node ? require("./recovery.js") : globalThis.Kakudo.batch.recovery;
  const profiles = node ? require("./profiles.js") : globalThis.Kakudo.batch.profiles;
  const probability = node ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;

  const labels = { current: "現行", random: "ランダム", uniform: "等間隔", hash: "ハッシュ", greedy: "貪欲法" };

  function inspect(model, calendar, execution, options = {}) {
    const loads = collect(model, calendar, execution, options);
    return { execution, loads, check: verify(model, calendar, execution, loads, options), options };
  }

  function run(model, calendar, offsets, options = {}) {
    return inspect(model, calendar, dispatch(model, calendar, offsets, options), { ...options, offsets });
  }

  function coldStart(model, startupSeconds) {
    return Math.max(0, milliseconds(startupSeconds) - model.config.prewarm);
  }

  function chooseLayouts(model, calendar, catalog, warm, cold, startup) {
    return ["shared", "controlled", "dedicated", "onDemand", "regional"].map((layout) =>
      placement.assess(model, calendar, catalog, layout === "onDemand" ? cold : warm, layout, startup));
  }

  function scheduleScore(context) {
    const { check, loads } = context;
    return [check.hard, check.missed, check.lateSeconds, check.resourceViolations, check.resourceExcess,
      check.peakUtilization, loads.peaks.shared.peaks.cpu, loads.peaks.shared.peaks.memory,
      loads.peaks.batch.peaks.concurrency];
  }

  function search(model, calendar, catalog) {
    const tested = [];
    const since = performance.now(), stopAt = since + model.timeLimitMs;
    const variants = offsetVariants(model);
    const baseline = { id: "current", offsets: variants.current, context: run(model, calendar, variants.current) };
    let selected = baseline, placementSearch = null;
    const startup = model.config.startup.base;
    const tieScores = new WeakMap();
    const ranking = (candidate) => {
      if (!tieScores.has(candidate)) {
        const { context, offsets } = candidate, startDelay = coldStart(model, startup);
        const cold = startDelay ? run(model, calendar, offsets, { startDelay }) : context;
        const layouts = chooseLayouts(model, calendar, catalog, context, cold, startup);
        const architecture = placement.pick(layouts).recommended;
        tieScores.set(candidate, [architecture?.monthlyCost ?? Infinity, context.check.waitSpread]);
      }
      return tieScores.get(candidate);
    };

    function record(candidate) {
      const { id, context, offsets } = candidate;
      const score = scheduleScore(context);
      tested.push({
        id, label: labels[id], offsets: Object.fromEntries([...offsets].map(([job, ms]) => [job, ms / SECOND])),
        feasible: context.check.feasible, violations: context.check.counts, deadlineRate: context.check.deadlineRate,
        freshnessRate: context.check.freshnessRate, missed: context.check.missed, waitSpread: context.check.waitSpread,
        resourceViolations: context.check.resourceViolations, resources: context.loads.resources, peaks: context.loads.peaks, score,
      });
      if (candidate === selected) return;
      const order = compare(score, scheduleScore(selected.context));
      if (order < 0 || (order === 0 && context.check.feasible && compare(ranking(candidate), ranking(selected)) < 0)) {
        selected = candidate;
      }
    }

    record(baseline);
    for (const id of ["uniform", "hash", "random", "greedy"]) {
      if (performance.now() >= stopAt) break;
      if (id === "greedy") {
        placementSearch = greedy(model, calendar, variants, stopAt);
        variants.greedy = placementSearch.offsets;
      }
      const offsets = variants[id];
      if (model.jobs.every((job) => offsets.get(job.id) === selected.offsets.get(job.id))) {
        tested.push({ ...tested.find((candidate) => candidate.id === selected.id), id, label: labels[id] });
      } else {
        record({ id, offsets, context: run(model, calendar, offsets) });
      }
    }
    return { selected, baseline, tested, elapsedMs: performance.now() - since,
      terminated: tested.length !== 5 || placementSearch?.complete !== true,
      greedyPlaced: placementSearch?.placed ?? 0 };
  }

  function quantiles(values) {
    const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
    return Object.fromEntries([0.5, 0.8, 0.9].map((point) => ["p" + point * 100,
      sorted.length ? probability.quantile(sorted, point) : null]));
  }

  function stochastic(model, calendar, rng) {
    const sample = (value) => probability.triangular(value, rng());
    const varyingJobs = model.jobs.some((job) => job.duration.low !== job.duration.high);
    const duration = sample(model.uncertainty.duration);
    const serviceFactor = sample(model.uncertainty.service), batchFactor = sample(model.uncertainty.batch);
    const startup = sample(model.config.startup);
    const outage = model.outage && rng() < model.uncertainty.apiOutageProbability ?
      { start: model.outage.start, end: model.outage.end, resource: model.outage.resource } : null;
    let durations, jitter;
    if (varyingJobs || duration !== 1) {
      durations = Float64Array.from(calendar.occurrences, ({ job }) => {
        const estimate = job.duration;
        const draw = estimate.samples ? estimate.samples[Math.floor(rng() * estimate.samples.length)] : sample(estimate);
        return Math.max(1, milliseconds(draw * job.volume * duration));
      });
    }
    if (outage) jitter = Float64Array.from(calendar.occurrences, () => rng());
    return { durations, jitter, serviceFactor, batchFactor, startup, outage };
  }

  function packTrial(model, calendar, context, candidate, startup, layout) {
    const performance = placement.protect(model, calendar, context, candidate.pools, layout);
    let fitsJob = true;
    if ((context.options.batchFactor ?? 1) > 1) {
      fitsJob = candidate.pools.filter((pool) => pool.role !== "service").every(({ one, label }) => {
        const footprint = placement.largestJob(model, context, calendar, layout === "regional" ? label : null);
        return footprint.cpu <= one.cpu + EPSILON && footprint.memory <= one.memory + EPSILON && footprint.workers <= one.workers;
      });
    }
    const { check, loads } = context;
    const { serviceSeconds, batchSeconds, apiExceeded, dbExceeded, projectedAdditionalMisses } = performance;
    const satisfied = candidate.structuralFit && check.feasible && serviceSeconds <= EPSILON && batchSeconds <= EPSILON && fitsJob;
    const deadlineRate = check.target ? Math.max(0, check.deadlineMet - projectedAdditionalMisses) / check.target : 1;
    return {
      duration: loads.peaks.batch.activeSeconds, cpu: loads.peaks.shared.peaks.cpu, memory: loads.peaks.shared.peaks.memory,
      concurrency: loads.peaks.batch.peaks.concurrency, serviceShort: serviceSeconds > EPSILON,
      batchShort: batchSeconds > EPSILON || !fitsJob, serviceSeconds, batchSeconds, deadlineRate, apiExceeded, dbExceeded,
      queue: check.peakQueue, satisfied,
      cost: candidate.monthlyCost === null ? null : placement.totalCost(
        placement.commonCosts(candidate.catalog, model, context, candidate.pools, layout, startup)),
    };
  }

  function summarize(trials) {
    if (!trials.length) return null;
    const rate = (rows, get) => rows.reduce((sum, row) => sum + Number(get(row)), 0) / rows.length;
    const all = rate(trials, (trial) => trial.satisfied), half = trials.slice(0, Math.ceil(trials.length / 2));
    return {
      peakCpu: quantiles(trials.map((trial) => trial.cpu)), peakMemory: quantiles(trials.map((trial) => trial.memory)),
      peakConcurrency: quantiles(trials.map((trial) => trial.concurrency)), cost: quantiles(trials.map((trial) => trial.cost)),
      serviceShortageProbability: rate(trials, (trial) => trial.serviceShort),
      batchShortageProbability: rate(trials, (trial) => trial.batchShort),
      deadlineRate: rate(trials, (trial) => trial.deadlineRate),
      apiExceedanceProbability: rate(trials, (trial) => trial.apiExceeded), dbExceedanceProbability: rate(trials, (trial) => trial.dbExceeded),
      peakQueue: trials.reduce((peak, trial) => Math.max(peak, trial.queue), 0), jointSatisfaction: all,
      convergence: { halfTrials: half.length, jointAtHalf: rate(half, (trial) => trial.satisfied), jointAtFull: all },
    };
  }

  function* simulate(model, calendar, catalog, outcomes, candidates) {
    const result = Object.fromEntries(candidates.map(({ key }) => [key, []])), samples = [], coldSamples = [];
    const rng = probability.randomGenerator(model.seed);
    for (let index = 0; index < model.trials; index++) {
      const options = stochastic(model, calendar, rng);
      const { startup } = options;
      const unchanged = !options.durations && !options.outage && options.serviceFactor === 1 && options.batchFactor === 1;
      const current = unchanged ? outcomes.baseline.context : run(model, calendar, outcomes.baseline.offsets, options);
      const sameOffsets = outcomes.selected === outcomes.baseline;
      const selected = sameOffsets ? current : unchanged ? outcomes.selected.context : run(model, calendar, outcomes.selected.offsets, options);
      const startDelay = coldStart(model, startup);
      const onDemand = startDelay ? run(model, calendar, outcomes.selected.offsets, { ...options, startDelay }) : selected;
      samples.push(profiles.cloudTrial(selected.loads));
      coldSamples.push(onDemand === selected ? samples.at(-1) : profiles.cloudTrial(onDemand.loads));
      for (const candidate of candidates) {
        const context = candidate.key === "current-shared" ? current : candidate.id === "onDemand" ? onDemand : selected;
        result[candidate.key].push(packTrial(model, calendar, context, { ...candidate, catalog }, startup, candidate.id));
      }
      if ((index + 1) % 20 === 0 && index + 1 < model.trials) yield { stage: "simulation", completed: index + 1, total: model.trials };
    }
    const summaries = Object.fromEntries(Object.entries(result).map(([id, values]) => [id, summarize(values)]));
    return { summaries, samples, coldSamples, detail: result };
  }

  function topology(model, candidate, summary) {
    const assessed = { ...candidate, simulation: summary, deterministicStatus: candidate.status };
    if (candidate.status === "fit" && summary && summary.jointSatisfaction + EPSILON < model.config.targetReliability) {
      assessed.status = "infeasible";
      assessed.reasons = [...candidate.reasons, "試行での同時充足率が設定目標に届きません。"];
    }
    return assessed;
  }

  function separationMap(model, calendar, catalog, selected, runningCold, startup, axis = [0.5, 0.75, 1, 1.5, 2]) {
    const cells = [];
    for (const batchFactor of axis) {
      for (const serviceFactor of axis) {
        const options = { batchCpuFactor: batchFactor, serviceCpuFactor: serviceFactor, offsets: selected.offsets };
        const warm = inspect(model, calendar, selected.context.execution, options);
        const cold = runningCold.execution === selected.context.execution ? warm :
          inspect(model, calendar, runningCold.execution, { ...options, startDelay: runningCold.options.startDelay });
        const { recommended, status } = placement.pick(chooseLayouts(model, calendar, catalog, warm, cold, startup));
        cells.push({ serviceFactor, batchFactor, serviceCpu: warm.loads.peaks.service.peaks.cpu,
          batchCpu: warm.loads.peaks.batch.peaks.cpu, status, layout: recommended?.id ?? status,
          monthlyCost: recommended?.monthlyCost ?? null, selected: recommended?.label ?? null });
      }
    }
    return { axis, basis: "代表条件でSKU・Service保護・Batchの期限と共有資源条件を再評価", cells };
  }

  function concurrencyBound(model, baseline, selected) {
    const cohort = model.jobs.filter((job) => job.trigger.kind === "elapsed");
    const most = cohort[0];
    const homogeneous = most && cohort.length === model.jobs.length && cohort.every((job) =>
      job.trigger.period === most.trigger.period && plannedDuration(job) === plannedDuration(most));
    const load = homogeneous ? cohort.length * plannedDuration(most) / most.trigger.period : null;
    const lowerBound = load === null ? null : Math.ceil(load);
    const before = baseline.loads.peaks.batch.peaks.concurrency, after = selected.loads.peaks.batch.peaks.concurrency;
    const explanation = lowerBound > 1 ?
      "1周期の処理時間合計が周期を超えるため、全件を1枠で処理できません。" :
      lowerBound === null ? "周期・処理時間が異なるため、均質ジョブ用の下限は適用しません。" :
      "平均処理量による下限です。開始制約・期限・共有リソースの成立性は個別に検証します。";
    return { homogeneous: Boolean(homogeneous), definitions: model.jobs.length,
      averageConcurrencyPerCycle: load, lowerBound, before, after, excessSlots: lowerBound === null ? null : Math.max(0, after - lowerBound),
      requiredParallelSlots: after, minimumAdditionalSlotsForSerial: lowerBound === null ? null : Math.max(0, lowerBound - 1), explanation };
  }

  function* steps(input, { catalog, ledger = { entries: [], estimates: {}, reassessments: [] }, map = true, schedules = true } = {}) {
    if (!Array.isArray(catalog?.entries)) throw new TypeError("クラウド構成のカタログを指定してください。");
    const resolved = input.workloadProfile ? profiles.importWorkload(input, input.workloadProfile) : input;
    const model = normalize(resolved);
    const calendar = prepare(model);
    const outcomes = search(model, calendar, catalog);
    const { selected, baseline } = outcomes;
    const offsets = selected.offsets;
    const startup = model.config.startup.base, startDelay = coldStart(model, startup);
    const warm = inspect(model, calendar, selected.context.execution, { offsets, detailed: true });
    const cold = startDelay ? run(model, calendar, offsets, { startDelay, detailed: true }) : warm;
    const before = placement.assess(model, calendar, catalog, baseline.context, "shared", startup);
    const candidates = [{ ...before, key: "current-shared", label: "現行＋共用VM" },
      ...chooseLayouts(model, calendar, catalog, warm, cold, startup).map((candidate) => ({ ...candidate, key: candidate.id }))];
    yield { stage: "simulation", completed: 0, total: model.trials };
    const { summaries, samples, coldSamples, detail } = yield* simulate(model, calendar, catalog, outcomes, candidates);
    const compared = candidates.map((candidate) => topology(model, candidate, summaries[candidate.key]));
    const choice = placement.pick(compared.slice(1));
    const workloadReview = input.workloadProfile ? model.profile.workloadReview : null;
    const held = workloadReview?.pending.length > 0;
    const recommended = held ? null : choice.recommended;
    const latencyTargets = [...model.sites.values()].filter(site => site.latencyTargetMs !== null)
      .map(site => ({ siteId: site.id, targetMs: site.latencyTargetMs }));
    const latencyCondition = "Serviceの応答時間は未評価です。採用前に、計画したBatchと同時に稼働させて応答時間の目標を確認してください。";
    const conditions = [...(workloadReview?.conditions ?? []), ...(latencyTargets.length ? [latencyCondition] : [])];
    const status = held ? "unknown" : recommended && conditions.length ? "conditional" : choice.status;
    const selectedContext = recommended?.id === "onDemand" ? cold : warm;
    const { peaks } = selectedContext.loads;
    const separate = peaks.service.peaks.cpu + peaks.batch.peaks.cpu;
    const pooling = { sharedPeak: peaks.shared.peaks.cpu, separatedPeak: separate,
      benefit: separate > 0 ? Math.max(0, 1 - peaks.shared.peaks.cpu / separate) : 0,
      targetCpuUtilization: model.config.target };
    const difference = recommended?.monthlyCost != null && before.monthlyCost != null ? before.monthlyCost - recommended.monthlyCost : null;
    const pending = [...new Set([...(recommended?.unknowns ?? model.unknowns), ...(workloadReview?.advisories ?? []),
      ...ledger.entries.filter(({ kind, status }) => kind === "question" && status !== "withdrawn").map(({ statement }) => statement)])];
    const reasons = held ? workloadReview.pending : recommended ? [
      "開始・依存関係・鮮度・完了期限と入力された共有容量を満たしました。",
      "同時充足条件を満たす候補のうち月額が最小です。",
      "ServiceとBatchを共用した場合のピークは " + pooling.sharedPeak.toFixed(2) + " コア相当、個別ピークの合計は " +
        pooling.separatedPeak.toFixed(2) + " コア相当です。",
    ] : [status === "unknown" ? "容量、料金または入力条件の確認後に判断できます。" :
      "探索したオフセットとカタログ内に、全条件を満たす構成が見つかりません。"];
    const simulation = { seed: model.seed, trialCount: model.trials, target: model.config.targetReliability,
      uncertainty: model.uncertainty, startupSeconds: model.config.startup, selected: summaries[recommended?.key ?? "shared"],
      distributions: summaries, perTrial: detail };
    const decision = {
      schema_version: "kakudo.architecture-decision.v1", status, recommendation: recommended?.id ?? null,
      separation: recommended?.separation ?? null, reasons, conditions, compared, difference,
      ...(workloadReview ? { workloadReview } : {}),
      currency: catalog.currency ?? "USD", pooling, requiredReliability: model.config.targetReliability,
      risks: [{ id: "shared-dependencies", resources: Object.keys(warm.loads.resources),
        statement: "配置を分けた構成でも、同じDB・API・ネットワークを共有する範囲では障害と容量制約が共通です。" },
      { id: "unmeasured-latency", targets: latencyTargets,
        statement: "応答時間の判断には実測が必要です。試算ではCPU・メモリ・I/Oの不足時間を評価しています。" }],
      unknowns: pending, priceStatuses: [...new Set(compared.flatMap(({ pools }) => pools.map(({ entry }) => entry.price?.status ?? "unknown")))],
      policyComparison: ["service-first", "equal", "batch-limit"].map((policy) => {
        const controlled = candidates.find(({ id }) => id === "controlled");
        const fixed = candidates.find(({ key }) => key === "shared");
        return { policy, ...placement.protect(model, calendar, warm, policy === "batch-limit" ? controlled.pools : fixed.pools,
          policy === "batch-limit" ? "controlled" : "shared", policy) };
      }),
      limits: {
        required: Object.entries(warm.loads.resources).flatMap(([resource, { checks }]) =>
          checks.filter(({ excess }) => excess > EPSILON).map((check) => ({ resource, ...check }))),
        unmet: warm.check.counts, finiteSearch: true, baselineFeasible: before.status === "fit",
      },
    };
    const bySite = [...model.sites.values()].map((site) => ({ id: site.id, name: site.name, country: site.country,
      timeZone: site.tz, location: site.location, region: site.region, volume: site.volume, environment: site.environment,
      business: calendar.calendars.get(site.id).business.filter(([from, to]) => from < model.end && to > model.start),
      shifts: site.shifts, network: site.network,
    }));
    return {
      schema_version: "kakudo.batch-assessment.v1", input: resolved, sites: bySite,
      start: model.start, end: model.end, concurrency: concurrencyBound(model, baseline.context, selectedContext),
      search: { selected: selected.id, label: labels[selected.id], candidates: outcomes.tested,
        complete: !outcomes.terminated, elapsedMs: outcomes.elapsedMs, timeLimitMs: model.timeLimitMs,
        greedyPlaced: outcomes.greedyPlaced },
      baseline: { validation: baseline.context.check, peaks: baseline.context.loads.peaks },
      validation: selectedContext.check, pooling, decision, simulation, ledger,
      schedule: schedules ? profiles.scheduleProfile(model, calendar, selectedContext.execution, offsets, recommended) : null,
      currentSchedule: schedules ? profiles.scheduleProfile(model, calendar, baseline.context.execution, baseline.offsets, null) : null,
      workload: profiles.workloadProfile(model, selectedContext.loads, recommended?.id === "onDemand" ? coldSamples : samples, {
        seed: simulation.seed, trialCount: simulation.trialCount, uncertainty: simulation.uncertainty,
      }, ledger),
      recovery: recovery.assess(model, calendar, selectedContext.execution, offsets),
      map: map ? separationMap(model, calendar, catalog, selected, cold, startup) : null,
    };
  }

  function evaluate(input, options) {
    const task = steps(input, options);
    let response = task.next();
    while (!response.done) response = task.next();
    return response.value;
  }

  const api = { labels, evaluate, steps, inspect, run, concurrencyBound, quantiles };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).analysis = api;
})();
