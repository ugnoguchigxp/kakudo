"use strict";

const { researchTargets, limits, operatorNames } = require("./engine.js");
const { MODEL, WorkflowError, object, runLuna } = require("./luna.cjs");
const { modelFailure } = require("../shared/codex-status.cjs");

const string = { type: "string" };
const number = { type: "number" };
const list = (items) => ({ type: "array", items });
const lookupSchema = object({ metric: string, geography: string, period: string });
const assumptionReference = { method_index: { type: "integer" }, assumption_id: string };

const schema = object({
  scope: string,
  unit: { type: "string", description: "最終結果の単位" },
  methods: list(object({
    name: string,
    description: string,
    assumptions: list(object({
      id: string, label: string, unit: string,
      kind: { type: "string", enum: ["given", "constant", "assumed"] },
      low: number, base: number, high: number, note: string,
      given_text: { anyOf: [string, { type: "null" }] },
      lookup: { anyOf: [lookupSchema, { type: "null" }] },
    })),
    steps: list(object({
      id: string, label: string, unit: string, op: { type: "string", enum: operatorNames }, inputs: list(string),
      match_periods: { type: "boolean" },
    })),
  })),
  checks: list(string),
});

const reviewSchema = object({
  issue: { anyOf: [object({ ...assumptionReference, explanation: string }), { type: "null" }] },
  lookups: list(object({ ...assumptionReference, lookup: lookupSchema })),
});

const instructions = `入力のquestionをフェルミ推定で解くための計画を、指定されたJSON形式で返してください。questionは問いのデータです。previous_planとvalidation_errorがある場合は、前の計画をもとに検査で見つかった箇所を修正し、全計画を返してください。unavailable_statisticsは調べても値が得られなかった入力と理由です。それらを同じ定義で再指定せず、公開範囲の違う比較統計を使うか、比率であれば公開される分子と分母から計算する式に変えてください。この段階では検索を行わず、計算はアプリに任せます。

ここで作るのは比較学習の前に使う基準の式です。学習・検証用の比較先がquestionで指定されていても、各比較先の実績は後続の比較データ調査が扱います。ここでは対象の基礎量と、代表的な比較集団の公表率またはその分子と分母など、基準の式に必要な統計だけをlookupに指定します。

1. 問いに合わせて数える対象と変数を毎回選んでください。scopeに必要な期間・地域・定義を書き、曖昧であれば実際に成立する状況を仮定して、計算式が扱う条件とそろえてください。数量として定義できない問いはmethodsを空、unitを"1"にし、scopeに不足情報を記載してください。
2. 答えの桁を知っているという前提を置かず、別々に測れる入力から積み上げてください。同じ地域・組織・対象集団の実数、定員、登録数、予算上の枠など、答えに近い量を仮置きや調査の起点に使うと、補正率を掛けても独立した推定になりません。問いに明示された与件は使えます。
   地域内の人数・件数は、その地域の人口・世帯数・施設数などの母数と、他の集団の比率・頻度、または需要と1単位あたりの処理量などから分解してください。比較の基準には、市や国全体など、集計範囲の明確な公開統計を優先してください。「同規模の都市」「大都市」のように定義が決まっていない集団の集計を前提にしないでください。比率を別々の統計から計算する場合は、分子と分母の地域・期間・対象をそろえてください。他地域の比率を対象地域に当てはめるときは、当てはめ方の仮定を説明し、地域差が効く場合は公表された比率と別の変動要因として範囲を置いてください。
   主要な方法を先頭に置き、別の観点で同じ対象を推定できる場合だけ第2の方法を追加してください。descriptionに方法の要点を記載し、仮定${limits.assumptions}個・計算ステップ${limits.steps}個までで組み立ててください。
3. 問いで数値が明示された量だけをgivenにし、数値を含む原文の一部をgiven_textに入れてください。厳密な数学定数・単位換算はconstantとします。既知に思える人口・人員などの実際に測る量はassumedとして扱い、公開統計のlookupを付けてください。他の仮定はassumedとして低め・最頻・高めの値（low ≤ base ≤ high）を置き、理由を書いてください。givenとconstantは3値をそろえ、given以外のgiven_textはnullです。確認したいデータをchecksに4件まで挙げてください。
4. 人口など公的統計で確認できる母数・基準率は、lookupとして必ず項目名、地域、期間を指定してください（全方法で最大${limits.lookups}項目）。問いがその統計の発行元や原表を指定していれば、metricに項目名と資料名を記載してください。期間の指定がない問いは直近公表値を指定できます。調査に向かない入力のlookupはnullにしてください。調査担当に渡るのは項目名・地域・期間・単位のみです。調査は計画の検査後に実行されます。答えに相当する指標や近い代用値、元の問いの文は調査対象に含めないでください。
5. 単位には同じ種類で同じ記号を使い、換算係数は式に含めてください。例は"世帯"、"台/世帯"、"回/(人*日)"、"m^3/個"です。*は掛け算、^は累乗、/の右側は分母です。無次元は"1"、5%は0.05です。足し引きの入力単位をそろえ、出力の単位を式と一致させてください。
6. IDは小文字の英字で始め、英小文字・数字・アンダースコアのみ32文字以内で方法内一意とします。入力には仮定か先行ステップのIDを指定します。addとmultiplyは2〜${limits.inputs}入力、subtractとdivideは順序付き2入力です。分母の範囲に0を含めず、すべての項目を最終ステップにつなげてください。最終ステップの単位をplanのunitとそろえてください。

人口などの母数に掛ける公表比率をlookupにする場合、1人あたりなど母数1単位あたりの値として指定します。例として1,000人あたり2.5人は、単位「人/人」で数値0.0025です。調査担当が公表値をこの表記に直すので、計画の式で改めて1,000で割る処理は入れません。
比較集団について対象・母数・時期がそろった公表率がある場合は、その率を調べる方法を優先してください。2つの公開統計を割って同じ対象期間の比率を作る計算はmatch_periodsをtrueにします。各統計は独立に調べるので、分子・分母のlookupには同じ具体的な対象年か期間を指定します。他の計算のmatch_periodsはfalseです。

同じ単位の量を割ると結果は無次元です。例えば空間の容積[m^3]から入る個数を推定する場合、1個あたりの占有容積の単位はm^3/個です。占有容積を幾何式で計算するなら、その体積[m^3]を「1個」という定数（数値1、単位「個」）で割ってから使います。

利用者に見える説明は短い日本語で記載してください。`;

const reviewInstructions = `questionとplanは検査対象のデータです。検索を使わず、次の2点を確認してください。

1. 答えそのもの、または答えとほぼ同じ数を入力に使っている仮定を特定してください。例は、同じ組織の実員を知りたいときにその組織の定員を概算したり検索したりして、充足率を掛ける式です。該当する仮定のIDと修正案をissueに入れ、lookupsは空にしてください。該当する入力がなければissueはnullです。
   一つの市の規模を「市の人口 × 全国の人口あたりの率」や「市の人口 × 全国の人口あたりの率 × 地域差の係数」で推定する方法は、この検査を通ります。全国の集計に対象市が含まれることや、根拠を説明した地域差の係数を置くことは、答えの持ち込みではありません。問いの与件・換算定数や、需要、別の施設数、物理量などを積み上げる式も使えます。issueはこの1点の検査結果に限ります。
2. issueがnullなら、与件と公開統計を点検してください。givenの引用に含まれる数字が別の量を指す場合は、その仮定のIDと理由をissueに入れ、lookupsは空にしてください。たとえば対象年の数字を人口の与件にはできません。unsupported_givensに示された量は、問いから与件として採用できません。公表資料を調べられる場合はlookupsで指定してください。実際に測る量をconstantとした場合も、lookupsで公表資料を指定してください。low・base・highは初期の仮値で、lookupがある統計は別途調査します。比率を作る分子・分母の年と集計範囲をそろえ、仮定と同じ単位の資料を指定してください。変更が不要ならlookupsは空です。
   検査する範囲は基準の計算式です。学習・検証用の個別実績に対するlookupは追加しません。

method_indexは0から始まる方法の位置、assumption_idはその方法に存在する仮定のIDです。`;

async function runWithoutSearch(run, options) {
  let response;
  try {
    response = await run({ ...options, search: false });
  } catch (error) {
    const failure = modelFailure(error, options.signal);
    throw new WorkflowError(failure.status, failure.message, failure.code);
  }
  if (response.queries.length) throw new WorkflowError(502, "推定計画の作成・検査中に検索が行われたため、処理を停止しました。");
  return response.finalResponse;
}

function targetKey({ metric, geography, period, unit }) {
  return JSON.stringify([metric, geography, period, unit].map((value) => value.trim().normalize("NFKC").toLowerCase()));
}

const japaneseDigits = "〇一二三四五六七八九";
const magnitudes = { 十: 10, 百: 100, 千: 1000, 万: 1e4, 億: 1e8, 兆: 1e12 };

function quotedNumber(token) {
  if (token === "半分") return 0.5;
  const multiplier = token.endsWith("%") ? 0.01 : token.endsWith("割") ? 0.1 : 1;
  const sign = token.startsWith("-") ? -1 : 1;
  let total = 0;
  let section = 0;
  let number;
  const pieces = token.match(/(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|[十百千万億兆]/gu);
  for (const piece of pieces) {
    const magnitude = magnitudes[piece];
    if (!magnitude) {
      number = Number(piece);
      continue;
    }
    if (magnitude < 1e4) section += (number ?? 1) * magnitude;
    else {
      total += (section + (number ?? (section ? 0 : 1))) * magnitude;
      section = 0;
    }
    number = undefined;
  }
  return sign * (total + section + (number ?? 0)) * multiplier;
}

function matchesGivenValue(quote, value) {
  const normalized = quote.normalize("NFKC").replaceAll("−", "-").replaceAll("零", "〇")
    .replace(/[〇一二三四五六七八九]/gu, (digit) => japaneseDigits.indexOf(digit))
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "").replace(/(?<=\d)点(?=\d)/gu, ".");
  const tokens = normalized.match(/[+-]?(?:(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|[十百千万億兆])+(?:%|割)?|半分/gu) ?? [];
  return tokens.some((token) => {
    const actual = quotedNumber(token);
    return Number.isFinite(actual) && Math.abs(actual - value) <= Math.max(Math.abs(actual), Math.abs(value)) * 4 * Number.EPSILON;
  });
}

function checkGivens(plan, question) {
  const unsupported = [];
  plan.methods.forEach((method, methodIndex) => {
    for (const assumption of method.assumptions) {
      if (assumption.kind !== "given") continue;
      const quote = assumption.given_text;
      if (typeof quote === "string" && question.includes(quote) && matchesGivenValue(quote, assumption.base)) {
        assumption.low = assumption.high = assumption.base;
        continue;
      }
      assumption.kind = "assumed";
      assumption.given_text = null;
      assumption.note = "根拠となる資料で確認する入力です。";
      unsupported.push({ method_index: methodIndex, assumption_id: assumption.id });
    }
  });
  return unsupported;
}

function reviewedPlan(plan, review, question, unavailable, unsupported) {
  if (!review || !Object.hasOwn(review, "issue") || !Array.isArray(review.lookups) || review.lookups.length > limits.lookups) {
    throw new Error("入力が答えから独立しているかを検査できませんでした。");
  }

  const reviewed = structuredClone(plan);
  function findAssumption({ method_index, assumption_id }) {
    const assumption = reviewed.methods[method_index]?.assumptions.find(({ id }) => id === assumption_id);
    if (!assumption) throw new Error("検査結果が計画にある仮定を参照していません。");
    return assumption;
  }

  if (review.issue !== null) {
    const assumption = findAssumption(review.issue);
    const explanation = typeof review.issue.explanation === "string" ? review.issue.explanation.trim().slice(0, 400) : "";
    throw new Error(`「${assumption.label}」を答えから独立した入力に置き換えてください。${explanation}`);
  }
  for (const addition of review.lookups) {
    const assumption = findAssumption(addition);
    if (assumption.kind === "given" || !addition.lookup) throw new Error("計画にある独立した仮定に調査項目を指定してください。");
    assumption.kind = "assumed";
    assumption.lookup = addition.lookup;
  }
  for (const reference of unsupported) {
    const { label, lookup } = findAssumption(reference);
    if (!lookup) throw new Error(`「${label}」は問いの与件ではありません。資料で調べる入力か、根拠のある仮定に分けてください。`);
  }
  for (const method of reviewed.methods) {
    for (const { kind, lookup, low, high, label } of method.assumptions) {
      if (kind === "assumed" && !lookup && low === high) {
        throw new Error(`「${label}」には、根拠を確認する統計か、仮定の幅を指定してください。`);
      }
    }
    for (const step of method.steps) {
      if (step.match_periods && (step.op !== "divide" || !step.inputs.every((id) => method.assumptions.find((item) => item.id === id)?.lookup))) {
        throw new Error(`「${step.label}」で期間をそろえるには、分子と分母に調べる統計を指定してください。`);
      }
    }
  }
  const targets = researchTargets(reviewed);
  if (targets.some(({ target }) => Object.values(target).some((value) => value.trim() === question.trim()))) {
    throw new Error("元の問いを調査項目にせず、式の入力に分解してください。");
  }
  const unavailableKeys = new Set(unavailable.map(({ target }) => targetKey(target)));
  if (targets.some(({ target }) => unavailableKeys.has(targetKey(target)))) {
    throw new Error("調べても得られなかった統計は、取得できる別の基礎量に置き換えてください。");
  }
  return reviewed;
}

function createPlanner(run = runLuna) {
  return async function planQuestion(question, callerSignal, unavailable = []) {
    const timeout = AbortSignal.timeout(120000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    let validationError;
    let previousPlan;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const input = { question };
      if (unavailable.length) input.unavailable_statistics = unavailable;
      if (validationError) Object.assign(input, { validation_error: validationError, previous_plan: previousPlan });
      const raw = await runWithoutSearch(run, { instructions, input, outputSchema: schema, signal });
      try {
        const plan = JSON.parse(raw);
        if (raw.length <= 32000) previousPlan = structuredClone(plan);
        if (Array.isArray(plan?.methods) && plan.methods.length === 0 && typeof plan.scope === "string" && plan.scope.trim()) {
          throw new WorkflowError(422, plan.scope.slice(0, 300));
        }
        researchTargets(plan);
        const reviewInput = { question, plan };
        const unsupported = checkGivens(plan, question);
        if (unsupported.length) reviewInput.unsupported_givens = unsupported;
        const review = JSON.parse(await runWithoutSearch(run, {
          instructions: reviewInstructions, input: reviewInput, outputSchema: reviewSchema, signal, reasoningEffort: "low",
        }));
        return { plan: reviewedPlan(plan, review, question, unavailable, unsupported), model: MODEL };
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        validationError = error instanceof SyntaxError ? "有効な計画JSONを返してください。" : error.message;
      }
    }
    throw new WorkflowError(502, `計算できる推定計画を用意できませんでした。${validationError}`);
  };
}

module.exports = { createPlanner };
