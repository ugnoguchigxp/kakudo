"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { allDemos } = require("./demo-navigation.js");
const { demoCatalog } = require("./demo-catalog.cjs");

const types = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  png: "image/png",
  webp: "image/webp",
  yaml: "application/yaml; charset=utf-8",
  md: "text/plain; charset=utf-8",
};
const asset = /^\/([a-z0-9-]+)\/([a-z0-9-]+|README)\.(html|css|js|png|webp|yaml|md)$/;
const sdkRoot = "/src/kakudo/js/";
const sdkScripts = new Set([
  "batch/analysis.js",
  "batch/architecture.js",
  "batch/calendar.js",
  "batch/loads.js",
  "batch/model.js",
  "batch/profiles.js",
  "batch/recovery.js",
  "batch/scheduler.js",
  "cloud/engine.js",
  "collection/routing.js",
  "crowd/ctm.js",
  "crowd/fundamental.js",
  "crowd/network.js",
  "crowd/optimizer.js",
  "data-architecture/engine.js",
  "data/csv.js",
  "disaster/packing-solver.js",
  "disaster/simulation.js",
  "effort/evidence.js",
  "effort/intake.js",
  "effort/legacy-estimate.js",
  "effort/legacy-input.js",
  "effort/model.js",
  "effort/schedule.js",
  "effort/simulation.js",
  "effort/stages.js",
  "effort/system-coverage.js",
  "effort/system-estimate.js",
  "effort/system-record.js",
  "effort/system-input.js",
  "effort/system-tokens.js",
  "effort/wbs.js",
  "estimation/fermi.js",
  "experiment/acquisitions.js",
  "experiment/designs.js",
  "experiment/engine.js",
  "experiment/factors.js",
  "experiment/math.js",
  "experiment/measurements.js",
  "experiment/models.js",
  "experiment/strategies.js",
  "group-testing/algorithms.js",
  "group-testing/assay.js",
  "group-testing/config.js",
  "group-testing/factory.js",
  "group-testing/math.js",
  "group-testing/optimization.js",
  "group-testing/scheduler.js",
  "group-testing/simulation.js",
  "identification/engine.js",
  "identification/session.js",
  "incident/architecture.js",
  "incident/catalog.js",
  "incident/diagnosis.js",
  "incident/engine.js",
  "incident/observations.js",
  "incident/processing.js",
  "incident/recovery.js",
  "incident/simulation.js",
  "incident/topology.js",
  "information-value/plan.js",
  "information-value/policy.js",
  "information-value/value.js",
  "integration/openapi.js",
  "integration/source-policy.js",
  "integration/design.js",
  "integration/project.js",
  "performance/empirical.js",
  "performance/slo.js",
  "polymer/batch-optimizer.js",
  "polymer/calibration.js",
  "polymer/material-balance.js",
  "polymer/planner.js",
  "polymer/purge-allocator.js",
  "polymer/recycling-blend.js",
  "polymer/schema.js",
  "polymer/sequence-optimizer.js",
  "polymer/spool-allocator.js",
  "production-line/engine.js",
  "production-line/optimizer.js",
  "quality/analysis.js",
  "quality/causal.js",
  "quality/optimizer.js",
  "quality/planning.js",
  "quality/sampling.js",
  "search/planner.js",
  "search/routes.js",
  "search/scout.js",
  "search/simulation.js",
  "search/spatial.js",
  "shipping/group-securing.js",
  "shipping/inland.js",
  "shipping/inventory.js",
  "shipping/packing.js",
  "shipping/planner.js",
  "shipping/prediction.js",
  "shipping/scenario.js",
  "shipping/schedule.js",
  "shipping/securing.js",
  "staffing/data.js",
  "staffing/model.js",
  "staffing/optimizer.js",
  "statistics/hyperloglog.js",
  "statistics/probability.js",
  "tolerance/engine.js",
  "vendor/js-yaml.js",
  "visibility/geometry.js",
  "visibility/sight.js",
  "visibility/site.js",
  "visibility/vehicle.js",
  "warehouse/engine.js",
  "warehouse/policies.js",
  "warehouse/replay.js",
  "warehouse/scenario.js",
  "warehouse/traffic.js",
  "workload/arrival-intervals.js",
  "workload/evidence.js",
  "workload/measurements.js",
  "workload/profile.js",
  "workload/simulation.js",
]);
const csp = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const catalogPath = "/index.html";
const policies = {
  "fermi-estimation": csp,
  "answer-detective": csp,
  "workload-analysis": csp + "; form-action 'none'",
  "performance-slo": csp + "; form-action 'none'",
  "test-optimization": csp + "; form-action 'none'",
  "project-value": csp + "; form-action 'none'",
  "workflow-periodicity": csp + "; form-action 'none'",
  "image-diff": csp + "; form-action 'none'; img-src 'self' data:",
  "tabular-prediction": csp + "; form-action 'none'",
  "transaction-reconciliation": csp + "; form-action 'none'",
  "inquiry-classification": csp + "; form-action 'none'",
  "manufacturing-logistics-optimization": csp + "; form-action 'none'",
  "data-architecture": csp + "; form-action 'none'",
  "disaster-response": csp + "; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:",
  "quality-decomposition": csp + "; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:",
};
const demoDocuments = new Set(allDemos.flatMap(({ id, documents = [] }) =>
  documents.map((file) => "/" + id + "/" + file)));

async function assetResponse(file, method, headers) {
  try {
    const content = await readFile(file);
    return new Response(method === "HEAD" ? null : content, { headers });
  } catch (error) {
    if (error.code === "ENOENT") return new Response(null, { status: 404 });
    throw error;
  }
}

function createDemoFiles(home = catalogPath, additionalDirectories = []) {
  const directories = new Set(["shared", "demo-previews", ...allDemos.map(({ id }) => id), ...additionalDirectories]);
  return async function staticFile(path, method) {
    const notFound = () => new Response(null, { status: 404 });
    if (method !== "GET" && method !== "HEAD") return notFound();
    if (path === "/" && home !== catalogPath) return new Response(null, { status: 302, headers: { Location: home } });
    if (path === "/" || path === catalogPath) {
      return new Response(method === "HEAD" ? null : demoCatalog, { headers: {
        "Content-Type": types.html,
        "Content-Security-Policy": csp + "; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
      } });
    }
    if (path.startsWith(sdkRoot)) {
      const script = path.slice(sdkRoot.length);
      if (!sdkScripts.has(script)) return notFound();
      return assetResponse(join(__dirname, "../..", sdkRoot, script), method, {
        "Content-Type": types.js,
        "X-Content-Type-Options": "nosniff",
      });
    }
    const match = asset.exec(path);
    if (!match) return notFound();
    const [, directory, filename, extension] = match;
    if (!directories.has(directory)) return notFound();
    if ((extension === "yaml" || extension === "md" || filename === "README") && !demoDocuments.has(path)) return notFound();
    const headers = { "Content-Type": types[extension], "X-Content-Type-Options": "nosniff" };
    if (extension === "html" && policies[directory]) headers["Content-Security-Policy"] = policies[directory];
    return assetResponse(join(__dirname, "..", directory, filename + "." + extension), method, headers);
  };
}

module.exports = { createDemoFiles };
