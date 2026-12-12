"use strict";

const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const MODEL = "gpt-6-luna";

class WorkflowError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function object(properties) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

async function runLuna({ instructions, input, outputSchema, search, signal, reasoningEffort }) {
  const { Codex } = await import("@openai/codex-sdk");
  const workingDirectory = await mkdtemp(join(tmpdir(), "kakudo-fermi-"));
  try {
    const codex = new Codex({
      config: {
        developer_instructions: instructions,
        project_doc_max_bytes: 0,
        history: { persistence: "none" },
        features: {
          shell_tool: false, apps: false, plugins: false, hooks: false,
          multi_agent: false, multi_agent_v2: false, browser_use: false, computer_use: false,
          memories: false, daemon_auto_start: false,
        },
      },
      configOverrides: ["mcp_servers={}"],
    });
    const thread = codex.startThread({
      workingDirectory, skipGitRepoCheck: true, model: MODEL,
      modelReasoningEffort: reasoningEffort ?? (search ? "low" : "medium"),
      webSearchMode: search ? "live" : "disabled",
      networkAccessEnabled: false, sandboxMode: "read-only", approvalPolicy: "never",
    });
    const { finalResponse, items, usage } = await thread.run(JSON.stringify(input), { outputSchema, signal });
    const queries = [...new Set(items.filter(({ type }) => type === "web_search")
      .map(({ query }) => query).filter((query) => typeof query === "string" && query.trim()))];
    return { finalResponse, queries, usage };
  } finally {
    await rm(workingDirectory, { recursive: true, force: true });
  }
}

module.exports = { MODEL, WorkflowError, object, runLuna };
