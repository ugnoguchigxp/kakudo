(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { VERSION } = node ? require("./evidence.js") : globalThis.Kakudo.workload.evidence;
  const { apiRoutes, calibrationFields, parameters } = node ? require("./simulation.js") : globalThis.Kakudo.workload.simulation;
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const text = value => typeof value === "string";
  const listOf = (value, check) => Array.isArray(value) && value.every(check);
  const strings = value => listOf(value, text);
  const pairs = value => value == null || listOf(value, row => Array.isArray(row) && row.length === 2);
  const serviceName = value => text(value) ? value.trim().slice(0, 160) : "";
  const REVISION = /^(?:git:(?:[0-9a-f]{40}|[0-9a-f]{64})|zip:[0-9a-f]{64})$/;

  function fromScan({ project, api_count, sql_sites, processes, manifest_evidence, unanalysed, coverage, scan }, deploymentService) {
    const service = serviceName(deploymentService);
    return {
      schema_version: VERSION, source: "workload-analysis", name: project.name,
      ...(service ? { deployment_service: service } : {}),
      project, api_count, sql_sites, processes, manifest_evidence, unanalysed, scan,
      scan_coverage: coverage, coverage: coverage.inventory_incomplete ? null : coverage.analysed_fraction,
      estimate_status: "analysis_only", peakRps: null, elapsedSecondsPerRequest: null, trials: [],
      unknowns: ["負荷の試算は未実施です。"],
    };
  }

  function fromConditions(scan, input) {
    return { ...fromScan(scan, input.deployment_service), simulation: parameters(input, scan) };
  }

  function readScan(profile) {
    const { project, api_count, sql_sites, processes, manifest_evidence, unanalysed, scan, scan_coverage: coverage } = profile;
    const cost = value => object(value) && text(value.category) && listOf(value.terms, strings);
    const event = value => object(value) && text(value.kind) && strings(value.tags) &&
      (value.factors == null || strings(value.factors)) && pairs(value.path) && pairs(value.parallel);
    const process = value => object(value) && text(value.id) && /^p[1-9]\d*$/.test(value.id) && text(value.name) && text(value.file) &&
      object(value.inputs) && cost(value.time) && cost(value.space) && strings(value.notes) &&
      listOf(value.routes, route => object(route) && text(route.method) && Number.isSafeInteger(route.line)) && listOf(value.events, event);
    if (!object(project) || !text(project.name) || !text(project.source) ||
        (project.source_revision != null && !(text(project.source_revision) && REVISION.test(project.source_revision))) ||
        (project.source_directories != null && !strings(project.source_directories)) || !listOf(project.runtime, object) ||
        !Number.isSafeInteger(api_count) || !Number.isSafeInteger(sql_sites) ||
        !listOf(processes, process) || new Set(processes.map(({ id }) => id)).size !== processes.length ||
        !listOf(manifest_evidence, object) || !listOf(unanalysed, object) || !object(scan) || !Number.isFinite(scan.elapsed_ms) ||
        (scan.id != null && !text(scan.id)) ||
        !object(coverage) || !text(coverage.status) || !object(coverage.excluded_directories) ||
        (coverage.outside_directories !== undefined && !listOf(coverage.outside_directories, object)) ||
        (coverage.excluded_files !== undefined && !listOf(coverage.excluded_files, object))) {
      throw new RangeError("JSONのスキャン情報が不足しているか、形式が異なります。負荷推定で保存したファイルを選んでください。");
    }
    return { project, api_count, sql_sites, processes, manifest_evidence, unanalysed, scan, coverage };
  }

  const range = ({ low, base, high }) => [low, base, high];
  const calibrationInput = value => Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(calibrationFields, key))
    .map(([key, item]) => [key, item.points == null ? range(item) :
      { points: item.points.map(point => ({ input_items: point.input_items, values: range(point) })) }]));

  function readConditions(model, scan) {
    const routes = new Map(apiRoutes(scan).map(({ id, process }) => [id, process]));
    const mix = new Map(model.api_mix.map(route => [route.id, route]));
    if (mix.size !== model.api_mix.length || mix.size !== routes.size ||
        [...routes].some(([id, process]) => mix.get(id)?.process !== process)) {
      throw new RangeError("スキャン結果と保存したAPIの重みの対応を確認してください。");
    }
    const basis = model.input_basis ?? {};
    const input = {
      limits: Object.fromEntries(Object.entries(model.distributions).map(([key, value]) => [key, range(value)])),
      weights: Object.fromEntries(model.api_mix.map(({ id, weight }) => [id, weight])),
      calibrations: Object.fromEntries(model.api_mix.map(({ process, calibration }) => [process, calibrationInput(calibration)])),
      operations: model.operations.map(({ process, label, trigger, frequency, calibration }) =>
        ({ process, name: label, trigger, frequency: range(frequency), calibration: calibrationInput(calibration) })),
      database: model.database, trials: model.trials, seed: model.seed, reference_items: model.reference_items, preset: model.preset,
      note: basis.note, input_basis: basis,
      api_latency: Object.fromEntries((model.api_latency ?? []).map(({ route, distributions }) => [route, distributions.map(histogram =>
        ({ ...histogram, measurements: (histogram.measurements ?? []).filter(object) }))])),
      ...(model.arrival_intervals ? { arrival_intervals: { ...model.arrival_intervals,
        measurements: (model.arrival_intervals.measurements ?? []).filter(object) } } : {}),
    };
    const validated = parameters(input, scan);
    input.input_basis = validated.input_basis;
    input.note = validated.input_basis.note;
    input.database = validated.database;
    input.arrival_intervals = validated.arrival_intervals;
    input.preset = validated.preset;
    if (model.input_basis == null && Array.isArray(model.notes) && model.notes.length > validated.notes.length) {
      input.note = model.notes.at(-1);
    }
    return input;
  }

  function read(profile) {
    if (profile?.schema_version !== VERSION || profile.source !== "workload-analysis") {
      throw new RangeError("負荷推定で保存した Workload Profile v1 のJSONを選んでください。");
    }
    const scan = readScan(profile);
    const service = serviceName(profile.deployment_service);
    const review = profile.ai_review;
    const findings = listOf(review?.findings, finding => object(finding) && text(finding.reason) && text(finding.measure));
    const restored = { scan, service, review: text(review?.model) && findings ? review : null };
    if (profile.simulation == null && profile.estimate_status === "analysis_only") return restored;
    try {
      return { ...restored, input: readConditions(profile.simulation, scan) };
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError("JSONの試算条件を確認してください。");
    }
  }

  const api = { fromScan, fromConditions, read };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).workload ??= {}).profile = api;
})();
