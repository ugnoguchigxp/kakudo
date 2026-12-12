(() => {
  "use strict";

  const node = typeof module === "object";
  const { connect, requireThat, unique, own } = node ? require("./topology.js") : globalThis.Kakudo.incident.topology;
  const observations = node ? require("./observations.js") : globalThis.Kakudo.incident.observations;
  const diagnosis = node ? require("./diagnosis.js") : globalThis.Kakudo.incident.diagnosis;
  const processing = node ? require("./processing.js") : globalThis.Kakudo.incident.processing;
  const recovery = node ? require("./recovery.js") : globalThis.Kakudo.incident.recovery;
  const simulation = node ? require("./simulation.js") : globalThis.Kakudo.incident.simulation;
  const architecture = node ? require("./architecture.js") : globalThis.Kakudo.incident.architecture;
  const { mask, sanitize } = observations;

  function healthObservations(graph) {
    const eventTypes = { healthy: "component_healthy", degraded: "component_degraded", down: "component_down" };
    return [...graph.nodes.values()].filter((item) => item.observedAt && own(eventTypes, item.health)).map((item) => ({
      id: "node-status/" + item.id, componentId: item.id, eventType: eventTypes[item.health], occurredAt: item.observedAt,
      source: "構成の正常性記録", reliability: item.reliability ?? 0.7,
    }));
  }

  function siteStatus(graph, health, report) {
    const down = new Set(report.confirmedUnavailable.sites);
    const impacted = new Set(report.observedImpact.sites);
    const normal = new Set([...health.healthy].map(graph.siteOf));
    return [...graph.nodes.values()].filter(({ kind }) => kind === "Site").map(({ id, name, timeZone, region }) => ({
      id, name: mask(String(name)), timeZone: timeZone ?? null, region: region ?? null,
      health: down.has(id) ? "down" : impacted.has(id) ? "degraded" : normal.has(id) ? "healthy" : "unknown",
    }));
  }

  function evaluate(input, options = {}) {
    requireThat(input && typeof input === "object" && !Array.isArray(input) &&
      (input.schemaVersion == null || input.schemaVersion === "kakudo.incident-input.v1"), "障害調査用の入力形式を確認してください。");
    requireThat(input.observations == null || Array.isArray(input.observations), "observations は配列で指定してください。");
    const graph = connect(input.topology);
    const asOf = observations.utc(input.asOf);
    const ledger = options.ledger ?? { entries: [], estimates: {}, reassessments: [] };
    const timing = { detection: ledger.estimates["E-008"], investigation: ledger.estimates["E-009"], ...input.timing };
    const batch = input.batchScenario ?? options.batch;
    const compareLayouts = options.architecture !== false && batch && options.catalog;
    simulation.setup({ ...input, timing });
    const evidence = observations.normalize([...(input.observations ?? []), ...healthObservations(graph)], graph, asOf, input.maxAgeMinutes ?? 60);
    const { report, health } = diagnosis.diagnose(graph, evidence, input.probabilityModel);
    const reprocessing = processing.assess(input.transactions, evidence.events, graph, asOf,
      { lookupMinutesEach: ledger.estimates["E-004"]?.base, maxAgeMinutes: input.maxAgeMinutes, ...input.processing });
    const recommended = diagnosis.probes(report, graph, evidence, { permissions: input.permissions, probeOverrides: input.probeOverrides,
      probabilityModel: input.probabilityModel, pendingTransactionTargets: unique(reprocessing.held.map(({ componentId }) => componentId).filter(Boolean)) });
    const recoveryInput = recovery.prepare(graph, health, reprocessing, input);
    const plans = recovery.plan(recoveryInput);
    const timingReport = options.estimate === false || timing.detection == null || timing.investigation == null
      ? null : simulation.estimate(plans, { ...input, timing });
    const gap = diagnosis.observability(report, evidence, recommended, input.monitoringChannels);
    const sites = siteStatus(graph, health, report);
    const incidentStartedAt = input.incidentStartedAt == null ? null : new Date(observations.utc(input.incidentStartedAt)).toISOString();
    const events = observations.timeline(evidence.events);
    const firstAnomaly = health.anomalies.filter(({ earliestUtc }) => earliestUtc).slice()
      .sort((a, b) => a.earliestUtc.localeCompare(b.earliestUtc))[0]?.id ?? null;
    const topology = { nodes: [...graph.nodes.values()].map((item) => ({
      id: item.id, name: mask(String(item.name)), kind: item.kind, siteId: item.siteId ?? null, region: item.region ?? null,
      owner: sanitize(item.owner), resourceId: sanitize(item.resourceId), timeZone: item.timeZone ?? null,
      health: health.status[item.id], observedAt: health.reports.get(item.id)?.event.occurredAt ?? null,
    })), edges: graph.edges, complete: graph.complete, sites };
    return {
      schemaVersion: "kakudo.incident-report.v1", asOf: new Date(asOf).toISOString(),
      source: mask(String(input.source ?? "user")), name: mask(String(input.name ?? "障害調査")), topology,
      observationSet: { ...evidence, issues: [...evidence.issues, ...sanitize(input.importIssues ?? [])] },
      timeline: { incidentStartedAt, firstAnomaly, events }, diagnosis: report, probes: recommended, recovery: plans,
      reprocessing, recoveryTimeEstimate: timingReport, observability: gap,
      architecture: compareLayouts ? architecture.comparison(batch, input.architecture, reprocessing,
        { catalog: options.catalog, estimates: ledger.estimates }) : null,
      backlog: input.backlog ?? null,
      assumptionLedger: { entries: ledger.entries, reassessments: ledger.reassessments,
        run: { topologyComplete: graph.complete, observationGroups: evidence.groups.map(({ id }) => id),
          hypotheses: report.ranked.map(({ id, strength, supports, contradicts, missing }) => ({
            id, strength, supports: supports.map((item) => item.id), contradicts: contradicts.map((item) => item.id), missing,
          })),
          contradicted: report.ranked.filter(({ strength }) => strength === "CONTRADICTED").map(({ id }) => id),
          probability: { ...report.probability }, probes: recommended.all.map(({ id }) => id),
          probeResults: evidence.events.filter(({ eventType }) => eventType === "probe_result").map(({ id, probeType, outcome }) => ({ id, probeType, outcome })),
          planConditions: recoveryInput.conditions, rtoMinutes: input.rtoMinutes ?? null, rpoMinutes: recoveryInput.maxRpoMinutes,
          recoveryOptions: plans.options.map(({ id, verification, residualRisk, steps }) => ({ id, status: verification.status,
            residualRisk, approvalRequired: steps.filter(({ approvalRequired }) => approvalRequired).map((step) => step.id) })),
          reprocessingDecisions: reprocessing.groups, undefinedObservations: gap.missing,
        },
      },
    };
  }

  function addObservationFiles(input, files) {
    const events = [...(input.observations ?? [])];
    const issues = [...(input.importIssues ?? [])];
    for (const { filename, content } of files) {
      try {
        const parsed = observations.parseFile(content, filename, new Date(observations.utc(input.asOf)).toISOString());
        events.push(...parsed.observations);
        issues.push(...parsed.issues);
      } catch (error) {
        issues.push({ file: mask(filename.split(/[/\\]/).at(-1)), reason: error.message });
      }
    }
    return { ...input, observations: events, importIssues: issues };
  }

  function recordProbe(input, report, id, outcome) {
    const probe = report.probes.all.find((item) => item.id === id);
    requireThat(probe && probe.feasible && probe.safe && !probe.done && probe.outcomes.includes(outcome), "調査・権限・結果を確認してください。");
    return { ...input, observations: [...(input.observations ?? []), {
      occurredAt: input.asOf, receivedAt: input.asOf, componentId: probe.target, eventType: "probe_result",
      probeType: probe.type, outcome, source: "調査結果の入力", reliability: probe.reliability, severity: "INFO",
    }] };
  }

  function exportInput(input) {
    return { ...input, observations: sanitize(input.observations ?? []), importIssues: sanitize(input.importIssues ?? []) };
  }

  const api = { evaluate, addObservationFiles, recordProbe, exportInput };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).engine = api;
})();
