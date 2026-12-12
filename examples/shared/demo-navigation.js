(() => {
  "use strict";

  const demoGroups = [
    {
      id: "development",
      label: "開発スイート",
      demos: [
        {
          id: "project-value", label: "プロジェクト価値評価", hint: "ローカルアプリが必要", documents: ["README.md"],
          description: "評価の根拠と未確認事項から改善案を考え、前回の評価と比べます。",
        },
        {
          id: "effort-estimation", label: "ソフトウェア工数見積", documents: ["ledger.yaml", "README.md"],
          description: "人員配置やAIの活用が、開発工数と納期にどう影響するかを比べます。",
        },
        {
          id: "development-planning", label: "開発計画見積", hint: "ローカルアプリが必要", documents: ["README.md"],
          description: "品質・納期・予算を満たす実行案を比べ、予約、調査結果、試験の証拠を反映します。",
        },
        {
          id: "semantic-integration", label: "異種システムIF連携設計", documents: ["ledger.yaml", "README.md"],
          description: "受注システムと倉庫システムの項目対応を選び、変換ルールや連携結果を確認します。",
        },
        {
          id: "information-value-optimization", label: "調査計画", documents: ["README.md"],
          description: "ヒアリングやPoCを行う価値を、今決める場合と比べ、調査結果を反映して次の判断を見直します。",
        },
        {
          id: "workload-analysis", label: "プロジェクトの負荷推定", hint: "ローカルアプリが必要", documents: ["README.md"],
          description: "ソースコードを解析し、想定利用者数とデータ量からCPU・メモリ・DBの需要を見積もります。",
        },
        {
          id: "performance-slo", label: "性能の事前推定・SLO評価", documents: ["README.md", "ledger.yaml"],
          description: "負荷に対するp95応答時間を試算し、性能目標を満たせるリクエスト数を求めます。",
        },
        {
          id: "data-architecture", label: "データ配置・処理分担最適化", documents: ["ledger.yaml", "README.md"],
          description: "テーブルの配置先や同期方法を変えて、処理負荷と運用費用を比較します。",
        },
        {
          id: "cloud-architecture", label: "確率的クラウド構成サイジング", documents: ["ledger.yaml", "README.md"],
          description: "負荷のばらつきを織り込み、AWS・Azureの構成候補を需要充足率と月額費用で比べます。",
        },
        {
          id: "test-optimization", label: "テスト集合の最適化", hint: "ローカルアプリが必要", documents: ["README.md", "ledger.yaml"],
          description: "コード差分の影響をもとに、時間予算に収まるテスト計画と検証範囲を確認します。",
        },
        {
          id: "global-batch-scheduling", label: "グローバルバッチ計画", documents: ["ledger.yaml", "README.md"],
          description: "24拠点のバッチ開始時刻をずらし、処理の混雑、完了期限、稼働費用を比較します。",
        },
        {
          id: "incident-recovery", label: "障害診断・復旧計画", documents: ["ledger.yaml", "README.md"],
          description: "拠点ごとの観測から障害原因を絞り、停止時間や再処理件数をもとに復旧案を選びます。",
        },
      ],
    },
    {
      id: "production",
      label: "生産工程スイート",
      demos: [
        {
          id: "production-line", label: "生産ラインシミュレーター", documents: ["README.md"],
          description: "切断から検査までの5工程を再生し、生産方式による納期と仕掛品の違いを比べます。",
        },
        {
          id: "workflow-periodicity", label: "工程の渋滞周期", documents: ["README.md"],
          description: "模擬ログの待ち件数とFFTを比べ、渋滞の周期と原因候補を調べます。",
        },
        {
          id: "warehouse-picking", label: "倉庫ピッキング・補充シミュレーター", documents: ["README.md"],
          description: "棚の搬送を再生し、ピッキングと補充の順番や補充先による締切内完了率の違いを比べます。",
        },
        {
          id: "quality-decomposition", label: "製造品質のKPI分析", documents: ["ledger.yaml", "README.md"],
          description: "不良率の変化を、品目ごとの品質と生産構成の変化に分けて読み解きます。",
        },
        {
          id: "tolerance-analysis", label: "公差解析と選択組立", documents: ["ledger.yaml"],
          description: "部品寸法のばらつきを変え、組み合わせ方による適合率と製造原価の違いを比較します。",
        },
        {
          id: "group-testing", label: "少ない検査で不良品を見つける", documents: ["ledger.yaml", "README.md"],
          description: "個別検査と混合検査について、検査回数・費用・見逃しの確率を比較します。",
        },
        {
          id: "experiment-design", label: "少ない実験で品質を満たす条件", documents: ["ledger.yaml", "README.md"],
          description: "実験回数が限られる中で、3D造形の品質条件を満たす設定を探します。",
        },
        {
          id: "polymer-yield", label: "樹脂製造の歩留まり最適化", documents: ["ledger.yaml", "README.md"],
          description: "バッチの組み方や端材の再利用を変え、新品樹脂の使用量と歩留まりを試算します。",
        },
        {
          id: "container-shipping", label: "コンテナ最適化", documents: ["README.md"],
          description: "工場から港への輸送、コンテナの積付け、仕向地での在庫と補充期限を試算します。",
        },
        {
          id: "manufacturing-logistics-optimization", label: "工場間輸送・空容器回収", hint: "再計算にはローカルアプリが必要",
          documents: ["ledger.yaml", "README.md"],
          description: "本州・四国・九州の19拠点・19便の計画を試算し、地図上で部品供給と空箱回収を再生します。",
        },
        {
          id: "factory-staffing", label: "工場人員・シフト・予備人員計画", documents: ["ledger.yaml", "README.md"],
          description: "6ヶ月実績CSVから必要人時と突発欠勤を予測し、固定配置と共有予備人員を比較します。",
        },
      ],
    },
    {
      id: "applications",
      label: "応用デモ",
      demos: [
        {
          id: "waste-collection", label: "ごみ収集", documents: ["ledger.yaml"],
          description: "地形や収集量に応じて、収集車の巡回順、往復数、積みきれないリスクを比べます。",
        },
        {
          id: "classroom-cooling", label: "教室の冷房", documents: ["README.md"],
          description: "授業前から冷房を入れると、室温や最大電力、1日の消費電力量がどう変わるかを比べます。",
        },
        {
          id: "mountain-search", label: "山岳捜索", documents: ["ledger.yaml"],
          description: "架空の山で手がかりや人員を変え、捜索経路と発見までの時間を比べます。",
        },
        {
          id: "fermi-estimation", label: "フェルミ推定", hint: "ローカルアプリが必要",
          description: "答えがすぐにわからない問いを分解し、統計や仮定から中心値と推定幅を求めます。",
        },
        {
          id: "answer-detective", label: "魔法瓶の魔人", hint: "検索にはローカルアプリが必要",
          description: "3択の質問に答えると、魔人が候補を絞り、あなたが思い浮かべたものを推理します。",
        },
        {
          id: "disaster-response", label: "救急トリアージ", hint: "AIへの相談にはローカルアプリが必要", documents: ["ledger.yaml"],
          description: "200人の合成症例を受け入れる訓練で、人員配置や処置の配分を比較します。",
        },
        {
          id: "hyperloglog", label: "閲覧数の推定演算",
          description: "疑似閲覧を再生し、ユニーク閲覧数の推定誤差と集計データ量を比べます。",
        },
        {
          id: "crowd-flow", label: "花火大会の群集流動", documents: ["ledger.yaml", "README.md"],
          description: "花火大会後の人の流れを地図で再生し、自由帰宅や時差退場の効果を比べます。",
        },
      ],
    },
  ];
  if (typeof module === "object" && module.exports) {
    const demos = demoGroups.flatMap((group) => group.demos);
    const unlistedDemos = [{ id: "transaction-reconciliation", documents: ["README.md"] }];
    module.exports = { demoGroups, demos, allDemos: [...demos, ...unlistedDemos] };
    return;
  }

  const menu = document.querySelector(".demo-nav");
  if (!menu) return;
  const brand = document.querySelector(".demo-header span.demo-brand");
  if (brand && (location.protocol === "http:" || location.protocol === "https:")) {
    const home = document.createElement("a");
    home.className = brand.className;
    home.href = "../index.html";
    home.setAttribute("aria-label", "Kakudo デモ一覧");
    home.textContent = brand.textContent;
    brand.replaceWith(home);
  }
  const trigger = menu.querySelector("summary");
  const list = menu.querySelector("nav");
  const entries = document.createDocumentFragment();
  for (const group of demoGroups) {
    const section = document.createElement("section");
    const heading = document.createElement("h2");
    heading.id = `demo-nav-${group.id}`;
    heading.textContent = group.label;
    section.setAttribute("aria-labelledby", heading.id);
    section.append(heading);
    for (const { id, label, hint } of group.demos) {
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
      section.append(item);
    }
    entries.append(section);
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
