(() => {
  "use strict";

  const demos = [
    { id: "waste-collection", label: "ごみ収集", documents: ["ledger.yaml"] },
    { id: "container-shipping", label: "コンテナ最適化", documents: ["README.md"] },
    { id: "classroom-cooling", label: "教室の冷房", documents: ["README.md"] },
    { id: "mountain-search", label: "山岳捜索", documents: ["ledger.yaml"] },
    { id: "fermi-estimation", label: "フェルミ推定", hint: "ローカルアプリが必要" },
    { id: "answer-detective", label: "魔法瓶の魔人", hint: "検索にはローカルアプリが必要" },
    { id: "disaster-response", label: "救急トリアージ", hint: "AIへの相談にはローカルアプリが必要", documents: ["ledger.yaml"] },
    { id: "hyperloglog", label: "閲覧数の推定演算" },
    { id: "quality-decomposition", label: "製造品質のKPI分析", documents: ["ledger.yaml", "README.md"] },
    { id: "crowd-flow", label: "花火大会の群集流動", documents: ["ledger.yaml", "README.md"] },
    { id: "tolerance-analysis", label: "公差解析と選択組立", documents: ["ledger.yaml"] },
    { id: "group-testing", label: "少ない検査で不良品を見つける", documents: ["ledger.yaml", "README.md"] },
    { id: "experiment-design", label: "少ない実験で品質を満たす条件", documents: ["ledger.yaml", "README.md"] },
    { id: "polymer-yield", label: "樹脂製造の歩留まり最適化", documents: ["ledger.yaml", "README.md"] },
    { id: "effort-estimation", label: "ソフトウェア工数見積", documents: ["ledger.yaml", "README.md"] },
    { id: "semantic-integration", label: "異種システムIF連携設計", documents: ["ledger.yaml", "README.md"] },
    { id: "workload-analysis", label: "プロジェクトの負荷推定", hint: "ローカルアプリが必要", documents: ["README.md"] },
    { id: "test-optimization", label: "テスト集合の最適化", hint: "ローカルアプリが必要", documents: ["README.md", "ledger.yaml"] },
    { id: "cloud-architecture", label: "確率的クラウド構成サイジング", documents: ["ledger.yaml", "README.md"] },
    { id: "global-batch-scheduling", label: "グローバルバッチ計画", documents: ["ledger.yaml", "README.md"] },
    { id: "incident-recovery", label: "障害診断・復旧計画", documents: ["ledger.yaml", "README.md"] },
    { id: "data-architecture", label: "データ配置・処理分担最適化", documents: ["ledger.yaml", "README.md"] },
  ];
  if (typeof module === "object" && module.exports) {
    module.exports = { demos };
    return;
  }

  const menu = document.querySelector(".demo-nav");
  if (!menu) return;
  const trigger = menu.querySelector("summary");
  const list = menu.querySelector("nav");
  const entries = document.createDocumentFragment();
  for (const { id, label, hint } of demos) {
    const current = id === menu.dataset.demo;
    const item = document.createElement(current ? "span" : "a");
    item.textContent = label;
    if (current) item.setAttribute("aria-current", "page");
    else item.href = `../${id}/index.html`;
    if (hint) {
      const detail = document.createElement("small");
      detail.textContent = hint;
      item.append(detail);
    }
    entries.append(item);
  }
  list.replaceChildren(entries);

  document.addEventListener("pointerdown", (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  menu.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    event.preventDefault();
    event.stopPropagation();
    menu.open = false;
    trigger.focus();
  });
  menu.addEventListener("click", (event) => {
    if (event.target.closest("a")) menu.open = false;
  });
})();
