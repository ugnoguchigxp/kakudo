"use strict";

const { applyConstraints } = require("./system-constraints.cjs");
const { createHash, randomUUID } = require("node:crypto");
const { MODEL, WorkflowError, object, runLuna } = require("../fermi-estimation/luna.cjs");
const { modelFailure } = require("../shared/codex-status.cjs");
const { sourceSegments, selectionRequest, selectSource } = require("./system-source.cjs");
const { MAX_SOURCE, MAX_RFP, needsExtraction, evidenceQuote, tokens } = require("../../src/kakudo/js/effort/system-input.js");
const { estimate } = require("../../src/kakudo/js/effort/system-estimate.js");
const { developmentPricing } = require("./system-pricing.js");
const { compileDraft, instructions, outputSchema } = require("./system-draft.cjs");

const SYSTEM_ESTIMATE_PATH = "/api/effort-estimation/system";
const VERSION = "system-rfp-11";
const MAX_ATTEMPTS = 3;
const excerptInstructions = [
  instructions,
  "本文は見積対象に関係する原文の抜粋です。実装計画やメモからも、特定できる開発対象だけを初回概算にしてください。対象を広げず、前提と範囲外、未確認事項を明記します。",
  "過去の実績、テストデータ、計算例や評価用の金額・日付・件数は、今回の開発契約のconstraintsに含めません。制約は今回の開発に実際に適用されるものだけです。見積単位と1対1の数量だけcountにします。",
  "同じ成果物に対応する項目をまとめ、要求は3〜8件、作業は5〜10件、試験群は1〜3件を目安に、入力に応じて増減してください。要求には少なくとも1件、本文の一行から短く正確な引用が必要です。行番号は抜粋内の番号です。",
  "試験をworkに重複させず、全要求を試験に紐づけます。aiUsesの番号は各対象の配列内で数え、復旧や再試験が0件ならその明細は不要です。未確認事項は影響の大きいものに絞ります。",
].join("\n");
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
  const extra = {};
  for (const key of ["cache_write_input_tokens", "reasoning_output_tokens"]) {
    if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) extra[key] = usage[key];
  }
  return { input, cached, output, ...extra };
}

function fromProposal(proposal, document, now, usage) {
  const date = describeDate(now);
  const inputs = proposal.inputs.map(row => ({ id: row.id, label: row.label, unit: row.unit, integer: row.integer, ...normalizeRange(row, document) }));
  const rates = developmentPricing(date, inputs, proposal.derived ?? []);
  rates.environments = proposal.environments.map(row => ({ ...row, rate: 0, rateBasis: "unknown" }));
  return applyConstraints({
    schemaVersion: 2, project: { id: "rfp_" + randomUUID(), asOf: now.toISOString(), title: proposal.title,
      scope: proposal.scope, outside: proposal.outside, source: { ...document, digest: createHash("sha256").update(document.text).digest("hex") } },
    ...(proposal.aiUsage ? { aiUsage: structuredClone(proposal.aiUsage) } : {}),
    scopeReview: proposal.scopeReview ?? [], pricing: rates, settings: { start: date, timezone: "Asia/Tokyo", holidays: [], seed: 2026, trials: 400, budget: null },
    intake: { model: MODEL, version: VERSION, adjustments: proposal.adjustments ?? [], usage: cleanUsage(usage) },
    requirements: proposal.requirements.map(row => ({ ...row, basis: row.quote ? "stated" : "provisional" })),
    inputs,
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
  }, proposal.constraints ?? []);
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
  return Object.fromEntries(["input_tokens", "cached_input_tokens", "output_tokens", "cache_write_input_tokens", "reasoning_output_tokens"]
    .filter(key => first[key] != null || second[key] != null).map(key => [key, (first[key] ?? 0) + (second[key] ?? 0)]));
}

// Restore only formatting for which a unique, contiguous original exists.
function restoreCitations(proposal, text) {
  const positions = [];
  for (let i = 0; i < text.length; i++) if (text[i] !== "\r" && text[i] !== "\n") positions.push(i);
  const flat = positions.map(i => text[i]).join("");
  for (const row of [...proposal.requirements, ...proposal.conditions, ...proposal.questions]) {
    const quote = row.quote;
    if (!quote || typeof quote !== "string" || quote.length > 600 || text.includes(quote)) continue;
    const start = flat.indexOf(quote);
    let original, reason;
    if (start >= 0 && flat.indexOf(quote, start + 1) < 0) {
      original = text.slice(positions[start], positions[start + quote.length - 1] + 1);
      if (/[\da-zA-Z][\r\n]+[\da-zA-Z]/.test(original)) continue;
      reason = "原文と一意に一致した引用の改行を復元";
    } else if (start < 0 && quote.includes("「")) {
      // Only convert Japanese quotation marks around identical inline identifiers.
      const pattern = quote.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&").replace(/「([a-zA-Z_]\w*)」/g, "[ \\t]?\\x60$1\\x60[ \\t]?");
      const match = new RegExp(pattern, "g");
      original = match.exec(text)?.[0].trim();
      if (!original || match.exec(text) || text.indexOf(original) !== text.lastIndexOf(original)) continue;
      reason = "原文と一意に一致した識別子のMarkdown表記を復元";
    } else continue;
    (proposal.adjustments ??= []).push({ field: row.id + ".quote", before: quote, after: original, reason });
    row.quote = original;
  }
}

function readBundle(proposal, document, now, usage) {
  if (typeof proposal.insufficient === "string" && proposal.insufficient.trim()) {
    throw new WorkflowError(422, "開発するシステムや業務の目的をRFPに追記してください。", "missing_system_scope");
  }
  if (document.selection && !proposal.requirements?.some(row => row.quote?.trim())) {
    throw new Error("抜粋から開発対象を特定する要求を一つ以上引用してください。");
  }
  const compact = Array.isArray(proposal.work);
  const prepared = compact ? compileDraft(proposal) : structuredClone(proposal);
  restoreCitations(prepared, document.text);
  const bundle = fromProposal(prepared, document, now, usage);
  if (bundle.constraints.some(c => c.status === "pending")) bundle.intake.draft = structuredClone(proposal);
  const { scenarios } = estimate({ ...bundle, settings: { ...bundle.settings, trials: 1 } });
  const noAI = bundle.aiUsage?.lines?.length && bundle.aiUsage.lines.every(row => row.status === "none");
  if (noAI && bundle.tasks.some(task => task.items.some(item => (tokens.isToken(item) || item.kind === "agent") && item.quantity))) {
    throw new Error("AI不使用の指定と作業の開発AI使用量が一致しません。");
  }
  if (compact && !noAI && !(scenarios[0].point.inputTokens > 0 && scenarios[0].point.outputTokens > 0)) {
    throw new Error("work の開発作業に AI の入力と出力のトークン数をそれぞれ記入してください。");
  }
  if (compact && !(scenarios[0].point.hours > 0)) {
    throw new Error("work の hoursPerItem と tests の preparationHours・executionHoursPerCase が人時0です。件数と1件の作業負担を根拠付きで仮置きしてください。");
  }
  bundle.intake.attempts = [{ usage: cleanUsage(usage), repaired: false }];
  return { bundle };
}

function invalidProposal(error) {
  const detail = error instanceof TypeError || error instanceof SyntaxError ? "" : " " + error.message.slice(0, 180);
  return new WorkflowError(502, "AIの分解案を見積入力として検査できませんでした。" + detail, "invalid_system_estimate");
}

function createSystemIntake(run = runLuna, { timeoutMs = 240000, repairTimeoutMs = 75000, allowRepair = true, now = () => new Date() } = {}) {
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
    const problem = typeof body?.text === "string" ? body.text.replace(/\r\n?/g, "\n") : "";
    const name = body?.name ?? "入力したRFP";
    if (!problem.trim() || problem.length > MAX_SOURCE || typeof name !== "string" || !name.trim() || name.length > 240) {
      throw new WorkflowError(400, "資料を1〜100,000文字、資料名を240文字以内で入力してください。");
    }
    const source = { text: problem, name: name.trim() };
    if (Object.hasOwn(body, "draft")) {
      try {
        if (!body.draft || typeof body.draft !== "object" || JSON.stringify(body.draft).length > 240000) {
          throw new Error("分解案の形式・長さを確認してください。");
        }
        const result = readBundle(body.draft, source, now(), null);
        result.bundle.intake = { ...result.bundle.intake, model: null, source: "manual", attempts: [] };
        return result;
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        throw new WorkflowError(422, "分解案を修正してください。" + error.message.slice(0, 180), "invalid_manual_draft");
      }
    }
    const attempts = [];
    let usage;
    async function request(stage, params, time = timeoutMs) {
      const response = await ask(params, callerSignal, time);
      usage = addedUsage(usage, response.usage);
      attempts.push({ stage, usage: cleanUsage(response.usage), repaired: stage === "repair" });
      return response;
    }
    async function extract() {
      const segments = sourceSegments(source.text);
      let problem, previous;
      for (;;) {
        const response = await request("extract", selectionRequest(source, segments, problem));
        try {
          const selected = selectSource(source, segments, modelJson(response));
          // Prefer the shorter verified selection. Never cut a requirement at the soft limit.
          if (previous && previous.text.length < selected.text.length) return previous;
          if (selected.text.length <= MAX_RFP || attempts.length >= MAX_ATTEMPTS - 1 || !allowRepair) return selected;
          previous = selected;
          problem = "抜粋が16,000文字を超えました。開発対象と受入条件、制約に絞ってください。";
          attempts.at(-1).retry = problem;
        } catch (error) {
          if (error instanceof WorkflowError) throw error;
          problem = error instanceof TypeError || error instanceof SyntaxError ? "資料の範囲を読み取れませんでした。" : error.message;
          attempts.at(-1).error = problem;
          if (previous && Array.isArray(response.queries) && !response.queries.length) return previous;
          if (!allowRepair || attempts.length >= MAX_ATTEMPTS - 1) {
            throw new WorkflowError(502, problem + " 見積対象の箇所を選んで入力してください。", "invalid_source_selection");
          }
        }
      }
    }
    let document = needsExtraction({ ...source, extract: body.extract }) ? await extract() : source;
    function decompose() {
      return request("estimate", { instructions: document.selection ? excerptInstructions : instructions,
        input: { document: { name: document.name, text: document.text } }, outputSchema });
    }
    function finish(proposal, instant) {
      let result;
      try {
        result = readBundle(proposal, document, instant, usage);
      } catch (error) {
        // The optional per-call comparison is independent of the baseline development costs.
        if (error instanceof WorkflowError || attempts.length < MAX_ATTEMPTS || !document.selection || !Array.isArray(proposal.work)
            || !Array.isArray(proposal.aiUses) || !proposal.aiUses.some(row => row?.status === "priced")) throw error;
        result = readBundle({ ...proposal, aiUses: undefined }, document, instant, usage);
        result.bundle.intake.draft = structuredClone(proposal);
        result.bundle.intake.usageIssue = error.message;
      }
      result.bundle.intake.attempts = attempts;
      return result;
    }
    let response = await decompose();
    const instant = now();
    let proposal;
    try {
      proposal = modelJson(response);
      if (!document.selection && allowRepair && typeof proposal?.insufficient === "string" && proposal.insufficient.trim()) {
        attempts.at(-1).error = "開発対象を特定できず、資料から抽出";
        document = await extract();
        response = await decompose();
        proposal = modelJson(response);
      }
      return finish(proposal, instant);
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      if (!proposal || typeof proposal !== "object") throw invalidProposal(error);
      attempts.at(-1).error = error.message;
      try {
        if (!allowRepair || attempts.length >= MAX_ATTEMPTS) throw invalidProposal(error);
        const repair = await request("repair", { instructions: repairInstructions,
          input: { document: { name: document.name, text: document.text }, draft: proposal, error: error.message },
          outputSchema: repairSchema }, repairTimeoutMs);
        const changes = modelJson(repair);
        const corrected = applyRepair(proposal, changes);
        attempts.at(-1).changes = changes.changes.map(({ path, replacement }) => ({
          path, before: (path[0] === "draft" ? path.slice(1) : path).reduce((v, k) => v?.[k], proposal), after: JSON.parse(replacement),
        }));
        return finish(corrected, instant);
      } catch (remaining) {
        const failure = remaining instanceof WorkflowError ? remaining :
          invalidProposal(remaining.message === "修正箇所を取得できませんでした。" ? error : remaining);
        if (!callerSignal?.aborted) failure.draft = proposal;
        throw failure;
      }
    }
  };
}

module.exports = { SYSTEM_ESTIMATE_PATH, VERSION, createSystemIntake, readBundle };
