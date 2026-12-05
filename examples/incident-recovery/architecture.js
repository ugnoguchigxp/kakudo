(() => {
  "use strict";

  const node = typeof module === "object";
  const { connect, identifier, requireThat, unique } = node ? require("./topology.js") : globalThis.IncidentTopology;
  const { create } = node ? require("../global-batch-scheduling/presets.js") : globalThis.BatchPresets;
  const { normalize } = node ? require("../global-batch-scheduling/model.js") : globalThis.BatchModel;
  const { prepare } = node ? require("../global-batch-scheduling/calendar.js") : globalThis.BatchTime;
  const { computeCost } = node ? require("../cloud-architecture/engine.js") : globalThis.CloudSizing;
  const cloud = node ? require("../cloud-architecture/catalog.json") : globalThis.CloudCatalog;
  const ledger = node ? require("./ledger-data.js") : globalThis.IncidentLedger;
  const range = (id) => ledger.estimates[id];

  function batchContext(raw) {
    const model = normalize(raw);
    const { occurrences } = prepare(model);
    const jobsBySite = new Map();
    const backlog = [];
    for (const occurrence of occurrences) {
      const job = occurrence.job;
      jobsBySite.set(job.site.id, (jobsBySite.get(job.site.id) ?? 0) + 1);
      if (!model.outage || occurrence.release < model.outage.start || occurrence.release >= model.outage.end) continue;
      if (job.usage.some(({ resource }) => resource.id === model.outage.resource)) {
        backlog.push({ jobId: job.id, siteId: job.site.id, releaseAt: new Date(occurrence.release).toISOString() });
      }
    }
    const outage = model.outage ? { jobs: backlog.length, runs: backlog,
      arrivalPerMinute: backlog.length / ((model.outage.end - model.outage.start) / 60000), recoveryPerMinute: model.outage.recoveryRate } : null;
    return { sites: [...model.sites.values()].map(({ id, name, region, tz }) => ({ id, name, region, timeZone: tz })),
      siteCount: model.sites.size, jobsBySite, outage, source: model.source };
  }

  const layouts = {
    shared: "Service・Batch共用VM", dedicated: "Service専用VM＋Batch専用VM", isolated: "共用VM内のコンテナ分離",
    regional: "地域別Batch実行環境", standby: "待機系を持つ冗長構成",
  };
  const faults = {
    oom: ["BatchのOOM", range("E-001").base, range("E-002").base],
    cpu: ["CPU枯渇", 9, 21], disk: ["ディスク容量不足", 12, 30], worker: ["Batch Worker停止", range("E-001").base, range("E-001").base],
    vm: ["VM再起動", range("E-002").base, range("E-002").base], database: ["共有DB停止", 26, 26],
    external: ["共有API停止", 35, 35], network: ["ネットワーク切断", 20, 20],
  };

  function structure(sites, layout, verifiedStandby) {
    const nodes = [], edges = [];
    const add = (id, kind, fields = {}) => { nodes.push({ id, kind, ...fields }); return id; };
    const edge = (from, to, kind = "depends_on", fields = {}) => edges.push({ from, to, kind, ...fields });
    const regions = unique(sites.map(({ region }) => region));
    add("shared-db", "Database");
    add("shared-api", "External API");
    add("shared-wan", "VPN Gateway");
    add("service-vm", "VM");
    if (layout === "isolated") {
      add("batch-container", "Container");
      edge("batch-container", "service-vm", "runs_on");
    }
    const vmFor = (region) => layout === "regional" ? "batch-vm/" + (regions.indexOf(region) + 1) :
      ["dedicated", "standby"].includes(layout) ? "batch-vm" : "service-vm";
    const batchVms = unique(regions.map(vmFor));
    batchVms.filter((id) => id !== "service-vm").forEach((id) => add(id, "VM"));
    if (layout === "standby") {
      add("standby-vm", "VM");
      edge("batch-vm", "standby-vm", "failover_to", { readiness: {
        reachable: verifiedStandby, capacityVerified: verifiedStandby, dataReady: verifiedStandby, rpoMinutes: 0,
      } });
    }
    for (const site of sites) {
      add(site.id, "Site", { name: site.name, timeZone: site.timeZone });
      const fields = { siteId: site.id, region: site.region };
      const service = add("service/" + site.id, "API Service", fields);
      const worker = add("worker/" + site.id, "Worker", fields);
      const job = add("job/" + site.id, "Batch Job", fields);
      const feature = add("orders/" + site.id, "Business Transaction", fields);
      const feed = add("sync/" + site.id, "Business Transaction", { ...fields, integration: true });
      edge(service, "service-vm", "runs_on");
      edge(worker, layout === "isolated" ? "batch-container" : vmFor(site.region), "runs_on");
      edge(job, worker, "runs_on");
      edge(feature, service);
      edge(feed, job);
      for (const id of [service, job]) {
        edge(id, "shared-db", "reads_from");
        edge(id, "shared-api", "connects_to");
        edge(id, "shared-wan", "routes_through");
      }
    }
    return { graph: connect({ nodes, edges, complete: true }), firstVm: vmFor(sites[0].region),
      firstWorker: "worker/" + sites[0].id, vmCount: 1 + batchVms.filter((id) => id !== "service-vm").length + Number(layout === "standby") };
  }

  function comparison(batch, options = {}, processing) {
    const source = batch ?? create("outage");
    const context = batchContext(source);
    const { sites } = context;
    requireThat(sites.length > 0 && sites.every(({ id }) => identifier(id) && id.length <= 110), "Batch拠点のIDを確認してください。");
    const verifiedStandby = options.standbyVerified === true;
    const profile = { hoursPerMonth: options.hoursPerMonth ?? 730 };
    requireThat(Number.isFinite(profile.hoursPerMonth) && profile.hoursPerMonth > 0, "月間稼働時間を確認してください。");
    const vmSku = cloud.entries.find(({ sku }) => sku === (options.vmSku ?? "m7g.large"));
    const db = cloud.entries.find(({ sku }) => sku === (options.dbSku ?? "rds-pg-small"));
    const siteIds = new Set(sites.map(({ id }) => id));
    const replayInventoryKnown = processing?.inventoryProvided && !processing.heldCount &&
      processing.replay.every(({ siteId }) => siteIds.has(siteId));
    const rows = [];
    for (const [layout, label] of Object.entries(layouts)) {
      const { graph, firstVm, firstWorker, vmCount } = structure(sites, layout, verifiedStandby);
      const baseCost = vmSku?.kind === "vm" && db?.kind === "db" ? computeCost(vmSku, profile, vmCount, cloud).compute : null;
      const sharedDbCost = db?.kind === "db" ? computeCost(db, profile, 1, cloud).compute : null;
      const monthlyCost = baseCost === null || sharedDbCost === null ? null : baseCost + sharedDbCost;
      for (const [fault, [faultLabel, localMinutes, hostMinutes]] of Object.entries(faults)) {
        const workloadOnly = ["oom", "cpu", "disk"].includes(fault);
        const sharedTarget = { database: "shared-db", external: "shared-api", network: "shared-wan" }[fault];
        const target = sharedTarget ?? (fault === "worker" ? firstWorker :
          workloadOnly && layout === "isolated" ? "batch-container" : firstVm);
        const initial = graph.impact([target]);
        const canFailover = target === "batch-vm" && layout === "standby" &&
          graph.readyFailover(target, "standby-vm", new Set(["standby-vm"]), 0);
        const minutes = canFailover ? range("E-003").base : target === firstVm ? hostMinutes : localMinutes;
        const effects = {
          functions: initial.functions.length, sites: initial.sites.length, apis: initial.apis.length, jobs: initial.jobs.length,
          serviceDowntimeMinutes: initial.apis.length ? minutes : 0, batchDowntimeMinutes: initial.jobs.length ? minutes : 0,
          serviceSiteMinutes: minutes * initial.apis.length, batchSiteMinutes: minutes * initial.jobs.length,
        };
        const amount = initial.sites.reduce((sum, id) => sum + (context.jobsBySite.get(id) ?? 0), 0);
        const restartCount = sharedTarget || canFailover ? 0 : initial.nodes.filter((id) =>
          ["VM", "Container", "Worker"].includes(graph.nodes.get(id).kind)).length;
        const operations = 1 + Number(initial.jobs.length > 0) + Number(canFailover);
        const affectedSiteSet = new Set(initial.sites);
        const replayCount = replayInventoryKnown ? processing.replay.filter(({ siteId }) => affectedSiteSet.has(siteId)).length : null;
        rows.push({ layout, label, fault, faultLabel, target, failover: canFailover, ...effects, restartCount, operations,
          recoveryMinutes: minutes, replayCount, scheduledJobsAtAffectedSites: amount, monthlyCost, currency: cloud.currency,
          recoveryCost: operations * range("E-005").base + minutes * range("E-006").base });
      }
    }
    return { rows, layouts, siteCount: context.siteCount, batchOutage: context.outage, batchSource: context.source,
      basis: "バッチ計画の拠点・ジョブと合成クラウド単価を利用。全構成で同じDB・外部API・ネットワークを共有。" };
  }

  const api = { comparison, batchContext };
  if (node) module.exports = api;
  else globalThis.IncidentArchitecture = api;
})();
