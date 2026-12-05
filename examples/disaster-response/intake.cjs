"use strict";

const { operationalFields, validateValue } = require("./scenarios.js");
const { MODEL, WorkflowError, object, runLuna } = require("../fermi-estimation/luna.cjs");

const schema = object({
  field: { type: "string" },
  question: { type: "string" },
  hint: { type: "string" },
});

const instructions = `Kakudoの架空の訓練デモで、地震後に総合病院の救急外来へ計200人が順次搬入されます。未確認の運用条件を質問する担当です。
missingから次に確認すべき項目を1つ選び、fieldにそのID、questionに短い質問、hintに人数や時間の概算方法を1文で返してください。
confirmedは利用者が確認した運用条件です。1項目につき、範囲内の整数を1つ質問してください。枠の見積もりには架空の設備とスタッフ数、到着の遅れには道路状況などの運用上の内訳を使えます。
扱う変数は救急外来の基準ベッド数と追加の到着遅れです。診療、個別の傷病、優先順位、患者データ、生存値の決定は扱わず、検索せずに日本語で答えてください。`;

function createIntake(run = runLuna) {
  return async (input, callerSignal) => {
    let answers;
    try {
      if (!input || !Object.hasOwn(input, "answers") || Object.keys(input).length !== 1) {
        throw new TypeError("確認済みの運用条件を送信してください。");
      }
      if (!input.answers || typeof input.answers !== "object" || Array.isArray(input.answers)) {
        throw new TypeError("確認済みの運用条件を送信してください。");
      }
      answers = new Map(Object.entries(input.answers).map(([id, value]) => {
        const field = operationalFields.find((item) => item.id === id);
        if (!field) throw new TypeError("救急ベッド数か到着までの追加遅れを指定してください。");
        return [id, validateValue(field, value)];
      }));
    } catch (error) {
      throw new WorkflowError(400, error.message);
    }
    const confirmed = [];
    const missing = [];
    for (const { id, title, unit, low, high } of operationalFields) {
      if (answers.has(id)) confirmed.push({ id, title, unit, value: answers.get(id) });
      else missing.push({ id, title, unit, low, high });
    }
    if (!missing.length) return { complete: true };

    const timeout = AbortSignal.timeout(90000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      const response = await run({ instructions, input: { confirmed, missing }, outputSchema: schema, search: false, signal });
      const { field, question, hint } = JSON.parse(response.finalResponse);
      if (!missing.some(({ id }) => id === field) || response.queries.length
          || typeof question !== "string" || !question.trim() || question.length > 160
          || typeof hint !== "string" || !hint.trim() || hint.length > 200) {
        throw new Error("Unexpected intake response");
      }
      return { field, question: question.trim(), hint: hint.trim(), model: MODEL };
    } catch {
      if (signal.aborted) throw new WorkflowError(504, "AIからの質問を待つ時間が上限に達しました。");
      throw new WorkflowError(502, "AIの質問を取得できませんでした。Codexのログインを確認してください。");
    }
  };
}

module.exports = { createIntake };
