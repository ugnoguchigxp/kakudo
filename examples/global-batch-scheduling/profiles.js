(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND, expect } = node ? require("./model.js") : globalThis.BatchModel;
  const { localStamp } = node ? require("./calendar.js") : globalThis.BatchTime;
  const { plannedDuration } = node ? require("./scheduler.js") : globalThis.BatchDispatch;
  const { fields, describe } = node ? require("./loads.js") : globalThis.BatchLoads;
  const { quantile } = node ? require("../shared/probability.js") : globalThis.KakudoProbability;
  const workloadEvidence = node ? require("../shared/workload-profile-evidence.js") : globalThis.WorkloadProfileEvidence;
  const cloud = node ? require("../cloud-architecture/engine.js") : globalThis.CloudSizing;
  const iso = (time) => time == null ? null : new Date(time).toISOString();

  function median(values) {
    const usable = values.filter(Number.isFinite).sort((a, b) => a - b);
    return usable.length ? quantile(usable, 0.5) : null;
  }

  function importWorkload(input, profile) {
    expect(profile?.schema_version === workloadEvidence.VERSION, "Workload Profile v1の入力が必要です。");
    const raw = structuredClone(input);
    const binding = raw.workloadBinding ?? {};
    const source = { name: profile.name ?? null, source: profile.source ?? "user", coverage: profile.coverage ?? null };
    const unknowns = [...(raw.unknowns ?? [])];
    const assumptions = [...(raw.assumptions ?? []), ...(profile.assumptions ?? [])];
    const workloadReview = workloadEvidence.read(profile);
    const destinations = [];
    const known = value => Number.isFinite(value) && value >= 0;
    function missing(reason, fallback) {
      unknowns.push(reason);
      if (known(fallback)) workloadReview.conditions.push(reason + "シナリオの設定値で試算します。");
      else workloadReview.pending.push(reason);
    }
    const rows = profile.trials ?? [];
    const { db } = profile;
    const partialDbDemand = db?.mode !== "none" && workloadEvidence.hasPartialDbDemand(profile);
    // 旧プロファイルではピークが未確認でも試行に0が入ることがある。
    const dbDemandUnknown = partialDbDemand || db?.qpsAtPeak === null || (db?.mode === "unknown" && db.qpsAtPeak === undefined);
    const confirmedZeroQps = !dbDemandUnknown && db?.qpsAtPeak === 0 ? 0 : null;
    const { siteId, aggregateBatchJobId, dbQueriesResource } = binding;
    const countBindings = { dbQueries: dbQueriesResource, dbReads: binding.dbReadQueriesResource,
      dbWrites: binding.dbWriteQueriesResource, externalCalls: binding.apiCallsResource };
    for (const resource of Object.values(countBindings)) {
      if (resource != null) expect(raw.resources?.some(({ id, mode }) => id === resource && mode === "rate"),
        resource + " の取込先は mode: rate のリソースを指定してください。");
    }
    const site = raw.sites.find(({ id }) => id === siteId);
    if (siteId != null) {
      expect(site, siteId + " のWorkload Profile取込先が見つかりません。");
      expect(!site.service?.timeline, "Workload Profileの代表値を既存のService時系列には適用できません。");
      destinations.push(`Service ${site.name ?? siteId}`);
      const baseRate = profile.peakRps;
      const cpu = median(rows.map((row) => row.independent == null ? null : row.cpuVcpu - row.independent.cpuVcpu)) ??
        (baseRate == null || profile.cpuSecondsPerRequest == null ? null : baseRate * cloud.distBase(profile.cpuSecondsPerRequest));
      const mem = median(rows.map((row) => row.independent == null ? null : row.memConcurrentGB - row.independent.memConcurrentGB)) ??
        (baseRate == null || profile.memory?.perConcurrentGB == null || profile.elapsedSecondsPerRequest == null ? null :
          baseRate * cloud.distBase(profile.elapsedSecondsPerRequest) * profile.memory.perConcurrentGB);
      const baseMemory = profile.memory?.baseGB == null ? null : profile.memory.baseGB +
        (profile.memory.alreadyIncludesOverhead ? 0 : profile.memory.overheadGB ?? 0);
      const service = { ...(site.service ?? {}), usage: { ...site.service?.usage } };
      const estimated = {
        cpu, requestMemoryGb: mem, baseMemoryGb: baseMemory, requestsPerSecond: baseRate,
      };
      const labels = { cpu: "CPU需要", requestMemoryGb: "同時処理分のメモリ需要", baseMemoryGb: "基礎メモリ需要", requestsPerSecond: "ピーク負荷" };
      for (const [key, value] of Object.entries(estimated)) {
        if (known(value)) service[key] = value;
        else missing(`${siteId} の${labels[key]}がWorkload Profileにありません。`, service[key]);
      }
      if (known(profile.users)) service.users = profile.users;
      if (dbQueriesResource) {
        const requestQps = baseRate != null && db?.queriesPerRequest != null ? baseRate * db.queriesPerRequest : confirmedZeroQps;
        const qps = dbDemandUnknown ? null : median(rows.map(({ dbQps, independent }) => {
          if (!Number.isFinite(dbQps) || !Number.isFinite(independent?.dbQps)) return null;
          return dbQps - independent.dbQps;
        })) ?? requestQps;
        if (known(qps)) service.usage[dbQueriesResource] = qps;
        else missing(siteId + " のDBクエリ需要を確認してください。", service.usage[dbQueriesResource]);
      }
      if (known(service.cpu) && known(service.baseMemoryGb)) site.service = service;
      assumptions.push(siteId + " のServiceピークをWorkload Analysisから取得し、時間帯配分には拠点設定を使用。");
    }

    if (aggregateBatchJobId != null) {
      const target = raw.jobs.find(({ id }) => id === aggregateBatchJobId);
      expect(target, aggregateBatchJobId + " のWorkload Profile取込先が見つかりません。");
      destinations.push(`Batch ${target.name ?? target.id}`);
      const cpu = median(rows.map((row) => row.independent?.cpuVcpu));
      const memory = median(rows.map((row) => row.independent?.memConcurrentGB));
      const batchWindow = cloud.distBase(profile.simulation?.distributions?.batch_window_seconds ?? 0);
      if (cpu != null) target.cpu = cpu;
      else missing("HTTP外のCPU需要をWorkload Profileから取得できません。", target.cpu);
      if (memory != null) target.memoryGb = memory;
      else missing("HTTP外のメモリ需要をWorkload Profileから取得できません。", target.memoryGb);
      if (dbQueriesResource) {
        const dbQps = dbDemandUnknown ? null : median(rows.map(({ independent }) => independent?.dbQps)) ?? confirmedZeroQps;
        if (dbQps === 0 || (dbQps != null && batchWindow > 0)) {
          target.usage = { ...target.usage, [dbQueriesResource]: dbQps === 0 ? 0 : dbQps * batchWindow };
        } else missing("HTTP外のDBクエリ需要または実行時間枠を確認してください。", target.usage?.[dbQueriesResource]);
      }
      unknowns.push("HTTP外の集計には常駐処理が含まれ得ます。ジョブ別の外部API呼出し・DB接続・実処理時間を確認してください。");
      assumptions.push(aggregateBatchJobId + " にHTTP外負荷全体を割り当てました。ジョブ定義の処理時間・周期は入力値を使用。");
    }

    const bindings = binding.batchJobs ?? {};
    for (const item of profile.batchJobs ?? []) {
      const targetId = Object.hasOwn(bindings, item.id) ? bindings[item.id] : null;
      if (targetId == null) continue;
      const job = raw.jobs.find(({ id }) => id === targetId);
      expect(job, targetId + " のジョブ定義が見つかりません。");
      destinations.push(`Batch ${job.name ?? job.id}`);
      for (const field of ["durationSeconds", "cpu", "memoryGb", "io", "networkGb", "temporaryGb"]) {
        if (item[field] != null) job[field] = item[field];
      }
      if (item.cpu == null && item.cpuSeconds != null) {
        const estimated = median((raw.history ?? []).filter(({ jobId }) => jobId === job.id).map(({ durationSeconds }) => durationSeconds));
        const duration = estimated ?? cloud.distBase(job.durationSeconds ?? 0);
        expect(duration > 0, job.id + " のCPU秒を容量に変換するため処理時間が必要です。");
        job.cpu = item.cpuSeconds / duration;
      }
      job.usage = { ...job.usage, ...item.usage };
      for (const [field, id] of Object.entries(countBindings)) {
        if (id == null || item[field] === undefined) continue;
        if (item[field] === null || partialDbDemand && field !== "externalCalls") {
          missing(`${item.id} の ${id} に対する需要が未確認です。`, job.usage[id]);
        } else {
          job.usage[id] = item[field];
        }
      }
      job.workloadSource = { processId: item.id, source: item.source ?? "estimate", file: item.file ?? null, line: item.line ?? null };
      assumptions.push(item.id + " の処理別需要を " + job.id + " に適用。");
    }
    if (!destinations.length) workloadReview.pending.push("Workload Profileを適用するServiceの拠点またはBatchジョブが未指定です。");
    if (!dbQueriesResource && (siteId != null || aggregateBatchJobId != null) && (dbDemandUnknown || db?.qpsAtPeak > 0)) {
      workloadReview.pending.push("DB需要を割り当てる共有リソースが未指定です。");
    }
    workloadReview.destination = [...new Set(destinations)].join("、");
    if (source.source === "workload-analysis" && Array.isArray(profile.unknowns)) {
      workloadReview.advisories = [...new Set(profile.unknowns.filter(note => typeof note === "string" && note.trim()))];
    }
    raw.profile = {
      ...raw.profile, runtime: profile.runtime ?? raw.profile?.runtime, needsGpu: profile.needsGpu,
      needsPersistentLocalStorage: profile.needsPersistentLocalStorage, containerized: profile.containerized,
      storageGB: profile.storageGB, db: profile.db, egressGBPerMonth: profile.egressGBPerMonth, source, workloadReview,
    };
    raw.unknowns = [...new Set(unknowns)];
    raw.assumptions = [...new Set(assumptions)];
    return raw;
  }

  function scheduleProfile(model, calendar, execution, offsets, candidate) {
    const destination = (role, label) => candidate?.pools.find((pool) =>
      pool.role === role && (label == null || pool.label === label));
    const { start, end } = model;
    const jobs = model.jobs.map((job) => {
      const pool = candidate?.id === "regional" ? destination("batch", job.site.region) :
        destination("shared") ?? destination("batch");
      const { trigger } = job;
      return {
        id: job.id, name: job.name, type: job.type, siteId: job.site.id, timeZone: job.site.tz,
        cadence: { kind: trigger.kind, periodSeconds: trigger.period ? trigger.period / SECOND : null,
          anchorUtc: iso(trigger.anchor), parentId: trigger.parent ?? null, localTimes: trigger.kind === "local" ? trigger.times.map((time) => iso(time).slice(11, 23)) : null,
          datesUtc: trigger.kind === "once" ? trigger.times.map(iso) : null,
          weekdays: trigger.days ?? null, localDates: trigger.dates == null ? null : [...trigger.dates].map((value) => iso(value).slice(0, 10)) },
        currentOffsetSeconds: job.current / SECOND, offsetSeconds: offsets.get(job.id) / SECOND,
        earliestStartSeconds: job.earliest / SECOND, latestStartSeconds: job.latest / SECOND,
        deadlineSeconds: job.deadline / SECOND, maxFreshnessSeconds: job.freshness / SECOND,
        dependencies: job.dependencies, exclusionGroup: job.exclusionGroup, maxConcurrency: job.maxConcurrency,
        currentEnvironment: job.environment, requiredEnvironment: job.requiredEnvironment, environment: pool?.label ?? job.environment,
        retry: { ...job.retry, timeoutSeconds: Number.isFinite(job.retry.timeout) ? job.retry.timeout / SECOND : null,
          intervalSeconds: job.retry.interval / SECOND, timeout: undefined, interval: undefined },
        policy: job.policy, interruptible: job.interruptible,
        duration: job.duration, plannedDurationSeconds: plannedDuration(job) / SECOND,
        durationSources: job.durationSources.length ? job.durationSources : [model.source], workloadSource: job.workloadSource,
        resources: job.usage.map(({ key }) => key),
      };
    });
    const runs = new Map();
    for (const attempt of execution.runs) {
      if (attempt.start >= end && calendar.occurrences[attempt.index].release >= end) continue;
      if (attempt.end <= start) continue;
      for (const index of attempt.members) {
        if (!runs.has(index)) runs.set(index, []);
        runs.get(index).push({ start: iso(attempt.start), end: iso(attempt.end), status: attempt.status });
      }
    }

    const occurrences = [];
    for (const op of calendar.occurrences) {
      const result = execution.results[op.index];
      const { job, release, index } = op;
      if (release >= end || (release < start && (result?.end ?? start) <= start)) continue;
      const origin = op.parent < 0 ? release : execution.results[op.parent]?.end;
      const desired = origin == null ? null : origin + offsets.get(job.id);
      const local = (time, zone) => time == null ? null : iso(localStamp(time, zone)).slice(0, -1);
      occurrences.push({
        index, jobId: job.id, siteId: job.site.id, releaseUtc: iso(release), desiredUtc: iso(desired),
        startUtc: iso(result?.start), endUtc: iso(result?.end), startJst: local(result?.start, "Asia/Tokyo"),
        startLocal: local(result?.start, job.site.tz), timeZone: job.site.tz,
        deadlineUtc: iso(release + job.deadline), freshnessUtc: iso(release + job.freshness),
        meetsDeadline: result != null && ["completed", "merged"].includes(result.status) && result.end <= release + job.deadline,
        meetsFreshness: result != null && ["completed", "merged"].includes(result.status) && result.end <= release + job.freshness,
        predecessorIndices: op.needs, status: result?.status ?? "unplaced", reason: result?.reason ?? null,
        carryIn: release < start, carryOut: (result?.end ?? 0) > end, attempts: runs.get(index) ?? [],
      });
    }
    return { schema_version: "kakudo.schedule-profile.v1", startUtc: iso(start), endUtc: iso(end),
      timeBasis: { elapsed: "UTC", local: "IANA", dst: model.dst }, jobs, occurrences,
      calendarOmissions: calendar.omissions.map(({ localTime, equivalent, ...rest }) =>
        ({ ...rest, localTime: iso(localTime).slice(0, -1), wouldShiftToUtc: iso(equivalent) })) };
  }

  function cloudTrial(loads) {
    const { shared, service } = loads.peaks;
    return { cpuVcpu: shared.peaks.cpu, memFixedGB: loads.fixedMemoryGb,
      memConcurrentGB: Math.max(0, shared.peaks.memory - loads.fixedMemoryGb),
      dbQps: loads.dbQps, elapsedSec: 0, cpuSec: service.peaks.rps ? service.peaks.cpu / service.peaks.rps : 0,
      independent: { cpuVcpu: loads.peakBatchPart.cpu, memConcurrentGB: loads.peakBatchPart.memory, dbQps: loads.peakBatchPart.dbQps } };
  }

  function workloadProfile(model, loads, trials, simulation, ledger) {
    const { start, end } = model, { profile } = model;
    const { service, batch, shared, regional, peaks, transferredGb } = loads;
    const monthFactor = 730 * 3600 * SECOND / (end - start);
    const compact = (series) => series.filter(([from]) => from < end).map(([from, to, ...values]) => [from, Math.min(to, end), ...values]);
    const samples = trials.length ? trials : [cloudTrial(loads)];
    const point = {
      cpu: median(samples.map(({ cpuVcpu }) => cpuVcpu)),
      memoryGb: median(samples.map(({ memFixedGB, memConcurrentGB }) => memFixedGB + memConcurrentGB)),
      dbQps: median(samples.map(({ dbQps }) => dbQps)),
    };
    const dbConnections = Object.values(loads.resources).filter((item) => item.kind === "db" && item.unit === "connections");
    const db = profile.db ?? {};
    const baseMemory = loads.fixedMemoryGb;
    return {
      schema_version: "kakudo.workload-profile.v1",
      name: model.name, source: "global-batch-scheduling", estimate_status: model.source,
      runtime: profile.runtime ?? null, containerized: profile.containerized ?? null,
      needsResident: peaks.service.peaks.cpu + peaks.service.peaks.memory > 0,
      needsPersistentLocalStorage: profile.needsPersistentLocalStorage ?? null, needsGpu: profile.needsGpu ?? null,
      scheduledBatch: true, users: peaks.service.peaks.users, peakRps: peaks.service.peaks.rps, avgRps: peaks.service.means.rps,
      monthlyRequests: peaks.service.integrals.rps * monthFactor, hoursPerMonth: 730,
      cpuSecondsPerRequest: peaks.service.peaks.rps ? peaks.service.peaks.cpu / peaks.service.peaks.rps : 0,
      elapsedSecondsPerRequest: 0,
      memory: { baseGB: baseMemory, perConcurrentGB: 0, alreadyIncludesOverhead: true },
      db: Object.keys(loads.resources).length && Object.values(loads.resources).some((item) => item.kind === "db") ?
        { ...db, engine: db.engine ?? null, qpsAtPeak: point.dbQps,
          connections: dbConnections.length ? loads.dbConnections : db.connections ?? null,
          dataGB: db.dataGB ?? null, complexity: db.complexity ?? "unknown", requiredIops: db.requiredIops ?? null } : profile.db ?? null,
      storageGB: profile.storageGB ?? model.config.costs.storageGb,
      egressGBPerMonth: profile.egressGBPerMonth ?? model.config.costs.egressGbPerMonth,
      coverage: profile.source?.coverage ?? null, trials: samples, simulation,
      assessment: { point, startUtc: iso(start), endUtc: iso(end), peaks, transferredGb, requiredWorkers: peaks.batch.peaks.workers,
        simultaneousBorrowing: { service: peaks.service.peaks.cpu, batch: peaks.batch.peaks.cpu, shared: peaks.shared.peaks.cpu } },
      timeSeries: { columns: ["fromUtcEpochMs", "toUtcEpochMs", ...fields], service: compact(service), batch: compact(batch),
        shared: compact(shared), regions: Object.fromEntries(Object.entries(regional).map(([region, series]) =>
          [region, { service: compact(series.service), batch: compact(series.batch),
            serviceSummary: describe(series.service, start, end), batchSummary: describe(series.batch, start, end) }])) },
      resources: loads.resources,
      workloadSource: profile.source ?? null, ledger: ledger.estimates,
      assumptions: [...(model.raw.assumptions ?? []), "CPU・メモリの試行値はUTC時系列を合算して算出。",
        "分離後の共有DB・APIも同じリソースIDで集計。複数DBは同じ時刻の需要を合算。"],
      unknowns: [...model.unknowns, ...(profile.workloadReview?.advisories ?? []), ...(!profile.db?.engine && Object.values(loads.resources).some((item) => item.kind === "db") ?
        ["クラウドSKU選定用のDBエンジン、容量、IOPSは要確認。"] : [])],
    };
  }

  const api = { iso, importWorkload, scheduleProfile, workloadProfile, cloudTrial };
  if (node) module.exports = api;
  else globalThis.BatchProfiles = api;
})();
