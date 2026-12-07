(function (model) {
  "use strict";

  function infrastructure() {
    const outcomes = [{ id: "low", label: "安価と判定" }, { id: "high", label: "高価と判定" }];
    return {
      schema_version: model.VERSION,
      title: "インフラ構成の選定",
      scope: "構成案Bを安く実現できるかを確かめ、AとBから選ぶ。",
      unit: "万円", deadlineDays: null, source: null,
      priorBasis: "構成案Bは70%で600万円、30%で1,400万円とした合成例。",
      actions: [{ id: "A", label: "構成案A" }, { id: "B", label: "構成案B" }],
      states: [
        { id: "low", label: "Bを600万円で実現", probability: 0.7, costs: [800, 600] },
        { id: "high", label: "Bが1,400万円に増加", probability: 0.3, costs: [800, 1400] },
      ],
      studies: [
        { id: "poc", title: "負荷 PoC", cost: 30, days: 5, waitCost: 0, group: "負荷試験",
          basis: "本番条件を模したPoCの感度・特異度を各90%とする合成仮定。",
          outcomes: structuredClone(outcomes), likelihoods: [[0.9, 0.1], [0.1, 0.9]] },
        { id: "logs", title: "既存ログを確認", cost: 5, days: 1, waitCost: 0, group: "既存負荷ログ",
          basis: "既存ログから低負荷・高負荷を各80%で見分けられるとする合成仮定。",
          outcomes: structuredClone(outcomes), likelihoods: [[0.8, 0.2], [0.2, 0.8]] },
      ],
      excluded: [], checks: [], observations: [],
    };
  }

  function orderShipping() {
    const outcomes = [
      { id: "within", label: "7時間以下と判定" },
      { id: "above", label: "7時間超と判定" },
      { id: "unclear", label: "判定不能" },
    ];
    return {
      schema_version: model.VERSION,
      title: "配送先が空欄の受注で使う住所の比較",
      scope: "確認済みの配送先を、注文担当側と出荷窓口側のどちらから取り込むか。",
      unit: "時間", deadlineDays: 4,
      priorBasis: "標準の工数が最も多いと仮定した合成分布。下限20%、標準55%、上限25%。",
      source: {
        name: "受注・出荷の設計比較（合成）", version: 1, designId: "order-shipping-comparison", caseId: "blank-address-options",
        estimate: { id: "E-007", unit: "時間", low: "2", typical: "5", high: "11", boundaries: [7], decisionIds: ["D-004"],
          statement: "注文担当が確認した配送先を取り込む変換の実装工数。",
          basis: "項目の追加と注文へのひも付けを試作規模で見積もった。受注側で既存の入力を再利用できるかで工数に幅がある。" },
      },
      actions: [
        { id: "optimum", label: "注文担当側の配送先" }, { id: "fixed-M-005", label: "出荷窓口側の配送先" },
      ],
      states: [
        { id: "low", label: "下限 2時間", probability: 0.2, costs: [3, 8] },
        { id: "typical", label: "標準 5時間", probability: 0.55, costs: [6, 8] },
        { id: "high", label: "上限 11時間", probability: 0.25, costs: [12, 8] },
      ],
      studies: [
        { id: "prototype", title: "試作記録を照合", cost: 0.45, days: 1, waitCost: 0, group: "試作記録",
          basis: "同じ規模の試作を照合すると95%で境目を判別できるとした合成条件。",
          outcomes: structuredClone(outcomes), likelihoods: [[0.95, 0.03, 0.02], [0.95, 0.03, 0.02], [0.03, 0.95, 0.02]] },
        { id: "interview", title: "注文担当に聞く", cost: 0.25, days: 0.5, waitCost: 0, group: "担当者ヒアリング",
          basis: "既存入力の再利用可否を担当者に聞いて、境目の前後を判定する合成条件。",
          outcomes: structuredClone(outcomes), likelihoods: [[0.8, 0.15, 0.05], [0.8, 0.15, 0.05], [0.25, 0.7, 0.05]] },
      ],
      excluded: [{ label: "マスタ住所を使う案", reason: "採用条件を確認" }],
      checks: [{ id: "Q-001", question: "注文別配送先が空の場合、どの注文で取引先マスタの住所を配送先にしてよいか。",
        contact: "出荷業務責任者", fallback: "マスタ住所を使う案は試作でのみ扱い、本番の採用候補に入れません。" }],
      observations: [],
    };
  }

  const api = { infrastructure, orderShipping };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoInvestigationScenarios = api;
})(typeof module === "object" && module.exports ? require("./model.js") : globalThis.KakudoInvestigationPlan);
