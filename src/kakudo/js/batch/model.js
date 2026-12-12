(() => {
  "use strict";

  const SECOND = 1000;
  const DAY = 86400 * SECOND;
  const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
  const EPSILON = 1e-8;

  function expect(condition, message) {
    if (!condition) throw new Error(message);
  }

  function choice(value, values, label) {
    expect(values.includes(value), label + " は " + values.join(" / ") + " で指定してください。");
    return value;
  }

  function number(value, label, min = 0, max = Infinity) {
    expect(Number.isFinite(value) && value >= min && value <= max, label + " の数値が範囲外です。");
    return value;
  }

  function integer(value, label, min = 0, max = Infinity) {
    expect(Number.isSafeInteger(value), label + " は整数で指定してください。");
    return number(value, label, min, max);
  }

  function range(value, label, min = 0) {
    const low = number(typeof value === "number" ? value : value?.low, label, min);
    const base = number(typeof value === "number" ? value : value?.base, label, low);
    const high = number(typeof value === "number" ? value : value?.high, label, base);
    return { low, base, high };
  }

  function milliseconds(seconds) {
    return Math.round(seconds * SECOND);
  }

  function clock(value, end = false) {
    const parts = /^([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,3}))?)?$/.exec(value);
    expect(parts && +parts[2] < 60 && +(parts[3] || 0) < 60 &&
      (+parts[1] < 24 || (end && value === "24:00")), "現地時刻が不正です (" + value + ")。");
    return milliseconds(+parts[1] * 3600 + +parts[2] * 60 + +(parts[3] || 0) + Number("0." + (parts[4] || 0)));
  }

  function day(value) {
    const time = Date.parse(value + "T00:00:00Z");
    expect(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value, "日付が不正です (" + value + ")。");
    return time;
  }

  function instant(value) {
    const parts = /^(\d{4}-\d{2}-\d{2})T(\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)(Z|[+-]\d\d:\d\d)$/.exec(value);
    expect(parts && Number.isFinite(Date.parse(value)), "UTCオフセット付きの日時が必要です (" + value + ")。");
    day(parts[1]);
    clock(parts[2]);
    return Date.parse(value);
  }

  function named(items, label) {
    expect(Array.isArray(items), label + " は配列で指定してください。");
    const map = new Map();
    for (const item of items) {
      expect(typeof item?.id === "string" && /^[^:\s]+$/u.test(item.id), label + " のIDが不正です。");
      expect(!map.has(item.id), label + " のIDが重複しています (" + item.id + ")。");
      map.set(item.id, item);
    }
    return map;
  }

  function weekdays(values, label) {
    return [...new Set(values.map((value) => integer(value, label, 0, 6)))];
  }

  function windows(values, days) {
    return values.map((window) => {
      const pair = Array.isArray(window) ? window : [window.start, window.end];
      const from = clock(pair[0]), to = clock(pair[1], true);
      expect(from !== to, "時間帯の開始と終了が同じです。終日には 00:00〜24:00 を指定してください。");
      return { from, to, days: weekdays(window.days ?? days, "時間帯の曜日") };
    });
  }

  function distribution(history, timing) {
    if (!history.length) return timing;
    const values = [...history].sort((left, right) => left - right);
    const middle = Math.floor(values.length / 2);
    const base = (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
    return { low: values[0], base, high: values.at(-1), samples: values };
  }

  function resourceKey(resource, site, environment) {
    switch (resource.scope) {
      case "global": return resource.id;
      case "site": return resource.id + ":" + site.id;
      case "region": return resource.id + ":" + site.region;
      case "vm": return resource.id + ":" + environment;
      case "system": {
        const target = Object.hasOwn(site.systems, resource.system) && site.systems[resource.system];
        expect(typeof target === "string" && target.length, site.id + " の共有システム " + resource.system + " を設定してください。");
        return resource.id + ":" + target;
      }
    }
  }

  function usage(input, resources, site, environment, service = false) {
    return Object.entries(input ?? {}).map(([id, value]) => {
      const resource = resources.get(id);
      expect(resource, "未定義の共有リソース (" + id + ")。");
      const key = resourceKey(resource, site, environment);
      if (typeof value === "number") return { key, resource, amount: number(value, id), bursts: [] };
      expect(resource.mode === "rate" && !service, id + " のバースト指定はバッチのレート資源に使用できます。");
      const total = number(value?.total, id + " の処理量");
      const bursts = (value.bursts ?? []).map(({ atSeconds, count }) => ({
        offset: milliseconds(number(atSeconds, id + " の呼び出し時刻")), count: number(count, id + " の呼び出し数"),
      }));
      const discrete = bursts.reduce((sum, burst) => sum + burst.count, 0);
      expect(discrete <= total + EPSILON, id + " のバースト呼び出し数が総数を超えています。");
      return { key, resource, amount: Math.max(0, total - discrete), bursts };
    });
  }

  function serviceLoad(raw, site, resources) {
    return {
      cpu: number(raw.cpu, site.id + " Service CPU"),
      memory: number(raw.baseMemoryGb, site.id + " Service 基礎メモリ"),
      requestMemory: number(raw.requestMemoryGb ?? 0, site.id + " Service リクエスト用メモリ"),
      users: number(raw.users ?? 0, site.id + " Service 利用者数"),
      requests: number(raw.requestsPerSecond ?? 0, site.id + " Service RPS"),
      io: number(raw.io ?? 0, site.id + " Service I/O"),
      usage: usage(raw.usage, resources, site, site.environment, true),
    };
  }

  function schedule(input, jobId, start) {
    expect(input, jobId + " に schedule がありません。");
    switch (input.kind) {
      case "elapsed":
        return { kind: input.kind, period: milliseconds(number(input.periodSeconds, jobId + " の周期", 1)),
          anchor: input.anchor === undefined ? start : instant(input.anchor) };
      case "local": {
        const times = input.times.map((value) => clock(value));
        expect(times.length && new Set(times).size === times.length, jobId + " の現地実行時刻は重複のない一覧で指定してください。");
        return { kind: input.kind, times, days: weekdays(input.weekdays ?? WEEKDAYS, jobId + " の曜日"),
          dates: input.dates ? new Set(input.dates.map(day)) : null };
      }
      case "once": {
        const times = input.times.map(instant);
        expect(times.length && new Set(times).size === times.length, jobId + " の実行日時は重複のない一覧で指定してください。");
        return { kind: input.kind, times };
      }
      case "after":
        expect(typeof input.jobId === "string", jobId + " に起動元のジョブIDが必要です。");
        return { kind: input.kind, parent: input.jobId };
      default:
        throw new Error(jobId + " の実行方式が不正です。");
    }
  }

  function dependencies(jobs) {
    const completed = new Set(), visiting = new Set(), ordered = [];
    function visit(job) {
      if (completed.has(job.id)) return;
      expect(!visiting.has(job.id), job.id + " に循環依存があります。");
      visiting.add(job.id);
      for (const id of job.dependencies) {
        expect(jobs.has(id), job.id + " の依存先 " + id + " が見つかりません。");
        visit(jobs.get(id));
      }
      visiting.delete(job.id);
      completed.add(job.id);
      ordered.push(job);
    }
    for (const job of jobs.values()) visit(job);
    return ordered;
  }

  function placements(raw = {}) {
    const costKeys = ["storageGb", "dbMonthly", "egressGbPerMonth", "monitoringMonthly", "licenseMonthly",
      "operationsPerPoolMonthly", "interRegionUsdPerGb", "stoppedStorageGb"];
    const costs = Object.fromEntries(costKeys.map((key) => [key,
      raw.costs?.[key] == null ? null : number(raw.costs[key], key)]));
    const minReplicas = integer(raw.minReplicas ?? 1, "最小レプリカ数", 1);
    const reserveReplicas = integer(raw.reserveReplicas ?? 0, "障害時の予備レプリカ数", 0);
    return {
      target: number(raw.targetCpuUtilization ?? 0.7, "目標CPU使用率", 0.01, 1),
      minReplicas, reserveReplicas,
      maxReplicas: integer(raw.maxReplicas ?? 10, "最大レプリカ数", minReplicas),
      targetReliability: number(raw.targetReliability ?? 0.9, "需要・期限の同時充足率", 0, 1),
      availability: raw.availability == null ? null : number(raw.availability, "Service可用性目標", 0, 1),
      dr: choice(raw.dr ?? "single", ["single", "multiaz"], "冗長化方式"),
      provider: raw.provider ?? "AWS", region: raw.region ?? "ap-northeast-1",
      regions: raw.regions ?? {},
      allowRegionalPriceProxy: raw.allowRegionalPriceProxy === true,
      independentMaintenance: raw.independentMaintenance === true,
      serviceReservation: raw.serviceReservation === true,
      requireRegionalBatch: raw.requireRegionalBatch === true,
      maxNetworkLatencyMs: raw.maxNetworkLatencyMs == null ? null : number(raw.maxNetworkLatencyMs, "許容ネットワーク遅延"),
      osMemory: number(raw.osMemoryGb ?? 0.5, "VMごとのOSメモリ"),
      workersPerVm: integer(raw.workersPerVm ?? 8, "VMごとのWorker数", 1),
      ioPerVm: raw.ioPerVm == null ? null : number(raw.ioPerVm, "VMごとのI/O容量"),
      controls: {
        cpu: raw.controls?.batchCpu == null ? null : number(raw.controls.batchCpu, "Batch CPU quota", 0.001),
        memory: raw.controls?.batchMemoryGb == null ? null : number(raw.controls.batchMemoryGb, "Batchメモリ上限"),
        workers: raw.controls?.batchWorkers == null ? null : integer(raw.controls.batchWorkers, "Batch Worker上限", 1),
        reserved: number(raw.controls?.serviceReservedCpu ?? 0, "Service予約CPU"),
      },
      startup: range(raw.onDemand?.startupSeconds ?? 60, "起動時間"),
      prewarm: milliseconds(number(raw.onDemand?.prewarmSeconds ?? 0, "事前起動の先行時間")),
      minBill: number(raw.onDemand?.minBillingSeconds ?? 60, "最小課金時間"),
      idle: milliseconds(number(raw.onDemand?.idleShutdownSeconds ?? 0, "アイドル終了待ち時間")),
      costs,
    };
  }

  function normalize(raw) {
    expect(raw && typeof raw === "object", "シナリオのJSONオブジェクトが必要です。");
    const start = instant(raw.start), end = instant(raw.end);
    expect(end > start, "評価終了は評価開始より後にしてください。");
    const unknowns = [...(raw.unknowns ?? [])];
    const resources = named((raw.resources ?? []).map((resource) => {
      const scope = choice(resource.scope ?? "global", ["global", "site", "region", "system", "vm"], resource.id);
      const mode = choice(resource.mode ?? "capacity", ["capacity", "rate"], resource.id);
      const capacity = resource.capacity == null ? null : number(resource.capacity, resource.id + " の容量");
      const window = resource.windowSeconds == null ? null : milliseconds(number(resource.windowSeconds, resource.id + " の時間窓", 0.001));
      const windowLimit = resource.windowLimit == null ? null : number(resource.windowLimit, resource.id + " の時間窓上限");
      const burstLimit = resource.burstLimit == null ? null : number(resource.burstLimit, resource.id + " のバースト上限");
      const burstWindow = milliseconds(number(resource.burstSeconds ?? 1, resource.id + " のバースト時間窓", 0.001));
      expect(windowLimit === null || window !== null, resource.id + " の時間窓を指定してください。");
      expect(mode === "rate" || (window === null && burstLimit === null), resource.id + " の時間窓はレート資源に指定してください。");
      return { ...resource, scope, mode, capacity, window, windowLimit, burstLimit, burstWindow };
    }), "リソース");

    const sites = named(raw.sites?.map((input) => {
      const tz = input.timeZone;
      expect(typeof tz === "string" && !/^[+-]/.test(tz), input.id + " にIANAタイムゾーンが必要です。");
      new Intl.DateTimeFormat("en", { timeZone: tz });
      const workdays = weekdays(input.workdays ?? [1, 2, 3, 4, 5], input.id + " の稼働曜日");
      const location = input.location == null ? null : {
        latitude: number(input.location.latitude, input.id + " の緯度", -90, 90),
        longitude: number(input.location.longitude, input.id + " の経度", -180, 180),
      };
      const site = {
        id: input.id, name: input.name ?? input.id, country: input.country ?? null,
        region: input.region ?? "default", tz, location, workdays,
        holidays: new Set((input.holidays ?? []).map(day)),
        business: windows(input.businessHours ?? [], workdays), shifts: windows(input.shifts ?? [], workdays),
        maintenance: windows(input.maintenance ?? [], WEEKDAYS),
        volume: number(input.volume ?? 1, input.id + " の処理量倍率", 0),
        priority: number(input.priority ?? 0, input.id + " の優先度"),
        environment: input.environment ?? "shared",
        systems: input.systems ?? {},
        network: {
          centralMs: input.network?.centralMs == null ? null : number(input.network.centralMs, input.id + " の広域遅延"),
          regionalMs: input.network?.regionalMs == null ? null : number(input.network.regionalMs, input.id + " の地域内遅延"),
          crossRegionFraction: number(input.network?.crossRegionFraction ?? 1, input.id + " の広域転送割合", 0, 1),
          regionalCrossRegionFraction: number(input.network?.regionalCrossRegionFraction ?? input.network?.crossRegionFraction ?? 1,
            input.id + " の地域分離時の広域転送割合", 0, 1),
        },
        offHoursFactor: number(input.service?.offHoursFactor ?? 0.25, input.id + " の営業時間外需要倍率", 0, 1),
      };
      site.service = input.service && !input.service.timeline ? serviceLoad(input.service, site, resources) : null;
      site.explicitService = (input.service?.timeline ?? []).map((row) => ({
        from: instant(row.start), to: instant(row.end), load: serviceLoad(row, site, resources),
      }));
      site.latencyTargetMs = input.service?.latencyTargetMs == null ? null : number(input.service.latencyTargetMs, input.id + " の応答時間目標", 0.001);
      site.availabilityTarget = input.service?.availabilityTarget == null ? null :
        number(input.service.availabilityTarget, input.id + " の可用性目標", 0, 1);
      if (input.service === undefined) unknowns.push(site.id + " のService負荷が未入力です。");
      site.explicitService.sort((left, right) => left.from - right.from);
      expect(site.explicitService.every((row, index, rows) => row.from < row.to && (!index || rows[index - 1].to <= row.from)),
        site.id + " のService時系列に不正な区間または重複があります。");
      if (input.service?.timeline && input.service.zeroOutsideTimeline !== true) {
        let knownUntil = start;
        for (const row of site.explicitService) {
          if (row.from <= knownUntil) knownUntil = Math.max(knownUntil, row.to);
        }
        if (knownUntil < end) unknowns.push(site.id + " のService時系列が評価期間をカバーしていません。");
      }
      return site;
    }), "拠点");
    expect(sites.size, "少なくとも1拠点を定義してください。");

    const history = new Map();
    for (const record of raw.history ?? []) {
      if (!history.has(record.jobId)) history.set(record.jobId, []);
      history.get(record.jobId).push({ duration: number(record.durationSeconds, record.jobId + " の実行履歴", 0.001),
        source: choice(record.source ?? "user", ["synthetic", "estimate", "observed", "user"], "実行履歴の出所") });
    }
    const jobs = named(raw.jobs?.map((input) => {
      const site = sites.get(input.siteId);
      expect(site, input.id + " の拠点が見つかりません。");
      const trigger = schedule(input.schedule, input.id, start);
      const earliest = milliseconds(number(input.earliestStartSeconds ?? 0, input.id + " の最早開始"));
      const deadline = milliseconds(number(input.deadlineSeconds, input.id + " の完了期限", 0.001));
      const latest = milliseconds(number(input.latestStartSeconds ?? deadline / SECOND, input.id + " の最遅開始", earliest / SECOND));
      const environment = input.environment ?? site.environment;
      const policy = choice(input.policy ?? "queue", ["queue", "skip", "merge", "overlap"], input.id + " の前回残留方針");
      expect(!["skip", "merge"].includes(policy) || input.acceptResultChange === true,
        input.id + " でSkip/Mergeを使用するには処理結果への影響を承認してください。");
      const maxConcurrency = integer(input.maxConcurrency ?? 1, input.id + " の最大同時実行数", 1);
      expect(policy === "overlap" ? maxConcurrency > 1 : maxConcurrency === 1,
        input.id + " の並列実行には Overlap と2以上の最大同時実行数が必要です。");
      const retry = input.retry ?? {};
      const records = history.get(input.id) ?? [];
      const duration = distribution(records.map((row) => row.duration), range(input.durationSeconds, input.id + " の処理時間", 0.001));
      return {
        id: input.id, name: input.name ?? input.id, type: input.type ?? "batch", site, trigger, earliest, latest,
        deadline, freshness: milliseconds(number(input.maxFreshnessSeconds ?? deadline / SECOND, input.id + " の最大鮮度遅延", 0.001)),
        current: milliseconds(number(input.currentOffsetSeconds ?? 0, input.id + " の現行開始オフセット")),
        duration, durationSources: [...new Set(records.map(({ source }) => source))], workloadSource: input.workloadSource ?? null,
        cpu: number(input.cpu, input.id + " CPU"), memory: number(input.memoryGb, input.id + " メモリ"),
        io: number(input.io ?? 0, input.id + " I/O"), volume: number(input.volume ?? site.volume, input.id + " の処理量倍率"),
        networkGb: number(input.networkGb ?? 0, input.id + " の通信GB"), temporaryGb: number(input.temporaryGb ?? 0, input.id + " の一時保存GB"),
        workers: integer(input.workers ?? 1, input.id + " Worker数", 1),
        priority: number(input.priority ?? site.priority, input.id + " の優先度"),
        availability: choice(input.availability ?? "any", ["any", "business", "outside-business", "shift"], input.id + " の実行可能時間"),
        windows: windows(input.windows ?? [], WEEKDAYS),
        onlyWorkdays: input.onlyWorkdays === true,
        dependencies: [...new Set([...(input.dependencies ?? []), ...(trigger.parent ? [trigger.parent] : [])])],
        exclusionGroup: input.exclusionGroup ?? null, policy, maxConcurrency, environment,
        requiredEnvironment: input.requiredEnvironment ?? null,
        placements: input.allowedPlacements ?? null,
        interruptible: input.interruptible === true,
        retry: {
          limit: integer(retry.limit ?? 0, input.id + " のリトライ上限", 0, 100),
          interval: milliseconds(number(retry.intervalSeconds ?? 30, input.id + " のリトライ間隔")),
          timeout: retry.timeoutSeconds == null ? Infinity : milliseconds(number(retry.timeoutSeconds, input.id + " のタイムアウト", 0.001)),
          policy: choice(retry.policy ?? "fixed", ["immediate", "fixed", "backoff", "jitter"], input.id + " のリトライ方針"),
          idempotent: retry.idempotent ?? null,
        },
        usage: usage(input.usage, resources, site, environment),
      };
    }), "ジョブ");
    expect(jobs.size, "少なくとも1件のジョブ定義が必要です。");
    for (const id of history.keys()) expect(jobs.has(id), "実行履歴のジョブ " + id + " が見つかりません。");
    const uncertainty = raw.uncertainty ?? {};
    const outage = raw.outage ? {
      start: instant(raw.outage.start), end: instant(raw.outage.end), resource: raw.outage.resource,
      recoveryRate: raw.outage.recoveryPerMinute == null ? null : number(raw.outage.recoveryPerMinute, "復旧後処理率"),
    } : null;
    if (outage) {
      expect(outage.start < outage.end, "障害の終了は発生時刻より後にしてください。");
      expect(resources.has(outage.resource), "障害の共有リソースが定義されていません。");
    }
    const profile = raw.profile ?? {};
    const config = placements(raw.architecture);
    for (const site of sites.values()) {
      if (site.availabilityTarget !== null) config.availability = Math.max(config.availability ?? 0, site.availabilityTarget);
    }
    return {
      raw, name: raw.name ?? "Batch計画", start, end, sites, resources, jobs: dependencies(jobs), outage,
      unknowns, source: choice(raw.source ?? "user", ["synthetic", "estimate", "observed", "user"], "入力の出所"),
      dst: {
        gap: choice(raw.dst?.gap ?? "skip", ["skip", "forward"], "夏時間の欠落時刻"),
        fold: choice(raw.dst?.fold ?? "earlier", ["earlier", "later"], "夏時間の重複時刻"),
      },
      uncertainty: {
        duration: range(uncertainty.sharedDurationMultiplier ?? 1, "共有依存先による時間倍率", 0.001),
        batch: range(uncertainty.batchDemandMultiplier ?? 1, "Batch需要倍率", 0.001),
        service: range(uncertainty.serviceDemandMultiplier ?? 1, "Service需要倍率", 0),
        apiOutageProbability: number(uncertainty.apiOutageProbability ?? 0, "API障害確率", 0, 1),
      },
      config,
      profile, resolution: milliseconds(number(raw.resolutionSeconds ?? 30, "探索分解能", 0.001)),
      trials: integer(raw.trials ?? 200, "試行回数", 0),
      seed: integer(raw.seed ?? 42, "乱数シード", 0, 2 ** 32 - 1),
      timeLimitMs: number(raw.timeLimitMs ?? 5000, "探索の時間上限"),
    };
  }

  const api = { SECOND, DAY, EPSILON, expect, choice, number, integer, milliseconds, clock, day, instant, normalize };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).model = api;
})();
