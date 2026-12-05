(() => {
  "use strict";

  const data = globalThis.semanticIntegrationData;
  const ledger = globalThis.semanticIntegrationLedger;

  if (!data || !data.scenarios) {
    document.getElementById("panel-mapping").innerHTML =
      '<div class="panel-card"><h2>データ未生成</h2><p><code>run_simulation.py</code> を実行して simulation-data.js を生成してください。</p></div>';
    return;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function shortName(fieldId) {
    if (!fieldId) return "-";
    const parts = fieldId.split(":");
    return parts[parts.length - 1].replace(/^\$\./, "");
  }

  function fitBadgeClass(cat) {
    if (cat === "Direct Fit") return "badge-direct";
    if (cat === "Transform Fit" || cat === "Composite Fit" || cat === "Conditional Fit") return "badge-transform";
    if (cat === "Lookup Fit") return "badge-lookup";
    if (cat === "Confirmation Required" || cat === "Assumption Required") return "badge-confirm";
    return "badge-gap";
  }

  const scenarioOrder = data.scenario_order || ["unidirectional", "bidirectional", "four_system"];
  let activeScenarioId = scenarioOrder[0];
  let activeSubTab = "mapping";

  function getScenario() {
    return data.scenarios[activeScenarioId] || data.scenarios[scenarioOrder[0]];
  }

  function getAllFieldsIndex(scenario) {
    const map = new Map();
    for (const skey of scenario.system_keys) {
      const sys = data.systems[skey];
      if (!sys) continue;
      for (const api of sys.apis) {
        for (const f of api.fields) map.set(f.field_id, f);
      }
    }
    const mwSys = data.systems.mw;
    if (mwSys) {
      for (const api of mwSys.apis || []) {
        for (const f of api.fields || []) map.set(f.field_id, f);
      }
    }
    const mw = scenario.middleware_catalog;
    if (mw && mw.staging_tables) {
      for (const st of mw.staging_tables) {
        for (const col of st.columns || []) {
          map.set(col.field_id, col);
        }
      }
    }
    return map;
  }

  function renderPanel(panel, markup) {
    panel.innerHTML = markup;
    for (const table of panel.querySelectorAll("table.data-table")) {
      if (table.parentElement.classList.contains("table-scroll")) continue;
      const scroll = document.createElement("div");
      scroll.className = "table-scroll";
      scroll.tabIndex = 0;
      table.before(scroll);
      scroll.append(table);
    }
  }

  globalThis.SemanticUI = {
    data,
    ledger,
    escapeHtml,
    shortName,
    fitBadgeClass,
    getScenario,
    getAllFieldsIndex,
    renderPanel,
  };

  function renderScenarioSelector() {
    const nav = document.getElementById("scenario-nav");
    nav.innerHTML = scenarioOrder
      .map((sid) => {
        const sc = data.scenarios[sid];
        const sel = sid === activeScenarioId;
        return `<button type="button" class="scenario-card" role="tab" aria-selected="${sel}" data-scenario="${escapeHtml(sid)}">
          <div class="scenario-card-head">
            <span class="scenario-title">${escapeHtml(sc.title)}</span>
            <span class="scenario-badge">${escapeHtml(sc.badge)}</span>
          </div>
          <span class="scenario-desc">${escapeHtml(sc.subtitle)}</span>
        </button>`;
      })
      .join("");

    nav.querySelectorAll("[data-scenario]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeScenarioId = btn.dataset.scenario;
        renderAllScenarioViews();
      });
    });
  }

  function renderKpis(sc) {
    const st = sc.status_summary || {};
    document.getElementById("kpi-opt-status").textContent =
      `${st.prototype_status || "-"} / 厳格:${st.strict_status || "-"}`;
    document.getElementById("kpi-opt-sub").textContent =
      `必須充足 ${st.required_coverage_pct ?? 0}% · 採用 ${st.selected_count ?? 0}件 · Z3: ${st.optimality_proof || "-"}`;

    const rs = data.retrieval?.ruri_status || {};
    document.getElementById("kpi-ruri-model").textContent = rs.embedding_model || "Unavailable";
    document.getElementById("kpi-ruri-sub").textContent =
      `Reranker: ${rs.reranker_model || "-"} (${rs.mode || "unavailable"})`;

    const z3c = sc.verification?.counts || { PROVEN: 0, COUNTEREXAMPLE: 0, UNKNOWN: 0, NOT_MODELED: 0 };
    document.getElementById("kpi-z3-status").textContent =
      `PROVEN ${z3c.PROVEN} / 反例 ${z3c.COUNTEREXAMPLE}`;
    document.getElementById("kpi-z3-sub").textContent =
      `UNKNOWN ${z3c.UNKNOWN} · NOT_MODELED ${z3c.NOT_MODELED} (${sc.links.length}リンク)`;

    const happy = (sc.executions || []).find((e) => e.scenario === "none") || sc.executions?.[0];
    document.getElementById("kpi-exec-status").textContent = happy?.success ? "連携実行成功" : "実行エラー";
    if (sc.scenario_id === "unidirectional") {
      document.getElementById("kpi-exec-sub").textContent =
        `${happy?.order_no || "-"} → WMS:${happy?.outbound_id || "-"} (${happy?.steps?.length || 0}ステップ)`;
    } else if (sc.scenario_id === "bidirectional") {
      document.getElementById("kpi-exec-sub").textContent =
        `A⇄Hub⇄B (${happy?.outbound_id || "-"} / ${happy?.steps?.length || 0}工程)`;
    } else {
      document.getElementById("kpi-exec-sub").textContent =
        `WMS:${happy?.outbound_id || "-"} · TMS:${happy?.waybill_no || "-"} · D:${happy?.journal_no || "-"}`;
    }
  }

  function renderArchitectureDiagram(sc) {
    if (sc.scenario_id === "unidirectional") {
      return `<svg viewBox="0 0 760 130" class="chart-svg" aria-label="片方向連携構成図">
        <rect x="40" y="32" width="210" height="64" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
        <text x="145" y="58" text-anchor="middle" font-size="13" font-weight="700" fill="#175e4b">System A: ApexOrder ERP</text>
        <text x="145" y="78" text-anchor="middle" font-size="11" fill="#4c635d">受注(BOX / JST) + 単位換算API</text>
        <rect x="510" y="32" width="210" height="64" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
        <text x="615" y="58" text-anchor="middle" font-size="13" font-weight="700" fill="#175e4b">System B: NovaWMS</text>
        <text x="615" y="78" text-anchor="middle" font-size="11" fill="#4c635d">出庫指示(PCS / UTC) + 照合API</text>
        <line x1="250" y1="64" x2="504" y2="64" stroke="#0d7a5f" stroke-width="2.5" />
        <polygon points="504,59 512,64 504,69" fill="#0d7a5f" />
        <text x="380" y="52" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0d7a5f">L1: A → B (直接API / 変換DSL)</text>
      </svg>`;
    }
    if (sc.scenario_id === "bidirectional") {
      return `<svg viewBox="0 0 760 155" class="chart-svg" aria-label="双方向連携構成図">
        <rect x="24" y="42" width="185" height="68" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
        <text x="116" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="#175e4b">System A: ERP</text>
        <text x="116" y="90" text-anchor="middle" font-size="11" fill="#4c635d">受注(BOX) ⇄ 出荷実績</text>
        <rect x="275" y="28" width="210" height="96" rx="10" fill="#f7fbf9" stroke="#0d7a5f" stroke-width="2.3" />
        <text x="380" y="54" text-anchor="middle" font-size="12.5" font-weight="700" fill="#0d7a5f">Middleware Hub (SQLite)</text>
        <text x="380" y="74" text-anchor="middle" font-size="10.5" fill="#192e2a">canonical_orders / shipments</text>
        <text x="380" y="92" text-anchor="middle" font-size="10.5" fill="#192e2a">共有変換表 (${sc.middleware_catalog?.conversion_tables?.length || 0}表) + Loop防止</text>
        <text x="380" y="110" text-anchor="middle" font-size="10.5" fill="#4c635d">分納端数 remainder_pcs 保存</text>
        <rect x="551" y="42" width="185" height="68" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
        <text x="643" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="#175e4b">System B: WMS</text>
        <text x="643" y="90" text-anchor="middle" font-size="11" fill="#4c635d">出庫指示 ⇄ 出荷確定(PCS)</text>
        <line x1="209" y1="62" x2="275" y2="62" stroke="#0d7a5f" stroke-width="2.2" />
        <line x1="485" y1="62" x2="551" y2="62" stroke="#0d7a5f" stroke-width="2.2" />
        <line x1="551" y1="90" x2="485" y2="90" stroke="#c05621" stroke-width="2.2" stroke-dasharray="4,3" />
        <line x1="275" y1="90" x2="209" y2="90" stroke="#c05621" stroke-width="2.2" stroke-dasharray="4,3" />
      </svg>`;
    }
    return `<svg viewBox="0 0 760 228" class="chart-svg" aria-label="4システムファンアウト連携構成図">
      <defs>
        <marker id="arrow-fwd" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <polygon points="0,1 8,4 0,7" fill="#0d7a5f" />
        </marker>
      </defs>
      <rect x="20" y="72" width="175" height="72" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
      <text x="107" y="98" text-anchor="middle" font-size="12.5" font-weight="700" fill="#175e4b">System A: ERP (起点)</text>
      <text x="107" y="116" text-anchor="middle" font-size="10.5" fill="#4c635d">受注確定 (BOX/JST)</text>
      <text x="107" y="132" text-anchor="middle" font-size="10" fill="#4c635d">顧客・商品・単位換算API</text>

      <rect x="248" y="48" width="236" height="122" rx="10" fill="#f7fbf9" stroke="#0d7a5f" stroke-width="2.4" />
      <text x="366" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="#0d7a5f">Middleware Hub (SQLite + Outbox)</text>
      <text x="366" y="92" text-anchor="middle" font-size="10.5" fill="#192e2a">canonical_orders + DLQ</text>
      <text x="366" y="110" text-anchor="middle" font-size="10.5" fill="#192e2a">共有変換表 (${sc.middleware_catalog?.conversion_tables?.length || 0}表: 既存+新設提案)</text>
      <text x="366" y="128" text-anchor="middle" font-size="10.5" fill="#4c635d">topic.order.normalized Fan-Out</text>
      <text x="366" y="146" text-anchor="middle" font-size="10" fill="#175e4b">Direct比較: A→B / A→C / A→D (3系統)</text>
      <text x="366" y="162" text-anchor="middle" font-size="10" fill="#175e4b">O(N+M) 疎結合 · Z3: ${escapeHtml(sc.status_summary?.optimality_proof || "-")}</text>

      <rect x="546" y="14" width="194" height="54" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
      <text x="643" y="37" text-anchor="middle" font-size="12" font-weight="700" fill="#175e4b">System B: NovaWMS</text>
      <text x="643" y="55" text-anchor="middle" font-size="10.5" fill="#4c635d">出庫指示受信 (PCS/UTC)</text>

      <rect x="546" y="84" width="194" height="54" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
      <text x="643" y="107" text-anchor="middle" font-size="12" font-weight="700" fill="#175e4b">System C: SwiftTMS</text>
      <text x="643" y="125" text-anchor="middle" font-size="10.5" fill="#4c635d">配送手配 (配送便変換・kg)</text>

      <rect x="546" y="154" width="194" height="54" rx="8" fill="#eef4f2" stroke="#175e4b" stroke-width="2" />
      <text x="643" y="177" text-anchor="middle" font-size="12" font-weight="700" fill="#175e4b">System D: FinLedger</text>
      <text x="643" y="195" text-anchor="middle" font-size="10.5" fill="#4c635d">売上仕訳 (勘定・税区分)</text>

      <line x1="195" y1="108" x2="244" y2="108" stroke="#0d7a5f" stroke-width="2.4" marker-end="url(#arrow-fwd)" />
      <text x="220" y="99" text-anchor="middle" font-size="10" font-weight="700" fill="#0d7a5f">H0</text>
      <line x1="484" y1="84" x2="542" y2="41" stroke="#0d7a5f" stroke-width="2.2" marker-end="url(#arrow-fwd)" />
      <text x="515" y="52" text-anchor="middle" font-size="10" font-weight="700" fill="#0d7a5f">H1</text>
      <line x1="484" y1="109" x2="542" y2="111" stroke="#0d7a5f" stroke-width="2.2" marker-end="url(#arrow-fwd)" />
      <text x="515" y="103" text-anchor="middle" font-size="10" font-weight="700" fill="#0d7a5f">H2</text>
      <line x1="484" y1="134" x2="542" y2="181" stroke="#0d7a5f" stroke-width="2.2" marker-end="url(#arrow-fwd)" />
      <text x="515" y="170" text-anchor="middle" font-size="10" font-weight="700" fill="#0d7a5f">H3</text>
    </svg>`;
  }

  function renderSpecsTab(sc) {
    const el = document.getElementById("panel-specs");
    const renderSys = (sys) => {
      const rows = sys.apis
        .map(
          (api) => `
          <details class="step-card">
            <summary><strong>${escapeHtml(api.method)} ${escapeHtml(api.path)}</strong> — ${escapeHtml(api.api_id)}
              <span class="badge ${api.access_mode === "read" ? "badge-transform" : "badge-lookup"}">${api.access_mode}</span>
              <span class="badge badge-notmodeled">${api.idempotent ? "冪等" : "非冪等"}</span>
              <small> (${api.fields.length}項目 / ${api.latency_ms}ms)</small>
            </summary>
            <p>${escapeHtml(api.business_purpose)}</p>
            <table class="data-table">
              <thead><tr><th>方向</th><th>項目名</th><th>型</th><th>単位/TZ/コード</th><th>必須</th><th>意味・制約</th></tr></thead>
              <tbody>
                ${api.fields
                  .map(
                    (f) => `<tr>
                      <td>${escapeHtml(f.direction)}</td>
                      <td><code>${escapeHtml(f.json_path)}</code></td>
                      <td>${escapeHtml(f.data_type)}</td>
                      <td>${escapeHtml(f.unit || f.timezone || f.code_system || "-")}</td>
                      <td>${f.required ? "必須" : "任意"}</td>
                      <td>${escapeHtml(f.ja_definition)}</td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </details>`
        )
        .join("");
      return `<div class="panel-card">
        <h2>${escapeHtml(sys.name)} <small>(v${escapeHtml(sys.version)})</small></h2>
        <p>既定TZ: <code>${escapeHtml(sys.default_timezone)}</code> / 既定通貨: <code>${escapeHtml(sys.default_currency)}</code> / API数: ${sys.apis.length}</p>
        ${rows}
      </div>`;
    };

    const mw = sc.middleware_catalog;
    const mwSection = mw
      ? `<div class="panel-card">
          <h2>中間ミドルウェア構成 (${escapeHtml(mw.name)}) — 変換テーブル &amp; Canonical DB</h2>
          <p><strong>コンバージョンテーブル (${mw.conversion_tables.length}表):</strong> 既存運用テーブル(<code>existing</code>)と、連携成立のために自動選出・提案される新設テーブル(<code>proposed_new</code>)を管理します。</p>
          <table class="data-table">
            <thead><tr><th>変換テーブルID</th><th>名称</th><th>種別</th><th>状態</th><th>承認</th><th>入力キー</th><th>出力項目</th><th>構築(h)</th></tr></thead>
            <tbody>
              ${mw.conversion_tables
                .map(
                  (t) => `<tr>
                    <td><code>${escapeHtml(t.table_id)}</code></td>
                    <td>${escapeHtml(t.name)}</td>
                    <td><code>${escapeHtml(t.kind)}</code></td>
                    <td><span class="badge ${t.availability === "existing" ? "badge-proven" : "badge-confirm"}">${escapeHtml(t.availability)}</span></td>
                    <td>${t.approved ? "承認済" : "要確認"}</td>
                    <td><code>${escapeHtml(t.key_names.join(" + "))}</code></td>
                    <td><code>${escapeHtml(t.output_field_name)}</code></td>
                    <td>${t.setup_cost_hours}h</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
          <h3>Canonical Staging DB テーブル (${mw.staging_tables.length}表) &amp; Outbox トピック (${mw.outbox_topics.length}件)</h3>
          <div class="split-grid">
            ${mw.staging_tables
              .map(
                (st) => `<div class="db-snapshot-card">
                  <strong><code>${escapeHtml(st.table_id)}</code></strong> (${escapeHtml(st.name)}) — PK: <code>${escapeHtml(st.primary_key)}</code> · カラム数: ${st.columns.length}
                  <br><small>${st.columns.map((c) => `<code>${escapeHtml(c.name)}</code>`).join(", ")}</small>
                </div>`
              )
              .join("")}
          </div>
        </div>`
      : "";

    renderPanel(el, `
      <div class="panel-card">
        <h2>${escapeHtml(sc.title)} — 全体システム構成図 (${sc.links.length}連携リンク)</h2>
        <div class="mapping-svg-wrap">${renderArchitectureDiagram(sc)}</div>
      </div>
      ${mwSection}
      <div class="split-grid">${sc.system_keys.map((k) => renderSys(data.systems[k])).join("")}</div>
    `);
  }

  // Sub-tab switching (preserve active sub-tab across major scenario changes)
  const subtabBtns = Array.from(document.querySelectorAll('[data-subtab]'));
  const panels = {
    specs: document.getElementById("panel-specs"),
    mapping: document.getElementById("panel-mapping"),
    flow: document.getElementById("panel-flow"),
    verify: document.getElementById("panel-verify"),
    plans: document.getElementById("panel-plans"),
    evolution: document.getElementById("panel-evolution"),
  };

  function activateSubTab(name) {
    activeSubTab = name;
    for (const btn of subtabBtns) {
      btn.setAttribute("aria-selected", String(btn.dataset.subtab === name));
    }
    for (const [k, panel] of Object.entries(panels)) {
      panel.hidden = k !== name;
    }
  }

  subtabBtns.forEach((btn) => btn.addEventListener("click", () => activateSubTab(btn.dataset.subtab)));

  function renderAllScenarioViews() {
    const sc = getScenario();
    renderScenarioSelector();
    renderKpis(sc);
    renderSpecsTab(sc);
    globalThis.renderMappingView?.(sc);
    globalThis.renderFlowView?.(sc);
    globalThis.renderAnalysisViews?.(sc);
    activateSubTab(activeSubTab);
  }

  renderAllScenarioViews();
})();
