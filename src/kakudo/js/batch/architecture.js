(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND, EPSILON } = node ? require("./model.js") : globalThis.Kakudo.batch.model;
  const { union, firstAfter } = node ? require("./calendar.js") : globalThis.Kakudo.batch.calendar;
  const { CPU, MEMORY, WORKERS, IO, aligned, describe } = node ? require("./loads.js") : globalThis.Kakudo.batch.loads;
  const cloud = node ? require("../cloud/engine.js") : globalThis.Kakudo.cloud.engine;

  const HOURS = 730;
  const kinds = {
    shared: "共用VM", controlled: "共用VM＋リソース制限", dedicated: "専用VM",
    onDemand: "オンデマンドBatch", regional: "地域別Batch",
  };
  const roles = { shared: "Service＋Batch", service: "Service", batch: "Batch" };

  function purchaseProfile(cpu, hours) {
    return { peakRps: 1, cpuSecondsPerRequest: cpu, hoursPerMonth: hours };
  }

  function charge(entry, replicas, hours) {
    if (cloud.priceState(entry.price) === "unknown") return null;
    return hours ? cloud.computeCost(entry, purchaseProfile(0, hours), replicas).compute : 0;
  }

  function billedSeconds(execution, model, startupSeconds) {
    const { start, end, config } = model;
    const boot = Math.round(startupSeconds * SECOND);
    const intervals = union(execution.runs.map((run) => [run.start - boot, run.end + config.idle]));
    return intervals.reduce((seconds, [from, to]) => seconds +
      Math.max(0, Math.min(end, Math.max(to, from + config.minBill * SECOND)) - Math.max(start, from)) / SECOND, 0);
  }

  function shape(entry, count, config) {
    const available = Math.max(0, count - config.reserveReplicas);
    const performance = entry.perfFactor ?? 1;
    const cores = Math.min(entry.vcpu, entry.vcpuSustained ?? entry.vcpu) * performance;
    const memory = Math.max(0, cloud.gibToGb(entry.memoryGB) - (entry.kind === "vm" ? config.osMemory : 0));
    const one = { cpu: cores * config.target, memory, workers: config.workersPerVm, io: config.ioPerVm };
    return {
      capacity: {
        cpu: one.cpu * available, memory: one.memory * available, workers: one.workers * available,
        io: one.io == null ? null : one.io * available,
      }, one,
    };
  }

  function findPool(model, catalog, spec, hours) {
    const { config } = model, { demand, footprint, role, region } = spec;
    const dr = cloud.DR_LEVELS[config.dr];
    const entries = catalog.entries.filter((entry) => entry.provider === config.provider &&
      (entry.kind === "vm" || (spec.billed && entry.kind === "container")) && entry.resident !== false);
    const matched = entries.filter((entry) => entry.region === region);
    const useProxy = !matched.length && spec.billed !== true && role === "batch" &&
      config.allowRegionalPriceProxy;
    const skus = useProxy ? entries.filter((entry) => entry.region === config.region && entry.price?.status === "synthetic") : matched;
    const fitting = [], short = [];
    for (const entry of skus) {
      const from = Math.max(config.minReplicas, dr.minReplicas, (entry.minReplicas ?? 1), 1 + config.reserveReplicas);
      const to = Math.min(config.maxReplicas, entry.maxReplicas ?? config.maxReplicas);
      for (let replicas = from; replicas <= to; replicas++) {
        const { capacity, one } = shape(entry, replicas, config);
        const availability = cloud.availabilityOf(entry, replicas, config.dr).availability;
        const gap = (field, need) => Math.max(0, need - capacity[field]) / Math.max(1, need);
        const utilizationGap = gap("cpu", demand.cpu) + gap("memory", demand.memory) + gap("workers", demand.workers) +
          (capacity.io == null ? 0 : gap("io", demand.io));
        const indivisible = footprint && (footprint.cpu > one.cpu + EPSILON || footprint.memory > one.memory + EPSILON ||
          footprint.workers > one.workers);
        const lowAvailability = role !== "batch" && config.availability !== null && availability + EPSILON < config.availability;
        const data = { role, region, label: spec.label, entry, replicas, availability, capacity, one,
          vcpu: replicas * entry.vcpu, memoryGb: replicas * cloud.gibToGb(entry.memoryGB), hours,
          monthly: charge(entry, replicas, hours), demand, requiredVcpu: cloud.requiredVcpu(purchaseProfile(demand.cpu, hours),
            { targetCpuUtilization: config.target, perfFactor: entry.perfFactor }).requiredVcpu, useProxy,
          paidOnDemand: spec.billed === true, fit: utilizationGap <= EPSILON && !indivisible && !lowAvailability,
          indivisible: Boolean(indivisible), lowAvailability, gap: utilizationGap };
        if (data.fit) {
          fitting.push(data);
          break;
        }
        short.push(data);
      }
    }
    const order = (left, right) => (left.monthly ?? Infinity) - (right.monthly ?? Infinity) ||
      left.replicas - right.replicas || left.vcpu - right.vcpu || left.memoryGb - right.memoryGb;
    if (fitting.length) return fitting.sort(order)[0];
    return short.sort((left, right) => left.indivisible - right.indivisible ||
      left.lowAvailability - right.lowAvailability || left.gap - right.gap || order(left, right))[0] ?? null;
  }

  function largestJob(model, context, calendar, region) {
    const footprint = { cpu: 0, memory: 0, workers: 0 };
    const seen = new Set();
    for (const run of context.execution.runs) {
      if (run.end <= model.start || run.start >= context.loads.verifiedTo) continue;
      const { job } = calendar.occurrences[run.index];
      if (seen.has(job.id) || (region && job.site.region !== region)) continue;
      seen.add(job.id);
      const factor = job.volume * (context.options.batchFactor ?? 1);
      footprint.cpu = Math.max(footprint.cpu, job.cpu * factor * (context.options.batchCpuFactor ?? 1));
      footprint.memory = Math.max(footprint.memory, job.memory * factor);
      footprint.workers = Math.max(footprint.workers, job.workers);
    }
    return footprint;
  }

  function protect(model, calendar, context, pools, layout, policy = "service-first") {
    const { loads, check } = context;
    const serviceShortfall = [], batchShortfall = [], contention = [], byRegion = new Map();
    let serviceCpuSeconds = 0, serviceMemorySeconds = 0, serviceIoSeconds = 0, workerSeconds = 0, lostCoreSeconds = 0;
    const { config, start } = model, end = loads.verifiedTo;
    const noCapacity = { cpu: 0, memory: 0, workers: 0, io: null };
    const shared = layout === "shared" || layout === "controlled";
    const serviceCap = pools.find((pool) => pool.role === (shared ? "shared" : "service"))?.capacity ?? noCapacity;
    const capsule = config.controls;

    function allocate(total, service, batch) {
      if (service + batch <= total + EPSILON) return [service, batch];
      const guaranteed = policy === "equal" ? Math.max(total / 2, total - batch) : total;
      const given = Math.min(service, guaranteed);
      return [given, Math.min(batch, Math.max(0, total - given))];
    }

    function record(from, to, service, batch, cap, region) {
      const elapsed = (to - from) / SECOND;
      const s = service ?? [from, to, 0, 0, 0, 0], b = batch ?? [from, to, 0, 0, 0, 0];
      let sCpu = Math.min(s[CPU], serviceCap.cpu), sMem = Math.min(s[MEMORY], serviceCap.memory);
      let sIo = Math.min(s[IO], serviceCap.io ?? Infinity);
      let bCpu = Math.min(b[CPU], cap.cpu), bMem = Math.min(b[MEMORY], cap.memory);
      let bIo = Math.min(b[IO], cap.io ?? Infinity);
      let workers = cap.workers;
      if (shared) {
        [sCpu, bCpu] = allocate(cap.cpu, s[CPU], b[CPU]);
        [sMem, bMem] = allocate(cap.memory, s[MEMORY], b[MEMORY]);
        [sIo, bIo] = allocate(cap.io ?? Infinity, s[IO], b[IO]);
        if (layout === "controlled") {
          bCpu = Math.min(bCpu, capsule.cpu ?? Infinity, Math.max(0, cap.cpu - capsule.reserved));
          bMem = Math.min(bMem, capsule.memory ?? Infinity);
          workers = Math.min(workers, capsule.workers ?? Infinity);
        }
        if (s[CPU] > 0 && b[CPU] > 0 && s[CPU] + b[CPU] > cap.cpu + EPSILON) contention.push([from, to]);
      }
      const serviceCpu = s[CPU] > sCpu + EPSILON, serviceMemory = s[MEMORY] > sMem + EPSILON;
      const serviceIo = s[IO] > sIo + EPSILON, worker = b[WORKERS] > workers;
      if (serviceCpu) serviceCpuSeconds += elapsed;
      if (serviceMemory) serviceMemorySeconds += elapsed;
      if (serviceIo) serviceIoSeconds += elapsed;
      if (worker) workerSeconds += elapsed;
      if (serviceCpu || serviceMemory || serviceIo) serviceShortfall.push([from, to]);
      if (b[CPU] > bCpu + EPSILON || b[MEMORY] > bMem + EPSILON || b[IO] > bIo + EPSILON || worker) {
        batchShortfall.push([from, to]);
        lostCoreSeconds += (b[CPU] - bCpu) * elapsed;
        if (b[CPU] > bCpu + EPSILON) {
          if (!byRegion.has(region)) byRegion.set(region, []);
          byRegion.get(region).push([from, to, bCpu / b[CPU]]);
        }
      }
    }

    if (shared) aligned(loads.service, loads.batch, (from, to, s, b) => record(from, to, s, b, serviceCap, ""));
    else {
      for (const s of loads.service) record(s[0], s[1], s, null, noCapacity, "");
      const batchCap = (label) => pools.find((pool) => pool.role === "batch" && pool.label === label)?.capacity ?? noCapacity;
      if (layout === "regional") {
        for (const [region, { batch }] of Object.entries(loads.regional)) {
          const cap = batchCap(region);
          for (const b of batch) record(b[0], b[1], null, b, cap, region);
        }
      } else {
        const cap = batchCap("Batch");
        for (const b of loads.batch) record(b[0], b[1], null, b, cap, "");
      }
    }

    const seconds = (values) => union(values).reduce((total, [from, to]) => total + (to - from) / SECOND, 0);
    let projectedAdditionalMisses = 0;
    if (byRegion.size) {
      for (const op of calendar.occurrences) {
        if (op.release < start || op.release >= model.end) continue;
        const result = context.execution.results[op.index];
        if (result?.start == null || !["completed", "merged"].includes(result.status)) continue;
        const due = op.release + Math.min(op.job.deadline, op.job.freshness);
        if (result.end > due) continue;
        const intervals = byRegion.get(layout === "regional" ? op.job.site.region : "");
        if (!intervals) continue;
        let lost = 0;
        for (let index = firstAfter(intervals, result.start, (item) => item[1]);
          index < intervals.length && intervals[index][0] < result.end; index++) {
          const [from, to, fraction] = intervals[index];
          lost += (Math.min(result.end, to) - Math.max(result.start, from)) * (1 - fraction);
        }
        if (result.end + lost > due + EPSILON) projectedAdditionalMisses++;
      }
    }
    const serviceSeconds = seconds(serviceShortfall), batchSeconds = seconds(batchShortfall);
    const db = Object.values(loads.resources).filter((resource) => resource.kind === "db");
    const api = Object.values(loads.resources).filter((resource) => resource.kind === "api");
    const exceeded = (resources) => resources.some((resource) => resource.checks.some((limit) => limit.excess > EPSILON));
    return { serviceSeconds, serviceCpuSeconds, serviceMemorySeconds, serviceIoSeconds, batchSeconds, workerSeconds,
      dbExceeded: exceeded(db), apiExceeded: exceeded(api), cpuContentionSeconds: seconds(contention), lostCoreSeconds,
      projectedAdditionalMisses, deadlineRate: check.deadlineRate,
      shortageRate: serviceSeconds / ((end - start) / SECOND), avgWaitBySite: check.avgWaitBySite };
  }

  function commonCosts(catalog, model, context, pools, layout, startupSeconds) {
    const { loads, execution } = context, { costs, provider } = model.config;
    const factor = HOURS * 3600 * SECOND / (model.end - model.start);
    const storage = catalog.entries.find((entry) => entry.kind === "storage" && entry.provider === provider);
    const published = (price, quantity) => quantity === 0 ? 0 : quantity == null || cloud.priceState(price) === "unknown" ?
      null : price.amount * quantity;
    let serviceCompute = 0, batchCompute = 0, onDemandCompute = 0;
    const add = (current, next) => current == null || next == null ? null : current + next;
    for (const pool of pools) {
      const hours = pool.paidOnDemand ? billedSeconds(execution, model, startupSeconds) * factor / 3600 : HOURS;
      const cost = charge(pool.entry, pool.replicas, hours);
      if (pool.paidOnDemand) onDemandCompute = add(onDemandCompute, cost);
      else if (pool.role === "batch") batchCompute = add(batchCompute, cost);
      else serviceCompute = add(serviceCompute, cost);
    }
    const shared = catalog.sharedCosts ?? {};
    const crossRegionGb = layout === "regional" ? loads.regionalInterRegionGb : loads.interRegionGb;
    return {
      serviceCompute, batchCompute, onDemandCompute, database: costs.dbMonthly,
      storage: published(storage?.price, costs.storageGb),
      temporaryStorage: layout === "onDemand" && pools.some((pool) => pool.paidOnDemand) ?
        published(storage?.price, costs.stoppedStorageGb) : 0,
      egress: published(shared.egressPerGB, costs.egressGbPerMonth),
      interRegionTransfer: crossRegionGb <= EPSILON ? 0 :
        costs.interRegionUsdPerGb == null ? null : crossRegionGb * factor * costs.interRegionUsdPerGb,
      loadBalancer: published(shared.loadBalancerMonthly, 1),
      monitoring: costs.monitoringMonthly, licenses: costs.licenseMonthly,
      operations: costs.operationsPerPoolMonthly == null ? null : pools.length * costs.operationsPerPoolMonthly,
    };
  }

  function totalCost(items) {
    return Object.values(items).some((amount) => amount == null) ? null : Object.values(items).reduce((total, amount) => total + amount, 0);
  }

  function assess(model, calendar, catalog, context, layout, startupSeconds) {
    const { config, start } = model, { loads, check } = context;
    const { verifiedTo: end } = loads;
    const specs = [], reasons = [], unknowns = [], pools = [];
    const capacityGap = {};
    const shared = layout === "shared" || layout === "controlled";
    const batchSpec = (series, region, label, billed = false) => {
      const { peaks } = describe(series, start, end);
      if (!peaks.concurrency) return;
      specs.push({ role: "batch", region, label, demand: peaks, billed,
        footprint: largestJob(model, context, calendar, layout === "regional" ? label : null) });
    };

    if (shared) {
      const { peaks } = describe(loads.shared, start, end);
      const servicePeak = describe(loads.service, start, end).peaks;
      const batchPeak = describe(loads.batch, start, end).peaks;
      if (layout === "controlled") {
        if (config.serviceReservation && config.controls.reserved < servicePeak.cpu - EPSILON) {
          reasons.push("Service予約CPUが必要量に届きません。");
        }
        peaks.cpu = Math.max(peaks.cpu, config.controls.reserved + batchPeak.cpu);
      }
      specs.push({ role: "shared", region: config.region, label: roles.shared, demand: peaks, footprint: largestJob(model, context, calendar) });
    } else {
      specs.push({ role: "service", region: config.region, label: roles.service, demand: describe(loads.service, start, end).peaks });
      if (layout === "regional") {
        for (const [region, { batch }] of Object.entries(loads.regional)) {
          batchSpec(batch, config.regions[region] ?? region, region);
        }
      } else batchSpec(loads.batch, config.region, "Batch", layout === "onDemand");
    }
    const paidHours = layout === "onDemand" ? HOURS * billedSeconds(context.execution, model, startupSeconds) * SECOND / (model.end - start) : HOURS;
    for (const spec of specs) {
      const pool = findPool(model, catalog, spec, spec.billed ? paidHours : HOURS);
      if (!pool) {
        unknowns.push(spec.label + " のリージョンまたはレプリカ条件に対応するSKUを確認してください (" + spec.region + ")。");
        continue;
      }
      pools.push(pool);
      if (!pool.fit) {
        const gap = Object.fromEntries(["cpu", "memory", "workers", "io"].map((field) =>
          [field, pool.capacity[field] == null ? null : Math.max(0, pool.demand[field] - pool.capacity[field])]));
        capacityGap[pool.label] = gap;
        if (pool.indivisible) reasons.push(spec.label + " の単一ジョブが1台の容量を超えています。");
        if (pool.lowAvailability) reasons.push(spec.label + " が設定した可用性の目標を満たしません。");
        if (Object.values(gap).some((amount) => amount > EPSILON)) reasons.push(spec.label + " のSKUまたは台数上限で必要容量を確保できません。");
      }
    }

    if (shared && config.independentMaintenance) reasons.push("ServiceとBatchの独立保守が必要です。");
    if (layout === "shared" && config.serviceReservation) reasons.push("Service用CPU予約が必要です。");
    if (layout !== "regional" && config.requireRegionalBatch) reasons.push("地域内のBatch実行が必須です。");
    if (model.profile.needsGpu === true) reasons.push("GPUが必須です。対象カタログにGPU候補がありません。");
    if (model.profile.needsPersistentLocalStorage === true && layout === "onDemand") {
      reasons.push("Batch実行環境にローカル永続ストレージが必要です。");
    }
    for (const job of model.jobs) {
      if (job.placements && !job.placements.includes(layout)) reasons.push(job.id + " の実行環境要件に一致しません。");
    }
    let networkPeakMs = 0, networkUnknown = false;
    for (const siteId of loads.activeSites) {
      const site = model.sites.get(siteId);
      const latency = layout === "regional" ? site.network.regionalMs : site.network.centralMs;
      if (latency === null) networkUnknown = true;
      else networkPeakMs = Math.max(networkPeakMs, latency);
    }
    if (config.maxNetworkLatencyMs !== null) {
      if (networkUnknown) unknowns.push("拠点から実行先・共有システムへの経路遅延を入力してください。");
      if (networkPeakMs > config.maxNetworkLatencyMs) reasons.push("拠点のネットワーク遅延が許容値を超えています。");
    }
    const structuralFit = reasons.length === 0 && pools.length === specs.length &&
      !(config.maxNetworkLatencyMs !== null && networkUnknown);
    const protection = protect(model, calendar, context, pools, layout);
    if (pools.length === specs.length) {
      if (protection.serviceSeconds > EPSILON) reasons.push("Serviceに必要なCPU・メモリ・I/Oを確保できない時間があります。");
      if (protection.batchSeconds > EPSILON) reasons.push("Batchの需要が実行枠・リソース上限を超えています。");
    }
    if (check.hard) reasons.push("Batchの開始条件・依存・期限・鮮度に関する違反 " + check.hard + " 件。");
    if (check.resourceViolations) reasons.push("DB・API等の共有資源の上限超過 " + check.resourceViolations + " 項目。");
    for (const item of Object.values(loads.resources)) {
      if (item.unknown) unknowns.push(item.id + " の容量・時間窓上限を確認してください。");
    }

    const costs = commonCosts(catalog, model, context, pools, layout, startupSeconds);
    const monthlyCost = pools.length === specs.length ? totalCost(costs) : null;
    if (monthlyCost === null) {
      const missing = Object.keys(costs).filter((key) => costs[key] === null);
      if (missing.length) unknowns.push("月額費用の未入力項目 " + missing.join("、") + "。");
    }
    if (model.unknowns.length) unknowns.push(...model.unknowns);
    const complexity = pools.length + (layout === "controlled" || layout === "onDemand" ? 1 : 0);
    return {
      id: layout, label: kinds[layout], separation: !shared, structuralFit,
      status: reasons.length ? "infeasible" : unknowns.length ? "unknown" : "fit",
      reasons, unknowns: [...new Set(unknowns)], pools, protection, costs, monthlyCost, complexity, capacityGap,
      batchActiveSeconds: loads.peaks.batch.activeSeconds, paidHours: layout === "onDemand" ? paidHours : null,
      startupDelaySeconds: layout === "onDemand" ? (context.options.startDelay ?? 0) / SECOND : null,
      requiredVcpuAtReference: specs.reduce((sum, spec) => sum + cloud.requiredVcpu(purchaseProfile(spec.demand.cpu, HOURS),
        { targetCpuUtilization: config.target }).requiredVcpu, 0),
      networkPeakMs: networkUnknown ? null : networkPeakMs,
      vcpu: pools.reduce((sum, pool) => sum + pool.vcpu, 0), memoryGb: pools.reduce((sum, pool) => sum + pool.memoryGb, 0),
      workers: pools.reduce((sum, pool) => sum + pool.capacity.workers, 0),
      vmCount: pools.filter((pool) => pool.entry.kind === "vm").reduce((sum, pool) => sum + pool.replicas, 0),
      executionUnits: pools.reduce((sum, pool) => sum + pool.replicas, 0),
    };
  }

  function pick(candidates) {
    const ranked = candidates.filter((candidate) => candidate.status === "fit")
      .sort((left, right) => left.monthlyCost - right.monthlyCost || left.complexity - right.complexity ||
        left.vcpu - right.vcpu);
    return { recommended: ranked[0] ?? null, status: ranked.length ? "fit" :
      candidates.some((candidate) => candidate.status === "unknown") ? "unknown" : "infeasible" };
  }

  const api = { HOURS, kinds, billedSeconds, assess, protect, largestJob, commonCosts, totalCost, pick };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).architecture = api;
})();
