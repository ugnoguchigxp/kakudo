(function () {
  "use strict";

  const $ = id => document.getElementById(id);
  const { number, percent, yen } = EffortReport;
  const { projects, presets, teamModes } = EffortScenarios;
  const { settingsFor } = KakudoEffortEngine;
  const numerics = new Intl.NumberFormat("ja-JP");
  const phaseNames = { prepare: "準備・指示", work: "人の作業", agent: "エージェント実行", review: "レビュー",
    rework: "再作業", extraTest: "追加テスト", integration: "統合", external: "外部環境接続", vendor: "外部回答待ち" };
  const riskNames = { scope: "要求範囲", technology: "共通技術・複雑さ", external: "外部回答", testing: "検証環境", tools: "AIツール制約", ability: "高度人材の不足" };
  const metricLabels = ["min", "max", "mean", "sd", "p10", "p50", "p80", "p90", "p95"];
  const memoryKey = "kakudo-effort-estimation-versions-v1";
  let result;
  let comparison;
  let investment;
  let submitted;
  let formConfig = {};
  let importedDistribution;
  let dirty = false;
  let editVersion = 0;
  let busy = false;
  let cumulative = false;
  let versions = [];
  try {
    const saved = JSON.parse(localStorage.getItem(memoryKey) ?? "[]");
    if (Array.isArray(saved)) versions = saved;
  } catch {
    // Some browsers disable localStorage for file:// documents.
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function set(id, content) {
    $(id).textContent = content;
  }

  function option(value, label) {
    const node = element("option", "", label);
    node.value = value;
    return node;
  }

  function table(id, headers, rows, { numeric = [], highlight = () => false, empty = "該当する項目がありません。" } = {}) {
    const root = $(id);
    if (!rows.length) {
      root.replaceChildren(element("p", "small", empty));
      return;
    }
    const wrap = element("div", "table-wrap");
    wrap.tabIndex = 0;
    const t = element("table");
    const header = t.createTHead().insertRow();
    headers.forEach((label, i) => {
      const cell = element("th", numeric.includes(i) ? "numeric" : "", label);
      cell.scope = "col";
      header.append(cell);
    });
    const body = t.createTBody();
    for (const [j, values] of rows.entries()) {
      const tr = body.insertRow();
      if (highlight(j)) tr.classList.add("chosen");
      values.forEach((value, i) => {
        const cell = tr.insertCell();
        if (numeric.includes(i)) cell.classList.add("numeric");
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? "—";
      });
    }
    wrap.append(t);
    root.replaceChildren(wrap);
  }

  function metricCards(id, rows) {
    $(id).replaceChildren(...rows.map(([label, value, unit, description], i) => {
      const box = element("article", "surface metric" + (i === 1 ? " featured" : ""));
      const main = element("strong", "", value);
      if (unit) main.append(element("small", "", unit));
      box.append(element("span", "", label), main, element("p", "", description));
      return box;
    }));
  }

  function definitions(id, data) {
    $(id).replaceChildren(...data.map(([label, value]) => {
      const item = element("div", label === "P80" ? "emphasis" : "");
      item.append(element("dt", "", label), element("dd", "", value));
      return item;
    }));
  }

  function bars(id, rows, maximum) {
    $(id).replaceChildren(...rows.map(([title, value, color]) => {
      const bar = element("div", "bar-item");
      if (color) bar.style.setProperty("--bar", color);
      const top = element("div");
      top.append(element("span", "", title), element("b", "", number(value) + " 人日"));
      const meter = element("meter");
      meter.max = maximum || 1;
      meter.value = value;
      meter.setAttribute("aria-label", title);
      bar.append(top, meter);
      return bar;
    }));
  }

  function renderSummary() {
    const { summary: s, settings } = result;
    metricCards("metrics", [
      ["平均消化工数", number(s.effort.mean), "人日", "未受入の試行を含む"],
      ["受入工数 P80", number(s.acceptedEffort.p80), "人日", s.acceptedEffort.p80 === null
        ? "受入到達率が80%未満" : "P90 " + number(s.acceptedEffort.p90) + " 人日 · " + result.confidence.level],
      ["受入まで P80", number(s.completion.p80, 0), "暦日", s.completionDates.p80 ?? "80%の試行が受入に未到達"],
      ["納期を守る確率", percent(s.onTime), "", "目標 " + settings.deadline],
    ]);
    definitions("effort-quantiles", [10, 50, 80, 90, 95].map(p => ["P" + p, number(s.effort["p" + p])]));
    const breakdown = [
      ["AI対象外の作業", s.parts.unassisted, "#7491a9"],
      ["AIで支援した作業", s.parts.accelerated, "#0b8c7f"],
      ["追加レビュー・再作業", s.parts.review + s.parts.rework, "#8b67a7"],
      ["準備・監督・検証・統合", s.parts.context + s.parts.instruction + s.parts.supervision + s.parts.test + s.parts.merge, "#9e7535"],
    ];
    bars("breakdown", breakdown, Math.max(...breakdown.map(([, value]) => value)));
    definitions("summary-lines", [
      ["工数予算内で受入", percent(s.acceptedInBudget)], ["消化工数が予算を超える", percent(1 - s.inBudget)],
      ["工数・納期を両方満たして受入", percent(s.joint)],
      ["開発原価", yen(s.cost.mean)], ["うちAI利用費", yen(s.aiCost.mean)], ["根拠の強さ", result.confidence.level],
    ]);
    const names = ["最小", "最大", "平均", "標準偏差", "P10", "P50", "P80", "P90", "P95"];
    table("forecast-table", ["指標", ...names], [
      ["基準工数 人日", s.original], ["従来能力・リスク込み 人日", s.baseline], ["今回の消化工数 人日", s.effort],
      ["試行終了まで 暦日", s.days], ["開発原価 円", s.cost], ["AI利用費 円", s.aiCost],
    ].map(([label, dist]) => [label, ...metricLabels.map(key => number(dist[key], label.endsWith("円") ? 0 : 1))]),
    { numeric: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    const c = s.costs;
    table("cost-table", ["費目", "平均額"], [
      ["社内人件費", c.labor], ["外注費", c.subcontract], ["モデル従量費", c.modelCost], ["購読費", c.subscriptions],
      ["ローカル設備", c.localEquipment], ["計算・電力・サンドボックス", c.execution + c.electricity + c.sandbox],
      ["テスト環境・外部固定費", c.testCost + c.vendorFixed], ["原価に含まれるレビュー・品質保証", c.qualityCost],
      ["判断用リスク予備費", c.reserve], ["顧客提出用見積（入力値）", c.quote], ["販売価格（入力値）", c.sale], ["販売価格と開発原価の差", c.profit],
    ].map(([key, value]) => [key, yen(value)]), { numeric: [1] });
  }

  function renderAI() {
    const { inverse, activeDistribution, calibration, independent, summary, settings } = result;
    set("calibration-status", calibration
      ? `同じ技術・モデル・ハーネスの対照記録 ${calibration.matched}件。未受入 ${calibration.failed}件、うち未完了 ${calibration.unfinished}件。`
      : "人材の出現確率は合成の仮定です。");
    const data = EffortCharts.abilityRows(activeDistribution);
    table("ability-table", ["倍率", "出現確率"], data.map(row => [
      row.label?.includes("〜") ? row.label + " 倍" : (row.label ?? "倍率") + "　" + number(row.multiplier, 1) + " 倍",
      percent(row.probability),
    ]), { numeric: [1] });
    const k = element("p", "inverse-key");
    k.append(element("strong", "", number(inverse.expected)), document.createTextNode(" 人日が期待工数"));
    const body = element("div");
    body.id = "inverse-bars";
    const list = element("dl", "summary-lines");
    list.id = "inverse-detail";
    $("inverse").replaceChildren(k, body, list);
    bars("inverse-bars", [
      ["平均倍率を直接適用", inverse.direct, "#c49855"],
      ["倍率の逆数を各人材で期待値化", inverse.expected, "#0b8c7f"],
    ], Math.max(inverse.expected, inverse.direct));
    definitions("inverse-detail", [
      ["平均生産性倍率", number(inverse.multiplier, 2) + " 倍"], ["逆数の期待値", number(inverse.inverse, 3)],
      [`${settings.expertThreshold}倍以上が1名以上（独立抽選）`, percent(independent)],
      ["今回の人員構成で1名以上", percent(summary.highPeople)],
    ]);
    table("heat-table", ["工程", ...result.skills.map(person => person.id)],
      result.wbs.map((task, i) => [task.id + " " + task.name, ...result.skills.map(person => {
        if (!person.byTask[i].eligible) return "—";
        const multiplier = person.byTask[i].multiplier;
        const cell = element("span", "", number(multiplier, 2) + "×");
        cell.style.cssText = `display:block;text-align:center;border-radius:4px;padding:2px;background:rgba(3,133,122,${Math.min(0.5, multiplier / 16)})`;
        return cell;
      })]));
  }

  function renderSchedule() {
    const { summary, wbs, representative: trial, planning } = result;
    metricCards("resource-metrics", [
      ["延べエージェント時間", number(summary.agentDays.mean), "枠日", "並列枠 × 実行時間"],
      ["人のレビュー待ち", number(summary.reviewWait.mean), "稼働日", "全工程の待ちを合計"],
      ["最大の個人集中率", percent(summary.concentration.mean), "", "人日シェア"],
      ["受入到達率", percent(summary.accepted), "", "設定した品質基準で評価"],
    ]);
    const strategy = planning.method === "exhaustive-assignments" ? "割当を全探索" : "優先順序による割当候補の比較";
    set("schedule-description", `工数がP50に最も近い試行 ${trial.trial}。受入日 ${trial.finishDate ?? "未受入"}。${strategy}（${planning.considered}案）。`);
    const path = new Set(trial.criticalPath);
    const chart = element("div", "gantt");
    const end = Math.max(1, trial.workDays);
    for (const task of trial.schedule) {
      const details = wbs.find(row => row.id === task.id);
      const line = element("div", "gantt-row");
      const label = element("div", "gantt-label" + (path.has(task.id) ? " gantt-strong" : ""), task.id + " " + details.name.split(" · ")[0]);
      label.title = details.name;
      const track = element("div", "gantt-track");
      for (const phase of task.phases) {
        const segment = element("span", "gantt-phase phase-" + phase.name);
        segment.style.left = (phase.start / end * 100) + "%";
        segment.style.width = Math.max(0, (phase.end - phase.start) / end * 100) + "%";
        segment.title = `${phaseNames[phase.name]} ${number(phase.start)}〜${number(phase.end)} 稼働日座標`;
        track.append(segment);
      }
      line.append(label, track, element("div", "", number(task.end) + "日"));
      chart.append(line);
    }
    const gantt = $("schedule");
    gantt.tabIndex = 0;
    gantt.setAttribute("aria-label", "代表試行の工程ガントチャート");
    gantt.replaceChildren(chart, element("p", "small", trial.criticalPath.length
      ? "完了を左右した経路　" + trial.criticalPath.join(" → ") : "残作業はありません。"));
    table("people-table", ["担当者", "主担当の作業", "平均工数", "稼働率"], summary.people.map(person => [person.id + " " + person.name,
      wbs.filter(task => task.person === person.id).map(task => task.id).join("、") || "レビュー支援",
      number(person.effort) + " 人日", percent(person.utilization)]), { numeric: [2, 3] });
    const displayTasks = [...wbs, ...result.completed.filter(task => !wbs.some(row => row.id === task.id))];
    table("wbs-table", ["ID", "作業", "依存作業", "主担当", "3点見積 人日", "P80 人日", "AI対象", "外部待ち"], displayTasks.map(task => {
      const detail = element("details");
      const title = element("summary", "", task.name);
      const memo = element("p", "", [
        `成果物 ${task.deliverable}`, `完了条件 ${task.acceptance}`, `要求 ${task.requirements.join("、")}`,
        `規模 ${task.size.value} ${task.size.unit}`, `根拠 ${task.basis.kind} ${task.basis.revision}`,
        `候補 ${task.eligible?.join("、") ?? "完了"}`, `仮定 ${task.assumptions.join("、")}`,
      ].join(" / "));
      detail.append(title, memo);
      return [task.id, detail, task.dependencies.join("、") || "—", task.person ?? "完了",
        [task.effort.low, task.effort.base, task.effort.high].map(value => number(value)).join(" / "),
        number(task.simulated?.p80), percent(task.aiShare), task.wait ? number(task.wait.base) + " 暦日" : "—"];
    }), { numeric: [4, 5, 6, 7] });
  }

  function renderDecisions() {
    const { decisions, sensitivity } = result;
    set("voi-description", `予備枠購入の現時点の判断は${decisions.action === "none" ? "見送り" : "購入"}。完全情報の価値は${yen(decisions.evpi)}です。`);
    table("voi-table", ["追加調査", "得られる情報", "調査日数", "費用", "EVSI", "費用控除後", "工数分散の減少"],
      decisions.studies.map(entry => [entry.label, entry.information, entry.days + " 暦日", yen(entry.cost),
        yen(entry.evsi), yen(entry.net), number(entry.explainedVariance) + " 人日²"]), { numeric: [2, 3, 4, 5, 6] });
    const loss = decisions.decision;
    set("loss-model", "損失は納期未達で " + yen(loss.lateLoss) + "、工数超過で " + yen(loss.budgetLoss)
      + "。予備枠を購入すると " + yen(loss.reserveCost) + " かかり、納期未達の損失を " + percent(loss.protectedLate)
      + "、工数超過の損失を " + percent(loss.protectedBudget) + " 軽減すると仮定します。");
    const action = value => value === "none" ? "購入見送り" : "購入";
    table("voi-signals", ["調査", "陽性率", "感度", "特異度", "陽性後の判断", "陰性後の判断"],
      decisions.studies.map(entry => [entry.id, percent(entry.positiveProbability), percent(entry.sensitivity),
        percent(entry.specificity), action(entry.positiveAction), action(entry.negativeAction)]), { numeric: [1, 2, 3] });
    table("sensitivity-table", ["共有リスク", "工数との相関", "期間との相関"],
      sensitivity.map(entry => [riskNames[entry.key], number(entry.effort, 2), number(entry.days, 2)]), { numeric: [1, 2] });
  }

  function renderComparison() {
    if (!comparison) return;
    const best = comparison.rows.find(row => row.id === comparison.best);
    const before = comparison.rows.find(row => row.id === "absence-base");
    const absence = comparison.rows.find(row => row.id === "absence");
    const effect = before && absence ? `。 ${comparison.withoutId}の離脱で納期遵守率が ${percent(before.onTime)} → ${percent(absence.onTime)}` : "";
    set("comparison-status", `${best ? "推奨案　" + best.label : "実行できる候補がありません"}  ·  各 ${comparison.trials} 試行${effect}。`);
    const main = comparison.rows.filter(row => row.id.startsWith("team-") || ["current", "absence", "speed", "lowcost"].includes(row.id));
    table("comparison-table", ["体制", "人数", "平均消化工数", "受入P80暦日", "開発原価", "AI利用費", "納期内で受入", "受入", "集中率", "パレート"],
      main.map(entry => [entry.label, entry.people, number(entry.effort), number(entry.days, 0), yen(entry.cost), yen(entry.aiCost),
        percent(entry.onTime), percent(entry.accepted), percent(entry.concentration), comparison.teamFrontier.includes(entry.id) ? "該当" : "—"]),
      { numeric: [1, 2, 3, 4, 5, 6, 7, 8], highlight: i => main[i].id === comparison.best });
    const scaling = comparison.rows.filter(row => /^(agent|count)-/.test(row.id));
    const rows = scaling.map(entry => [entry.label, number(entry.effort), number(entry.days, 0), number(entry.reviews),
      number(entry.reviewWait), percent(entry.utilization), percent(entry.acceptedInBudget)]);
    for (const row of comparison.infeasible) rows.push([row.label, row.reason, "—", "—", "—", "—", "—"]);
    table("scaling-table", ["比較条件", "消化工数 人日", "P80 暦日", "品質保証 人日", "累計レビュー待ち 稼働日", "稼働率", "予算内で受入"],
      rows, { numeric: [1, 2, 3, 4, 5, 6] });
    $("tradeoff").hidden = !comparison.rows.length;
  }

  function renderRetrieval() {
    const { similar, reference } = result;
    const selected = similar.rows.find(row => row.queryId === $("retrieval-query").value);
    const status = similar.status;
    set("retrieval-status", status.mode === "snapshot"
      ? "Ruri埋め込み・再順位付け、BM25、完全一致、規模・技術等を使った保存済み検索。"
      : status.mode === "unsearched" ? "この要求セットの検索結果は未登録です。" : "取込データの検索結果です。検索方式はJSON出力で確認できます。");
    const rows = selected?.results ?? [];
    const hints = selected?.level === "project" ? ` 規模比例P50 ${number(reference.parametric?.p50)}人日、類推P50 ${number(reference.analogy?.p50)}人日。` : "";
    if (hints) $("retrieval-status").append(document.createTextNode(hints));
    table("retrieval-table", ["参照", "利用可能日", "実績 人日", "BM25", "埋め込み", "再順位", "工数比較の条件"],
      rows.map(row => [row.text + (row.synthetic ? "（合成）" : ""), row.availableAt, number(row.effort),
        number(row.bm25, 2), number(row.embedding, 3), number(row.reranker, 3), row.compatible ? "規模単位・品質等が一致" : "要確認"]),
      { numeric: [2, 3, 4, 5] });
  }

  function renderEvidence() {
    const { scope, size, confidence, assumptions } = result;
    set("confidence", `${confidence.level}。実測を単位工数に採用した作業 ${confidence.actualTasks}/${confidence.tasks}件、`
      + `計算に使用した実際の類似記録 ${confidence.actualReferences}件、校正記録 ${confidence.actualCalibration}件。P80はモデル内の分位点です。`);
    const scopeNotes = [`受入基準　${scope.acceptance}`, `対象外　${scope.outside.join("、")}`];
    if (scope.constraints.length) scopeNotes.push(`制約　${scope.constraints.join("、")}`);
    if (scope.intake) scopeNotes.push(`外部待ち　${scope.external.map(row => row.label).join("、") || "なし"}`);
    set("scope", scopeNotes.join("　/　"));
    table("requirements-table", ["要求ID", "要求された成果", "抽出元", "WBS"], scope.requirements.map(row => [
      row.id, row.label, `${row.source.document} · ${row.source.location}`, result.wbs.filter(task => task.requirements.includes(row.id))
        .map(task => task.id).join("、")]));
    table("size-table", ["規模指標", "件数"], [
      ...Object.entries(size.counts).map(([key, value]) => [EffortScenarios.unitLabels[key] ?? key,
        numerics.format(value) + (size.estimated?.includes(key) ? "（仮定を含む）" : "")]),
      ...size.unknown.map(key => [EffortScenarios.unitLabels[key] ?? key, "未確認あり"]),
    ], { numeric: [1] });
    const stage = $("retrieval-query");
    stage.replaceChildren(...result.similar.rows.map(row => option(row.queryId,
      row.queryId === "project" ? "案件全体" : EffortScenarios.stages[row.queryId]?.[0] ?? row.queryId)));
    stage.disabled = !stage.options.length;
    renderRetrieval();
    table("ledger-table", ["ID", "記録", "変更時に影響する作業"], assumptions.entries.map(entry => [
      entry.id, entry.statement, assumptions.affected[entry.id]?.tasks.join("、") ?? "見積全体の条件",
    ]));
    renderVersions();
  }

  function renderVersions() {
    table("history-table", ["版", "変更理由", "平均消化人日", "消化P80人日", "前版との差", "保存日時"],
      versions.map((entry, i) => {
        const restore = element("button", "demo-button", entry.id);
        restore.type = "button";
        restore.addEventListener("click", () => {
          try {
            restoreEstimate(entry.config);
            alertStatus("version-status", entry.id + " の入力を復元し、現在の計算モデルで試算します。");
          } catch (error) {
            alertStatus("version-status", error.message, true);
          }
        });
        return [restore, entry.reason, number(entry.effort), number(entry.p80), i > 0 ? number(entry.effort - versions[i - 1].effort) : "—",
          new Date(entry.savedAt).toLocaleString("ja-JP")];
      }), { empty: "保存した見積はまだありません。", numeric: [2, 3, 4] });
  }

  function draw() {
    if (!result) return;
    EffortCharts.effort($("effort-chart"), result.samples, result.summary.effort, result.settings.effortBudget, cumulative);
    EffortCharts.ability($("ability-chart"), result.activeDistribution);
    if ($("dependencies").open) EffortCharts.dependencies($("dependency-chart"), result.wbs, result.representative.criticalPath);
    if (comparison) {
      EffortCharts.pareto($("pareto-chart"), comparison.rows.filter(row => Number.isFinite(row.days) && !/^(count|agent)-/.test(row.id)),
        comparison.teamFrontier, comparison.best);
      const heading = comparison.rows.filter(row => Number.isFinite(row.days) && row.id.startsWith("count-"));
      const agents = comparison.rows.filter(row => row.id.startsWith("agent-"));
      EffortCharts.lines($("headcount-chart"), heading.map(row => row.people), [heading.map(row => row.days)], "人数", "P80暦日");
      EffortCharts.lines($("agent-chart"), agents.map(row => Number(row.id.slice(6))), [
        agents.map(row => row.effort), agents.map(row => row.reviews),
      ], "エージェント枠", "人日（緑　全工数 / 青　品質保証）");
    }
    if (investment) {
      EffortCharts.lines($("investment-chart"), investment.curve.map(row => row.project),
        [investment.curve.map(row => row.npv / 1e6)], "案件数", "NPV 百万円");
    }
  }

  function distributionFields(distribution) {
    const target = $("distribution-inputs");
    importedDistribution = distribution;
    if (distribution.kind === "discrete") {
      const t = element("table", "profile-inputs");
      const heading = t.createTHead().insertRow();
      heading.append(element("th", "", "倍率"), element("th", "", "確率 %"));
      const body = t.createTBody();
      for (const [i, row] of distribution.rows.entries()) {
        const tr = body.insertRow();
        for (const [label, min, max, value] of [["倍率", 0.5, 20, row.multiplier], ["出現確率", 0, 100, row.probability * 100]]) {
          const input = element("input");
          Object.assign(input, { type: "number", required: true, min, max, value: +value.toFixed(10), step: "any" });
          input.setAttribute("aria-label", `プロファイル ${i + 1} ${label}`);
          tr.insertCell().append(input);
        }
      }
      target.replaceChildren(t);
      return;
    }
    if (!["lognormal", "beta"].includes(distribution.kind)) {
      target.replaceChildren(element("p", "small", "取り込んだ分布を使用します。編集する場合は分布の形を選び直してください。"));
      return;
    }
    const fields = distribution.kind === "lognormal"
      ? [["min", "下限", 0.5, 20], ["max", "上限", 0.5, 20], ["median", "切断前の中央値", 0.5, 20], ["logSd", "対数標準偏差", 0.05, 3]]
      : [["min", "下限", 0.5, 20], ["max", "上限", 0.5, 20], ["alpha", "形状 α", 1, 20], ["beta", "形状 β", 1, 20]];
    const group = element("div", "fields-two");
    for (const [key, label, min, max] of fields) {
      const cell = element("div");
      const caption = element("label", "", label);
      caption.htmlFor = "input-dist-" + key;
      const input = element("input");
      Object.assign(input, { id: caption.htmlFor, type: "number", required: true, min, max, value: distribution[key], step: "any" });
      cell.append(caption, input);
      group.append(cell);
    }
    target.replaceChildren(group);
  }

  function getDistribution() {
    const kind = $("distribution").value;
    if (kind === "imported") return importedDistribution;
    if (kind === "discrete") {
      const rows = [...$("distribution-inputs").querySelectorAll("tbody tr")].map((row, i) => {
        const [multiplier, probability] = row.querySelectorAll("input");
        return { label: importedDistribution.rows[i]?.label, multiplier: +multiplier.value, probability: +probability.value / 100 };
      });
      return { kind, rows };
    }
    const values = Object.fromEntries([...$("distribution-inputs").querySelectorAll("input")].map(input => [
      input.id.replace("input-dist-", ""), +input.value,
    ]));
    return { kind, ...values };
  }

  const fieldMap = {
    "headcount": ["headcount"], "agents": ["settings", "agents"], "effort-budget": ["settings", "effortBudget"],
    "trials": ["settings", "trials"], "seed": ["settings", "seed"], "start": ["settings", "start"],
    "deadline": ["settings", "deadline"], "objective": ["settings", "objective"],
    "use-calibration": ["settings", "useCalibration"], "threshold": ["settings", "expertThreshold"],
    "review-cap": ["settings", "resources", "review"], "model-cap": ["settings", "resources", "model"],
    "rework": ["settings", "reworkScale"], "model-cost": ["settings", "costs", "modelPerMillion"],
    "reserve": ["settings", "costs", "reserve"], "vendor-delay": ["vendorDelay"], "baseline-mode": ["baselineMode"],
  };

  function applyForm(config) {
    const preset = presets.find(item => item.id === config.preset);
    const project = projects.find(item => item.id === (config.project ?? preset?.project ?? EffortWorkspace.defaultProject));
    const team = config.team ?? preset?.team ?? EffortWorkspace.defaultTeam;
    showProjectChoice(project.id, config.bundle?.intake);
    $("team").value = team;
    $("preset").value = config.preset ?? "";
    formConfig = { ...config, project: project.id, team };
    const s = settingsFor({ start: project.start, deadline: project.deadline, effortBudget: project.budget,
      objective: team === "optimized" ? "balanced" : "duration",
      ...preset?.settings, ...config.settings,
      resources: { ...preset?.settings.resources, ...config.settings?.resources } });
    const data = {
      settings: s, baselineMode: config.baselineMode ?? "wbs", vendorDelay: config.vendorDelay ?? preset?.settings.vendorDelay ?? 0,
      headcount: config.headcount ?? preset?.settings.headcount ?? ({ small: 3, specialists: 4 }[team] ?? 6),
    };
    for (const [id, path] of Object.entries(fieldMap)) {
      const input = $(id);
      const value = path.reduce((item, key) => item[key], data);
      if (input.type === "checkbox") input.checked = value;
      else input.value = value;
    }
    $("headcount").max = config.bundle?.project?.people?.length ?? project.people.length;
    $("distribution").value = ["discrete", "lognormal", "beta"].includes(s.distribution.kind) ? s.distribution.kind : "imported";
    distributionFields(s.distribution);
  }

  function selectedProject() {
    return $("project").value === intakeProjectChoice.value ? formConfig.project : $("project").value;
  }

  function trialConditions() {
    const delay = $("vendor-delay");
    return { project: selectedProject(), vendorDelay: delay.validity.valid ? delay.valueAsNumber : 0,
      start: $("start").value, deadline: $("deadline").value, budget: $("effort-budget").value,
      people: formConfig.people?.length ?? $("headcount").value };
  }

  function readForm() {
    const s = formConfig.settings;
    const config = { ...formConfig, project: selectedProject(), team: $("team").value, preset: $("preset").value,
      settings: { ...s, costs: { ...s?.costs }, resources: { ...s?.resources }, distribution: getDistribution() } };
    for (const [id, path] of Object.entries(fieldMap)) {
      const field = $(id);
      const destination = path.slice(0, -1).reduce((obj, name) => obj[name], config);
      destination[path.at(-1)] = field.type === "number" ? +field.value : field.type === "checkbox" ? field.checked : field.value;
    }
    return config;
  }

  function updateDirty() {
    editVersion++;
    dirty = true;
    set("run-status", "試算を実行すると、新しい条件が反映されます。");
    $("run-status").removeAttribute("data-error");
    renderExportState();
    intakeForm.refreshTrialConditions();
  }

  function renderExportState() {
    const title = result?.scope.title;
    set("export-target", busy ? "計算中"
      : dirty ? `前回の試算　${title ?? "—"}。条件を変更したため、出力前に試算を実行してください。`
        : title ? "出力対象　" + title : "試算結果を読み込み中");
    for (const button of document.querySelectorAll("[data-export]")) button.disabled = !result || dirty || busy;
  }

  function alertStatus(id, message, error = false) {
    $(id).toggleAttribute("data-error", error);
    set(id, message);
  }

  function work(action, loading, failed, complete) {
    if (busy) return;
    busy = true;
    for (const id of ["run", "compare", "invest"]) $(id).disabled = true;
    document.querySelector(".results").setAttribute("aria-busy", "true");
    renderExportState();
    loading();
    // Allow status and focus to update before a local calculation.
    requestAnimationFrame(() => setTimeout(() => {
      try {
        action();
      } catch (error) {
        failed(error);
      } finally {
        document.querySelector(".results").setAttribute("aria-busy", "false");
        busy = false;
        for (const id of ["run", "compare", "invest"]) $(id).disabled = false;
        renderExportState();
        complete?.();
      }
    }, 0));
  }

  function run() {
    if (!$("settings").reportValidity()) return;
    const config = readForm();
    const currentEdit = editVersion;
    work(() => {
      result = EffortWorkspace.estimate(config);
      submitted = config;
      dirty = currentEdit !== editVersion;
      comparison = undefined;
      investment = undefined;
      set("project-title", result.scope.title);
      set("project-summary", result.scope.description);
      set("context-label", result.scope.intake ? "課題への回答と仮定台帳による試算"
        : result.scope.imported ? "入力資料と合成の前提による試算" : "合成データによる試算");
      set("run-meta", `${numerics.format(result.settings.trials)} 試行  ·  ${result.people.length} 人`);
      intakeForm.setCurrent(result.scope.title, config.bundle);
      $("comparison-table").replaceChildren();
      $("tradeoff").hidden = true;
      set("comparison-status", "同じ要求・品質基準に各体制を適用します。");
      $("investment-chart").hidden = true;
      set("investment-status", "同じ条件の将来案件で発生する原価差を試算します。");
      renderSummary();
      renderAI();
      renderSchedule();
      renderDecisions();
      renderEvidence();
      alertStatus("run-status", dirty ? "試算を実行すると、新しい条件が反映されます。"
        : `${numerics.format(result.settings.trials)}試行が完了しました。`);
      draw();
    }, () => alertStatus("run-status", "試算しています…"), error => {
      dirty = true;
      alertStatus("run-status", error.message, true);
    });
  }

  function needsCurrent(id) {
    if (result && !dirty && !busy) return false;
    alertStatus(id, "入力した条件で先に試算を実行してください。", true);
    return true;
  }

  function changeTab(id, focus) {
    for (const button of document.querySelectorAll(".tabs [role=tab]")) {
      const current = button.id === id;
      button.setAttribute("aria-selected", String(current));
      button.tabIndex = current ? 0 : -1;
      $(button.getAttribute("aria-controls")).hidden = !current;
      if (current && focus) button.focus();
    }
    draw();
  }

  function useBundle(bundle) {
    if (bundle.schemaVersion !== 1 || !Array.isArray(bundle.requirements)) throw new Error("取込JSONの形式を確認してください。");
    intakeForm.restore(bundle);
    formConfig = { ...readForm(), bundle };
    showProjectChoice(formConfig.project, bundle.intake);
    if (bundle.project?.people?.length) {
      $("headcount").max = bundle.project.people.length;
      $("headcount").value = Math.min(+$("headcount").value, bundle.project.people.length);
    }
    if (bundle.progress) delete formConfig.progress;
    updateDirty();
    alertStatus("import-status", `要求 ${bundle.requirements.length}件を読み込みました。`);
    run();
  }

  function showProjectChoice(projectId, intake) {
    intakeProjectChoice.hidden = !intake;
    $("project").value = intake ? intakeProjectChoice.value : projectId;
  }

  function restoreEstimate(config) {
    if (busy) throw new Error("実行中の試算が完了してから読み込んでください。");
    intakeForm.restore(config.bundle);
    applyForm(config);
    updateDirty();
    run();
  }

  function useInterview(bundle) {
    if (busy) throw new Error("実行中の試算が完了してから適用してください。");
    if (!$("settings").reportValidity()) return;
    const config = readForm();
    settingsFor(config.settings);
    const next = { ...config, bundle, preset: undefined, baselineMode: "wbs", progress: undefined, fixed: undefined, departed: undefined };
    applyForm(next);
    updateDirty();
    changeTab("tab-summary");
    $("estimate-workspace").scrollIntoView({ block: "start" });
    $("project-title").focus({ preventScroll: true });
    run();
  }

  const intakeProjectChoice = option("intake", "課題から作成した案件");
  $("project").append(...projects.map(project => option(project.id, project.title)), intakeProjectChoice);
  $("preset").append(...presets.map(preset => option(preset.id, preset.label)));
  $("team").append(...Object.entries(teamModes).map(([id, label]) => option(id, label)));
  applyForm({});
  const intakeForm = EffortIntakeForm.mount({ previewWbs: EffortWorkspace.previewWbs, useWbs: useInterview, trialConditions });

  $("settings").addEventListener("submit", event => { event.preventDefault(); run(); });
  $("settings").addEventListener("input", updateDirty);
  $("project").addEventListener("change", () => {
    applyForm({ project: $("project").value, team: $("team").value });
    updateDirty();
  });
  $("preset").addEventListener("change", () => {
    if ($("preset").value) {
      applyForm({ preset: $("preset").value });
      updateDirty();
      run();
      if (["reciprocal", "calibrated", "chance"].includes($("preset").value)) changeTab("tab-ai");
      if (["departure", "parallel", "sdk"].includes($("preset").value)) changeTab("tab-decisions");
    } else {
      const current = readForm();
      formConfig = { ...current, preset: undefined };
      updateDirty();
    }
  });
  $("team").addEventListener("change", () => {
    $("headcount").value = Math.min(+$("headcount").max, ({ small: 3, specialists: 4 }[$("team").value] ?? 6));
    $("objective").value = $("team").value === "optimized" ? "balanced" : "duration";
    if ($("preset").value === "departure") $("preset").value = "";
    intakeForm.refreshTrialConditions();
  });
  $("distribution").addEventListener("change", () => {
    const type = $("distribution").value;
    distributionFields(type === "lognormal" ? { kind: type, min: 0.5, max: 20, median: 2, logSd: 0.9 }
      : type === "beta" ? { kind: type, min: 0.5, max: 20, alpha: 1.4, beta: 7 } : settingsFor().distribution);
  });
  $("retrieval-query").addEventListener("change", renderRetrieval);
  $("dependencies").addEventListener("toggle", draw);
  $("histogram").addEventListener("click", () => {
    cumulative = false;
    $("histogram").setAttribute("aria-pressed", "true");
    $("cdf").setAttribute("aria-pressed", "false");
    draw();
  });
  $("cdf").addEventListener("click", () => {
    cumulative = true;
    $("histogram").setAttribute("aria-pressed", "false");
    $("cdf").setAttribute("aria-pressed", "true");
    draw();
  });

  const tabs = [...document.querySelectorAll(".tabs [role=tab]")];
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => changeTab(tab.id));
    tab.addEventListener("keydown", event => {
      const target = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      changeTab(tabs[target].id, true);
    });
  });

  $("compare").addEventListener("click", () => {
    if (needsCurrent("comparison-status")) return;
    work(() => { comparison = EffortWorkspace.comparisons(submitted); renderComparison(); draw(); },
      () => alertStatus("comparison-status", "体制を比較しています…"), error => alertStatus("comparison-status", error.message, true));
  });
  $("invest").addEventListener("click", () => {
    if (needsCurrent("investment-status")) return;
    work(() => {
      investment = EffortWorkspace.investment(submitted);
      const payback = investment.breakEven === null ? "評価期間内は未回収" : `${investment.breakEven}案件目で回収`;
      alertStatus("investment-status", `1案件あたりの平均原価削減 ${yen(investment.savings)}。割引後では${payback}、NPV ${yen(investment.npv)}。`);
      $("investment-chart").hidden = false;
      draw();
    }, () => alertStatus("investment-status", "投資効果を試算しています…"), error => alertStatus("investment-status", error.message, true));
  });
  $("example-design").addEventListener("click", () => {
    try { useBundle(effortRetrieval.integration); } catch (error) { alertStatus("import-status", error.message, true); }
  });
  $("source-file").addEventListener("change", async () => {
    const file = $("source-file").files[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (/\.json$/i.test(file.name)) {
        const data = JSON.parse(text);
        if (data.modelVersion && data.config) {
          restoreEstimate(data.config);
          alertStatus("import-status", "出力した見積の条件を読み込みました。");
        } else useBundle(data);
      } else {
        const requirements = EffortScenarios.inferRequirements(text, file.name);
        useBundle({ schemaVersion: 1, requirements });
      }
    } catch (error) {
      alertStatus("import-status", error.message, true);
    } finally {
      $("source-file").value = "";
    }
  });
  $("records-file").addEventListener("change", async () => {
    const file = $("records-file").files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const config = readForm();
      const project = projects.find(item => item.id === config.project);
      const bundle = config.bundle ?? { schemaVersion: 1, requirements: project.requirements };
      if (Array.isArray(data.observations)) {
        config.bundle = { ...bundle, observations: data.observations };
        config.settings.useCalibration = true;
      } else if (data.progress && typeof data.progress === "object") {
        config.progress = data.progress;
        if (data.start) config.settings.start = data.start;
      } else throw new Error("observations または progress を含む JSON を指定してください。");
      applyForm(config);
      updateDirty();
      run();
      alertStatus("import-status", "記録と起算日を読み込みました。");
    } catch (error) {
      alertStatus("import-status", error.message, true);
    } finally {
      $("records-file").value = "";
    }
  });

  $("save-version").addEventListener("submit", event => {
    event.preventDefault();
    if (needsCurrent("version-status")) return;
    try {
      const entry = EffortReport.versionEntry(result, versions, $("reason").value);
      const next = [...versions, entry];
      try {
        localStorage.setItem(memoryKey, JSON.stringify(next));
        alertStatus("version-status", entry.id + " をこのブラウザに保存しました。");
      } catch {
        alertStatus("version-status", entry.id + " を現在の画面に保存しました。保持するには見積を出力してください。");
      }
      versions = next;
      $("reason").value = "";
      renderVersions();
    } catch (error) {
      alertStatus("version-status", error.message, true);
    }
  });

  document.querySelectorAll("[data-export]").forEach(button => button.addEventListener("click", () => {
    const format = button.dataset.export;
    document.querySelector(".export-menu").open = false;
    if (needsCurrent("run-status")) return;
    work(() => {
      if (format !== "csv") {
        comparison ??= EffortWorkspace.comparisons(submitted);
        investment ??= EffortWorkspace.investment(submitted);
        renderComparison();
      }
      const contents = EffortReport.encode(format, result, { history: versions, comparison, investment });
      const mime = { json: "application/json", yaml: "application/yaml", md: "text/markdown", csv: "text/csv" }[format];
      const url = URL.createObjectURL(new Blob([contents], { type: mime + ";charset=utf-8" }));
      const link = element("a");
      link.href = url;
      const project = result.scope.intake ? "custom" : result.scope.id;
      link.download = `kakudo-${project}-${result.settings.seed}.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      alertStatus("run-status", "見積を出力しました。");
    }, () => alertStatus("run-status", "見積を出力しています…"), error => alertStatus("run-status", error.message, true));
  }));

  let frame;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  });
  run();
})();
