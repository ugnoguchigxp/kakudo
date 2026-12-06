(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const { fields, inputKey, stringValues, evidenceCounts, setBasePlan, adoptObservation, adoptFindings,
    applyComparison, saveDraft, resetMethod } = fermiEstimateState;
  const summaryNumber = new Intl.NumberFormat("ja-JP", { maximumSignificantDigits: 2 });
  const detailNumber = new Intl.NumberFormat("ja-JP", { maximumSignificantDigits: 8 });
  const countNumber = new Intl.NumberFormat("ja-JP");
  let run;
  let selected = 0;
  let pending;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function message(id, value) {
    const element = byId(id);
    element.textContent = value;
    element.hidden = !value;
  }

  function format(value, detail = false) {
    if (detail && Number.isSafeInteger(value)) return countNumber.format(value);
    const magnitude = Math.abs(value);
    if (magnitude >= 1e12 || (magnitude > 0 && magnitude < 0.0001)) return value.toExponential(detail ? 6 : 1);
    return (detail ? detailNumber : summaryNumber).format(value);
  }

  function unitText(unit) {
    if (unit === "1") return "";
    const [top, ...denominators] = unit.split("/");
    const display = (term) => term.replaceAll("*", "・")
      .replace(/\^(\d+)/g, (match, digits) => [...digits].map((digit) => "⁰¹²³⁴⁵⁶⁷⁸⁹"[digit]).join(""));
    const denominator = denominators.map((term) => term.includes("*") && !term.startsWith("(")
      ? `(${display(term)})` : display(term));
    return [display(top), ...denominator].join("/");
  }

  function measure(value, unit, detail = false) {
    return [format(value, detail), unitText(unit)].filter(Boolean).join(" ");
  }

  function setHelp(open) {
    byId("connection-help").hidden = !open;
    byId("connection").setAttribute("aria-expanded", String(open));
  }

  async function checkConnection() {
    const status = await demoConnection.readStatus("/api/status");
    if (!status?.connected) {
      setHelp(true);
      return;
    }
    byId("open-local").hidden = true;
    if (status.sdk === "missing") {
      byId("connection").textContent = "SDK未導入";
      byId("connection-info").textContent = "Codex SDKが見つかりません。ターミナルでアプリを停止し、表示のコマンドで起動してください。";
      setHelp(true);
      return;
    }
    byId("connection").textContent = "ローカル接続";
    byId("connection").dataset.mode = "configured";
    byId("connection-info").textContent = "ローカルアプリに接続しました。モデルを使えるかは、推定を実行すると確認できます。";
    byId("start-command").hidden = true;
    setHelp(false);
  }

  async function request(path, body) {
    if (location.protocol === "file:") {
      setHelp(true);
      throw new Error("ローカルアプリを起動し、ブラウザから接続してください。");
    }
    let response;
    let result;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      result = await response.json();
    } catch {
      throw new Error("ローカルアプリに接続できませんでした。");
    }
    if (!response.ok) {
      if (result.code === "sdk_missing" || result.code === "login_required" || result.code === "model_unavailable") {
        byId("connection-info").textContent = result.error;
        if (result.code === "sdk_missing") byId("start-command").hidden = false;
        setHelp(true);
      }
      throw new Error(result.error || "リクエストに失敗しました。");
    }
    return result;
  }

  function setPending(phase) {
    pending = phase;
    const estimating = phase === "plan";
    const estimate = byId("estimate");
    estimate.disabled = Boolean(phase);
    estimate.setAttribute("aria-busy", String(estimating));
    byId("estimate-label").textContent = estimating ? "推定中…" : "LLMで推定";
    byId("start-research").disabled = Boolean(phase);
    byId("retry-actual").disabled = Boolean(phase);
    byId("question").readOnly = estimating;
  }

  function renderMethods() {
    const options = byId("method-options");
    options.hidden = run.plan.methods.length === 1;
    options.replaceChildren(...run.result.methods.map(({ name, value }, index) => {
      const button = node("button", null, "method-option");
      button.type = "button";
      button.setAttribute("aria-pressed", String(index === selected));
      button.append(node("span", name), node("strong", `約 ${measure(value, run.plan.unit)}`));
      button.addEventListener("click", () => {
        selected = index;
        [...options.children].forEach((item, i) => item.setAttribute("aria-pressed", String(i === index)));
        renderSelected();
      });
      return button;
    }));
  }

  function renderDistribution({ bins, p10, p50, p90 }) {
    const peak = Math.max(...bins.map(({ count }) => count));
    byId("histogram").replaceChildren(...bins.map(({ midpoint, count }) => {
      const bar = node("span", null, midpoint >= p10 && midpoint <= p90 ? "inside" : "");
      bar.style.setProperty("--height", `${100 * count / peak}%`);
      return bar;
    }));
    const quantiles = [["10%点", p10], ["中央値", p50], ["90%点", p90]];
    byId("quantiles").replaceChildren(...quantiles.map(([label, value]) => {
      const cell = node("div");
      cell.append(node("dt", label), node("dd", measure(value, run.plan.unit)));
      return cell;
    }));
  }

  function renderTrace(trace) {
    byId("trace").replaceChildren(...trace.map(({ label, value, unit, inputs, symbol }) => {
      const row = node("li");
      const body = node("div");
      const headline = node("div", null, "trace-line");
      const result = node("span", measure(value, unit, true), "trace-value");
      result.title = String(value);
      headline.append(node("span", label, "trace-label"), result);
      const operation = ` ${symbol} `;
      body.append(headline,
        node("p", inputs.map((input) => input.label).join(operation), "trace-equation"),
        node("p", inputs.map((input) => format(input.value, true)).join(operation), "trace-numbers"));
      row.append(body);
      return row;
    }));
  }

  function renderSensitivity(sensitivity) {
    const drivers = sensitivity.filter(({ span }) => span > 0).slice(0, 5);
    byId("no-sensitivity").hidden = drivers.length > 0;
    byId("sensitivity").replaceChildren(...drivers.map(({ label, atLow, atHigh, span }) => {
      const row = node("li");
      const line = node("div", null, "sensitivity-line");
      line.append(node("strong", label), node("span", `${format(atLow)} → ${measure(atHigh, run.plan.unit)}`));
      const bar = node("div", null, "bar");
      const fill = node("span");
      fill.style.setProperty("--width", `${100 * span / drivers[0].span}%`);
      bar.setAttribute("aria-hidden", "true");
      bar.append(fill);
      row.append(line, bar);
      return row;
    }));
  }

  function sourceLink(observation) {
    const link = node("a", observation.source_title);
    link.href = observation.source_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function renderAssumptions() {
    const assumptions = run.plan.methods[selected].assumptions;
    const initial = run.initialPlan.methods[selected].assumptions;
    const draft = run.drafts.get(selected);
    byId("assumption-count").textContent = `${assumptions.length}件`;
    byId("assumptions-help").textContent = run.learnedPlan && selected === 0
      ? "基準の式の入力を表示しています。値を編集して再計算すると基準の式で試算します。百分率は小数で入力します。"
      : "百分率は小数で入力します。例えば、5%は0.05です。";
    byId("edit-status").textContent = draft ? "未反映の変更があります" : "";
    message("edit-error", "");
    byId("assumption-rows").replaceChildren(...assumptions.map((assumption, index) => {
      const { id, label, kind, unit, note } = assumption;
      const evidence = run.sources.get(inputKey(selected, id));
      const edited = fields.some(([name]) => assumption[name] !== initial[index][name]);
      const basis = evidence ? "統計を反映" : edited ? "編集済み" : { given: "与件", constant: "定数", assumed: "仮定" }[kind];
      const row = node("tr");
      const title = node("th");
      title.scope = "row";
      const explanation = evidence ? `${evidence.source_row}（${evidence.period}）` : note;
      const description = node("p", explanation, "assumption-note");
      if (evidence) description.append(" ", sourceLink(evidence));
      title.append(label, node("span", basis, "basis"), description);
      row.append(title, node("td", unitText(unit) || "—"));
      for (const [name, caption] of fields) {
        const cell = node("td");
        const mobileLabel = node("span", caption, "mobile-field-label");
        mobileLabel.setAttribute("aria-hidden", "true");
        const input = node("input");
        input.type = "number";
        input.step = "any";
        input.inputMode = "decimal";
        input.value = draft?.[index][name] ?? assumption[name];
        input.setAttribute("aria-label", `${label} ${caption}`);
        input.addEventListener("input", () => {
          if (!run.drafts.has(selected)) run.drafts.set(selected, assumptions.map(stringValues));
          run.drafts.get(selected)[index][name] = input.value;
          byId("edit-status").textContent = "未反映の変更があります";
          message("edit-error", "");
        });
        cell.append(mobileLabel, input);
        row.append(cell);
      }
      return row;
    }));
  }

  function renderSelected() {
    const { value, trace, sensitivity, distribution } = run.result.methods[selected];
    const { unit } = run.plan;
    const { observed, learned, missing } = evidenceCounts(run, selected);
    const evidence = [];
    if (observed) evidence.push(`出典付きの入力を${observed}件反映`);
    if (learned) evidence.push("比較データで1件の入力を推定");
    if (missing) evidence.push(`統計未反映の${missing}件は仮定で試算`);
    byId("results-title").textContent = missing ? "暫定試算" : "推定結果";
    message("evidence-summary", evidence.join(" · "));
    byId("method-description").textContent = run.plan.methods[selected].description;
    byId("estimate-value").textContent = format(value);
    byId("estimate-value").title = format(value, true);
    byId("estimate-unit").textContent = unitText(unit);
    byId("estimate-range").textContent = distribution.p10 === distribution.p90
      ? measure(distribution.p10, unit)
      : `${format(distribution.p10)} 〜 ${measure(distribution.p90, unit)}`;
    renderDistribution(distribution);
    renderTrace(trace);
    renderSensitivity(sensitivity);
    renderAssumptions();
    renderLearningReport();
    renderMethodReview();
    renderAnswerCheck();
  }

  function renderMethodReview() {
    const checks = run.initialPlan.method_checks?.filter(({ method_index }) => method_index === selected) ?? [];
    const { assumptions, steps } = run.initialPlan.methods[selected];
    const labels = new Map([...assumptions, ...steps].map(({ id, label }) => [id, label]));
    byId("method-review").hidden = !checks.length;
    byId("method-checks").replaceChildren(...checks.map(({ factor, node_ids, explanation }) => {
      const item = node("li");
      item.append(node("strong", factor), node("p", explanation), node("p", node_ids.map((id) => labels.get(id)).join("・"), "muted"));
      return item;
    }));
  }

  function renderAnswerCheck() {
    const { frozenEstimate, answerCheck, answerStatus, freezeRequest } = run;
    byId("answer-check").hidden = !run.initialPlan.target;
    const fixed = frozenEstimate?.methods[selected];
    const unit = frozenEstimate?.plan.unit;
    const gap = answerCheck?.gaps?.[selected];
    const metrics = fixed ? [["確定時の推定", measure(fixed.value, unit, true)],
      ["推定の中央80%", `${format(fixed.p10, true)} 〜 ${measure(fixed.p90, unit, true)}`]] : [];
    if (gap) {
      const direction = gap.difference > 0 ? "+" : "";
      const percentage = gap.relativePercent === null ? "" : `（${direction}${format(gap.relativePercent)}%）`;
      metrics.push(["公表実績", measure(answerCheck.actual.value, unit, true)],
        ["推定 − 実績", `${direction}${measure(gap.difference, unit, true)}${percentage}`],
        ["実績の位置", gap.inRange ? "推定の中央80%の範囲内" : "推定の中央80%の範囲外"]);
    }
    const metricList = byId("actual-metrics");
    metricList.hidden = !metrics.length;
    metricList.replaceChildren(...metrics.map(([label, value]) => {
      const cell = node("div");
      cell.append(node("dt", label), node("dd", value));
      return cell;
    }));
    message("actual-status", answerStatus ?? answerCheck?.note ?? "");
    const records = answerCheck?.records ?? [];
    byId("actual-sources").hidden = !records.length;
    byId("actual-sources").replaceChildren(...records.map((observation) => {
      const item = node("li");
      const source = node("p", null, "source");
      source.append(sourceLink(observation), node("span", observation.source_row, "muted"));
      item.append(node("p", `${observation.geography} · ${observation.period}`), source);
      return item;
    }));
    const queries = answerCheck?.queries ?? [];
    byId("actual-search-log").hidden = !queries.length;
    byId("actual-queries").replaceChildren(...queries.map((query) => node("li", query)));
    byId("retry-actual").hidden = !freezeRequest || !answerCheck || answerCheck.status === "matched";
  }

  function errorMetrics(model, { unit, mae, meanMae, currentMae }, baseline) {
    return [[model, mae], [baseline, meanMae], ["検証時点の基準式の入力", currentMae]].map(([label, value]) => {
      const cell = node("div");
      cell.append(node("dt", label), node("dd", measure(value, unit, true)));
      return cell;
    });
  }

  function renderLearningReport() {
    const comparison = run.comparison;
    byId("learning").hidden = !comparison || selected !== 0;
    byId("open-learning").hidden = byId("learning").hidden;
    const report = comparison?.report;
    const applied = Boolean(run.learnedPlan);
    message("learning-status", comparison?.note ?? "");
    const reference = run.comparisonMode === "reference" ? comparison.referenceRange : null;
    const referenceGroups = report ? "学習用の比較先" : "取得済みの比較先";
    message("learning-reference", reference ? `基準の比率には、${referenceGroups}を合算した ${measure(reference.base, comparison.input.unit, true)} を使いました。` : "");
    byId("learning-report").hidden = !report;
    byId("undo-learning").hidden = !applied;
    const rows = comparison?.rows ?? [];
    const queries = comparison?.queries ?? [];
    const showEvidence = rows.length || queries.length || comparison?.notes?.length;
    byId("learning-evidence").hidden = !showEvidence;
    if (showEvidence) {
      byId("learning-count").textContent = comparison.regions ? `${rows.length}件` : `${rows.length}件 / ${comparison.groups.length}件`;
      byId("learning-cohort").textContent = comparison.regions
        ? `${comparison.year}年の比較候補として、${comparison.regions.join("、")} の州別表を選びました。各州の人口上位から合計 ${rows.length} 件を取得しました。`
        : `${comparison.year}年に調べる比較先として、${comparison.groups.join("、")} を選びました。`;
      byId("learning-queries").replaceChildren(...queries.map((query) => node("li", query)));
      byId("learning-notes").replaceChildren(...comparison.notes.map((note) => node("li", note)));
      byId("learning-rows").replaceChildren(...rows.map((row) => {
        const item = node("li");
        const heldOut = report?.testGroups.includes(row.group.trim().normalize("NFKC").replace(/\s+/gu, " ").toLowerCase());
        const use = report ? ` · ${heldOut ? "検証" : "学習"}` : "";
        item.append(node("h4", `${row.group} · ${row.year}年${use}`),
          node("p", `${comparison.feature.metric} ${measure(row.feature, comparison.feature.unit, true)} · ${comparison.measurement.metric} ${measure(row.measurement, comparison.measurement.unit, true)}`, "muted"));
        for (const citation of row.citations) {
          const source = node("p", null, "source");
          source.append(sourceLink({ source_url: citation.url, source_title: citation.title }), node("span", citation.row, "muted"));
          item.append(source);
        }
        return item;
      }));
    }
    if (!report) return;

    const { model, unit, current, range, outside } = report;
    byId("learning-model").textContent = `${comparison.input.label} · ${model}`;
    if (comparison.stale) {
      byId("learning-outcome").textContent = "入力を変更する前の検証結果です。現在は変更後の入力で試算しています。";
    } else if (run.comparisonMode === "model") {
      byId("learning-outcome").textContent = `${measure(current, unit, true)} から ${measure(range.base, unit, true)} に更新しました。入力の範囲は ${format(range.low, true)} 〜 ${measure(range.high, unit, true)} です。`;
    } else if (report.missingTarget) {
      byId("learning-outcome").textContent = "比較先で誤差を検証しました。推定対象の特徴量が未取得のため、基準の式で試算しました。";
    } else if (outside.length) {
      byId("learning-outcome").textContent = `対象の「${outside.join("、")}」は学習データの範囲外です。基準の式で試算しました。`;
    } else if (range) byId("learning-outcome").textContent = "現在は基準の式で試算しています。";
    else byId("learning-outcome").textContent = "学習値の採用条件を満たさなかったため、基準の式で試算しました。";
    const baseline = comparison.divideByFeature ? "比較先を合算した比率" : "比較先の平均";
    byId("learning-metrics").replaceChildren(...errorMetrics(model, report, baseline));
    byId("learning-totals").hidden = !report.totalErrors;
    if (report.totalErrors) byId("learning-total-metrics").replaceChildren(...errorMetrics(model, report.totalErrors, baseline));
    const details = [
      ["推定対象", report.targetGroup],
      [comparison.feature.metric, comparison.feature.observation ? measure(comparison.feature.observation.value, comparison.feature.unit, true) : "未取得"],
      ["学習データ", `${report.trainingGroups}グループ・${report.trainingRows}行`],
      ["検証データ", `${report.testGroups.length}グループ・${report.testRows}行（${report.testGroups.join("、")}）`],
      ["モデル選択時の誤差", report.candidates.map(({ name, mae }) => `${name} ${measure(mae, unit, true)}`).join(" ・ ")],
      ["検証での最大誤差", measure(report.maxError, unit, true)],
    ];
    byId("learning-details").replaceChildren(...details.flatMap(([label, value]) => [node("dt", label), node("dd", value)]));
  }

  function renderResearch() {
    const { targets } = run;
    byId("research").hidden = targets.length === 0;
    byId("open-research").hidden = targets.length === 0;
    byId("research-count").textContent = `${targets.length}項目`;
    byId("research-list").replaceChildren(...targets.map(({ target, inputs }, index) => {
      const row = node("li");
      const finding = run.findings?.[index];
      const period = finding?.target.period ?? target.period;
      row.append(node("h4", target.metric), node("p", [target.geography, period, unitText(target.unit)].filter(Boolean).join(" · "), "muted"));
      if (finding?.observation) {
        const observation = finding.observation;
        row.append(node("p", measure(observation.value, target.unit, true), "observation-value"),
          node("p", `${observation.geography} · ${observation.period}`, "muted"));
        const source = node("p", null, "source");
        source.append(sourceLink(observation), node("span", observation.source_row, "muted"));
        row.append(source);
        const applied = inputs.every(({ methodIndex, assumptionId }) => run.sources.get(inputKey(methodIndex, assumptionId)) === observation);
        const apply = node("button", applied ? "反映済み" : "この値を反映", "secondary");
        apply.type = "button";
        apply.disabled = applied;
        apply.addEventListener("click", () => applyObservation(inputs, observation));
        row.append(apply);
      }
      if (finding?.note) row.append(node("p", finding.note, "muted"));
      if (finding?.queries.length) {
        const queries = node("details", null, "queries");
        queries.append(node("summary", "検索の記録"));
        const list = node("ul");
        list.append(...finding.queries.map((query) => node("li", query)));
        queries.append(list);
        row.append(queries);
      }
      return row;
    }));
  }

  function redraw() {
    renderMethods();
    renderSelected();
    renderResearch();
  }

  function applyObservation(inputs, observation) {
    message("research-error", "");
    try {
      adoptObservation(run, inputs, observation);
      redraw();
      byId("research-status").textContent = "統計を反映し、再計算しました。";
    } catch (error) {
      message("research-error", error.message);
    }
  }

  async function prepareRun(question, unavailable) {
    const { plan, model, approval } = await request("/api/plan", { question, unavailable });
    if (!approval) throw new Error("計画の検査を使うには、ローカルサーバーを更新後のコードで起動してください。");
    const targets = fermiEngine.researchTargets(plan);
    const next = { question, model, approval, plan, initialPlan: plan, targets, drafts: new Map(), sources: new Map(), researchErrors: [] };
    if (!targets.length) return next;

    message("query-status", `検査した計画の入力統計を${targets.length}項目調べています。`);
    try {
      const { findings, evidence } = await request("/api/research", { plan, approval });
      next.findings = findings;
      next.evidence = evidence;
      next.researchErrors.push(...adoptFindings(next, findings));
    } catch (error) {
      next.researchErrors.push(error.message);
    }
    return next;
  }

  async function estimateQuestion(question) {
    const first = await prepareRun(question);
    const unavailable = (first.findings ?? []).filter(({ observation, queries, inputs }) => !observation && queries.length > 0
      && inputs.some(({ methodIndex }) => methodIndex === 0)).map(({ target, note }) => ({ target, note }));
    if (!unavailable.length) return first;

    message("query-status", "見つからなかった統計を別の基礎量に分解し、計画を見直しています。");
    try {
      const revised = await prepareRun(question, unavailable);
      const prior = evidenceCounts(first, 0);
      const latest = evidenceCounts(revised, 0);
      if (latest.observed > prior.observed && latest.missing <= prior.missing) {
        revised.previousFindings = first.findings;
        return revised;
      }
    } catch (error) {
      first.researchErrors.push(`別の統計を使う計画を作成できませんでした。${error.message}`);
    }
    return first;
  }

  async function collectComparisons() {
    const { plan, initialPlan, approval, findings, evidence, question } = run;
    if (!evidence || !fermiEngine.comparisonInputs(plan).length) return;
    const status = "Lunaが比較先の公開統計を集め、学習モデルを検証しています。";
    run.comparison = { note: status };
    renderLearningReport();
    message("query-status", status);
    try {
      const { comparison, adjustment, comparisonProof } = await request("/api/comparisons", { plan: initialPlan, approval, findings, evidence, question });
      const current = plan === run.plan;
      run.comparison = !current && comparison.report ? { ...comparison, stale: true } : comparison;
      if (current) {
        applyComparison(run, comparison);
        Object.assign(run, { adjustment, comparisonProof });
      }
    } catch (error) {
      run.comparison = { ...run.comparison, note: `比較データを反映できませんでした。${error.message}` };
    }
    redraw();
  }

  async function collectActual() {
    if (!run.initialPlan.target) return;
    if (run.targets.length && !run.evidence) {
      run.answerCheck = { status: "failed", note: "入力統計の調査を完了できませんでした。もう一度推定してください。" };
      renderAnswerCheck();
      return;
    }
    const { initialPlan, approval, findings, evidence, adjustment, comparisonProof } = run;
    run.freezeRequest ??= { plan: initialPlan, approval, findings, evidence, adjustment, comparisonProof };
    setPending("actual");
    run.answerCheck = undefined;
    run.answerStatus = "照合する推定値を確定しています。";
    renderAnswerCheck();
    try {
      if (!run.frozenEstimate) {
        const { estimate, estimateProof } = await request("/api/estimate", run.freezeRequest);
        Object.assign(run, { frozenEstimate: estimate, estimateProof });
      }
      run.answerStatus = "推定対象と同じ定義の公表値を調べています。";
      renderAnswerCheck();
      const { answerCheck } = await request("/api/actual", { estimate: run.frozenEstimate, estimateProof: run.estimateProof });
      run.answerCheck = answerCheck;
    } catch (error) {
      run.answerCheck = { status: "failed", note: error.message };
    } finally {
      run.answerStatus = undefined;
      renderAnswerCheck();
      setPending();
    }
  }

  byId("question-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending) return;
    const question = byId("question").value.trim();
    message("query-error", "");
    if (!question) {
      message("query-error", "推定したい問いを入力してください。");
      return;
    }
    setPending("plan");
    message("query-status", "Lunaが問いを分解し、推定計画を検査しています。");
    try {
      const next = await estimateQuestion(question);
      const { plan, model, researchErrors } = next;
      const result = fermiEngine.evaluate(plan);
      run = { ...next, result };
      selected = 0;
      byId("empty").hidden = true;
      byId("workspace").hidden = false;
      byId("research").open = false;
      byId("learning").open = false;
      byId("assumptions").open = false;
      byId("provenance").textContent = model;
      byId("result-question").textContent = question;
      byId("scope").textContent = plan.scope;
      byId("trial-count").textContent = `${countNumber.format(result.simulation.count)}回の試算`;
      byId("checks-card").hidden = plan.checks.length === 0;
      byId("checks").replaceChildren(...plan.checks.map((check) => node("li", check)));
      byId("research-status").textContent = "";
      message("research-error", researchErrors.join(" "));
      redraw();
      byId("results-title").focus({ preventScroll: true });
      await collectComparisons();
      message("query-status", "");
      await collectActual();
    } catch (error) {
      message("query-error", error.message);
    } finally {
      message("query-status", "");
      setPending();
    }
  });

  byId("retry-actual").addEventListener("click", () => {
    if (!pending) return collectActual();
  });

  byId("undo-learning").addEventListener("click", () => {
    setBasePlan(run, run.plan);
    redraw();
    byId("learning-summary").focus();
  });

  byId("start-research").addEventListener("click", async () => {
    if (pending) return;
    setPending("research");
    message("research-error", "");
    byId("research-status").textContent = "Lunaが入力項目の公開資料を調べています。";
    try {
      const { findings } = await request("/api/research", { plan: run.initialPlan, approval: run.approval });
      run.findings = findings;
      renderResearch();
      const count = findings.filter(({ observation }) => observation).length;
      byId("research-status").textContent = `${findings.length}項目のうち${count}項目で、出典付きの候補が見つかりました。`;
    } catch (error) {
      message("research-error", error.message);
      byId("research-status").textContent = "";
    } finally {
      setPending();
    }
  });

  byId("assumption-form").addEventListener("submit", (event) => {
    event.preventDefault();
    message("edit-error", "");
    const draft = run.drafts.get(selected);
    if (!draft) return;
    try {
      saveDraft(run, selected, draft);
      redraw();
      byId("edit-status").textContent = "変更を反映し、再計算しました。";
    } catch (error) {
      message("edit-error", error.message);
    }
  });

  byId("reset").addEventListener("click", () => {
    resetMethod(run, selected);
    redraw();
    byId("edit-status").textContent = "この方法の仮定を初期値に戻しました。";
  });

  byId("download").addEventListener("click", () => {
    const { question, model, plan, learnedPlan, result, initialPlan, findings, previousFindings, comparison, comparisonMode,
      frozenEstimate, answerCheck } = run;
    const report = { question, model, initialPlan, plan: learnedPlan ?? plan, baselinePlan: learnedPlan ? plan : undefined,
      result, findings, previousFindings, appliedSources: Object.fromEntries(run.sources), comparison, comparisonApplied: Boolean(learnedPlan),
      comparisonMode, frozenEstimate, answerCheck };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = node("a");
    link.href = url;
    link.download = "kakudo-fermi-estimate.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  for (const id of ["research", "learning", "assumptions"]) {
    byId(`open-${id}`).addEventListener("click", () => {
      byId(id).open = true;
      byId(`${id}-summary`).focus();
      byId(id).scrollIntoView({ block: "start" });
    });
  }

  byId("connection").addEventListener("click", () => setHelp(byId("connection-help").hidden));
  checkConnection();
})();
