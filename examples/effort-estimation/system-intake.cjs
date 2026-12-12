"use strict";

const { randomUUID } = require("node:crypto");
const { MODEL, WorkflowError, object, runLuna } = require("../fermi-estimation/luna.cjs");
const { modelFailure } = require("../shared/codex-status.cjs");
const { MAX_RFP, evidenceQuote } = require("../../src/kakudo/js/effort/system-input.js");
const { estimate } = require("../../src/kakudo/js/effort/system-estimate.js");
const { pricing } = require("./system-examples.js");
const { compileDraft, instructions, outputSchema } = require("./system-draft.cjs");

const SYSTEM_ESTIMATE_PATH = "/api/effort-estimation/system";
const VERSION = "system-rfp-5";
const text = { type: "string" };
const repairSchema = object({ changes: { type: "array", items: object({ path: { type: "array", items: text }, replacement: text }) } });

function dictionary(entries, key, value, label) {
  if (!Array.isArray(entries)) throw new Error(label + "の配列を確認してください。");
  const values = new Map();
  for (const entry of entries) {
    const id = key(entry);
    const next = value(entry);
    if (values.has(id) && JSON.stringify(values.get(id)) !== JSON.stringify(next)) {
      throw new Error(label + "の「" + id + "」に異なる値が重複しています。");
    }
    values.set(id, next);
  }
  return Object.fromEntries(values);
}

function questionMap(rows, label) {
  return dictionary(rows, row => row.question, row => row.option, label);
}

function parameterMap(rows, label) {
  return dictionary(rows, row => row.parameter, row => row.value, label);
}

function groupActivities(items) {
  // The model's activity names identify co-scheduled rows only within one task.
  const names = new Map();
  const ids = new Set(items.map(item => item.id));
  let next = 1;
  return items.map(item => {
    if (!item.activity) return item;
    if (!names.has(item.activity)) {
      while (ids.has("activity_" + next)) next++;
      names.set(item.activity, "activity_" + next++);
    }
    return { ...item, activity: names.get(item.activity) };
  });
}

function describeDate(date) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(date);
}

function normalizeRange({ low, base, high, source, quote, distribution }, document) {
  const citation = evidenceQuote(document, quote, "仮定");
  return {
    low, base, high, kind: low === high ? "fixed" : distribution,
    source: citation ? source + "（原文「" + citation.quote + "」）" : source,
    basis: citation ? "stated" : "provisional",
  };
}

function cleanUsage(usage) {
  if (!usage) return null;
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage;
  if (![input, cached, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
  return { input, cached, output };
}

function fromProposal(proposal, document, now, usage) {
  const date = describeDate(now);
  const rates = pricing(date);
  rates.environments = proposal.environments.map(row => ({ ...row, rate: 0 }));
  return {
    schemaVersion: 2, project: { id: "rfp_" + randomUUID(), asOf: now.toISOString(), title: proposal.title,
      scope: proposal.scope, outside: proposal.outside, source: document },
    pricing: rates, settings: { start: date, holidays: [], seed: 2026, trials: 400, budget: null },
    intake: { model: MODEL, version: VERSION, usage: cleanUsage(usage) },
    requirements: proposal.requirements.map(row => ({ ...row, basis: row.quote ? "stated" : "provisional" })),
    inputs: proposal.inputs.map(row => ({ id: row.id, label: row.label, unit: row.unit, integer: row.integer, ...normalizeRange(row, document) })),
    derived: proposal.derived,
    questions: proposal.questions.map(question => ({ ...question, options: question.options.map(({ changes, ...option }) => ({
      ...option, values: dictionary(changes, change => change.input, change => normalizeRange(change, document),
        "質問 " + question.id + " の回答 " + option.id + " で変える入力"),
    })) })),
    exclusions: proposal.exclusions.map((row, index) => questionMap(row, "排他条件 " + (index + 1))), answers: {},
    conditions: proposal.conditions.map(row => {
      evidenceQuote(document, row.quote, "条件");
      return { ...row, when: questionMap(row.when, "条件 " + row.id + " の回答"), basis: row.quote ? "stated" : "provisional" };
    }),
    factors: proposal.factors.map(row => ({ ...row, version: VERSION })),
    tasks: proposal.tasks.map(task => ({ ...task, when: questionMap(task.when, "作業 " + task.id + " の回答"),
      items: groupActivities(task.items) })),
    tests: proposal.tests.map(test => {
      const model = test.coverageModel;
      return { ...test, when: questionMap(test.when, "試験群 " + test.id + " の回答"),
        mandatory: test.mandatory.map(row => ({ ...row, assignment: parameterMap(row.assignment, "必須ケース " + row.label + " の割当") })),
        coverageModel: model ? { parameters: dictionary(model.parameters, row => row.label, row => row.values, "試験群 " + test.id + " の条件表"),
          strength: Number(model.strength),
          forbidden: model.forbidden.map((rows, i) => parameterMap(rows, "試験群 " + test.id + " の禁止条件 " + (i + 1))) } : null };
    }),
  };
}

const repairInstructions = [
  "Kakudoの見積入力を検査エラーに従って必要な箇所だけ修正します。RFPと案は参照資料です。検索やツールは使いません。",
  "要求、作業の前提、数量の意味とRFP原文の引用を保ってください。同じキーに異なる値があるときは、両立する条件を確認し、必要ならその作業や条件の範囲を分けてください。",
  "単価や過去実績が書かれていない場合も、実施する作業の件数と1件の手間を根拠付きで仮置きします。必要な作業を人時0として扱った箇所には、人時の下限・代表・上限と数量の理由を入れてください。",
  "changes の各 path は案の最上位から既存項目までのキーの列です。配列の添字は0からの文字列です。replacement に置き換え後のJSONを文字列として返します。配列の要素を追加する場合は配列全体を置き換えます。",
].join("\n");

function modelJson(response) {
  if (!Array.isArray(response?.queries) || response.queries.length || typeof response.finalResponse !== "string" ||
      response.finalResponse.length > 240000) throw new Error("構造化入力を取得できませんでした。");
  return JSON.parse(response.finalResponse);
}

function applyRepair(proposal, repair) {
  const changes = repair?.changes;
  if (!Array.isArray(changes) || !changes.length || changes.length > 24) throw new Error("修正箇所を取得できませんでした。");
  const draft = structuredClone(proposal);
  for (const change of changes) {
    const path = change.path?.[0] === "draft" ? change.path.slice(1) : change.path;
    if (!Array.isArray(path) || !path.length || path.length > 12 || typeof change.replacement !== "string"
        || path.some(key => typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key))) {
      throw new Error("修正対象の指定を確認してください。");
    }
    let parent = draft;
    for (const key of path.slice(0, -1)) {
      if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) throw new Error("修正対象が見つかりません。");
      parent = parent[key];
    }
    const key = path.at(-1);
    if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) throw new Error("修正対象が見つかりません。");
    parent[key] = JSON.parse(change.replacement);
  }
  return draft;
}

function addedUsage(first, second) {
  if (!cleanUsage(first)) return second;
  if (!cleanUsage(second)) return first;
  return Object.fromEntries(["input_tokens", "cached_input_tokens", "output_tokens"].map(key => [key, first[key] + second[key]]));
}

function readBundle(proposal, document, now, usage) {
  if (typeof proposal.insufficient === "string" && proposal.insufficient.trim()) {
    throw new WorkflowError(422, "開発するシステムや業務の目的をRFPに追記してください。", "missing_system_scope");
  }
  const compact = Array.isArray(proposal.work);
  const bundle = fromProposal(compact ? compileDraft(proposal) : proposal, document, now, usage);
  const { scenarios } = estimate({ ...bundle, settings: { ...bundle.settings, trials: 1 } });
  if (compact && !(scenarios[0].point.inputTokens > 0 && scenarios[0].point.outputTokens > 0)) {
    throw new Error("work の開発作業に AI の入力と出力のトークン数をそれぞれ記入してください。");
  }
  if (compact && !(scenarios[0].point.hours > 0)) {
    throw new Error("work の hoursPerItem と tests の preparationHours・executionHoursPerCase が人時0です。件数と1件の作業負担を根拠付きで仮置きしてください。");
  }
  return { bundle };
}

function invalidProposal(error) {
  const detail = error instanceof TypeError || error instanceof SyntaxError ? "" : " " + error.message.slice(0, 180);
  return new WorkflowError(502, "AIの分解案を見積入力として検査できませんでした。" + detail, "invalid_system_estimate");
}

function createSystemIntake(run = runLuna, { timeoutMs = 240000, repairTimeoutMs = 75000, now = () => new Date() } = {}) {
  async function ask(request, callerSignal, time) {
    const signal = AbortSignal.any([AbortSignal.timeout(time), ...(callerSignal ? [callerSignal] : [])]);
    let abort;
    try {
      signal.throwIfAborted();
      const interrupted = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      const response = await Promise.race([run({ ...request, search: false, reasoningEffort: "low", signal }), interrupted]);
      signal.throwIfAborted();
      return response;
    } catch (error) {
      const failure = modelFailure(error, signal);
      throw new WorkflowError(failure.status, failure.message, failure.code);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  return async function intake(body, callerSignal) {
    const problem = typeof body?.text === "string" ? body.text.trim() : "";
    const name = body?.name ?? "入力したRFP";
    if (!problem || problem.length > MAX_RFP || typeof name !== "string" || !name.trim() || name.length > 240) {
      throw new WorkflowError(400, "RFPを1〜16,000文字、資料名を240文字以内で入力してください。");
    }
    const document = { text: problem, name: name.trim() };
    const response = await ask({ instructions, input: { document }, outputSchema }, callerSignal, timeoutMs);
    const instant = now();
    let proposal;
    try {
      proposal = modelJson(response);
      return readBundle(proposal, document, instant, response.usage);
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      if (!proposal || typeof proposal !== "object") throw invalidProposal(error);
      const repair = await ask({ instructions: repairInstructions,
        input: { document, draft: proposal, error: error.message }, outputSchema: repairSchema }, callerSignal, repairTimeoutMs);
      try {
        const corrected = applyRepair(proposal, modelJson(repair));
        return readBundle(corrected, document, instant, addedUsage(response.usage, repair.usage));
      } catch (remaining) {
        if (remaining instanceof WorkflowError) throw remaining;
        throw invalidProposal(remaining.message === "修正箇所を取得できませんでした。" ? error : remaining);
      }
    }
  };
}

module.exports = { SYSTEM_ESTIMATE_PATH, createSystemIntake };
