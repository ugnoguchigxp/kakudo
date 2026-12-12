"use strict";

const { join } = require("node:path");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");

async function verifyCoverage(request, callerSignal, python = demoPython()) {
  if (!request?.model || typeof request.model !== "object" || Array.isArray(request.model)) {
    throw new WorkflowError(400, "組み合わせ試験の条件表を指定してください。");
  }
  const signal = AbortSignal.any([AbortSignal.timeout(28000), ...(callerSignal ? [callerSignal] : [])]);
  return runWorker(python, join(__dirname, "system-cover.py"), "cover",
    { model: request.model, mandatory: request.mandatory, seed: request.seed }, signal);
}

module.exports = { verifyCoverage };
