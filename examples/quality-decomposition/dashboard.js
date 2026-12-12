(() => {
  "use strict";

  const data = globalThis.qualityData;
  const analysis = globalThis.Kakudo.quality.analysis;
  const causal = globalThis.qualityCausal;
  const charts = globalThis.qualityCharts;
  const { get, set, quantity, pct, pp, tone, diff, node, row } = globalThis.qualityView;

  const axisNames = { factory: "工場", product: "製品", line: "製造ライン", joint: "工場 × 製品" };
  const references = { before: "比較前の構成", after: "比較後の構成", pooled: "両期間を合算した構成" };
  const kinds = { strict: "厳密な逆転", partial: "一部のグループで逆転", none: "逆転なし", unavailable: "逆転判定に必要な実績が不足" };

  function periodLabel([first, last]) {
    return first === last ? data.months[first] : `${data.months[first]}〜${data.months[last]}`;
  }

  const change = (direction) => direction < 0 ? "改善" : direction > 0 ? "悪化" : "横ばい";
  const points = (value) => pp(value).replace(" pp", "ポイント");

  function displayFinding(comparison, decomposition, axes, focus, name) {
    const finding = analysis.reversal(comparison);
    const unit = axes.length === 1 && axes[0] === "factory" ? "工場" : "区分";
    // Keep the statistical classification while stating the direction in business terms.
    let title = `${focus}の不良率は${change(finding.overall)}`;
    if (finding.kind === "strict") {
      title = `全${finding.opposite}${unit}で${change(-finding.overall)}、${focus}では${change(finding.overall)}`;
    } else if (finding.kind === "partial") {
      title += `、${change(-finding.overall)}した${unit}も`;
    } else if (finding.overall === null) {
      title = `${focus}の不良率を比較する実績が不足`;
    }
    get("finding").dataset.kind = finding.kind;
    set("finding-title", title);
    set("reversal-label", kinds[finding.kind]);
    const pieces = decomposition
      ? `${unit === "工場" ? "各工場" : "各区分"}の不良率の変化で ${points(decomposition.rateEffect)}、生産比率の変化で ${points(decomposition.mixEffect)}。合計で ${points(decomposition.delta)}です。`
      : "分解には比較前と比較後の両方の生産実績が必要です。";
    const uncertain = finding.incomplete ? "片期のみ、または集計に必要な項目が欠けている実績を含みます。" : "";
    set("reversal-text", [pieces, uncertain].filter(Boolean).join(" "));

    let evidence = "";
    if (finding.kind === "partial" && finding.overall < 0) {
      const worst = comparison.groups.filter(({ r0, r1 }) => r0 !== null && r1 !== null && r1 > r0)
        .sort((a, b) => (b.r1 - b.r0) - (a.r1 - a.r0))[0];
      if (worst) evidence = `${worst.values.map((id, i) => name(axes[i], id)).join(" / ")}の不良率が最も悪化しました（${points(worst.r1 - worst.r0)}）。`;
    } else if (decomposition && Math.abs(decomposition.mixEffect) >= .00005) {
      const sign = Math.sign(decomposition.mixEffect);
      const contributors = decomposition.contributions.filter(({ mixEffect }) => sign * mixEffect > 0);
      const largest = contributors.sort((a, b) => sign * (b.mixEffect - a.mixEffect))[0];
      const label = largest.values.map((id, i) => name(axes[i], id)).join(" / ");
      const comparisonRate = largest.r1 === null
        ? `比較前の不良率は${pct(largest.r0)}でした。`
        : `比較後の不良率は${pct(largest.r1)}（${focus}は${pct(decomposition.after)}）です。`;
      evidence = `${label}の生産比率は${pct(largest.w0, 1)}から${pct(largest.w1, 1)}へ変わり、構成による変化に ${points(largest.mixEffect)}寄与しました。${comparisonRate}`;
    }
    set("mix-evidence", evidence);
    get("mix-evidence").hidden = !evidence;
  }

  function breadcrumbs(scope, name) {
    const path = get("scope-path");
    path.replaceChildren();
    const labels = ["全社", ...scope.map(({ axis, id }) => name(axis, id))];
    labels.forEach((label, depth) => {
      if (depth) path.append(node("span", "›"));
      if (depth === scope.length) path.append(node("strong", label));
      else {
        const button = node("button", label, "quiet-link");
        button.type = "button";
        button.dataset.depth = depth;
        path.append(button);
      }
    });
  }

  function barPair(w0, w1) {
    const bars = node("div", undefined, "mix-bars");
    for (const [value, side] of [[w0, "before"], [w1, "after"]]) {
      const bar = node("div", undefined, `mix-bar ${side}`);
      const progress = node("progress");
      progress.max = 1;
      progress.value = value;
      progress.setAttribute("aria-hidden", "true");
      bar.append(progress, node("span", pct(value, 1)));
      bars.append(bar);
    }
    return bars;
  }

  function intervalText(counts) {
    const interval = analysis.wilson(counts);
    return interval?.small ? `${pct(interval.low, 1)}〜${pct(interval.high, 1)}` : null;
  }

  function displayGroups(comparison, decomposition, axes, scope, name) {
    const values = (decomposition?.contributions ?? comparison.groups).slice().sort((a, b) =>
      Math.max(b.w0, b.w1) - Math.max(a.w0, a.w1) || a.key.localeCompare(b.key));
    let smallCount = 0, onePeriod = 0;
    const rows = values.map((group) => {
      const label = group.values.map((id, i) => name(axes[i], id)).join(" / ");
      const missingPeriod = (group.r0 === null) !== (group.r1 === null);
      let groupCell = node("span", label);
      if (group.values.every(Boolean) && axes.some((axis) => !scope.some((filter) => filter.axis === axis))) {
        groupCell = node("button", label, "quiet-link");
        groupCell.type = "button";
        groupCell.dataset.values = group.key;
      }
      const groupLabel = node("span", groupCell);
      if (missingPeriod) {
        onePeriod += 1;
        const missing = group.r0 === null ? group.a : group.b;
        groupLabel.append(node("small", missing.excluded ? "片期のデータ欠損" : group.r0 === null ? "比較後だけ生産" : "比較前だけ生産", "cell-sub"));
      }
      const d = group.r0 === null || group.r1 === null ? null : group.r1 - group.r0;
      const rateLabel = node("span", `${pct(group.r0)} → ${pct(group.r1)}`);
      if (d !== null) rateLabel.append(node("small", pp(d), `cell-sub ${tone(d)}`));
      const low0 = intervalText(group.a);
      const low1 = intervalText(group.b);
      if (low0 || low1) {
        smallCount += 1;
        rateLabel.append(node("small", `小標本 · 95%区間 ${[low0 && `前 ${low0}`, low1 && `後 ${low1}`].filter(Boolean).join(" / ")}`,
          "cell-sub sample-flag"));
      }
      const volumes = node("span", `${quantity(group.a.n)} → ${quantity(group.b.n)}`);
      volumes.append(node("small", `不良 ${quantity(group.a.d)} → ${quantity(group.b.d)}件`, "cell-sub"));
      return row([groupLabel, rateLabel, volumes, barPair(group.w0, group.w1),
        node("span", pp(group.rateEffect), tone(group.rateEffect)), node("span", pp(group.mixEffect), tone(group.mixEffect))]);
    });
    const excluded = comparison.a.excluded + comparison.b.excluded;
    const zero = comparison.a.zero + comparison.b.zero;
    const unknown = comparison.a.unknownCounts + comparison.b.unknownCounts;
    const knownUnits = comparison.a.excludedUnits + comparison.b.excludedUnits;
    get("group-rows").replaceChildren(...rows);
    set("quality-note", [
      "不良率は不良数の合計 ÷ 生産数量の合計。ppはパーセントポイント。",
      onePeriod ? `片期のみの${onePeriod}区分は、観測側の率で構成への寄与を算出。` : "",
      smallCount ? `小標本は${smallCount}区分。Wilsonの95%区間は独立な二項試行を仮定した参考値。` : "",
      excluded ? `欠損・不正${excluded}行を除外（既知数量${quantity(knownUnits)}個、数量不明${unknown}行）。` : "",
      zero ? `生産ゼロの記録は${zero}行。` : "",
    ].filter(Boolean).join(" "));
  }

  function displayStandards(comparison, axes, reference, commonOnly, name) {
    const summaries = Object.fromEntries(Object.keys(references).map((key) => [key, analysis.standardize(comparison, key, commonOnly)]));
    const main = summaries[reference];
    set("standard-before", pct(main.before, 3));
    set("standard-after", pct(main.after, 3));
    set("standard-caption", `${references[reference]}で固定${commonOnly ? "・共通区分のみ" : ""}`);
    diff("standard-delta", main.delta);
    get("standard-rows").replaceChildren(...Object.entries(summaries).map(([key, standard]) =>
      row([references[key], pct(standard.before), pct(standard.after), pp(standard.delta)], key === reference ? "highlight" : "")));
    const missing = main.missing.flat().map((values) => values.map((id, i) => name(axes[i], id)).join(" / "));
    const othersMissing = Object.values(summaries).some((standard) => standard.missing.flat().length);
    const warning = [
      !main.available ? "基準構成に使える生産数量がありません。" : "",
      missing.length ? `必要な区分に実績がありません（${[...new Set(missing)].slice(0, 4).join("、")}）。基準構成の実績カバー率は前 ${pct(main.coverage[0], 1)}／後 ${pct(main.coverage[1], 1)}。` : "",
      !missing.length && othersMissing ? "一部の基準構成では、必要な区分に実績がないため算出できません。" : "",
      commonOnly && main.commonWeight ? `基準構成の${pct(main.commonWeight, 1)}を比較対象とし、使える構成比の合計が100%になるよう重み付けし直します。` : "",
      commonOnly && main.available && !main.commonWeight ? "両期間に実績のある区分がなく、標準化不良率を算出できません。" : "",
      comparison.a.excluded || comparison.b.excluded ? "欠損・不正な行を除いた実績で計算しています。" : "",
      comparison.a.unlabeled || comparison.b.unlabeled ? "集計軸の値が欠けた実績は「分類不明」にまとめています。" : "",
    ].filter(Boolean).join(" ");
    get("standard-warning").hidden = !warning;
    set("standard-warning", warning);
  }

  function renderAnalysis({ dataset, period, scope, axis, reference, commonOnly, name }) {
    const filtered = dataset.rows.filter((record) => scope.every(({ axis: field, id }) => record[field] === id));
    const before = data.periodRows(filtered, period.before);
    const after = data.periodRows(filtered, period.after);
    const axes = axis === "joint" ? ["factory", "product"] : [axis];
    const comparison = analysis.compare(before, after, axes);
    const decomposition = analysis.kitagawa(comparison);
    const focusLabel = scope.length ? scope.map(({ axis: field, id }) => name(field, id)).join(" / ") : "全社";
    set("observed-title", `${focusLabel}の実績不良率`);
    set("observed-before", pct(analysis.rate(comparison.a), 3));
    set("observed-after", pct(analysis.rate(comparison.b), 3));
    diff("observed-delta", decomposition?.delta);
    set("observed-count", `比較後 ${quantity(comparison.b.d)}件 / ${quantity(comparison.b.n)}個`);
    set("period-label", `${periodLabel(period.before)} → ${periodLabel(period.after)}`);
    displayFinding(comparison, decomposition, axes, focusLabel, name);
    breadcrumbs(scope, name);

    const byMonth = analysis.aggregate(filtered, ["month"]).groups;
    const monthCounts = data.months.map((_, i) => byMonth.get(JSON.stringify([i])) ?? { n: 0, d: 0 });
    const volumeView = get("trend-metric").value === "volume";
    const trend = get("trend-chart");
    trend.setAttribute("aria-label", volumeView ? "月ごとの生産数量" : "月ごとの実績不良率");
    charts.trend(trend, monthCounts.map(volumeView ? ({ n }) => n : analysis.rate), period, volumeView ? quantity : null);
    set("trend-summary", `${focusLabel} · 青い帯が比較前、緑の帯が比較後。`);
    get("trend-rows").replaceChildren(...monthCounts.map((counts, index) =>
      row([data.months[index], quantity(counts.n), quantity(counts.d), pct(analysis.rate(counts))])));

    charts.waterfall(get("waterfall-chart"), decomposition);
    set("waterfall-summary", decomposition ? `率の変化 ${pp(decomposition.rateEffect)}、構成の変化 ${pp(decomposition.mixEffect)}、合計 ${pp(decomposition.delta)}。` : "比較前と比較後の両方に生産実績が必要です。");
    const joint = axis === "joint" && decomposition ? analysis.allocateJointMix(decomposition) : null;
    set("decomposition-note", joint ? `構成効果のShapley配分は、工場 ${pp(joint.factory)}、製品 ${pp(joint.product)}。工場基準と製品基準の2通りを平均。`
      : "Kitagawa分解。率の差に平均構成比を、構成比の差に平均不良率を掛けます。");
    set("group-caption", `${focusLabel} · ${axisNames[axis]}別。グループ名を選ぶと内訳を表示します。`);
    displayGroups(comparison, decomposition, axes, scope, name);
    get("scan-results").replaceChildren(...analysis.scan(before, after).map((entry) => {
      const parent = entry.parent.length ? name(...entry.parent) : focusLabel;
      return node("li", `${parent}・${axisNames[entry.axis]}別　${kinds[entry.kind]}（逆方向 ${entry.opposite}区分）`);
    }));
    displayStandards(comparison, axes, reference, commonOnly, name);
  }

  function renderRanking(dataset, period, visible, name) {
    get("ranking-panel").hidden = !visible;
    if (!visible) return;
    const rows = data.periodRows(dataset.rows, period.after);
    const pair = analysis.compare(rows.filter(({ factory }) => factory === "F01"),
      rows.filter(({ factory }) => factory === "F06"), ["product"]);
    const result = analysis.reversal(pair);
    const fixed = analysis.standardize(pair, "pooled");
    set("ranking-note", `${kinds[result.kind]}。両工場の生産を合算した製品比率で、それぞれの製品別不良率を重み付けします。`);
    get("ranking-rows").replaceChildren(
      row(["実績の不良率", pct(analysis.rate(pair.a)), pct(analysis.rate(pair.b))]),
      row(["同じ製品構成での不良率", pct(fixed.before), pct(fixed.after)], "highlight"),
      ...pair.groups.map(({ values, r0, r1 }) => row([name("product", values[0]), pct(r0), pct(r1)])),
    );
  }

  function renderCausal(rows, assumptions, seed) {
    const result = causal.study(rows, assumptions, seed);
    set("causal-basis", `合成試験 ${quantity(result.sampleTotal)}個・${quantity(result.strata)}層。重点検査 ${quantity(result.inspected)}個。真値は全対象に採用／不採用を割り当てた期待値の差です。`);
    get("causal-rows").replaceChildren(
      row(["生成式から求めた真値", pp(result.truth, 3), "全対象"], "highlight"),
      row(["採用群・非採用群の単純比較", pp(result.crude), "—"]),
      row(["採用前の条件で調整した推定", pp(result.adjusted.estimate), pct(result.adjusted.coverage, 1)]),
      row(["工程不安定までそろえた比較", pp(result.mediated.estimate), pct(result.mediated.coverage, 1)]),
      row(["重点検査された品目に絞った比較", pp(result.selected.estimate), pct(result.selected.coverage, 1)]),
    );
  }

  function renderDag() {
    charts.dag(get("dag-chart"), causal.nodes, causal.edges);
    get("dag-edges").replaceChildren(...causal.edges.map(([from, to]) =>
      node("li", `${causal.nodes[from].label} → ${causal.nodes[to].label}`)));
  }

  globalThis.qualityDashboard = { renderAnalysis, renderRanking, renderCausal, renderDag };
})();
