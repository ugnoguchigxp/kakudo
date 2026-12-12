(() => {
  "use strict";

  globalThis.renderFlowView = function renderFlowView(sc) {
    const { escapeHtml, renderPanel } = globalThis.SemanticUI;
    const panel = document.getElementById("panel-flow");

    if (sc.flow_mode === "single_if_plans") {
      const plans = sc.comparison?.plans || [];
      let activeArch = "master_lookup";
      let activeStepIdx = 0;
      let activeFault = "none";

      function renderSingleIf() {
        const plan = plans.find((p) => p.flow.architecture === activeArch) || plans[0];
        const steps = plan.flow.steps;
        const execList = (sc.plan_executions?.[activeArch] || []).filter(e => e.design_id===plan.flow.design_id);
        if (!execList.length) {
          renderPanel(panel,'<p>この設計の実行記録がありません。</p>');
          return;
        }
        const exec = execList.find((e) => e.scenario === activeFault) || execList[0];

        const nodeW = 190;
        const gapX = 36;
        const svgW = Math.max(760, steps.length * (nodeW + gapX) + 40);
        const svgH = 170;

        const nodesSvg = steps
          .map((st, idx) => {
            const x = 20 + idx * (nodeW + gapX);
            const y = 48;
            const isCurr = idx === activeStepIdx;
            const fill = isCurr ? "#e8f3ed" : st.access_mode === "write" ? "#fff6e5" : "#fff";
            const stroke = isCurr ? "#175e4b" : st.access_mode === "write" ? "#c27a00" : "#8da69c";
            const arrow =
              idx < steps.length - 1
                ? `<line x1="${x + nodeW}" y1="${y + 34}" x2="${x + nodeW + gapX - 4}" y2="${y + 34}" stroke="#4c635d" stroke-width="2" />
                   <polygon points="${x + nodeW + gapX - 4},${y + 30} ${x + nodeW + gapX + 2},${y + 34} ${x + nodeW + gapX - 4},${y + 38}" fill="#4c635d" />`
                : "";
            return `${arrow}
              <g class="mapping-node flow-step-node" data-step="${idx}">
                <rect x="${x}" y="${y}" width="${nodeW}" height="68" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${isCurr ? 2.4 : 1.3}" />
                <text x="${x + 10}" y="${y + 20}" font-size="11" font-weight="700" fill="#192e2a">${idx + 1}. ${escapeHtml(st.api_id)}</text>
                <text x="${x + 10}" y="${y + 38}" font-size="10.5" fill="#4c635d">${escapeHtml(st.method)} (${st.idempotent ? "冪等" : "非冪等"})</text>
                <text x="${x + 10}" y="${y + 54}" font-size="10.5" fill="#175e4b">${st.estimated_latency_ms} ms${st.cache_ttl_sec ? ` · TTL ${st.cache_ttl_sec}s` : ""}</text>
              </g>`;
          })
          .join("");

        renderPanel(panel, `
          <div class="panel-card">
            <h2>IF連携フロー DAG &amp; トポロジカル実行順序（片方向 A→B）</h2>
            <div class="control-row">
              <label>設計アーキテクチャ:
                <select id="flow-arch-select">
                  ${plans.map((p) => `<option value="${escapeHtml(p.flow.architecture)}" ${p.flow.architecture === activeArch ? "selected" : ""}>${escapeHtml(p.metrics.label)}</option>`).join("")}
                </select>
              </label>
              <button type="button" class="demo-btn" id="flow-prev-step">◀ 前ステップ</button>
              <button type="button" class="demo-btn primary" id="flow-next-step">次ステップ ▶</button>
              <span>ステップ ${Math.min(activeStepIdx + 1, steps.length)} / ${steps.length}</span>
            </div>
            <div class="mapping-svg-wrap" tabindex="0">
              <svg viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" aria-label="API実行フローDAG">
                ${nodesSvg}
              </svg>
            </div>
            <p class="hint" style="margin-top:8px">設計ID ${escapeHtml(plan.flow.design_id.slice(0,12))} · プランナー: <code>${escapeHtml(plan.flow.planner_algorithm)}</code> · 実行可能: <strong>${plan.flow.executable ? "Yes" : "No"}</strong></p>
          </div>

          <div class="panel-card">
            <p>設計見積　${plan.metrics.api_call_count}手順 / ${plan.metrics.estimated_latency_ms} ms（事前同期を除く）</p>
            <p>仮想実行　${exec.steps.reduce((sum,s)=>sum+s.attempts,0)}回 / ${exec.steps.reduce((sum,s)=>sum+s.latency_ms,0)} ms（明細別の照合・再試行・事前同期を含む）</p>
            <p class="hint">仮想時間は台帳とAPI仕様に基づく試算です。本番の実測値は未取得です。</p>
            <h2>仮想APIシミュレーター ステップ実行・異常系テスト (12シナリオ)</h2>
            <div class="control-row">
              <label>実行シナリオ / 障害注入:
                <select id="fault-scenario-select">
                  ${execList.map((f) => `<option value="${escapeHtml(f.scenario)}" ${f.scenario === activeFault ? "selected" : ""}>${f.scenario === "none" ? "正常系 (ORD-2026-0001 BOX→PCS換算・登録)" : `異常系: ${escapeHtml(f.scenario)}`} (${f.success ? "成功/回復" : "エラー検出"})</option>`).join("")}
                </select>
              </label>
              <span class="badge ${exec.success ? "badge-proven" : "badge-counter"}">${exec.success ? "連携成功" : "障害・制約エラー検出"}</span>
            </div>
            ${exec.error ? `<p class="badge badge-counter" style="display:block;border-radius:8px;padding:8px 12px">${escapeHtml(exec.error)}</p>` : ""}
            <div class="split-grid">
              <div>
                <h3>実行トレース (${exec.steps.length} API呼出)</h3>
                ${exec.steps
                  .map(
                    (s, i) => `<div class="step-card ${i === activeStepIdx ? "active" : ""}">
                      <strong>${i + 1}. ${escapeHtml(s.method)} ${escapeHtml(s.path)}</strong> (HTTP ${s.status_code}, 試行 ${s.attempts}回, ${s.latency_ms}ms)
                      <pre class="code-block">${escapeHtml(JSON.stringify({ request: s.request_payload, response: s.response_payload }, null, 2))}</pre>
                    </div>`
                  )
                  .join("")}
              </div>
              <div>
                <h3>業務データ状態整合性検証 (Post-State Assertions)</h3>
                <table class="data-table">
                  <thead><tr><th>検証項目</th><th>結果</th><th>期待値</th><th>実測値</th></tr></thead>
                  <tbody>
                    ${(exec.state_assertions || [])
                      .map(
                        (a) => `<tr>
                          <td>${escapeHtml(a.name)}</td>
                          <td><span class="badge ${a.passed ? "badge-proven" : "badge-counter"}">${a.passed ? "PASS" : "FAIL"}</span></td>
                          <td>${escapeHtml(a.expected)}</td>
                          <td>${escapeHtml(a.actual)}</td>
                        </tr>`
                      )
                      .join("") || '<tr><td colspan="4">エラー発生のため書き込み前停止（不整合データ未登録）</td></tr>'}
                  </tbody>
                </table>
                <h3>変換後 WMS リクエストペイロード</h3>
                <pre class="code-block">${escapeHtml(JSON.stringify(exec.transformed_payload, null, 2))}</pre>
              </div>
            </div>
          </div>
        `);

        document.getElementById("flow-arch-select").addEventListener("change", (e) => {
          activeArch = e.target.value;
          activeStepIdx = 0;
          renderSingleIf();
        });
        document.getElementById("fault-scenario-select").addEventListener("change", (e) => {
          activeFault = e.target.value;
          activeStepIdx = 0;
          renderSingleIf();
        });
        document.getElementById("flow-prev-step").addEventListener("click", () => {
          activeStepIdx = Math.max(0, activeStepIdx - 1);
          renderSingleIf();
        });
        document.getElementById("flow-next-step").addEventListener("click", () => {
          activeStepIdx = Math.min(steps.length - 1, activeStepIdx + 1);
          renderSingleIf();
        });
        panel.querySelectorAll(".flow-step-node").forEach((el) => {
          el.addEventListener("click", () => {
            activeStepIdx = Number(el.dataset.step);
            renderSingleIf();
          });
        });
      }

      renderSingleIf();
      return;
    }

    // Hub + Outbox Flow View (bidirectional or four_system)
    const report = sc.comparison?.report;
    const topologies = report?.topologies || [];
    const execList = sc.executions || [];
    let activeTopo = report?.recommended_topology || "canonical_hub_outbox";
    let activeScenario = execList[0]?.scenario || "none";

    function renderHubOutbox() {
      const currentTopo = topologies.find((t) => t.topology === activeTopo) || topologies[0];
      const currentExec = execList.find((e) => e.scenario === activeScenario) || execList[0];
      const snaps = currentExec?.db_snapshots || {};
      const option = report.cost_comparison.options.find(o=>o.id===activeTopo);
      const matches = option?.design_id===currentExec?.design_id;

      renderPanel(panel, `
        <div class="panel-card">
          <h2>トポロジ別 連携経路・中間DB Outbox フロー (${escapeHtml(sc.title)})</h2>
          <div class="control-row">
            ${topologies
              .map(
                (t) => `<button type="button" class="chip-btn ${t.topology === activeTopo ? "active" : ""}" data-flow-topo="${escapeHtml(t.topology)}">${escapeHtml(t.metrics.label)}</button>`
              )
              .join("")}
          </div>
          <p><strong>必須充足率:</strong> ${currentTopo.metrics.required_coverage_pct}% · <strong>接続数:</strong> ${currentTopo.metrics.external_connections} · <strong>共有変換表:</strong> ${currentTopo.selected_tables.length}表 · <strong>推定遅延:</strong> ${currentTopo.metrics.estimated_e2e_latency_ms}ms · <span class="badge badge-proven">Z3: ${escapeHtml(currentTopo.optimality_proof)}</span></p>
          <div class="split-grid">
            ${(currentTopo.links || [])
              .map(
                (l) => `<div class="step-card">
                  <strong>${escapeHtml(l.label)}</strong> <span class="badge ${l.missing_required_fields.length ? "badge-gap" : "badge-proven"}">${l.covered_required}/${l.total_required}</span>
                  <br><small>API: <code>${escapeHtml(l.used_apis.join(", ") || "-")}</code></small>
                  <br><small>変換表: <code>${escapeHtml(l.used_conversion_tables.join(", ") || "-")}</code></small>
                  <br><small>中間DB: <code>${escapeHtml(l.used_staging_tables.join(", ") || "-")}</code></small>
                </div>`
              )
              .join("")}
          </div>
        </div>

        ${!matches ? '<div class="panel-card">この構成の実行記録はありません。採用保留です。</div>' : `
        <div class="panel-card">
          <h2>SQLite 中間DB・変換テーブル・Outbox ファンアウト仮想実行</h2>
          <div class="control-row">
            <label for="hub-scenario-select"><strong>分散実行シナリオ:</strong></label>
            <select id="hub-scenario-select">
              ${execList
                .map(
                  (ex) => `<option value="${escapeHtml(ex.scenario)}" ${ex.scenario === currentExec.scenario ? "selected" : ""}>${escapeHtml(({partial_shipment_roundtrip: "分納初回 · 43個出荷、残り5個", partial_shipment_completion: "分納完了 · 43個＋5個を出荷"})[ex.scenario] || ex.scenario)} (${ex.success ? "連携・ガード成功" : "DLQ/ドリフト検知"})</option>`
                )
                .join("")}
            </select>
            <span class="badge ${currentExec.success ? "badge-proven" : "badge-counter"}">${currentExec.success ? "SUCCESS" : "DLQ / GUARD STOPPED"}</span>
            ${currentExec.outbound_id ? `<span class="badge badge-lookup">WMS: ${escapeHtml(currentExec.outbound_id)}</span>` : ""}
            ${currentExec.waybill_no ? `<span class="badge badge-lookup">送り状: ${escapeHtml(currentExec.waybill_no)}</span>` : ""}
            ${currentExec.journal_no ? `<span class="badge badge-lookup">仕訳: ${escapeHtml(currentExec.journal_no)}</span>` : ""}
          </div>
          ${currentExec.error ? `<p class="badge badge-counter" style="display:block;border-radius:8px;padding:8px 12px">${escapeHtml(currentExec.error)}</p>` : ""}

          <div class="split-grid">
            <div>
              <h3>ステップ実行タイムライン (${(currentExec.steps || []).length}工程)</h3>
              <table class="data-table">
                <thead><tr><th>#</th><th>工程</th><th>実行主体 → 先</th><th>状態</th><th>変換表</th><th>内容</th></tr></thead>
                <tbody>
                  ${(currentExec.steps || [])
                    .map(
                      (st) => `<tr>
                        <td>${st.step_no}</td>
                        <td><code>${escapeHtml(st.stage)}</code></td>
                        <td><code>${escapeHtml(st.actor)}</code> → <code>${escapeHtml(st.target)}</code></td>
                        <td><span class="badge ${st.status === "OK" || st.status === "RETRY_SUCCEEDED" ? "badge-proven" : st.status === "BLOCKED_GUARD" || st.status === "DELAYED_REORDERED" ? "badge-confirm" : "badge-counter"}">${escapeHtml(st.status)}</span></td>
                        <td><code>${escapeHtml(st.conversion_table_used || "-")}</code></td>
                        <td>${escapeHtml(st.detail)}</td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
            <div>
              <h3>事後整合性アサーション &amp; SQLite 中間DB実テーブル状態</h3>
              <table class="data-table" style="margin-bottom:12px">
                <thead><tr><th>検証項目</th><th>状態</th><th>期待値</th><th>実測値</th></tr></thead>
                <tbody>
                  ${(currentExec.state_assertions || [])
                    .map(
                      (a) => `<tr>
                        <td>${escapeHtml(a.name)}</td>
                        <td><span class="badge ${a.passed ? "badge-proven" : "badge-counter"}">${a.passed ? "PASS" : "FAIL"}</span></td>
                        <td>${escapeHtml(a.expected)}</td>
                        <td>${escapeHtml(a.actual)}</td>
                      </tr>`
                    )
                    .join("") || '<tr><td colspan="4">アサーションなし</td></tr>'}
                </tbody>
              </table>
              ${Object.entries(snaps)
                .map(
                  ([tblName, rows]) => `<details class="step-card" ${tblName === "outbox_events" || tblName === "dead_letter_queue" ? "open" : ""}>
                    <summary><strong>sqlite: ${escapeHtml(tblName)}</strong> (${rows.length}行)</summary>
                    <pre class="code-block">${escapeHtml(JSON.stringify(rows, null, 2))}</pre>
                  </details>`
                )
                .join("")}
            </div>
          </div>
        </div>
          <details><summary>接続別の候補IDと送信値</summary><pre class="code-block">${escapeHtml(JSON.stringify({design_id:currentExec.design_id,field_trace:currentExec.field_trace,requests:currentExec.requests},null,2))}</pre></details>
        `}
      `);

      panel.querySelectorAll("[data-flow-topo]").forEach((btn) =>
        btn.addEventListener("click", () => {
          activeTopo = btn.dataset.flowTopo;
          renderHubOutbox();
        })
      );
      document.getElementById("hub-scenario-select")?.addEventListener("change", (e) => {
        activeScenario = e.target.value;
        renderHubOutbox();
      });
    }

    renderHubOutbox();
  };
})();
