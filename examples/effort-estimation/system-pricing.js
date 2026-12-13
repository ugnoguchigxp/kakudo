(function () {
  "use strict";

  // Capture rates on creation only. Saved estimates keep their own pricing and quantities.
  function pricing(date) {
    const yenPerDollar = 161.50;
    const perMillion = dollars => Number((dollars * yenPerDollar).toFixed(2));
    return {
      currency: "JPY", date, rounding: "集計後に円単位へ四捨五入",
      source: "人時単価は仮置き。AIはGPT-6.3 Astra Standard（1回の入力が27.2万トークン以下）を基準に、"
        + "1ドル" + yenPerDollar.toFixed(2) + "円（日銀2026年12月11日中心相場）で換算。",
      roles: [
        { id: "analyst", label: "業務・要件", rate: 6000, dailyHours: 6, slots: 1 },
        { id: "engineer", label: "設計・開発", rate: 6000, dailyHours: 6, slots: 1 },
        { id: "tester", label: "試験・受入", rate: 6000, dailyHours: 6, slots: 1 },
      ],
      models: [{
        id: "ai", label: "GPT-6.3 Astra Standard", dailyHours: 8, slots: 1,
        inputRate: perMillion(8), cachedRate: perMillion(0.40), outputRate: perMillion(40),
        rateVersion: "astra-standard-2026-12-11", yenPerDollar, threshold: 272000,
        writeRate: perMillion(10), writeLongRate: perMillion(20),
        longContext: { inputRate: perMillion(16), cachedRate: perMillion(.80), outputRate: perMillion(60),
          writeRate: perMillion(20), writeLongRate: perMillion(40) },
        rateSource: "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
        exchangeSource: "https://www.boj.or.jp/statistics/market/forex/fxdaily/fxlist/fx261211.pdf",
      }],
      environments: [{ id: "integration", label: "結合試験環境", rate: 0, dailyHours: 6, slots: 1 }],
    };
  }

  function developmentPricing(date, inputs, derived = []) {
    const keys = new Set([...inputs, ...derived].map(row => row.id));
    let id = "dev_token_multiplier";
    for (let i = 2; keys.has(id); i++) id = "dev_token_multiplier_" + i;
    inputs.push({ id, label: "開発AIのトークン使用量の倍率", unit: "倍", low: 2, base: 2.5, high: 3,
      kind: "bounds", basis: "provisional", source: "資料やコードの再読、検証、修正に使う入出力を見込んだ仮定。開発時の利用明細で見直します。" });
    const rates = pricing(date);
    rates.models[0].tokenMultiplier = id;
    return rates;
  }

  const api = { pricing, developmentPricing };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoSystemPricing = api;
})();
