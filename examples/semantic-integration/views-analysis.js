(() => {
  "use strict";

  globalThis.renderAnalysisViews = function renderAnalysisViews(sc) {
    const { data, ledger, escapeHtml, fitBadgeClass, renderPanel } = globalThis.SemanticUI;

    // 1. Z3 Verification + Fit & Gap panel
    const verifyPanel = document.getElementById("panel-verify");
    const topoLinksMap = sc.topology_links || {};
    const verifyTopoKeys = Object.keys(topoLinksMap);
    const verifyTopos = sc.comparison?.report?.topologies || [];
    let activeVerifyTopo = verifyTopoKeys.length > 1
      ? (sc.comparison?.report?.recommended_topology && topoLinksMap[sc.comparison.report.recommended_topology]
          ? sc.comparison.report.recommended_topology
          : verifyTopoKeys[0])
      : (verifyTopoKeys[0] || "direct_mesh");
    const z3Proofs = sc.verification?.proofs || [];

    function renderVerify() {
      const vLinks = (topoLinksMap[activeVerifyTopo] && topoLinksMap[activeVerifyTopo].length)
        ? topoLinksMap[activeVerifyTopo]
        : (sc.links || []);
      const cats = [
        "Direct Fit", "Transform Fit", "Lookup Fit", "Composite Fit",
        "Conditional Fit", "Assumption Required", "Confirmation Required", "Gap", "Conflict",
      ];
      const fgCounts = Object.fromEntries(cats.map((c) => [c, 0]));
      const allFgItems = [];
      for (const l of vLinks) {
        for (const item of l.fit_gap_items || []) {
          if (item.category in fgCounts) fgCounts[item.category] += 1;
          allFgItems.push({ ...item, _link_label: l.label });
        }
      }
      const topoChips = verifyTopoKeys.length > 1
        ? `<div class="control-row" style="margin-bottom:8px">
            <strong>Fit &amp; Gap 対象トポロジ:</strong>
            ${verifyTopoKeys
              .map((tk) => {
                const tInfo = verifyTopos.find((t) => t.topology === tk);
                const tLabel = tInfo?.metrics?.label || tk;
                const reqPct = tInfo?.metrics?.required_coverage_pct;
                return `<button type="button" class="chip-btn ${tk === activeVerifyTopo ? "active" : ""}" data-verify-topo="${escapeHtml(tk)}">${escapeHtml(tLabel)}${reqPct != null ? ` (必須 ${reqPct}%)` : ""}</button>`;
              })
              .join("")}
          </div>`
        : "";

      renderPanel(verifyPanel, `
        <div class="panel-card">
          <h2>Fit &amp; Gap 9区分分析 (${escapeHtml(sc.title)})</h2>
          ${topoChips}
          <div class="control-row">
            ${Object.entries(fgCounts)
              .map(([cat, cnt]) => `<span class="badge ${fitBadgeClass(cat)}">${escapeHtml(cat)}: ${cnt}</span>`)
              .join("")}
          </div>
          <table class="data-table">
            <thead><tr>${vLinks.length > 1 ? "<th>連携リンク</th>" : ""}<th>項目名</th><th>必須</th><th>Fit &amp; Gap区分</th><th>不足情報・確認事項 / 根拠</th><th>必要アクション</th></tr></thead>
            <tbody>
              ${allFgItems
                .map(
                  (item) => `<tr>
                    ${vLinks.length > 1 ? `<td><small>${escapeHtml(item._link_label)}</small></td>` : ""}
                    <td><code>${escapeHtml(item.field_name)}</code></td>
                    <td>${item.required ? "必須" : "任意"}</td>
                    <td><span class="badge ${fitBadgeClass(item.category)}">${escapeHtml(item.category)}</span></td>
                    <td>${escapeHtml((item.missing_info || []).join("; ") || item.rationale)}</td>
                    <td>${escapeHtml((item.required_actions || []).join("; ") || "-")}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>

        <div class="panel-card">
          <h2>Z3 SMT 形式検証結果 (${z3Proofs.length}性質)</h2>
          <p>PROVEN（定義モデル内で証明済）/ COUNTEREXAMPLE（具体的反例を検出）/ UNKNOWN / NOT_MODELED を厳密に区別します。</p>
          <table class="data-table">
            <thead><tr><th>検証性質</th><th>状態</th><th>対象スコープ</th><th>前提条件</th><th>反例 / 詳細</th><th>求解時間</th></tr></thead>
            <tbody>
              ${z3Proofs
                .map((p) => {
                  const cls = p.status === "PROVEN" ? "badge-proven" : p.status === "COUNTEREXAMPLE" ? "badge-counter" : "badge-notmodeled";
                  return `<tr>
                    <td><code>${escapeHtml(p.property_name)}</code></td>
                    <td><span class="badge ${cls}">${escapeHtml(p.status)}</span></td>
                    <td>${escapeHtml(p.scope)}</td>
                    <td>${escapeHtml((p.assumptions || []).join("; "))}</td>
                    <td>${p.counterexample ? `<code>${escapeHtml(JSON.stringify(p.counterexample))}</code><br>${escapeHtml(p.violation_detail || "")}` : escapeHtml(p.violation_detail || "-")}</td>
                    <td>${Number(p.solver_time_ms || 0).toFixed(2)} ms</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      `);

      verifyPanel.querySelectorAll("[data-verify-topo]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeVerifyTopo = btn.dataset.verifyTopo;
          renderVerify();
        });
      });
    }
    renderVerify();

    // 2. Plans A-E (for unidirectional) OR Multi-System Topologies + Scaling (for bidirectional / four_system)
    const plansPanel = document.getElementById("panel-plans");
    const comp = sc.comparison || {};
    if (comp.kind === "plans_a_to_e") {
      const plans = comp.plans || [];
      const paretoW = 540;
      const paretoH = 260;
      const maxLat = Math.max(...plans.map((p) => p.metrics.estimated_latency_ms), 250);
      const paretoPts = plans
        .map((p) => {
          const m = p.metrics;
          const cx = 56 + (m.estimated_latency_ms / maxLat) * (paretoW - 110);
          const cy = paretoH - 38 - (m.completeness / 100) * (paretoH - 72);
          return `<g>
            <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${m.pareto_optimal ? 9 : 6}" fill="${m.pareto_optimal ? "#175e4b" : "#8da69c"}" stroke="#fff" stroke-width="2" />
            <text x="${(cx + 10).toFixed(1)}" y="${(cy + 4).toFixed(1)}" font-size="11" fill="#192e2a">${escapeHtml(m.label.split("：")[0])} (${m.completeness}% / ${m.estimated_latency_ms}ms)</text>
          </g>`;
        })
        .join("");

      const bench = comp.benchmark;
      const benchRows = bench ? bench.pipelines : [];
      const ablationRows = bench ? bench.template_ablation : [];
      const optProof = sc.status_summary?.optimality_proof || "UNKNOWN";
      const cpsatPareto = Array.isArray(comp.cpsat_pareto) ? comp.cpsat_pareto : [];

      renderPanel(plansPanel, `
        <div class="panel-card">
          <h2>複数IF設計候補比較（案A〜案E・パレート最適フロント）</h2>
          <div class="control-row" style="margin-bottom:8px">
            <span class="badge ${optProof === "PROVEN_OPTIMAL" ? "badge-proven" : "badge-counter"}">CP-SAT + Z3最適性証明: ${escapeHtml(optProof)}</span>
          </div>
          <div class="split-grid">
            <div class="mapping-svg-wrap">
              <svg viewBox="0 0 ${paretoW} ${paretoH}" class="chart-svg" aria-label="設計候補パレートフロント">
                <line x1="50" y1="${paretoH - 36}" x2="${paretoW - 20}" y2="${paretoH - 36}" stroke="#4c635d" />
                <line x1="50" y1="20" x2="50" y2="${paretoH - 36}" stroke="#4c635d" />
                <text x="${paretoW / 2 - 40}" y="${paretoH - 10}" font-size="11" fill="#4c635d">推定処理時間 (ms) →</text>
                <text x="12" y="16" font-size="11" fill="#4c635d">完全性(%)</text>
                ${paretoPts}
              </svg>
            </div>
            <div>
              <p><strong>パレート最適案:</strong> ${plans.filter((p) => p.metrics.pareto_optimal).map((p) => escapeHtml(p.metrics.label)).join(" / ")}</p>
              <ul>
                ${plans.map((p) => `<li><strong>${escapeHtml(p.metrics.label)}</strong>: ${escapeHtml(p.metrics.tradeoff_note)}</li>`).join("")}
              </ul>
            </div>
          </div>
          <table class="data-table" style="margin-top:12px">
            <thead>
              <tr><th>設計案</th><th>完全性</th><th>複雑度</th><th>API回数</th><th>遅延(ms)</th><th>追加インフラ</th><th>鮮度リスク</th><th>変更耐性</th><th>保守工数</th><th>Pareto</th></tr>
            </thead>
            <tbody>
              ${plans
                .map(({ metrics: m }) => `<tr>
                  <td><strong>${escapeHtml(m.label)}</strong></td>
                  <td>${m.completeness.toFixed(1)}%</td>
                  <td>${m.transform_complexity}</td>
                  <td>${m.api_call_count}</td>
                  <td>${m.estimated_latency_ms}</td>
                  <td>${escapeHtml(m.extra_infra)}</td>
                  <td>${m.cache_staleness_risk.toFixed(0)}</td>
                  <td>${m.change_resilience.toFixed(0)}</td>
                  <td>${m.impl_maintenance_cost_hours.toFixed(1)}h</td>
                  <td>${m.pareto_optimal ? '<span class="badge badge-proven">最適</span>' : "-"}</td>
                </tr>`)
                .join("")}
            </tbody>
          </table>
          ${cpsatPareto.length ? `
            <h3 style="margin-top:16px">ε-制約法 CP-SAT パレートフロント（API上限予算 vs カバー項目数）</h3>
            <table class="data-table">
              <thead><tr><th>API上限予算</th><th>使用API数</th><th>カバー項目数</th><th>必須項目カバー</th><th>目的関数値</th><th>Z3最適性証明</th><th>使用API一覧</th></tr></thead>
              <tbody>
                ${cpsatPareto
                  .map((pt) => `<tr>
                    <td>${pt.max_api_budget}</td>
                    <td>${pt.api_count}</td>
                    <td>${pt.covered_fields}</td>
                    <td>${pt.required_covered}</td>
                    <td>${pt.objective_value}</td>
                    <td><span class="badge ${pt.optimality_proof === "PROVEN_OPTIMAL" ? "badge-proven" : "badge-counter"}">${escapeHtml(pt.optimality_proof)}</span></td>
                    <td><code>${escapeHtml((pt.used_apis || []).join(", "))}</code></td>
                  </tr>`)
                  .join("")}
              </tbody>
            </table>` : ""}
        </div>

        <div class="panel-card">
          <h2>10方式アルゴリズム比較ベンチマーク &amp; セマンティック文書アブレーション</h2>
          ${benchRows.length ? `
            <div class="table-scroll" tabindex="0">
              <table class="data-table">
                <thead>
                  <tr><th>方式</th><th>Recall@${bench.k}</th><th>MRR</th><th>nDCG@${bench.k}</th><th>Precision</th><th>Recall</th><th>F1</th><th>制約適合</th><th>Z3証明率</th><th>実行成功</th><th>Emb/Rerank時間</th></tr>
                </thead>
                <tbody>
                  ${benchRows
                    .map((r) => `<tr>
                      <td><strong>${escapeHtml(r.label)}</strong></td>
                      <td>${(r.recall_at_k * 100).toFixed(1)}%</td>
                      <td>${r.mrr.toFixed(3)}</td>
                      <td>${r.ndcg_at_k.toFixed(3)}</td>
                      <td>${(r.precision * 100).toFixed(1)}%</td>
                      <td>${(r.recall * 100).toFixed(1)}%</td>
                      <td><strong>${r.f1.toFixed(3)}</strong></td>
                      <td>${(r.constraint_satisfaction_rate * 100).toFixed(0)}%</td>
                      <td>${(r.z3_proof_rate * 100).toFixed(0)}%</td>
                      <td>${(r.execution_success_rate * 100).toFixed(0)}%</td>
                      <td>${r.embedding_ms.toFixed(1)} / ${r.reranker_ms.toFixed(1)} ms</td>
                    </tr>`)
                    .join("")}
                </tbody>
              </table>
            </div>
            <h3>セマンティック文書構成による検索精度変化 (Ablation)</h3>
            <table class="data-table">
              <thead><tr><th>文書テンプレート</th><th>Recall@${bench.k}</th><th>MRR</th><th>nDCG@${bench.k}</th><th>Embedding時間</th><th>Reranker時間</th></tr></thead>
              <tbody>
                ${ablationRows
                  .map((a) => `<tr>
                    <td><code>${escapeHtml(a.template)}</code></td>
                    <td>${(a.recall_at_k * 100).toFixed(1)}%</td>
                    <td>${a.mrr.toFixed(3)}</td>
                    <td>${a.ndcg_at_k.toFixed(3)}</td>
                    <td>${a.embedding_ms.toFixed(1)} ms</td>
                    <td>${a.reranker_ms.toFixed(1)} ms</td>
                  </tr>`)
                  .join("")}
              </tbody>
            </table>
          ` : "<p>ベンチマーク結果はありません。</p>"}
        </div>
      `);
    } else {
      const report = comp.report || {};
      const topologies = report.topologies || [];
      const strictHub = report.strict_hub_result;
      const scaling = report.scaling_curve || [];
      renderPanel(plansPanel, `
        <div class="panel-card">
          <h2>トポロジ比較最適化 (${escapeHtml(sc.title)})</h2>
          <p>Point-to-Point (<code>direct_mesh</code>) と 中間DB＋共有変換テーブル＋Outbox (<code>canonical_hub_outbox</code> / <code>hybrid_hub</code>) を CP-SAT + Z3 最適性証明で比較しています。</p>
          <p><strong>Strict ガバナンス比較（未承認・新設テーブル禁止時）:</strong> <code>${escapeHtml(strictHub?.status || "-")}</code> (必須充足 ${strictHub?.metrics?.required_coverage_pct ?? 0}% vs 新設テーブル承認時 ${topologies.find((t) => t.topology === "canonical_hub_outbox")?.metrics?.required_coverage_pct ?? 0}%)</p>
          <table class="data-table">
            <thead><tr><th>トポロジ</th><th>Z3最適性証明</th><th>必須充足率</th><th>外部接続数</th><th>API数</th><th>変換表</th><th>構築(h)</th><th>変更耐性</th><th>障害隔離</th><th>Pareto</th></tr></thead>
            <tbody>
              ${topologies
                .map(
                  ({ metrics: m, optimality_proof, solve_time_ms }) => `<tr>
                    <td><strong>${escapeHtml(m.label)}</strong><br><small>${escapeHtml(m.tradeoff_note)}</small></td>
                    <td><span class="badge ${optimality_proof === "PROVEN_OPTIMAL" ? "badge-proven" : "badge-counter"}">${escapeHtml(optimality_proof)}</span><br><small>${solve_time_ms.toFixed(1)}ms</small></td>
                    <td><strong>${m.required_coverage_pct.toFixed(1)}%</strong></td>
                    <td>${m.external_connections}</td>
                    <td>${m.total_api_calls}</td>
                    <td>${m.shared_tables_used}表 (新設${m.proposed_tables_needed})</td>
                    <td>${m.setup_cost_hours.toFixed(1)}h</td>
                    <td>${m.change_resilience.toFixed(0)}</td>
                    <td>影響範囲 ${m.failure_blast_radius.toFixed(0)}%</td>
                    <td>${m.pareto_optimal ? '<span class="badge badge-proven">最適</span>' : "-"}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>

        <div class="panel-card">
          <h2>システム増加時の拡張性スケーリング分析 (O(N²) Direct vs O(N) Hub+Outbox)</h2>
          <table class="data-table">
            <thead><tr><th>システム数 N</th><th>Direct Mesh 辺数</th><th>Hub+Outbox 辺数</th><th>Direct 工数</th><th>Hub 工数</th><th>CP-SAT推奨構成</th></tr></thead>
            <tbody>
              ${scaling
                .map(
                  (s) => `<tr>
                    <td>${s.system_count}システム</td>
                    <td>${s.direct_mesh_edges}</td>
                    <td>${s.hub_outbox_edges}</td>
                    <td>${s.direct_mesh_cost_hours}h</td>
                    <td>${s.hub_outbox_cost_hours}h</td>
                    <td><span class="badge ${s.recommended_topology === "canonical_hub_outbox" ? "badge-proven" : "badge-lookup"}">${escapeHtml(s.recommended_topology)}</span></td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `);
    }

    // 3. Evolution + Assumption Ledger + Export panel
    const evoPanel = document.getElementById("panel-evolution");
    const evo = sc.evolution || data.evolution;
    let qConfirmed = false;

    function renderEvo() {
      const qs = ledger ? ledger.questions : [];
      const tableQuestions = sc.comparison?.report?.ledger_questions || [];
      const pendingCount = tableQuestions.length + qs.length;
      renderPanel(evoPanel, `
        <div class="panel-card">
          <h2>API仕様変更シミュレーション (NovaWMS v${escapeHtml(evo.old_version)} → v${escapeHtml(evo.new_version)})</h2>
          <p>維持された既存マッピング: <strong>${evo.preserved_mapping_count}件</strong> / 影響IF: <code>${escapeHtml(evo.affected_interfaces.join(", "))}</code> / 再検証制約: <code>${escapeHtml(evo.reverify_constraints.join(", "))}</code> / 再最適化状態: <strong>${escapeHtml(evo.reoptimized_status)}</strong></p>
          ${sc.scenario_id !== "unidirectional" ? `<p class="hint"><strong>中間DB構成の利点:</strong> Canonical Staging DB が v2.1 の項目改名・構造変更・意味変更を吸収し、他のシステム（${sc.system_keys.map((k) => k.toUpperCase()).join("/")}）への波及を遮断します。</p>` : ""}
          <table class="data-table">
            <thead><tr><th>変更種別</th><th>API</th><th>旧パス</th><th>新パス</th><th>重要度</th><th>影響詳細</th></tr></thead>
            <tbody>
              ${evo.changes
                .map(
                  (c) => `<tr>
                    <td><code>${escapeHtml(c.change_kind)}</code></td>
                    <td><code>${escapeHtml(c.api_id)}</code></td>
                    <td><code>${escapeHtml(c.old_path || "-")}</code></td>
                    <td><code>${escapeHtml(c.new_path || "-")}</code></td>
                    <td><span class="badge ${c.severity === "breaking" ? "badge-gap" : "badge-confirm"}">${escapeHtml(c.severity)}</span></td>
                    <td>${escapeHtml(c.detail)}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>

        <div class="panel-card" id="tab-ledger">
          <h2>仮定台帳 (ledger.yaml) と未承認変換表・仮定解決時の部分再評価</h2>
          <div class="control-row">
            <label><input type="checkbox" id="toggle-q001" ${qConfirmed ? "checked" : ""}> <strong>未確認事項・新設変換テーブル (${pendingCount}件) を承認済みとして扱う</strong></label>
            <span class="badge ${qConfirmed ? "badge-proven" : "badge-confirm"}">設計確定状態: ${qConfirmed ? `ADOPTABLE (部分再評価により ${pendingCount}件確定)` : `NEEDS_CONFIRMATION (確認待ち ${pendingCount}件)`}</span>
          </div>
          ${tableQuestions.length ? `
            <h3>本シナリオで選出された新設変換テーブルの確認事項 (${tableQuestions.length}件)</h3>
            <ul>
              ${tableQuestions.map((tq) => `<li><code>${escapeHtml(tq.table_id)}</code> (${escapeHtml(tq.owner)} · ${tq.setup_cost_hours}h): ${escapeHtml(tq.question)}</li>`).join("")}
            </ul>
          ` : ""}
          ${qs.length ? `
            <h3>単一IF仮定台帳の未確認事項</h3>
            <ul>
              ${qs.map((q) => `<li><strong>${escapeHtml(q.id)}</strong> (${escapeHtml(q.contact)}): ${escapeHtml(q.question)} <br><small>未確認時: ${escapeHtml(q.fallback)}</small></li>`).join("")}
            </ul>
          ` : ""}
          <table class="data-table">
            <thead><tr><th>ID</th><th>種別</th><th>状態</th><th>内容</th><th>依存関係</th></tr></thead>
            <tbody>
              ${(ledger ? ledger.entries : [])
                .map(
                  (e) => `<tr>
                    <td><code>${escapeHtml(e.id)}</code></td>
                    <td>${escapeHtml(e.kind)}</td>
                    <td>${escapeHtml(e.status)}</td>
                    <td>${escapeHtml(e.statement)}</td>
                    <td><code>${escapeHtml((e.dependsOn || []).join(", ") || "-")}</code></td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>

        <div class="panel-card">
          <h2>成果物エクスポート (LLM不要で再実行可能)</h2>
          <p>選択中シナリオ (<code>${escapeHtml(sc.scenario_id)}</code>) または全体成果物をダウンロードできます（CLI実行時は <code>examples/semantic-integration/artifacts/</code> にも出力済み）。</p>
          <div class="control-row">
            <button type="button" class="demo-btn primary" id="dl-scenario-json">${escapeHtml(sc.scenario_id)}-design.json を保存</button>
            <button type="button" class="demo-btn" id="dl-csv">field-mappings.csv を保存</button>
            <button type="button" class="demo-btn" id="dl-md">integration-report.md を保存</button>
          </div>
        </div>
      `);

      document.getElementById("toggle-q001").addEventListener("change", (ev) => {
        qConfirmed = ev.target.checked;
        renderEvo();
      });

      function triggerDownload(filename, content, mime) {
        const blob = new Blob([content], { type: mime });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
      }

      document.getElementById("dl-scenario-json").addEventListener("click", () => {
        triggerDownload(`${sc.scenario_id}-design.json`, JSON.stringify(sc, null, 2), "application/json");
      });
      document.getElementById("dl-csv").addEventListener("click", () => {
        const rows = [["link_id", "target_field_id", "op", "sources", "required_apis", "rationale"]];
        for (const ln of sc.links || []) {
          for (const [k, v] of Object.entries(ln.selected_mappings || {})) {
            rows.push([
              ln.link_id,
              k,
              v.dsl.op,
              (v.source_field_ids || []).join("|"),
              (v.required_apis || []).join("|"),
              v.rationale,
            ]);
          }
        }
        const csv = rows.map((r) => r.map((x) => `"${String(x).replaceAll('"', '""')}"`).join(",")).join("\n");
        triggerDownload(`${sc.scenario_id}-mappings.csv`, csv, "text/csv");
      });
      document.getElementById("dl-md").addEventListener("click", () => {
        const topos = sc.comparison?.report?.topologies || [];
        const topoLines = topos.length
          ? [
              "",
              "## トポロジ比較",
              ...topos.map(
                (t) =>
                  `- ${t.metrics.label}: 必須充足 ${t.metrics.required_coverage_pct}% / 外部接続 ${t.metrics.external_connections} / ${t.optimality_proof}`
              ),
            ]
          : [];
        const md = [
          `# ${sc.title}`,
          "",
          `- 必須充足率: ${sc.status_summary?.required_coverage_pct}%`,
          `- Z3: PROVEN=${sc.verification?.counts?.PROVEN}, COUNTEREXAMPLE=${sc.verification?.counts?.COUNTEREXAMPLE}`,
          `- リンク数: ${(sc.links || []).length}`,
          ...topoLines,
        ].join("\n");
        triggerDownload(`${sc.scenario_id}-report.md`, md, "text/markdown");
      });
    }

    renderEvo();
  };
})();
