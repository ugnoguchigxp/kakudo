(function (model) {
  "use strict";

  function logistics() {
    return {
      schema_version: model.VERSION,
      title: "物流基盤の構成を決める",
      scope: "負荷要件と移行条件を確認し、構成案A・Bから選ぶ。",
      unit: "万円", deadlineDays: 5, budget: 40, source: null,
      priorBasis: "負荷要件を満たす確率を60%、移行条件を満たす確率を65%とし、独立とした合成例。",
      actions: [{ id: "A", label: "構成案A" }, { id: "B", label: "構成案B" }],
      states: [
        { id: "both", label: "負荷・移行とも条件内", probability: 0.39, costs: [800, 500] },
        { id: "load", label: "負荷のみ要件内", probability: 0.21, costs: [800, 1400] },
        { id: "migration", label: "移行のみ条件内", probability: 0.26, costs: [800, 1400] },
        { id: "neither", label: "負荷・移行とも条件外", probability: 0.14, costs: [800, 1400] },
      ],
      studies: [
        { id: "load", title: "負荷ログ確認", purpose: "本番相当の負荷が要件内に収まるかを確認する",
          cost: 10, days: 1, waitCost: 0, group: "負荷計測ログ",
          basis: "本番相当の計測ログで、要件内・要件外それぞれを95%の確率で判別できるとした合成条件。",
          outcomes: [{ id: "within", label: "要件内" }, { id: "outside", label: "要件外" }],
          likelihoods: [[0.95, 0.05], [0.95, 0.05], [0.05, 0.95], [0.05, 0.95]] },
        { id: "migration", title: "移行PoC", purpose: "移行条件を確認する",
          cost: 30, days: 4, waitCost: 0, group: "移行PoCの試験記録",
          basis: "移行の可否をそれぞれ95%の確率で判別できるとした合成条件。",
          outcomes: [{ id: "pass", label: "合格" }, { id: "fail", label: "不合格" }],
          likelihoods: [[0.95, 0.05], [0.05, 0.95], [0.95, 0.05], [0.05, 0.95]] },
      ],
      excluded: [], checks: [], observations: [],
    };
  }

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

  function recordedDecision(plan, records) {
    for (const [studyId, outcomeId, document, location] of records) {
      const { days } = plan.studies.find(study => study.id === studyId);
      plan = model.recordObservation(plan, { studyId, outcomeId, days, document, location, measurement: null });
    }
    return model.recordDecision(plan);
  }

  function deliveryCapacity() {
    return recordedDecision({
      schema_version: model.VERSION,
      title: "繁忙期の配送能力を確保する",
      scope: "委託便、自社便、併用の年間費用を、繁忙期の増便や配送遅延への対応費を含めて比較する。",
      unit: "万円", deadlineDays: 6, budget: 59, source: null,
      priorBasis: "過去3年の出荷量を想定し、少量28%、標準38%、繁忙34%と置いた合成例。",
      actions: [{ id: "owned", label: "自社便" }, { id: "outsourced", label: "委託便" }, { id: "hybrid", label: "自社便と委託便の併用" }],
      states: [
        { id: "low", label: "少量", probability: 0.28, costs: [1040, 620, 750] },
        { id: "normal", label: "標準", probability: 0.38, costs: [980, 1040, 740] },
        { id: "high", label: "繁忙", probability: 0.34, costs: [820, 1530, 1100] },
      ],
      studies: [
        { id: "demand", title: "需要実績を照合", cost: 12, days: 1, waitCost: 0, group: "月別出荷実績",
          basis: "直近3か月の伸び率を比較する。季節変動があるので、将来の荷量と同じ区分になるとは限らない。",
          outcomes: [{ id: "low", label: "少なめ" }, { id: "normal", label: "平年並み" }, { id: "high", label: "多め" }],
          likelihoods: [[0.82, 0.14, 0.04], [0.10, 0.72, 0.18], [0.03, 0.35, 0.62]] },
        { id: "contracts", title: "継続荷量を確認", cost: 18, days: 2, waitCost: 0, group: "継続発注の内示",
          basis: "主要荷主の発注内示を実績と照合して、繁忙期にかけて出荷量が続くか確認する。",
          outcomes: [{ id: "continues", label: "荷量が続く" }, { id: "falls", label: "荷量が減る" }],
          likelihoods: [[0.10, 0.90], [0.28, 0.72], [0.85, 0.15]] },
        { id: "capacity", title: "増便できるか確認", cost: 28, days: 3, waitCost: 0, group: "運送会社の配車回答",
          basis: "荷量に応じた増便枠を運送会社に照会する。繁忙期ほど車両が不足しやすい。",
          outcomes: [{ id: "available", label: "増便可能" }, { id: "shortage", label: "車両不足" }, { id: "pending", label: "回答保留" }],
          likelihoods: [[0.87, 0.03, 0.10], [0.64, 0.25, 0.11], [0.12, 0.78, 0.10]] },
        { id: "fleet", title: "長期配車を試す", cost: 41, days: 6, waitCost: 0, group: "配車試験",
          basis: "実車での配車試験で、繁忙期の荷量に対して自社便の増車が必要かを推定する。",
          outcomes: [{ id: "expand", label: "増車が必要" }, { id: "enough", label: "現有車両で足りる" }],
          likelihoods: [[0.05, 0.95], [0.15, 0.85], [0.92, 0.08]] },
      ],
      excluded: [], checks: [], observations: [],
    }, [
      ["demand", "normal", "月別出荷実績", "直近3か月"],
      ["contracts", "continues", "荷主別の発注内示", "主要3社の継続荷量"],
      ["capacity", "shortage", "運送会社の配車回答", "繁忙週の追加枠"],
    ]);
  }

  function inspection() {
    return recordedDecision({
      schema_version: model.VERSION,
      title: "検品工程の自動化範囲を決める",
      scope: "目視、自動検査、両方の併用を、年間の検査費と見逃しに伴う手戻り費用で比較する。",
      unit: "万円", deadlineDays: 6, budget: 60, source: null,
      priorBasis: "欠陥の判別しやすさと照明の変動を組み合わせ、ラインごとの稼働比率を想定した合成分布。",
      actions: [{ id: "manual", label: "現行の目視" }, { id: "auto", label: "自動検査" }, { id: "hybrid", label: "目視と自動の併用" }],
      states: [
        { id: "stable", label: "判別が容易・照明が安定", probability: 0.30, costs: [620, 390, 510] },
        { id: "light", label: "判別が容易・照明が変動", probability: 0.25, costs: [620, 790, 530] },
        { id: "defects", label: "判別が難しい・照明が安定", probability: 0.20, costs: [620, 900, 590] },
        { id: "both", label: "判別が難しい・照明が変動", probability: 0.25, costs: [620, 1080, 890] },
      ],
      studies: [
        { id: "sample", title: "過去の画像を照合", cost: 8, days: 1, waitCost: 0, group: "過去の検品画像",
          basis: "過去画像から代表欠陥を判定する。対象ロットの画像数が少ないと判定を保留する。",
          outcomes: [{ id: "easy", label: "判別しやすい" }, { id: "hard", label: "判別しにくい" }, { id: "unclear", label: "標本不足" }],
          likelihoods: [[0.86, 0.05, 0.09], [0.82, 0.05, 0.13], [0.10, 0.76, 0.14], [0.06, 0.78, 0.16]] },
        { id: "line", title: "ライン試験", cost: 34, days: 3, waitCost: 0, group: "試験ラインの検出ログ",
          basis: "代表ロットを用い、所定の照明条件で自動検査と再確認の検出率を計測する。",
          outcomes: [{ id: "pass", label: "自動検査で可" }, { id: "review", label: "再確認が必要" }, { id: "fail", label: "検出率不足" }],
          likelihoods: [[0.90, 0.085, 0.015], [0.07, 0.88, 0.05], [0.05, 0.84, 0.11], [0.015, 0.10, 0.885]] },
        { id: "lighting", title: "照明条件を試験", cost: 12, days: 2, waitCost: 0, group: "照明の変動試験",
          basis: "複数シフトの照明を再現し、光の映り込みや位置ずれの影響を確認する。",
          outcomes: [{ id: "stable", label: "照明が安定" }, { id: "changes", label: "照明が変動" }, { id: "aborted", label: "試験中断" }],
          likelihoods: [[0.82, 0.06, 0.12], [0.08, 0.80, 0.12], [0.77, 0.08, 0.15], [0.07, 0.78, 0.15]] },
        { id: "audit", title: "外部監査", cost: 62, days: 5, waitCost: 0, group: "検査員の第三者評価",
          basis: "独立した検査員が、標準手順で見逃しと誤検出を評価する。",
          outcomes: [{ id: "ok", label: "適合" }, { id: "review", label: "再検証" }],
          likelihoods: [[0.95, 0.05], [0.30, 0.70], [0.15, 0.85], [0.05, 0.95]] },
      ],
      excluded: [], checks: [], observations: [],
    }, [
      ["sample", "unclear", "過去画像の確認表", "光沢品の欠陥画像"],
      ["line", "pass", "ライン試験記録", "標準照明での検出率"],
      ["lighting", "changes", "照明の変動試験", "夜勤時の反射条件"],
    ]);
  }

  function integrationMigration() {
    const requirements = [
      { id: "fields", name: "項目", title: "項目の適合確認", cost: 8, days: 1,
        outcomes: [{ id: "pass", label: "項目がそろう" }, { id: "fail", label: "項目が不足" }] },
      { id: "sync", name: "同期", title: "差分同期の検証", cost: 18, days: 2,
        outcomes: [{ id: "pass", label: "同期できる" }, { id: "fail", label: "同期にずれ" }] },
      { id: "cutover", name: "切替", title: "切替リハーサル", cost: 32, days: 3,
        outcomes: [{ id: "pass", label: "切替可能" }, { id: "fail", label: "切替に手戻り" }] },
    ];
    const passes = (state, requirement) => Boolean(state & (1 << requirement));
    const states = Array.from({ length: 2 ** requirements.length }, (_, state) => ({
      id: String(state),
      label: requirements.map(({ name }, index) => name + (passes(state, index) ? "○" : "×")).join("・"),
      probability: requirements.reduce((prior, _, index) => prior * (passes(state, index) ? 0.65 : 0.35), 1),
      costs: [800, state === 2 ** requirements.length - 1 ? 300 : 1800],
    }));
    return {
      schema_version: model.VERSION,
      title: "基幹連携の移行を判断する",
      scope: "項目変換・差分同期・切替の3条件がそろうと移行費用を抑えられる。各調査をどの順で行うか決める。",
      unit: "万円", deadlineDays: 6, budget: 58, source: null,
      priorBasis: "各条件を満たす確率を独立に65%と置いた合成例。3条件とも満たす場合の移行費は300万円、手戻りがある場合は1,800万円。",
      actions: [{ id: "keep", label: "現行連携の維持" }, { id: "migrate", label: "新連携への移行" }],
      states,
      studies: requirements.map(({ id, title, cost, days, outcomes }, index) => ({
        id, title, cost, days, outcomes, group: id, waitCost: 0,
        basis: "条件を満たしている場合と満たしていない場合を、それぞれ95%の確率で判定できると仮定。",
        likelihoods: states.map((_, state) => passes(state, index) ? [0.95, 0.05] : [0.05, 0.95]),
      })),
      excluded: [], checks: [], observations: [],
    };
  }

  const api = { logistics, infrastructure, orderShipping, deliveryCapacity, inspection, integrationMigration };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoInvestigationScenarios = api;
})(typeof module === "object" && module.exports ? require("../../src/kakudo/js/information-value/plan.js") : globalThis.Kakudo.informationValue.plan);
