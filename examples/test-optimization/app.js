(() => {
  "use strict";

  const { byId: $, numberFormat, showError } = KakudoFormat;
  const { el, download, downloadJson } = KakudoDom;
  const { replaceRows } = KakudoTable;
  const { surface, observeResize } = KakudoChart;
  const text = (id, value) => { $(id).textContent = value; };
  const planForm = $("plan-form");
  const settings = $("plan-settings");
  const n = numberFormat({ maximumFractionDigits: 3 });
  const percent = numberFormat({ style: "percent", maximumFractionDigits: 2 });
  const pct = (value) => value == null ? "UNKNOWN" : percent.format(value);
  const sec = (value) => n.format(value) + " 秒";
  const size = (value) => n.format(BigInt(value));
  const pretty = (value) => JSON.stringify(value, null, 2);
  const scenarios = {
    quick: "直接関連するテスト、スモーク、重要テストを優先します。",
    standard: "依存関係をたどり、影響を受けるテストと依存不明のテストを保持します。",
    optimized: "重複する検証条件を圧縮し、残る未検証範囲を示します。",
    deep: "回帰範囲を広げ、定義済みの高強度グループも生成します。",
    full: "検出したランナーの収集範囲をすべて実行対象にします。",
  };
  const reasonNames = {
    changed_test: "変更したテスト", unknown_dependency: "依存不明", smoke: "スモーク",
    latest_failure: "前回失敗", policy: "明示指定", known_regression: "既知の不具合", protected_check: "保持する境界・例外・不変条件",
    synthetic_required: "合成データの必須条件", outside_mode_scope: "モードの対象外",
    covered_checks_overlap: "検証条件の重複", budget_or_overlap: "予算・重複を考慮した選定",
    indirect_dependency_unknown: "間接的な依存が不明（実験案で省略）",
    runtime_baseline_unreached: "基準の全件実行で変更ファイルを通過せず",
    package_change: "パッケージ内に変更あり", package_dependency: "変更パッケージに依存",
    selected_tests: "関連するテストを選定", full_collection: "ランナーの収集範囲全体を実行",
    full_mode: "Full モード", git_incomplete: "Git 差分を確定できない", collection_uncertain: "テスト収集範囲が不確か",
    package_inputs_uncertain: "設定・データ・未解析の変更が影響する",
  };
  const ciLabels = { full: "収集範囲全体", selected: "一部を選定", omitted: "今回の選定範囲外", needs_review: "要確認" };
  const reportFields = ["coverage", "junit", "history", "collection", "policy"];
  const binary = Object.fromEntries(["認証方式", "ユーザー権限", "キャッシュ", "非同期", "リトライ", "DB", "トランザクション", "タイムアウト",
    "入力形式", "ネットワーク", "機能フラグ", "ロケール", "タイムゾーン", "エラー注入", "データ量",
    "監査ログ", "圧縮", "暗号化", "レプリカ", "読み取り専用"].map((name) => [name, [0, 1]]));

  let connection;
  let selectedProject;
  let busy;
  let plan;
  let covering;
  let records;
  let previousBaseline = null;
  let projectRequest = 0;

  function metrics(id, entries) {
    $(id).replaceChildren(...entries.map(([name, value]) => el("div", {
      children: [el("dt", { text: name }), el("dd", { text: value })],
    })));
  }

  function replaceList(id, values) {
    $(id).replaceChildren(...values.map((value) => el("li", { text: value })));
  }

  function bar(label, seconds, max) {
    const duration = sec(seconds);
    return el("div", { className: "bar", children: [
      el("span", { text: label }),
      el("meter", { attrs: { max: Math.max(1, max), value: seconds, "aria-label": label, "aria-valuetext": duration } }),
      el("b", { text: duration }),
    ] });
  }

  function isProject() {
    return $("data-kind").value === "project";
  }

  function syncControls() {
    const project = isProject();
    $("scenario-field").hidden = project;
    $("project-fields").hidden = !project;
    $("project-settings").hidden = !project;
    $("report-settings").hidden = !project;
    $("baseline-field").hidden = !project;
    $("synthetic-summary").hidden = project;
    text("active-scenario", $("scenario").selectedOptions[0].text);
    for (const input of planForm.querySelectorAll("input, select")) input.disabled = Boolean(busy);
    $("browse").disabled = Boolean(busy || !connection?.supported);
    $("use-fork-point").disabled = Boolean(busy);
    $("plan-settings-open").disabled = Boolean(busy);
    $("plan-submit").disabled = $("plan-settings-submit").disabled = Boolean(busy || !connection || (project && !selectedProject));
    $("plan-submit").hidden = busy?.action === "plan";
    $("plan-cancel").hidden = busy?.action !== "plan";
    $("cover-submit").disabled = Boolean(busy || !connection);
    $("custom-budget-field").hidden = $("budget").value !== "custom";
    $("custom-budget").disabled = Boolean(busy) || $("custom-budget-field").hidden;
    $("fallback").disabled = Boolean(busy) || !project;
    $("custom-budget").required = !$("custom-budget-field").hidden;
    text("mode-description", scenarios[$("mode").value]);
    $("use-previous-baseline").disabled = Boolean(busy);
    syncPlanActions();
  }

  function planMatchesInputs() {
    return Boolean(plan && !planForm.matches(":invalid") && plan.requestKey === JSON.stringify(planRequest()));
  }

  const canUsePlan = () => !busy && planMatchesInputs();
  const savablePlan = () => canUsePlan() && plan.report.data_kind === "project" &&
    ["kakudo.test-plan.v1", "kakudo.pytest-plan.v1"].includes(plan.report.schema_version);

  function syncPlanActions() {
    const current = planMatchesInputs();
    $("plan-stale").hidden = !plan || current;
    const disabled = !current || Boolean(busy);
    $("copy-command").disabled = disabled;
    for (const button of document.querySelectorAll("[data-plan-download], #pytest-arguments button")) button.disabled = disabled;
    if (!current) text("copy-status", "");
    if (!plan) {
      text("plan-empty", isProject()
        ? (selectedProject ? "比較基準とモードを確認し、計画を作成してください。" : "フォルダを選択すると、実行計画を作成できます。")
        : "シナリオを選び、計画を作成してください。");
    }
    records?.sync();
  }

  /** Offer the comparison baseline of the latest plan recorded for the selected folder's project. */
  async function suggestPreviousBaseline(projectId) {
    const request = ++projectRequest;
    previousBaseline = null;
    $("previous-baseline").hidden = true;
    if (!projectId) return;
    try {
      const { artifacts } = await ProjectRecords.api.artifacts(projectId, "test_plan");
      if (!artifacts.length || request !== projectRequest) return;
      const latest = await ProjectRecords.api.get(artifacts[0].id);
      const baseline = latest.payload?.git?.baseline;
      if (request !== projectRequest || typeof baseline !== "string" || !/^[0-9a-f]{40,64}$/.test(baseline)) return;
      previousBaseline = baseline;
      text("use-previous-baseline", "前回記録した計画の比較基準 " + baseline.slice(0, 12) + " を使う");
      $("previous-baseline").hidden = false;
    } catch {
      // The suggestion is optional; the plan form works without it.
    }
  }

  function clearPlan() {
    plan = null;
    $("plan-result").hidden = true;
    $("plan-empty").hidden = false;
    $("copy-command").hidden = true;
    text("result-scope", "");
    syncPlanActions();
  }

  function planInputChanged() {
    syncPlanActions();
    text("plan-status", "");
    showError("plan-error", null);
  }

  function openPlanSettings() {
    if (settings.open) return;
    settings.showModal();
    $("plan-settings-open").setAttribute("aria-expanded", "true");
  }

  async function request(action, input, signal) {
    const response = await fetch("/api/test-optimization/" + action, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    });
    if (response.status === 204) return null;
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "処理を完了できませんでした。");
    return payload;
  }

  async function run(action, prefix, working, task) {
    if (busy) return;
    const controller = new AbortController();
    busy = { action, controller };
    syncControls();
    showError(prefix + "-error", null);
    text(prefix + "-status", working);
    try {
      text(prefix + "-status", await task(controller.signal));
    } catch (error) {
      if (controller.signal.aborted) {
        text(prefix + "-status", "処理を中止しました。");
      } else {
        text(prefix + "-status", "");
        showError(prefix + "-error", error, { suffix: "" });
      }
    } finally {
      busy = null;
      syncControls();
    }
  }

  function drawRelations() {
    const canvas = $("relation-graph");
    if (canvas.hidden || !plan) return;
    const drawing = surface(canvas);
    if (!drawing) return;
    const { ctx: context, width, height } = drawing;
    const files = plan.report.changes.filter((item) => item.selected_links?.length).slice(0, 4);
    const ids = [...new Set(files.flatMap((file) => file.selected_links.slice(0, 3).map((link) => link.test_id)))].slice(0, 6);
    context.font = "12px system-ui, sans-serif";
    context.textBaseline = "alphabetic";
    const colWidth = Math.max(80, width * .37);
    const right = width - colWidth - 9;
    const position = (index, total) => 27 + (height - 39) / (total + 1) * (index + 1);
    const labels = (values, x) => values.forEach((value, i) => {
      const y = position(i, values.length);
      context.fillStyle = "#e3efed";
      context.fillRect(x, y - 11, colWidth, 22);
      context.fillStyle = "#25413b";
      context.fillText(value, x + 6, y + 4, colWidth - 12);
    });
    files.forEach((file, i) => {
      const y = position(i, files.length);
      for (const link of file.selected_links.slice(0, 3)) {
        const index = ids.indexOf(link.test_id);
        if (index < 0) continue;
        context.beginPath();
        context.strokeStyle = link.historical ? "#287579" : "#a3b7b4";
        context.moveTo(9 + colWidth, y);
        context.lineTo(right, position(index, ids.length));
        context.stroke();
      }
    });
    context.fillStyle = "#25413b";
    context.fillText("変更ファイル", 9, 19);
    context.fillText("選択テスト", right, 19);
    labels(files.map((file) => file.file.split("/").at(-1)), 9);
    labels(ids.map((id) => id.split("::").at(-1)), right);
  }

  function renderPlan(result, requestKey) {
    plan = { ...result, requestKey };
    const { report } = result;
    const { selection, prediction, scan } = report;
    const execution = report.execution;
    const runners = execution?.runners ?? [];
    const fileUnits = runners.some((runner) => runner.unit === "test_file");
    const caseUnits = runners.some((runner) => runner.unit === "test");
    const unit = fileUnits ? (caseUnits ? "実行単位" : "テストファイル") : "テスト";
    $("plan-empty").hidden = true;
    $("plan-result").hidden = false;
    text("copy-status", "");
    text("result-scope", [report.project.name, report.git?.baseline?.slice(0, 12),
      ...runners.map((runner) => runner.label), report.mode].filter(Boolean).join(" / "));
    const notices = [];
    const ciScope = execution?.ci_scope;
    const pendingCI = ciScope?.steps?.filter(step => step.needs_confirmation ?? !step.collection_in_plan) ?? [];
    if (pendingCI.length) {
      const examples = [...new Set(pendingCI.map(({ job, command }) => `${job} / ${command}`))].slice(0, 4);
      notices.push(`計画との照合が必要なCIのテスト手順 ${n.format(pendingCI.length)} 件。${examples.join("、")}。明細は計画の出力に含まれます。`);
    }
    if (ciScope?.status === "incomplete") notices.push("CI定義に確認できていない箇所があります。");
    if (report.git?.status === "metadata_limit") notices.push("Git のメタデータが読み取り上限を超えました。確認できたランナーの収集範囲全体を案内します。");
    if (scan && report.git.status === "ok" && !report.git.outside_scope && !report.changes.length) {
      notices.push("比較基準からの差分は 0 件です。直近のコミットを調べる場合は HEAD~1 を指定できます。");
    }
    const unknownChanges = report.changes.filter((change) => change.working_tree_unknown).length;
    if (unknownChanges) notices.push("作業ツリーの変更を確認できないファイルが " + n.format(unknownChanges) + " 件あります。");
    if (scan && !selection.all_count) {
      notices.push(runners.length ? "検出した " + unit + " は 0 件です。テストの配置と収集設定を確認してください。" :
        "テストランナーを特定できませんでした。フォルダ内の pytest、Bun、Node.js のテスト構成を確認してください。");
    } else if (scan && !selection.selected_count && report.changes.length && !report.full_runner_scope) {
      notices.push("今回の変更で選択された " + unit + " は 0 件です。現在の Git 比較基準と影響範囲は下の解析結果で確認できます。");
    }
    if (execution?.missing_javascript_parser) notices.push("TypeScript パーサーの利用可否を確認してください。現在はファイル名と Git 差分で計画しています。");
    if (execution?.additional_javascript_flags) notices.push("package.json のテストコマンドに追加オプションがあります。実行時に必要なオプションを確認してください。");
    if (selection.over_budget) notices.push("予算を超えています。選択モードの対象と必須テストを保持しています。");
    if (selection.required_uncovered.length) notices.push("網羅できない必須検証条件が " + selection.required_uncovered.length + " 件あります。");
    if (report.full_runner_scope) notices.push("ランナーの収集範囲全体を実行対象にします。件数は静的に把握した範囲です。");
    if (execution?.commands.some((entry) => entry.collection_guard)) {
      notices.push("pytest の収集結果を照合してから絞り込みを適用します。実行前に pytest 引数を保存してください。");
    }
    if (report.impact.omitted_with_indirect_uncertainty) {
      notices.push("間接的な依存が不明なテストを実験案で " + n.format(report.impact.omitted_with_indirect_uncertainty) +
        " 件省略しました。");
    }
    if (report.evidence?.issues.includes("static_impact_requires_pytest_collection")) {
      notices.push("実験案を使うには、同じフォルダの pytest 収集レポートが必要です。");
    }
    const baseline = report.evidence?.runtime_baseline;
    if (baseline?.status === "applied") {
      notices.push("基準の全件実行に基づき、変更ファイルを通過しなかったテストを " +
        n.format(report.impact.omitted_with_runtime_baseline) + " 件省略しました。");
    } else if (baseline) {
      const causes = { revision_unconfirmed: "Git 比較基準のコミットが一致しません。",
        collection_unconfirmed: "同じフォルダの pytest 収集結果が必要です。",
        unsupported_changes: "対応範囲は既存の Python 関数本体の行数が変わらない編集です。",
        reports_unconfirmed: "基準コミットの Coverage.py JSON と JUnit XML が各1件必要です。",
        baseline_suite_unconfirmed: "基準実行に失敗があるか、テスト一覧が収集結果と一致しません。",
        line_contexts_unconfirmed: "変更行を実行したテストを確認できませんでした。" };
      notices.push("実行履歴による絞り込みを適用できませんでした。" + (causes[baseline.status] ?? ""));
    }
    if (report.impact.expanded_for.length) notices.push("共通変更や解析上の不明点があるため、影響範囲を広げました。");
    if (report.impact.collection_hooks?.length) {
      notices.push("pytest の収集フック " + report.impact.collection_hooks.slice(0, 4).join("、") + "。");
    }
    if (report.combinations) {
      const check = report.combinations.verification;
      notices.push("計画に含む組合せ設計 " + report.combinations.cases.length + " 件。被覆率 " + pct(check.fraction) +
        "、未網羅 " + (check.uncovered_count ?? "UNKNOWN") + " 件。");
    }
    if (report.held_out_defect) {
      const fault = report.held_out_defect;
      notices.push("数量を単価に掛け忘れる不具合の検出件数  全体 " + fault.detected_by_full.length +
        " 件 / 選定後 " + fault.detected_by_selected.length + " 件。");
    }
    $("plan-notices").replaceChildren(...notices.map((notice) => el("p", { text: notice })));
    const scopes = execution?.targets ?? [];
    const shownScopes = [...scopes].sort((left, right) =>
      Number(left.scope === "omitted") - Number(right.scope === "omitted")).slice(0, 20);
    $("target-detail").hidden = !scopes.length;
    replaceRows($("execution-targets"), [...shownScopes.map((target) => {
      const label = runners.find((runner) => runner.id === target.runner)?.label ?? target.runner;
      const testUnit = target.unit === "test_file" ? "ファイル" : "件";
      const count = n.format(target.selected_count) + " / " + n.format(target.count) + " " + testUnit;
      const scope = target.scope === "full" ? "収集範囲全体" : target.scope === "omitted" ? "省略候補" : count;
      return [target.cwd, label, scope, [reasonNames[target.reason], reasonNames[target.full_reason]].filter(Boolean).join("。")];
    }), ...shownScopes.length < scopes.length ? [["…", "", "", "全件は計画 JSON に収録"]] : []]);
    const ciSteps = ciScope?.steps ?? [];
    const shownSteps = [...ciSteps].sort((left, right) =>
      Number(Boolean(right.needs_confirmation)) - Number(Boolean(left.needs_confirmation))).slice(0, 30);
    $("ci-detail").hidden = !ciSteps.length;
    replaceRows($("ci-steps"), [...shownSteps.map((step) => [
      step.job + " / " + step.step, step.working_directory ?? "UNKNOWN",
      step.argv?.join(" ") ?? step.command, ciLabels[step.scope] ?? "要確認",
    ]), ...ciSteps.length > 30 ? [["…", "", "", "全件は計画 JSON に収録"]] : []]);
    const verifiedCollection = report.evidence?.pytest_collection && scopes.length === 1 &&
      scopes[0].cwd === "." && scopes[0].runner === "pytest";
    const totalLabel = prediction.collection_incomplete || (scan && !verifiedCollection) ? "把握した範囲" : "全件";
    text("selection-scope", "絞り込み後 / " + totalLabel);
    text("selected-count", n.format(selection.selected_count));
    text("total-count", n.format(selection.all_count));
    text("selection-unit", fileUnits ? (caseUnits ? "単位" : "ファイル") : "件");
    metrics("plan-metrics", [
      ["影響範囲", n.format(report.impact.affected_tests)], ["必須", n.format(selection.mandatory_tests.length)],
      ["件数の削減率", pct(selection.count_reduction)],
    ]);
    const maxSeconds = Math.max(selection.all_serial_seconds, selection.serial_seconds);
    $("comparison").replaceChildren(bar(totalLabel, selection.all_serial_seconds, maxSeconds),
      bar("絞り込み後", selection.serial_seconds, maxSeconds));
    text("time-savings", selection.duration_reduction == null ? "" : "推定削減率 " + pct(selection.duration_reduction));
    metrics("prediction", [
      ["P50", sec(prediction.serial.p50)], ["P80", sec(prediction.serial.p80)], ["P90", sec(prediction.serial.p90)],
      ["予算内に完了", prediction.within_budget == null ? "制限なし" :
        prediction.collection_incomplete ? "収集範囲が不確か" : pct(prediction.within_budget)],
      ["解析込み P50", sec(prediction.including_analysis.p50)],
      ["検証価値", n.format(selection.covered_weight) + " / " + n.format(selection.available_weight)],
    ]);
    text("prediction-source", (prediction.collection_incomplete ? "静的に把握した範囲の直列時間です。" : "直列実行の推定です。") +
      " 解析と選定 " + sec(report.analysis_seconds + report.selection_seconds) + "。実測 " + n.format(prediction.selected_with_history) +
      "、指定値 " + n.format(prediction.selected_with_explicit_duration) + "、仮定 " + n.format(prediction.selected_with_assumed_duration) + "。");
    const wallTimes = prediction.historical_wall_clock ?? [];
    $("historical-wall-section").hidden = !wallTimes.length;
    replaceList("historical-wall", wallTimes.slice(0, 8).map((run) =>
      sec(run.seconds) + "。 " + [run.cwd, run.runner, run.job, run.environment, "並列 " + n.format(run.workers),
        run.revision?.slice(0, 12), run.recorded_at].filter(Boolean).join(" / ")));
    replaceRows($("tradeoff"), [
      [totalLabel, sec(selection.all_serial_seconds), n.format(selection.available_weight)],
      ["変更影響と必須", sec(selection.impact_serial_seconds), n.format(selection.impact_weight)],
      ["選定後", sec(selection.serial_seconds), n.format(selection.covered_weight)],
    ]);
    $("scan-detail").hidden = !scan;
    if (scan) {
      const fileCounts = [["Python ファイル", n.format(scan.python_files)]];
      if (scan.javascript_files) fileCounts.push(["JavaScript・TypeScript ファイル", n.format(scan.javascript_files)]);
      metrics("scan-metrics", [
        ...fileCounts, ["ソース・テスト行数", n.format(scan.lines)],
        ["AST 解析範囲", pct(scan.coverage_fraction)], ["変更ファイル", n.format(report.changes.length)],
        ["影響ファイル", n.format(report.impact.affected_files.length)], ["解析時間", sec(report.analysis_seconds)],
        ["再利用したファイル", n.format(scan.cache_hits + scan.hash_hits)],
        ["AST 再解析", n.format(scan.python_parsed + (scan.javascript_parsed ?? 0))],
        ["依存関係の再利用", n.format(scan.dependency_cache_hits ?? 0)],
        ["比較基準", report.git.baseline ?? "UNKNOWN"], ["HEAD", report.git.head ?? "UNKNOWN"],
      ]);
      const details = [...scan.unanalysed.slice(0, 10).map((item) => item.file + " (" + item.reason + ")"), ...report.evidence.issues];
      if (report.evidence.history_without_context) {
        details.push("履歴 " + n.format(report.evidence.history_without_context) + " 件はコミット、ジョブ、環境のいずれかが未記録");
      }
      if (report.evidence.unmatched_history_entries) {
        details.push("計画と照合できない履歴 " + n.format(report.evidence.unmatched_history_entries) + " 件");
      }
      text("analysis-warnings", "状態 " + scan.status + "。未解析 " + scan.unanalysed.length + " 件。" +
        (details.length ? " " + details.join("、") : ""));
    }
    const shown = selection.ordered_tests.slice(0, 100);
    replaceRows($("selected-tests"), [...shown.map((id, i) => {
      const test = report.tests[id];
      const conditions = test.evidence.explicit_checks.length ? test.evidence.explicit_checks.join("、") :
        (test.test_declarations?.length ? "テスト宣言 " + test.test_declarations.length + " 件" :
          test.assertions?.length ? "アサーション " + test.assertions.length + " 件" : "個別のテスト条件");
      const required = test.mandatory_reasons.map((reason) => reasonNames[reason] ?? reason);
      return [i + 1, id, n.format(test.expected_seconds), [conditions, ...required].join(" / ")];
    }), ...shown.length < selection.selected_count ? [["…", "全件は JSON または CSV に収録", "", ""]] : []]);

    text("coverage-note", scan ? "過去の実行行 " + (report.coverage.historical_executed_lines ?? "UNKNOWN") +
      "。選択テストとの対応があるファイル " + report.coverage.files_linked_by_selected_tests +
      " 件。静的関連と過去の実行記録を表示します。" : "デモ用に定義した検証条件を表示しています。");
    $("change-detail").hidden = !report.changes.length;
    const linkReasons = Object.entries({ static: "直接 import", transitive: "間接依存",
      historical: "過去の実行", test_file: "テスト変更" });
    replaceRows($("changes"), [...report.changes.slice(0, 40).map((item) => {
      const links = item.selected_links ?? [];
      const reasons = linkReasons.filter(([key]) => links.some((link) => link[key])).map(([, label]) => label);
      const evidence = el("div", { text: reasons.join("・") || "対応情報 UNKNOWN" });
      if (links.length) {
        const examples = links.slice(0, 5).map((link) => {
          const labels = linkReasons.filter(([key]) => link[key]).map(([, label]) => label);
          return el("li", { text: link.test_id + " [" + labels.join("・") + "]" });
        });
        if (links.length > 5) examples.push(el("li", { text: "ほか " + n.format(links.length - 5) + " 件は計画 JSON に収録" }));
        evidence.append(el("details", { className: "change-examples", children: [
          el("summary", { text: "選択テスト " + n.format(links.length) + " 件" }), el("ul", { children: examples }),
        ] }));
      }
      return [item.old_file ? item.old_file + " → " + item.file : item.file,
        item.symbols?.length ? item.symbols.map((symbol) => symbol.symbol + " (" + symbol.status + ")").join("、") : item.status,
        evidence];
    }), ...report.changes.length > 40 ? [["…", "", "全件は計画 JSON に収録"]] : []]);
    $("relation-graph").hidden = !report.changes.some((item) => item.selected_links?.length);
    drawRelations();
    const unmatchedSymbols = report.changes.flatMap((change) => (change.symbols_without_selected_call ?? [])
      .map((name) => change.file + "::" + name));
    const gapEntries = [
      ["未網羅の検証条件 " + n.format(selection.uncovered_checks.length) + " 件", selection.uncovered_checks.slice(0, 12)],
      ["選択テストとの対応が不明なファイル " + n.format(report.unverified_files.length) + " 件", report.unverified_files.slice(0, 12)],
      ["選択テストからの呼び出しを特定できない変更シンボル " + n.format(unmatchedSymbols.length) + " 件", unmatchedSymbols.slice(0, 12)],
      ["省略候補 " + n.format(Object.keys(report.omitted).length) + " 件",
        Object.entries(report.omitted).slice(0, 12).map(([id, reason]) => id + " (" + (reasonNames[reason] ?? reason) + ")")],
    ];
    $("verification-gaps").replaceChildren(...gapEntries.flatMap(([label, items]) => [
      el("dt", { text: label }), el("dd", { text: items.join("、") }),
    ]));
    const parameters = (report.parameter_candidates ?? []).slice(0, 20).map((item) =>
      item.name + " " + JSON.stringify(item.levels) + " (" + item.file + ":" + item.line + ")");
    if (report.semantic_candidates) {
      parameters.push("Ruri " + report.semantic_candidates.status);
      parameters.push(...report.semantic_candidates.suggestions.slice(0, 8).map((item) => item.test_id));
    }
    $("candidate-detail").hidden = !parameters.length;
    replaceList("candidate-list", parameters);
    const command = execution?.commands.map((entry) => entry.shell_command ?? entry.command).join("\n") ?? report.pytest?.command ?? "";
    $("execution-detail").hidden = !command;
    $("copy-command").hidden = !command;
    text("pytest-command", command);
    $("pytest-arguments").replaceChildren(...(execution?.commands ?? []).filter((entry) => entry.args_file).map((entry) => {
      const button = el("button", { text: entry.cwd === "." ? "pytest 引数を保存" : entry.cwd + " の pytest 引数を保存",
        className: "demo-button", attrs: { type: "button" } });
      button.addEventListener("click", () => {
        if (canUsePlan()) download(entry.args_filename, entry.args_file, { type: "text/plain;charset=utf-8" });
      });
      return button;
    }));
  }

  function renderCover(result) {
    covering = result;
    const { report } = result;
    const check = report.verification;
    $("cover-empty").hidden = true;
    $("cover-result").hidden = false;
    const valid = report.valid_combinations;
    const statuses = {
      complete: "全相互作用を独立検証で確認しました。",
      uncovered: "未網羅の相互作用があります。",
      unsatisfiable: "禁止条件が矛盾しています。該当する条件番号 " + check.conflict_rules.join("、"),
      time_limit: "制限時間内に独立検証が完了しませんでした。被覆率は UNKNOWN です。",
      invalid_rows: "無効なケースがあります。",
    };
    text("cover-notice", statuses[check.status]);
    metrics("cover-metrics", [
      ["パラメータ", n.format(Object.keys(report.parameters).length)],
      ["全組合せ", size(report.full_combinations)], ["有効組合せ", size(valid.count) + (valid.kind === "upper_bound" ? " 以下" : "")],
      ["生成ケース", n.format(report.cases.length)], ["相互作用の被覆率", pct(check.fraction)],
      ["圧縮率（有効組合せ比）", pct(report.reduction_of_valid)],
    ]);
    const names = Object.keys(report.parameters);
    const headings = ["ケース", ...names.map((name) => name + " (" + report.parameters[name].length + "値)")];
    $("case-head").replaceChildren(el("tr", { children: headings.map(label => el("th", { text: label, attrs: { scope: "col" } })) }));
    replaceRows($("cases"), report.cases.slice(0, 100).map((entry, index) =>
      [index + 1, ...names.map((name) => JSON.stringify(entry[name]))]));
    text("case-summary", "生成ケース " + n.format(report.cases.length) + " 件" + (report.cases.length > 100 ? "（先頭100件）" : ""));
    replaceRows($("coverage-strength"), Object.entries(check.by_strength).map(([degree, count]) =>
      [degree + "-way", n.format(count.covered), n.format(count.required), n.format(count.excluded)]));
    text("uncovered-summary", "未網羅の相互作用 " + (check.uncovered_count == null ? "UNKNOWN" : n.format(check.uncovered_count) + " 件") +
      (check.uncovered_count > check.uncovered.length ? "（先頭100件）" : ""));
    replaceList("uncovered", check.uncovered.map((entry) => Object.entries(entry).map(([name, value]) =>
      name + "=" + JSON.stringify(value)).join("、")));
  }

  function setPreset() {
    const selected = $("cover-preset").value;
    const mixed = { "キャッシュ": ["有効", "無効"], "TTL": [null, 30, 60], "DB": ["SQLite", "PostgreSQL"],
      "TLS": [true, false], "権限": ["一般", "管理者"] };
    const forbidden = [{ "キャッシュ": "無効", "TTL": 30 }, { "キャッシュ": "無効", "TTL": 60 }, { "DB": "SQLite", "TLS": true }];
    const groups = [{ preset: "critical", strength: 6, parameters: ["認証方式", "ユーザー権限", "暗号化", "監査ログ", "DB", "エラー注入"] }];
    $("parameters").value = "{\n" + Object.entries(selected === "mixed" ? mixed : binary).map(([name, values]) =>
      "  " + JSON.stringify(name) + ": " + JSON.stringify(values)).join(",\n") + "\n}";
    $("forbidden").value = pretty(selected === "mixed" ? forbidden : []);
    $("groups").value = pretty(selected === "high-risk" ? groups : []);
  }

  function planRequest() {
    const choice = $("budget").value;
    const budget = choice ? Number(choice === "custom" ? $("custom-budget").value : choice) : null;
    const payload = { mode: $("mode").value, budget };
    if (!isProject()) return { action: "demo", payload: { ...payload, scenario: $("scenario").value } };
    const reports = Object.fromEntries(reportFields.map((id) => [id, $(id).value.trim()]));
    return { action: "plan", payload: { ...payload, ...reports, token: selectedProject?.token, baseline: $("baseline").value.trim(),
      fallback: Number($("fallback").value), semantic_query: $("semantic-query").value.trim(),
      static_impact: $("static-impact").checked, runtime_baseline: $("runtime-baseline").value.trim() } };
  }

  function createPlan() {
    const input = planRequest();
    const { action, payload } = input;
    return run("plan", "plan", "解析して計画を作成しています…", async (signal) => {
      const result = await request(action, payload, signal);
      if (signal.aborted) return "処理を中止しました。";
      renderPlan(result, JSON.stringify(input));
      return action === "plan" && !result.report.execution?.commands.length ? "解析結果を表示しました。" : "計画を作成しました。";
    });
  }

  function createCover() {
    return run("cover", "cover", "ケースを生成し、被覆を検証しています…", async (signal) => {
      const model = { strength: Number($("strength").value), parameters: JSON.parse($("parameters").value),
        forbidden: JSON.parse($("forbidden").value || "[]"), groups: JSON.parse($("groups").value || "[]") };
      renderCover(await request("cover", { model, max_rows: Number($("max-rows").value) }, signal));
      return "独立検証の結果を表示しました。";
    });
  }

  $("data-kind").addEventListener("change", () => {
    $("mode").value = isProject() ? "standard" : "optimized";
    planInputChanged();
    syncControls();
  });
  planForm.addEventListener("input", planInputChanged);
  $("scenario").addEventListener("change", syncControls);
  $("mode").addEventListener("change", syncControls);
  $("budget").addEventListener("change", syncControls);
  $("plan-settings-open").addEventListener("click", openPlanSettings);
  $("plan-settings-close").addEventListener("click", () => settings.close());
  settings.addEventListener("close", () => {
    if (!settings.open) $("plan-settings-open").setAttribute("aria-expanded", "false");
  });
  $("browse").addEventListener("click", async ({ currentTarget }) => {
    const restoreFocus = document.activeElement === currentTarget;
    await run("browse", "plan", "フォルダ選択を待っています…", async (signal) => {
      const result = await request("browse", {}, signal);
      if (!result) return "フォルダ選択を取り消しました。";
      if (selectedProject?.path !== result.path) {
        for (const id of reportFields) $(id).value = "";
      }
      selectedProject = result;
      const branchBaseline = result.branch_baseline;
      records?.setResolved(result.project_record, { fromSource: true });
      suggestPreviousBaseline(result.project_record?.id);
      text("project-name", result.name);
      const pathParts = result.path.split("/").filter(Boolean);
      text("project-short-path", pathParts.length > 2 ? "…/" + pathParts.slice(-2).join("/") : result.path);
      $("project-summary").title = result.path;
      $("project-summary").hidden = false;
      text("browse", "変更");
      $("browse").setAttribute("aria-label", "フォルダを変更");
      text("project-path", "選択フォルダ " + result.path);
      text("git-root", result.git_root ? "Git ルート " + result.git_root : "Git の比較基準を取得できませんでした。");
      $("project-path").hidden = false;
      $("git-root").hidden = false;
      $("branch-baseline").hidden = !branchBaseline;
      if (branchBaseline) text("use-fork-point", branchBaseline.ref + " との分岐点を使う");
      $("baseline").value = "HEAD";
      $("static-impact").checked = false;
      $("runtime-baseline").value = "";
      clearPlan();
      return "フォルダを選択しました。";
    });
    if (restoreFocus && document.activeElement === document.body) currentTarget.focus({ preventScroll: true });
  });
  $("use-previous-baseline").addEventListener("click", () => {
    if (!previousBaseline) return;
    $("baseline").value = previousBaseline;
    $("baseline").dispatchEvent(new Event("input", { bubbles: true }));
  });
  $("use-fork-point").addEventListener("click", () => {
    const branchBaseline = selectedProject?.branch_baseline;
    if (!branchBaseline) return;
    $("baseline").value = branchBaseline.commit;
    $("baseline").dispatchEvent(new Event("input", { bubbles: true }));
  });
  planForm.addEventListener("invalid", ({ target }) => {
    if (!settings.contains(target)) return;
    const detail = target.closest("details");
    if (detail) detail.open = true;
    openPlanSettings();
  }, true);
  planForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if ($("plan-submit").disabled) return;
    if (settings.open) settings.close();
    createPlan();
    $("plan-status").focus({ preventScroll: true });
  });
  $("cover-form").addEventListener("submit", (event) => { event.preventDefault(); createCover(); });
  $("plan-cancel").addEventListener("click", () => {
    if (busy?.action !== "plan") return;
    $("plan-status").focus({ preventScroll: true });
    busy.controller.abort();
  });
  $("cover-preset").addEventListener("change", setPreset);
  $("copy-command").addEventListener("click", async () => {
    if (!canUsePlan()) return;
    const copiedPlan = plan;
    try {
      await navigator.clipboard.writeText($("pytest-command").textContent);
      if (plan === copiedPlan && canUsePlan()) text("copy-status", "コピーしました。");
    } catch {
      if (plan === copiedPlan && canUsePlan()) {
        $("pytest-command").focus();
        text("copy-status", "コマンドを選択してコピーしてください。");
      }
    }
  });
  for (const button of document.querySelectorAll("[data-plan-download], [data-cover-download]")) {
    button.addEventListener("click", () => {
      const forPlan = Boolean(button.dataset.planDownload);
      const format = button.dataset.planDownload ?? button.dataset.coverDownload;
      const output = forPlan ? plan : covering;
      if (!output || (forPlan && !canUsePlan())) return;
      const [suffix, mimetype] = { json: ["json", "application/json"], csv: ["csv", "text/csv"],
        markdown: ["md", "text/markdown"], pytest: ["py", "text/plain"] }[format];
      const filename = forPlan ? (output.report.schema_version === "kakudo.test-plan.v1" ? "test-plan" : "pytest-plan") : "covering-array";
      if (format === "json") downloadJson(filename + "." + suffix, output.report);
      else download(filename + "." + suffix, output[format], { type: mimetype + ";charset=utf-8" });
    });
  }
  observeResize(drawRelations).observe($("relation-graph"));

  setPreset();
  records = ProjectRecords.mount($("project-records"), {
    producer: "test-optimization",
    merge: true,
    save: [{
      kind: "test_plan", label: "計画を記録", ready: savablePlan, build: () => ({ payload: plan.report }),
      onSaved: artifact => {
        if (artifact.project_id === selectedProject?.project_record?.id) suggestPreviousBaseline(artifact.project_id);
      },
    }],
  });
  demoConnection.readStatus("/api/test-optimization/status").then((status) => {
    connection = status;
    if (!connection) return;
    $("connection").hidden = true;
    if (!connection.supported) {
      $("data-kind").querySelector('[value="project"]').disabled = true;
      $("data-kind").value = "synthetic";
      $("data-kind").dispatchEvent(new Event("change"));
    }
    syncControls();
  });
})();
