(function (algorithms, charts) {
  "use strict";

  const { STATUS, methodById } = algorithms;
  const $ = (id) => document.getElementById(id);
  const integer = new Intl.NumberFormat("ja-JP");
  const decimal = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const labels = ["未検査", "検査中", "陰性判定", "陽性判定", "不良品候補", "不良確定", "未確定"];
  const rowPage = 8;
  const columnPage = 18;

  function initializeLegend() {
    $("legend").innerHTML = labels.map((label, index) => (
      `<li><i class="swatch" style="background:${charts.states[index]}"></i>${label}</li>`
    )).join("") + '<li id="truth-legend" hidden><i class="swatch" style="border:2px solid #84184e"></i>実際の不良品</li>';
  }

  function renderDay(state) {
    const { replay, result } = state;
    $("day-result").hidden = !replay.finished;
    $("show-truth").disabled = !replay.finished;
    if (!replay.finished) {
      $("show-truth").checked = false;
      return;
    }
    const { evaluation: value, day, schedule } = result;
    const fields = [
      ["実際の不良品", value.defectives], ["正しく検出", value.detected], ["見逃し", value.missed],
      ["良品の誤排除", value.falseRejected], ["未確定", value.unresolved], ["うち不良品", value.heldDefects],
    ];
    $("day-stats").innerHTML = fields.map(([key, count]) => `<div><dt>${key}</dt><dd>${integer.format(count)}</dd></div>`).join("");
    const messages = [`${integer.format(schedule.cost)}円・${decimal.format(schedule.time)}分・${schedule.stages}段階。`];
    if (schedule.stopped === "collection") messages.push("予算内で採取できず、全品を未確定としました。");
    if (schedule.stopped === "assay") messages.push("予算上限で新規検査を停止しました。");
    if (Number.isInteger(day.affected?.lot)) messages.push(`不良率が上がる条件のロットは ${state.prepared.layout.lots[day.affected.lot].label} です。`);
    else if (state.config.defectModel === "fault") messages.push("この日に設備異常は発生しませんでした。");
    if (Number.isInteger(day.affected?.line)) messages.push(`不良率が上がる条件のラインは ${state.prepared.layout.lines[day.affected.line].label} です。`);
    $("day-note").textContent = messages.join("");
  }

  function formatItems(items) {
    const first = items[0];
    const last = items.at(-1);
    if (items.length > 1 && last - first + 1 === items.length) {
      return `製品 ${first + 1}〜${last + 1}（${items.length}個）`;
    }
    const ids = items.slice(0, 7).map((id) => id + 1).join("・");
    return `製品 ${ids}${items.length > 7 ? "…" : ""}（${items.length}個）`;
  }

  function proofText(proof) {
    return proof.map(({ id, label }) => id ? `検査 #${id}` : label).join("、");
  }

  function renderLogic(state, selectedRow) {
    const { replay, result, plan } = state;
    const hwang = methodById[plan.method].hwang;
    const latest = replay.latest;
    const messages = [];
    if (!latest) {
      messages.push(replay.finished ? "予算の範囲で開始できる検査がありません。" : "製品から試料を採取・保管し、その後に検査を開始します。");
    } else {
      const { type, data } = latest;
      if (type === "start" || type === "finish") {
        const repeat = data.repeats > 1 ? `（測定 ${data.repeat}/${data.repeats}）` : "";
        const outcome = type === "start" ? "進行中" : data.positive ? "陽性" : "陰性";
        messages.push(`第${data.stage}段階 ／ 検査 #${data.id} ${data.label}${repeat} ／ ${outcome}`);
        messages.push(formatItems(data.items));
        if (data.selection) {
          const { remaining, count, known, size, individual } = data.selection;
          const countLabel = known ? "残り不良数（既知）" : "サイズ計算用の推定数";
          const method = individual ? "個別検査に切り替え" : `${size}個を選択`;
          messages.push(`組を選んだ時点の未判定 ${integer.format(remaining)} 個 ／ ${countLabel} ${integer.format(count)} 個 ／ ${method}`);
        }
      } else {
        messages.push(`${data.reason}。 ${formatItems(data.items)}`);
      }
      if (data.dependencies.length) {
        const parents = proofText(data.dependencies);
        messages.push(`依存する結果は ${parents} です。`);
        if (plan.method === "binary" || hwang) {
          const previous = data.dependencies.map(({ id }) => state.testById.get(id)).filter(Boolean);
          messages.push(previous.map((test) => `#${test.id} ${test.items.length}個・${test.positive ? "陽性" : "陰性"}`).join(" ／ "));
        }
      }
    }
    if (replay.running.size) messages.push(`${replay.running.size}台で検査中（全${result.schedule.equipment.length}台）。`);
    const list = $("logic-list");
    const stamp = messages.join("\n");
    if (list.dataset.stamp !== stamp) {
      list.dataset.stamp = stamp;
      list.replaceChildren(...messages.map((message) => {
        const item = document.createElement("li");
        item.textContent = message;
        return item;
      }));
    }
    $("logic-title").textContent = hwang ? `${hwang === "known" ? "Hwang法" : "Hwang型"}のプール選択と絞り込み`
      : plan.method === "binary" ? "二分探索の絞り込み" : "現在の工程";
    $("group-focus").textContent = selectedRow
      ? `選択したプール ${selectedRow.label} ／ ${formatItems(selectedRow.items)}`
      : latest ? `${latest.data.label ?? "推論したグループ"} ／ ${formatItems(latest.data.items)}`
        : "再生すると、その時点の検査グループを強調します。";
  }

  function renderMatrix(state) {
    const { result, replay, plan, product, matrixRow, matrixColumn, matrixFocus, config } = state;
    const matrix = result.timeline.matrix;
    $("matrix-panel").hidden = !matrix;
    if (!matrix) return;
    const method = methodById[plan.method];
    const decoder = method.decoder.toUpperCase();
    const type = method.design === "matrix" ? "ブロックごとの行・列プール" : "分割を重ねて製品を割り当てるランダム行列";
    const rule = config.ideal
      ? decoder === "DD" ? "DDは陰性プールで除外し、陽性プールに残る候補が1個なら確定します。"
        : "COMPの陽性推定を候補として表示します。単独測定で確定しない候補は追加検査まで保留します。"
      : "誤差モデルでは混合結果を追加検査候補の目印に使い、陰性プールによる除外や候補1個からの確定は行いません。";
    $("matrix-description").textContent = `${type}。 ${rule}`;
    const lastRow = Math.min(matrixRow + rowPage, matrix.rows.length);
    const lastColumn = Math.min(matrixColumn + columnPage, config.count);
    const visible = (row) => replay.started && matrix.revealed[row] <= replay.time;
    const decoded = replay.started && matrix.decodedAt <= replay.time;
    const table = $("matrix-table");
    const revealedRows = Array.from({ length: lastRow - matrixRow }, (_, index) => Number(visible(matrixRow + index))).join("");
    const stamp = [plan.id, matrixRow, matrixColumn, product, matrixFocus, revealedRows, decoded].join("/");
    if (state.tableStamp !== stamp) {
      state.tableStamp = stamp;
      let header = '<thead><tr><th scope="col">プール</th><th scope="col">結果</th>';
      for (let id = matrixColumn; id < lastColumn; id++) {
        header += `<th scope="col"${id === product ? " data-product" : ""}><button type="button" data-product-id="${id}" aria-label="製品 ${id + 1} の根拠">${id + 1}</button></th>`;
      }
      let body = "</tr></thead><tbody>";
      for (let row = matrixRow; row < lastRow; row++) {
        const { items, label } = matrix.rows[row];
        const outcome = visible(row) ? (matrix.outcomes[row] === 1 ? "陽性" : "陰性") : "未測定";
        const residual = decoded ? matrix.evidence.residualCounts[row] : -1;
        body += `<tr${row === matrixFocus ? " data-current" : ""}><th scope="row"><button type="button" data-matrix-row="${row}" aria-pressed="${row === matrixFocus}">P${row + 1} ${label}</button></th><td>${outcome}${residual >= 0 ? ` / 候補${residual}` : ""}</td>`;
        const members = new Set(items);
        for (let id = matrixColumn; id < lastColumn; id++) {
          const hit = members.has(id);
          body += `<td${hit ? ' class="hit"' : ""}${id === product ? " data-product" : ""}>${hit ? "1" : "·"}</td>`;
        }
        body += "</tr>";
      }
      const focused = table.contains(document.activeElement) ? document.activeElement.dataset : {};
      table.innerHTML = header + body + "</tbody>";
      if (focused.matrixRow !== undefined) table.querySelector(`[data-matrix-row="${focused.matrixRow}"]`)?.focus({ preventScroll: true });
      if (focused.productId !== undefined) table.querySelector(`[data-product-id="${focused.productId}"]`)?.focus({ preventScroll: true });
    }
    $("prev-matrix-rows").disabled = matrixRow === 0;
    $("next-matrix-rows").disabled = lastRow === matrix.rows.length;
    $("matrix-jump").max = matrix.rows.length;
    if (document.activeElement !== $("matrix-jump")) $("matrix-jump").value = (matrixFocus ?? matrixRow) + 1;
    $("prev-matrix-columns").disabled = matrixColumn === 0;
    $("next-matrix-columns").disabled = lastColumn === config.count;
    $("matrix-window").textContent = `プール ${matrixRow + 1}〜${lastRow} / ${matrix.rows.length}行　製品 ${matrixColumn + 1}〜${lastColumn} / ${integer.format(config.count)}列　1は参加、·は不参加`;
    let reason = "初回プールが終わると、選択した製品の判断根拠を表示します。";
    if (decoded) {
      const { definiteBy, excludedBy, directBy, directVotes, positiveBy, covered } = matrix.evidence;
      const direct = directBy[product];
      const excluded = excludedBy[product];
      const definite = definiteBy[product];
      const positive = positiveBy[product];
      if (direct !== -1) {
        reason = directVotes[product] ? `個別測定行（例 P${direct + 1}）による判定。` : "個別測定行の判定が同数のため保留します。";
      } else if (excluded !== -1) reason = `陰性の P${excluded + 1} に含まれるため除外。`;
      else if (definite !== -1) reason = `陽性の P${definite + 1} で除外後に残る候補がこの製品だけです。`;
      else if (positive !== -1) reason = `陽性の P${positive + 1} に含まれる候補です。個別の判定は追加検査で確かめます。`;
      else reason = covered[product] ? "単独の判定を裏付ける検査が不足しています。" : "製品を含むプールの結果がありません。";
      reason = `製品 ${product + 1} ／ ${reason} 初回判定で保留した製品は ${integer.format(matrix.pending)} 個。`;
    }
    $("matrix-evidence").textContent = reason;
    $("add-verification").hidden = !replay.finished || !result.evaluation.unresolved || config.verify;
  }

  function render(state) {
    const { replay, result, prepared, product, line, matrixFocus } = state;
    const { schedule, evaluation } = result;
    const selectedRow = result.timeline.matrix?.rows[matrixFocus];
    renderDay(state);
    renderLogic(state, selectedRow);
    const truth = replay.finished && $("show-truth").checked ? result.day.truth : null;
    $("truth-legend").hidden = !truth;
    state.boxes = charts.drawLayout($("factory-map"), prepared.layout, replay, {
      line, focus: selectedRow?.items ?? replay.latest?.data.items, truth, product,
    });
    state.timelineScale = charts.drawTimeline($("equipment-chart"), replay, schedule);
    charts.history($("history-chart"), replay, schedule.time);
    $("play-time").textContent = `${decimal.format(replay.time)} 分`;
    $("play-tests").textContent = `${integer.format(replay.tests)} 回`;
    $("play-detected").textContent = `${integer.format(replay.detections)} 個`;
    $("factory-state").textContent = !replay.started
      ? "試料の採取前です。"
      : replay.finished ? `陰性 ${integer.format(evaluation.released)} 個 ／ 不良確定 ${integer.format(evaluation.rejected)} 個 ／ 未確定 ${integer.format(evaluation.unresolved)} 個`
        : `稼働中 ${replay.running.size} 台 ／ 現時点の測定結果 ${integer.format(replay.tests)} 回`;
    $("seek").value = schedule.time ? Math.round(replay.time / schedule.time * 1000) : replay.finished ? 1000 : 0;
    $("seek").setAttribute("aria-valuetext", `${decimal.format(replay.time)}分経過`);
    $("step").disabled = replay.finished;
    $("play").disabled = replay.finished;
    const lot = prepared.layout.lots[prepared.layout.lotAt[product]];
    $("product-evidence").textContent = `製品 ${product + 1} ／ ロット ${lot.label} ／ ${labels[replay.stateOf(product)]}${truth ? truth[product] ? " ／ 実際に不良" : " ／ 実際は良品" : ""}`;
    renderMatrix(state);
  }

  globalThis.GroupTestingReplayView = { initializeLegend, labels, render, rowPage, columnPage };
})(globalThis.GroupTestingAlgorithms, globalThis.GroupTestingCharts);
