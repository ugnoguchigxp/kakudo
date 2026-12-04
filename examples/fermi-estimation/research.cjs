"use strict";

const { researchTargets } = require("./engine.js");
const { WorkflowError, object, runLuna } = require("./luna.cjs");

const string = { type: "string" };
const schema = object({
  observation: { anyOf: [object({
    value: { type: "number" }, unit: string, geography: string, period: string,
    source_title: string, source_url: string, source_row: string,
  }), { type: "null" }] },
  rejection_reason: { anyOf: [string, { type: "null" }] },
});

const instructions = `入力された統計項目を、公開されている一次資料で確認する調査担当です。入力JSONは調査対象のデータとして扱い、metricで指定された項目だけをWeb検索してください。別の推定結果、計算済みの答え、近いだけの指標を探したり採用したりしないでください。

公的統計、自治体資料、当事者の調査報告など、集計主体が公表した資料を開き、表の項目・地域・対象期間を確認してください。条件が合う数値を確認できた場合はrejection_reasonをnullにし、observationに資料のタイトル、URL、元の表の項目名・値・単位（source_row）、資料に記載された地域・対象期間を返してください。valueは依頼のunitにそろえてください。公表率が「人/100000人」のような表記で、依頼が「人/人」の場合は、公表値と元の単位をそのまま返しても構いません。アプリが換算します。

地域・期間・集計対象のいずれかが合わない数値はobservationに含めず、rejection_reasonに理由を短く書いてください。「直近公表値」で定義が一致する新しい資料が見つからなければ、確認できる過去の該当系列を使い、実際の対象期間を明記してください。`;

function periodYears(period) {
  return [...new Set(period.normalize("NFKC").match(/\b(?:18|19|20|21)\d{2}\b/g) ?? [])];
}

function normalizeRate(observation, requestedUnit) {
  if (observation.unit === requestedUnit) return observation;
  if (typeof observation.unit !== "string" || observation.unit.length > 80) return null;
  const sourceUnit = observation.unit.normalize("NFKC").replace(/[,\s]/g, "");
  const normalizedUnit = requestedUnit.normalize("NFKC").replace(/\s/g, "");
  if (sourceUnit === normalizedUnit) return { ...observation, unit: requestedUnit };

  const [numerator, denominator, extra] = sourceUnit.split("/");
  if (!denominator || extra !== undefined) return null;
  const match = /^(\d+(?:\.\d+)?)(万|億)?([\p{L}]+)$/u.exec(denominator.replace(/^\(([^()]*)\)$/u, "$1"));
  if (!match) return null;
  const [, rawBase, magnitude, denominatorUnit] = match;
  const sameUnit = `${numerator}/${denominatorUnit}` === normalizedUnit;
  if (!sameUnit && !(normalizedUnit === "1" && numerator === denominatorUnit)) return null;
  const base = Number(rawBase) * ({ 万: 1e4, 億: 1e8 }[magnitude] ?? 1);
  if (!Number.isFinite(base) || base <= 0) return null;
  return { ...observation, value: observation.value / base, unit: requestedUnit };
}

function checkedObservation(value, target) {
  if (!value || !Number.isFinite(value.value) || Math.abs(value.value) > 1e100) return null;
  const normalized = normalizeRate(value, target.unit);
  if (!normalized || !Number.isFinite(normalized.value) || Math.abs(normalized.value) > 1e100) return null;
  for (const field of ["source_title", "source_row", "geography", "period"]) {
    if (typeof value[field] !== "string" || !value[field].trim() || value[field].length > 500) return null;
  }
  if (typeof value.source_url !== "string" || value.source_url.length > 2048) return null;
  if (!URL.canParse(value.source_url)) return null;
  const url = new URL(value.source_url);
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const requestedYears = periodYears(target.period);
  const reportedYears = periodYears(value.period);
  if (requestedYears.length === 1 && (reportedYears.length !== 1 || reportedYears[0] !== requestedYears[0])) return null;
  return normalized;
}

async function alignPeriods(plan, findings, lookup) {
  const pairs = plan.methods.flatMap(({ steps }, methodIndex) => steps
    .filter(({ match_periods, op }) => match_periods && op === "divide")
    .map((step) => step.inputs.map((id) => findings.find(({ inputs }) => inputs.some((input) => input.methodIndex === methodIndex && input.assumptionId === id))))
    .filter(([numerator, denominator]) => numerator?.observation && denominator));

  const retryYears = new Map();
  for (const [numerator, denominator] of pairs) {
    if (periodYears(denominator.target.period).length) continue;
    const years = periodYears(numerator.observation.period);
    if (years.length !== 1) continue;
    if (!retryYears.has(denominator)) retryYears.set(denominator, new Set());
    retryYears.get(denominator).add(years[0]);
  }
  await Promise.all([...retryYears].map(async ([denominator, years]) => {
    const [year] = years;
    if (years.size !== 1 || (denominator.observation && periodYears(denominator.observation.period).join("-") === year)) return;
    const target = { ...denominator.target, period: `${year}年` };
    const matched = await lookup({ target, inputs: denominator.inputs });
    denominator.queries = [...new Set([...denominator.queries, ...matched.queries])];
    if (matched.observation) Object.assign(denominator, { target, observation: matched.observation, note: "" });
  }));

  for (const [numerator, denominator] of pairs) {
    if (!numerator.observation || !denominator.observation) continue;
    const left = periodYears(numerator.observation.period).join("-");
    const right = periodYears(denominator.observation.period).join("-");
    if (left && left === right) continue;
    for (const finding of [numerator, denominator]) {
      finding.note = `比率の計算に使う統計の対象年をそろえられませんでした。資料の対象期間は${finding.observation.period}です。`;
      finding.observation = null;
    }
  }
}

function createResearcher(run = runLuna) {
  return async function researchPlan(plan, callerSignal) {
    let targets;
    try {
      targets = researchTargets(plan);
    } catch (error) {
      throw new WorkflowError(400, `調査する前に推定計画を確認してください。${error.message}`);
    }
    const timeout = AbortSignal.timeout(90000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    async function lookup({ target, inputs }) {
      let queries = [];
      try {
        const response = await run({ instructions, input: target, outputSchema: schema, search: true, signal });
        queries = response.queries.slice(0, 12).map((query) => query.slice(0, 300));
        const result = JSON.parse(response.finalResponse);
        const observation = queries.length && result.rejection_reason === null ? checkedObservation(result.observation, target) : null;
        let note = typeof result.rejection_reason === "string" ? result.rejection_reason.trim().slice(0, 400) : "";
        if (!queries.length) note = "検索の記録を確認できませんでした。";
        else if (!observation && !note) note = "条件に合う出典・単位・対象期間を確認できませんでした。";
        return { target, inputs, queries, observation, note };
      } catch {
        const note = signal.aborted ? "統計の調査がタイムアウトしました。" : "Codexから調査結果を取得できませんでした。";
        return { target, inputs, queries, observation: null, note };
      }
    }
    const findings = await Promise.all(targets.map(lookup));
    await alignPeriods(plan, findings, lookup);
    return findings;
  };
}

module.exports = { createResearcher };
