(() => {
  "use strict";

  const example = {
    problem: "入出庫を表計算で記録しているため、担当者が倉庫の現在庫をすぐ確認できません。\n入出庫の記録・倉庫別の在庫照会・棚卸し差異の確認をWebで行えるようにしたいです。",
    items: [
      { label: "入出庫を記録する", type: "feature", count: 3 },
      { label: "倉庫別の在庫を照会する", type: "feature", count: 2 },
      { label: "棚卸し差異を確認する", type: "feature", count: 2 },
    ],
    outside: "会計システムとの連携\n過年度の在庫履歴の移行",
    acceptance: "入庫10個と出庫2個を登録すると倉庫別に8個と表示され、実地棚卸しが7個の場合には差異1個を確認できる。",
    acceptanceCount: 3,
    dependency: "none",
    dependencyDetail: "",
    allowAssumptions: false,
  };

  function exampleDraft() {
    return structuredClone(example);
  }

  if (typeof module === "object" && module.exports) module.exports = { exampleDraft };
  else globalThis.EffortIntakeExample = { exampleDraft };
})();
