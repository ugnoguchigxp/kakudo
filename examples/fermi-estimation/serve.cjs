"use strict";

// The local server for every browser demo, not only Fermi estimation: `kakudo dev` starts this file.
// It stays here because the Codex SDK it shares with Fermi estimation is installed in this folder.
// Each demo adds its routes from its own folder (routes.cjs); requests that change state pass
// rejectCrossOrigin first.

const { createServer } = require("node:http");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createDemoFiles } = require("../shared/serve-demo.cjs");
const { logModelFailure, sdkState } = require("../shared/codex-status.cjs");
const { rejectCrossOrigin } = require("../shared/request-guard.cjs");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");
const { WorkflowError } = require("./luna.cjs");
const { createPlanner } = require("./planner.cjs");
const { createResearcher } = require("./research.cjs");
const { createComparisonResearcher } = require("./comparison.cjs");
const { createAnswerChecker, finalizeEstimate } = require("./actual.cjs");
const { limits, researchTargets } = require("../../src/kakudo/js/estimation/fermi.js");
const { comparisonAdjustment } = require("./estimate-state.js");
const { createIntake } = require("../disaster-response/intake.cjs");
const { INTERVIEW_PATH, createEffortInterview } = require("../effort-estimation/interview.cjs");
const { SYSTEM_ESTIMATE_PATH, createSystemIntake } = require("../effort-estimation/system-intake.cjs");
const { verifyCoverage } = require("../effort-estimation/system-cover.cjs");
const { createApp: createAnswerDetectiveApp } = require("../answer-detective/serve.cjs");
const { createWorkloadRoutes } = require("../workload-analysis/routes.cjs");
const { createTestOptimizationRoutes } = require("../test-optimization/routes.cjs");
const { createWorkflowPeriodicityRoute, path: WORKFLOW_PERIODICITY_PATH } = require("../workflow-periodicity/routes.cjs");
const { createTabularPredictionRoutes, prefix: TABULAR_PREDICTION_PREFIX } = require("../tabular-prediction/routes.cjs");
const { createTabuLensRoutes, prefix: TABULENS_PREFIX } = require("../tabular-prediction/grid-routes.cjs");
const { gridFile } = require("../tabular-prediction/grid-files.cjs");
const { createReconciliationRoutes, prefix: RECONCILIATION_PREFIX } = require("../transaction-reconciliation/routes.cjs");
const { createInquiryClassificationRoutes, prefix: INQUIRY_CLASSIFICATION_PREFIX } = require("../inquiry-classification/routes.cjs");
const { createLogisticsRoute, path: LOGISTICS_PATH } = require("../manufacturing-logistics-optimization/routes.cjs");
const { createImageDiffRoutes, prefix: IMAGE_DIFF_PREFIX } = require("../image-diff/routes.cjs");
const { createProjectRoutes } = require("../shared/project-routes.cjs");
const { createProjectValueRoutes, prefix: PROJECT_VALUE_PREFIX } = require("../project-value/routes.cjs");
const { projectValueFile } = require("../project-value/static.cjs");

const DEFAULT_ORIGIN = "http://127.0.0.1:4178";
const INTAKE_PATH = "/api/disaster-response/intake";
const SEMANTIC_ACTIONS = new Map([["/api/reoptimize", "reoptimize"], ["/api/execute", "execute"]]);
const SEMANTIC_WORKER = join(__dirname, "../semantic-integration/worker.py");
const ENVIRONMENT_WORKER = join(__dirname, "../shared/demo-environment.py");

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

async function readBytes(request, maxBytes) {
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new WorkflowError(413, "リクエストが大きすぎます。");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function readJson(request, maxBytes) {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || !request.body) {
    throw new WorkflowError(415, "入力をJSONで送信してください。");
  }
  const bytes = await readBytes(request, maxBytes);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new WorkflowError(400, "入力のJSONを読み取れませんでした。");
  }
}

function readQuestion(body) {
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (question.length === 0 || question.length > 1200) {
    throw new WorkflowError(400, "推定したい問いを1〜1200文字で入力してください。");
  }
  return question;
}

function readUnavailable(body) {
  const entries = body.unavailable ?? [];
  if (!Array.isArray(entries) || entries.length > limits.lookups) throw new WorkflowError(400, "取得できなかった統計の指定を確認してください。");
  return entries.map((entry) => {
    const target = {};
    for (const field of ["metric", "geography", "period", "unit"]) {
      const value = entry?.target?.[field];
      if (typeof value !== "string" || !value.trim() || value.length > 100) {
        throw new WorkflowError(400, "取得できなかった統計の指定を確認してください。");
      }
      target[field] = value;
    }
    return { target, note: typeof entry.note === "string" ? entry.note.slice(0, 400) : "" };
  });
}

const staticFile = createDemoFiles();

function createApp({
  origin = DEFAULT_ORIGIN,
  run,
  readComparisonTable,
  sdk = () => sdkState(require.resolve),
  reportFailure = logModelFailure,
  workload,
  testOptimization,
  projects,
  projectValue,
  effortInterview,
  systemEstimate,
  answerDetective,
  inspectEnvironment,
} = {}) {
  const planQuestion = createPlanner(run);
  const researchPlan = createResearcher(run);
  const researchComparisons = createComparisonResearcher(run, readComparisonTable);
  const checkAnswer = createAnswerChecker(run);
  const askAboutAssumptions = createIntake(run);
  const interviewEffort = createEffortInterview(run, effortInterview);
  const prepareSystemEstimate = createSystemIntake(run, systemEstimate);
  const handleAnswerDetective = createAnswerDetectiveApp({
    origin, sdk, loadSdk: () => import("@openai/codex-sdk"), ...answerDetective,
  });
  const projectRecords = createProjectRoutes({ origin, readJson, ...projects });
  const resolveProject = projectRecords.resolve;
  const handleProjectValue = createProjectValueRoutes({
    ...projectValue, origin, readJson, resolveProject, dataDir: projects?.dataDir,
  });
  const handleWorkload = createWorkloadRoutes({ origin, readJson, run, resolveProject, ...workload });
  const handleTestOptimization = createTestOptimizationRoutes({ origin, readJson, resolveProject, ...testOptimization });
  const handleWorkflowPeriodicity = createWorkflowPeriodicityRoute({ origin, readJson });
  const handleImageDiff = createImageDiffRoutes({ origin, readJson });
  const handleTabularPrediction = createTabularPredictionRoutes({ origin, readJson, dataDir: projects?.dataDir });
  const handleTabuLens = createTabuLensRoutes({ origin, readBytes, dataDir: projects?.dataDir });
  const handleReconciliation = createReconciliationRoutes({ origin, readJson });
  const handleLogistics = createLogisticsRoute({ origin, readJson });
  const python = demoPython();
  const diagnose = inspectEnvironment ?? (signal => runWorker(python, ENVIRONMENT_WORKER, "diagnose", {}, signal));
  const handleInquiryClassification = createInquiryClassificationRoutes({ origin, python, readJson });
  const reviewKey = randomBytes(32);
  const sign = (purpose, ...values) => createHmac("sha256", reviewKey).update(JSON.stringify([purpose, ...values])).digest();
  const matches = (token, digest) => typeof token === "string" && /^[a-f0-9]{64}$/.test(token)
    && timingSafeEqual(Buffer.from(token, "hex"), digest);

  return async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return json({ error: "ローカルのアプリURLを開いてください。" }, 403);
    const crossOrigin = rejectCrossOrigin(request, origin);
    if (crossOrigin) return crossOrigin;
    try {
      if (url.pathname.startsWith("/api/workload/")) return await handleWorkload(request, url.pathname);
      if (url.pathname.startsWith("/api/test-optimization/")) return await handleTestOptimization(request, url.pathname);
      if (url.pathname === WORKFLOW_PERIODICITY_PATH) return await handleWorkflowPeriodicity(request);
      if (url.pathname.startsWith(IMAGE_DIFF_PREFIX)) return await handleImageDiff(request, url.pathname);
      if (url.pathname.startsWith(TABULAR_PREDICTION_PREFIX)) return await handleTabularPrediction(request, url.pathname);
      if (url.pathname.startsWith(TABULENS_PREFIX)) return await handleTabuLens(request, url);
      if (url.pathname.startsWith(RECONCILIATION_PREFIX)) return await handleReconciliation(request, url.pathname);
      if (url.pathname.startsWith(INQUIRY_CLASSIFICATION_PREFIX)) return await handleInquiryClassification(request, url.pathname);
      if (url.pathname === LOGISTICS_PATH) return await handleLogistics(request);
      if (url.pathname.startsWith(PROJECT_VALUE_PREFIX)) return await handleProjectValue(request, url.pathname);
      if (url.pathname === "/api/projects" || url.pathname.startsWith("/api/projects/")) {
        return await projectRecords.route(request, url.pathname);
      }
      if (url.pathname.startsWith("/answer-detective/") || url.pathname.startsWith("/api/knowledge/")) {
        return await handleAnswerDetective(request);
      }
      const semanticAction = SEMANTIC_ACTIONS.get(url.pathname);
      if (request.method === "POST" && semanticAction) {
        const body = await readJson(request, 1_048_576);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new WorkflowError(400, "JSON body must be an object");
        }
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
        return json(await runWorker(python, SEMANTIC_WORKER, semanticAction, body, signal));
      }
      if (url.pathname === "/api/status" && request.method === "GET") {
        const status = { connected: true, sdk: sdk(), capabilities: { disasterIntake: true, effortInterview: true,
          effortInterviewDetails: true, systemEstimate: true } };
        if (url.searchParams.get("environment") !== "1") return json(status);
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
        const environment = await diagnose(signal).catch(() => null);
        return json({ ...status, environment });
      }
      if (request.method === "POST" && [SYSTEM_ESTIMATE_PATH, SYSTEM_ESTIMATE_PATH + "/coverage"].includes(url.pathname)) {
        const covering = url.pathname.endsWith("/coverage");
        const body = await readJson(request, covering ? 128000 : 1024000);
        return json(covering ? await verifyCoverage(body, request.signal) : await prepareSystemEstimate(body, request.signal));
      }
      if (url.pathname === INTERVIEW_PATH && request.method === "POST") {
        return json(await interviewEffort(await readJson(request, 96000), request.signal));
      }
      if (url.pathname === INTAKE_PATH && request.method === "POST") {
        return json(await askAboutAssumptions(await readJson(request, 8192), request.signal));
      }
      if (request.method === "POST" && ["/api/plan", "/api/research", "/api/comparisons", "/api/estimate", "/api/actual"].includes(url.pathname)) {
        if (url.pathname === "/api/plan") {
          const body = await readJson(request, 20000);
          const reviewed = await planQuestion(readQuestion(body), request.signal, readUnavailable(body));
          return json({ ...reviewed, approval: sign("plan", reviewed.plan).toString("hex") });
        }
        const body = await readJson(request, 96000);
        if (url.pathname === "/api/actual") {
          if (!body?.estimate || !matches(body.estimateProof, sign("estimate", body.estimate))) {
            throw new WorkflowError(400, "実績を調べる前に推定値を確定してください。");
          }
          const answerCheck = await checkAnswer(body.estimate, request.signal);
          if (answerCheck.code) reportFailure("fermi-estimation", "actual", answerCheck.code);
          return json({ answerCheck });
        }
        if (!body?.plan || !matches(body.approval, sign("plan", body.plan))) {
          throw new WorkflowError(400, "調査前に、問いから推定計画を作成して検査してください。");
        }
        if (url.pathname === "/api/comparisons") {
          if (!Array.isArray(body.findings) || !matches(body.evidence, sign("findings", body.plan, body.findings))) {
            throw new WorkflowError(400, "比較データを調べる前に、式に使う基礎統計を確認してください。");
          }
          const sourcePreferences = body.question ? readQuestion(body) : undefined;
          const comparison = await researchComparisons(body.plan, body.findings, request.signal, sourcePreferences);
          const adjustment = comparisonAdjustment(comparison);
          const comparisonProof = adjustment && sign("comparison", body.plan, body.findings, adjustment).toString("hex");
          return json({ comparison, adjustment, comparisonProof });
        }
        if (url.pathname === "/api/estimate") {
          const { plan, evidence, comparisonProof, findings = [], adjustment = null } = body;
          if (!Array.isArray(findings) || ((findings.length || researchTargets(plan).length)
            && !matches(evidence, sign("findings", plan, findings)))) {
            throw new WorkflowError(400, "推定値の確定前に、式に使う基礎統計を調べてください。");
          }
          if (adjustment !== null && !matches(comparisonProof, sign("comparison", plan, findings, adjustment))) {
            throw new WorkflowError(400, "推定に使った比較データを確認できませんでした。");
          }
          const estimate = finalizeEstimate(plan, findings, adjustment);
          return json({ estimate, estimateProof: sign("estimate", estimate).toString("hex") });
        }
        const findings = await researchPlan(body.plan, request.signal);
        for (const code of new Set(findings.map((finding) => finding.code).filter(Boolean))) {
          reportFailure("fermi-estimation", "research", code);
        }
        return json({ findings, evidence: sign("findings", body.plan, findings).toString("hex") });
      }
      if (url.pathname.startsWith("/project-value/")) {
        const response = await projectValueFile(url.pathname, request.method);
        if (response) return response;
      }
      if (url.pathname.startsWith("/tabular-prediction/")) {
        const response = await gridFile(url, request.method);
        if (response) return response;
      }
      return await staticFile(url.pathname, request.method);
    } catch (error) {
      if (error instanceof WorkflowError) {
        if (error.code) reportFailure(url.pathname.startsWith("/api/effort-estimation/") ? "effort-estimation" : "fermi-estimation",
          url.pathname.split("/").at(-1), error.code);
        return json({ error: error.message, ...(error.code ? { code: error.code } : {}),
          ...(url.pathname === SYSTEM_ESTIMATE_PATH && error.draft ? { draft: error.draft } : {}) }, error.status);
      }
      return json({ error: "ローカルアプリでエラーが発生しました。" }, 500);
    }
  };
}

function startServer() {
  const port = Number(process.env.FERMI_PORT ?? new URL(DEFAULT_ORIGIN).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write("ポートには 1〜65535 の整数を指定してください。\n");
    process.exitCode = 1;
    return;
  }
  const { origin, host } = new URL(`http://127.0.0.1:${port}`);
  const handle = createApp({ origin, answerDetective: { model: process.env.KAKUDO_SEARCH_MODEL?.trim() || undefined } });
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.headers.host !== host || !incoming.url?.startsWith("/")) {
      outgoing.writeHead(403).end();
      return;
    }
    try {
      const controller = new AbortController();
      outgoing.once("close", () => controller.abort());
      const options = { method: incoming.method, headers: incoming.headers, signal: controller.signal };
      if (incoming.method !== "GET" && incoming.method !== "HEAD") {
        options.body = Readable.toWeb(incoming);
        options.duplex = "half";
      }
      const response = await handle(new Request(origin + incoming.url, options));
      if (response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
        if (!outgoing.destroyed) {
          outgoing.writeHead(response.status, Object.fromEntries(response.headers));
          await pipeline(Readable.fromWeb(response.body), outgoing);
        }
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      if (!outgoing.destroyed) outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
    } catch {
      if (!outgoing.destroyed && !outgoing.headersSent) outgoing.writeHead(400).end();
    }
  });
  server.on("error", (error) => {
    if (error.code !== "EADDRINUSE") throw error;
    process.stderr.write(`ポート ${port} は使用中です。--port で空いている番号を指定してください。\n`);
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => process.stdout.write(`Kakudo デモ ${origin}/\n`));
}

if (require.main === module) startServer();
module.exports = { createApp };
