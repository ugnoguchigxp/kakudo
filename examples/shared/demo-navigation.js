(() => {
  "use strict";

  // 分類は「どの分野の判断か」で分け、分野を問わず使う推定の技法は最後の分類にまとめる。
  // 各デモの説明は「何を変えて、何を比べるか」の順に書く。
  const demoGroups = [
    {
      id: "development",
      label: "ソフトウェア開発",
      description: "見積もり、設計、テスト、運用の判断を、前提と根拠を残して比べます。",
      demos: [
        {
          id: "project-value", label: "プロジェクト価値評価", hint: "ローカルアプリが必要", documents: ["README.md"],
          input: "評価する場合は Codex CLI、対象フォルダ、目的・利用者を用意します。",
          description: "対象のフォルダーと評価軸を選び、評点と根拠、前回との差、次に取り組む改善案を確認します。",
        },
        {
          id: "effort-estimation", label: "ソフトウェア開発見積もり", documents: ["ledger.yaml", "README.md"],
          description: "RFPと受入条件から、受入までの人時・AIトークン・開発原価・日程を見積もり、前提を変えたときの差額を確かめます。",
        },
        {
          id: "semantic-integration", label: "異種システムIF連携設計", documents: ["ledger.yaml", "README.md"],
          description: "受注システムと倉庫システムの項目の対応と単位の換え方を選び、渡される値と連携の結果を確かめます。",
        },
        {
          id: "information-value-optimization", label: "調査計画", documents: ["README.md"],
          description: "ヒアリングや試作（PoC）の費用と日数から、今決める場合と調べてから決める場合の費用を比べます。",
        },
        {
          id: "workload-analysis", label: "プロジェクトの負荷推定", hint: "ローカルアプリが必要", documents: ["README.md"],
          description: "ソースコードを解析し、利用者数とデータ量からCPU・メモリ・DBの必要量を見積もります。",
        },
        {
          id: "performance-slo", label: "性能の事前推定・SLO評価", documents: ["README.md", "ledger.yaml"],
          description: "アクセス量を変えて、100件中95件が応答する時間（p95）と、目標を守れるアクセス量を求めます。",
        },
        {
          id: "data-architecture", label: "データ配置・処理分担最適化", documents: ["ledger.yaml", "README.md"],
          description: "テーブルの置き場所と更新の伝え方を変えて、処理の負荷と運用費用を比べます。",
        },
        {
          id: "cloud-architecture", label: "確率的クラウド構成サイジング", documents: ["ledger.yaml", "README.md"],
          description: "負荷のばらつきを織り込み、AWS・Azureの構成案を、負荷をまかなえる割合と月額費用で比べます。",
        },
        {
          id: "test-optimization", label: "テスト集合の最適化", hint: "ローカルアプリが必要", documents: ["README.md", "ledger.yaml"],
          description: "コードの変更範囲とテストに使える時間から、時間内に実行するテストと確かめられる範囲を決めます。",
        },
        {
          id: "global-batch-scheduling", label: "グローバルバッチ計画", documents: ["ledger.yaml", "README.md"],
          description: "24拠点の処理開始時刻をずらし、混雑する時間、完了予定、稼働費用を比べます。",
        },
        {
          id: "incident-recovery", label: "障害診断・復旧計画", documents: ["ledger.yaml", "README.md"],
          description: "拠点ごとの記録から障害の原因を絞り、停止時間とやり直す処理の件数で復旧手順を選びます。",
        },
      ],
    },
    {
      id: "production",
      label: "製造・物流",
      description: "工程、品質、在庫、輸送、人員の計画を、納期・費用・品質で比べます。",
      demos: [
        {
          id: "production-line", label: "生産ラインシミュレーター", documents: ["README.md"],
          description: "材料を入れる順番と休憩の取り方を変え、5工程の再生で、納期までの完成数と途中で待つ数を比べます。",
        },
        {
          id: "workflow-periodicity", label: "工程の渋滞周期", documents: ["README.md"],
          description: "模擬ログの待ち件数を周波数で分析（FFT）し、渋滞の周期と、処理停止や一括投入などの原因候補を調べます。",
        },
        {
          id: "warehouse-picking", label: "倉庫ピッキング・補充シミュレーター", documents: ["README.md"],
          description: "棚から取る順番と、補充する場所・順番を変え、締切までに処理できる注文の割合を比べます。",
        },
        {
          id: "quality-decomposition", label: "製造品質のKPI分析", documents: ["ledger.yaml", "README.md"],
          description: "不良率の変化を、製品ごとの品質の変化と、作る製品の割合の変化に分けて読み解きます。",
        },
        {
          id: "image-diff", label: "画像の差分検出", hint: "ローカルアプリが必要", documents: ["README.md"],
          description: "縮尺・回転・トリミングが違う2枚の画像を自動で重ね、色や形が変わった箇所を色付きで示します。",
        },
        {
          id: "tolerance-analysis", label: "公差解析と選択組立", documents: ["ledger.yaml"],
          description: "許す寸法の差と部品の組み合わせ方を変え、完成品の合格率と製造原価を比べます。",
        },
        {
          id: "group-testing", label: "少ない検査で不良品を見つける", documents: ["ledger.yaml", "README.md"],
          description: "1個ずつ調べるか、まとめて調べるかで、検査回数・費用・見逃しの確率を比べます。",
        },
        {
          id: "experiment-design", label: "少ない実験で品質を満たす条件", documents: ["ledger.yaml", "README.md"],
          description: "限られた実験の予算で、3Dプリンターの品質条件を満たす設定を探します。",
        },
        {
          id: "polymer-yield", label: "樹脂製造の歩留まり最適化", documents: ["ledger.yaml", "README.md"],
          description: "製造の順番と、余った材料の使い方を変え、新しく使う樹脂の量と歩留まりを比べます。",
        },
        {
          id: "container-shipping", label: "輸出コンテナ積付け", documents: ["README.md"],
          description: "工場から港への運び方とコンテナの積み方を変え、届け先の在庫が補充の期限に間に合うかを確かめます。",
        },
        {
          id: "manufacturing-logistics-optimization", label: "工場間輸送・空容器回収", hint: "再計算にはローカルアプリが必要",
          documents: ["ledger.yaml", "README.md"],
          description: "本州・四国・九州の19拠点・19便で時刻と受け入れ時間帯を変え、部品の配送と空箱の回収が間に合うかを地図で確かめます。",
        },
        {
          id: "factory-staffing", label: "工場人員・シフト・予備人員計画", documents: ["ledger.yaml", "README.md"],
          description: "6か月分の勤務記録から必要な作業時間と欠勤を予測し、固定配置と共有の予備人員で、不足と残業を比べます。",
        },
      ],
    },
    {
      id: "community",
      label: "公共・暮らし",
      description: "収集、冷房、捜索、救急、人の流れなど、地域や施設の計画を、時間・電力・安全で比べます。",
      demos: [
        {
          id: "waste-collection", label: "ごみ収集", documents: ["ledger.yaml"],
          description: "地形、ごみの量、車に積める量を変え、収集車の道順と往復数、積みきれないおそれを比べます。",
        },
        {
          id: "classroom-cooling", label: "教室の冷房", documents: ["README.md"],
          description: "授業前から冷房を入れると、室温、午後の最大電力、1日の電力量がどう変わるかを比べます。",
        },
        {
          id: "mountain-search", label: "山岳捜索", documents: ["ledger.yaml"],
          description: "架空の山で、人数・捜索犬・目撃情報を変え、捜索の道順と発見までの時間を比べます。",
        },
        {
          id: "disaster-response", label: "災害時の救急トリアージ", hint: "AIへの相談にはローカルアプリが必要", documents: ["ledger.yaml"],
          description: "200人の合成症例を受け入れる訓練で、処置の順番とスタッフの配分を変え、処置を受ける人数と待つ人数を比べます。",
        },
        {
          id: "crowd-flow", label: "花火大会の群集流動", documents: ["ledger.yaml", "README.md"],
          description: "出口や帰り始める時間を変え、花火大会のあとに人が集まる場所と、会場が空くまでの時間を地図で比べます。",
        },
      ],
    },
    {
      id: "methods",
      label: "データ分析と推定の手法",
      description: "表データの学習、文章の分類、フェルミ推定など、分野を問わず使う推定の手法を単独で試します。",
      demos: [
        {
          id: "tabular-prediction", label: "TabuLens（表データ分析）", hint: "ローカルアプリが必要", documents: ["README.md"],
          input: "実案件では CSV または Excel の表を用意します。",
          description: "ExcelやCSVを表で編集し、目的の列を選んでモデルを探索・学習します。案件では予測と現行のルールも比べます。",
        },
        {
          id: "inquiry-classification", label: "EC問い合わせの分類比較", hint: "ローカルアプリが必要", documents: ["README.md"],
          input: "Ruriで比較する場合は、追加ライブラリとローカルモデルを用意します。",
          description: "問い合わせ50件を、文字列一致・Ruri・Ruriと学習モデルの併用で分類し、正答率と処理時間を比べます。",
        },
        {
          id: "fermi-estimation", label: "フェルミ推定", hint: "ローカルアプリが必要",
          description: "すぐには答えられない問いを分解し、統計と仮定から中心値と推定の幅を求めます。",
        },
        {
          id: "answer-detective", label: "魔法瓶の魔人", hint: "検索にはローカルアプリが必要",
          description: "3択の質問に答えると、魔人が候補を絞り込み、あなたが思い浮かべたものを推理します。",
        },
        {
          id: "hyperloglog", label: "閲覧数の推定演算",
          description: "疑似的な閲覧を再生し、異なる閲覧者の数の見積もり誤差と、集計に使うデータ量を比べます。",
        },
      ],
    },
  ];
  if (typeof module === "object" && module.exports) {
    const demos = demoGroups.flatMap((group) => group.demos);
    const unlistedDemos = [
      { id: "forklift-visibility", documents: ["README.md"] },
      { id: "transaction-reconciliation", documents: ["README.md"] },
    ];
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
