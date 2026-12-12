(() => {
  "use strict";

  globalThis.renderMappingView = function renderMappingView(sc) {
    const { data, escapeHtml, shortName, fitBadgeClass, getAllFieldsIndex, renderPanel } = globalThis.SemanticUI;
    const panel = document.getElementById("panel-mapping");
    const topoLinksMap = sc.topology_links || {};
    const topoKeys = Object.keys(topoLinksMap);
    const topologies = sc.comparison?.report?.topologies || [];
    let activeTopo = topoKeys.length > 1
      ? (sc.comparison?.report?.recommended_topology && topoLinksMap[sc.comparison.report.recommended_topology]
          ? sc.comparison.report.recommended_topology
          : (topoLinksMap.canonical_hub_outbox ? "canonical_hub_outbox" : topoKeys[0]))
      : (topoKeys[0] || "direct_mesh");

    function currentLinks() {
      return (topoLinksMap[activeTopo] && topoLinksMap[activeTopo].length)
        ? topoLinksMap[activeTopo]
        : (sc.links || []);
    }

    const initialLinks = currentLinks();
    if (!initialLinks.length) {
      panel.innerHTML = '<div class="panel-card"><p>マッピング対象リンクがありません。</p></div>';
      return;
    }

    let activeLinkId = initialLinks[0].link_id;
    const fieldIndex = getAllFieldsIndex(sc);
    const allProofs = sc.verification?.proofs || [];

    function clipLabel(str, maxLen) {
      const s = String(str ?? "");
      return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
    }

    function renderLink() {
      const links = currentLinks();
      const original = links.find((l) => l.link_id === activeLinkId) || links[0];
      const review = globalThis.SemanticReview;
      const state = review.stateFor(sc,activeTopo,original);
      const saved = state.saved;
      const link = saved ? {...original,...saved,retrieval_candidates:saved.retrieval_candidates} : original;
      const targetSys = Object.values(data.systems).find((s) => s.system_id === link.target_system_id);
      const targetApi = targetSys?.apis.find((a) => a.api_id === link.target_api_id);
      const rawTargetFields = (saved?.target_fields || targetApi?.fields || []).filter((f) => f.direction === "request");
      const fitGapList = link.fit_gap_items || [];
      const fitGapIds = new Set(fitGapList.map((i) => i.target_field_id));
      const targetFields =
        link.target_system_id === "middleware_hub" && fitGapList.length
          ? rawTargetFields.filter((f) => fitGapIds.has(f.field_id))
          : rawTargetFields;
      const selectedMap = link.selected_mappings || {};
      const fitByTarget = Object.fromEntries(fitGapList.map((i) => [i.target_field_id, i]));
      const retrievalMap = link.retrieval_candidates || {};
      const proofsByTarget = {};
      for (const p of saved?.verification?.proofs || allProofs) {
        if (p.target_field_id) (proofsByTarget[p.target_field_id] ||= []).push(p);
      }

      // Collect left-side nodes: source fields referenced by selected mappings + top-1 retrieval candidates
      const activeSourceIds = [];
      const seenSrc = new Set();
      for (const tf of targetFields) {
        const sel = selectedMap[tf.field_id];
        if (sel) {
          for (const sid of sel.source_field_ids || []) {
            if (!seenSrc.has(sid)) {
              seenSrc.add(sid);
              activeSourceIds.push(sid);
            }
          }
        }
        const cands = retrievalMap[tf.field_id] || [];
        if (cands[0] && !seenSrc.has(cands[0].source_field_id)) {
          seenSrc.add(cands[0].source_field_id);
          activeSourceIds.push(cands[0].source_field_id);
        }
      }

      const rowH = 40;
      const svgH = Math.max(activeSourceIds.length, targetFields.length, 4) * rowH + 54;
      const leftX = 16;
      const rightX = 506;
      const boxW = 274;

      const srcY = Object.fromEntries(activeSourceIds.map((id, i) => [id, 30 + i * rowH]));
      const tgtY = Object.fromEntries(targetFields.map((f, i) => [f.field_id, 30 + i * rowH]));

      let edgesSvg = "";
      for (const tf of targetFields) {
        const sel = selectedMap[tf.field_id];
        const fg = fitByTarget[tf.field_id] || { category: "Direct Fit" };
        const y2 = (tgtY[tf.field_id] ?? 30) + 15;
        if (!sel || !(sel.source_field_ids || []).length) continue;
        const usesMwTable = (sel.required_apis || []).some((a) => a.startsWith("conversion_table:"));
        const stroke =
          fg.category === "Direct Fit" ? "#1b7a58"
          : usesMwTable || fg.category === "Lookup Fit" ? "#6d3bb8"
          : fg.category === "Confirmation Required" || fg.category === "Assumption Required" ? "#c27a00"
          : "#2166b0";
        for (const sid of sel.source_field_ids) {
          const y1 = (srcY[sid] ?? 30) + 15;
          edgesSvg += `<path d="M ${leftX + boxW} ${y1} C ${leftX + boxW + 90} ${y1}, ${rightX - 90} ${y2}, ${rightX} ${y2}"
            fill="none" stroke="${stroke}" stroke-width="2.2" opacity="0.85" data-target="${escapeHtml(tf.field_id)}" />`;
        }
      }

      const srcNodesSvg = activeSourceIds
        .map((sid) => {
          const f = fieldIndex.get(sid);
          const y = srcY[sid];
          const isStg = sid.includes("staging_db:");
          const tag = isStg ? "DB" : f?.unit || f?.timezone || f?.data_type || "";
          const fullLabel = `${isStg ? "[中間DB] " : ""}${shortName(sid)}${tag ? ` (${tag})` : ""}`;
          return `<g class="mapping-node" data-side="source" data-id="${escapeHtml(sid)}">
            <title>${escapeHtml(fullLabel)}</title>
            <rect x="${leftX}" y="${y}" width="${boxW}" height="31" rx="6" fill="${isStg ? "#eef6ff" : "#fff"}" stroke="${isStg ? "#2b6cb0" : "#b6c7c0"}" />
            <text x="${leftX + 8}" y="${y + 19.5}" font-size="11" fill="#192e2a">${escapeHtml(clipLabel(fullLabel, 38))}</text>
          </g>`;
        })
        .join("");

      const isHubWrite = (link.target_api_id || "").startsWith("staging_write:");
      const tgtNodesSvg = targetFields
        .map((tf) => {
          const y = tgtY[tf.field_id];
          const fg = fitByTarget[tf.field_id] || { category: "Gap" };
          const sel = selectedMap[tf.field_id];
          const hasMw = sel && (sel.required_apis || []).some((a) => a.startsWith("conversion_table:"));
          const fill =
            fg.category === "Gap" ? "#fdecee"
            : fg.category === "Confirmation Required" || fg.category === "Assumption Required" ? "#fff8e6"
            : hasMw ? "#f6f0ff"
            : "#fff";
          const stroke =
            fg.category === "Gap" ? "#c93b47"
            : fg.category === "Confirmation Required" || fg.category === "Assumption Required" ? "#c27a00"
            : hasMw ? "#6d3bb8"
            : "#8da69c";
          const fullTLabel = `${isHubWrite ? "[中間DB] " : ""}${tf.name} [${fg.category}]`;
          return `<g class="mapping-node" data-side="target" data-id="${escapeHtml(tf.field_id)}">
            <title>${escapeHtml(fullTLabel)}</title>
            <rect x="${rightX}" y="${y}" width="${boxW}" height="31" rx="6" fill="${fill}" stroke="${stroke}" />
            <text x="${rightX + 8}" y="${y + 19.5}" font-size="11" fill="#192e2a">${escapeHtml(clipLabel(fullTLabel, 38))}</text>
          </g>`;
        })
        .join("");

      const topoChips = topoKeys.length > 1
        ? `<div class="control-row" style="margin-bottom:8px">
            <strong>マッピング方式:</strong>
            ${topoKeys
              .map((tk) => {
                const tInfo = topologies.find((t) => t.topology === tk);
                const tLabel = tInfo?.metrics?.label || tk;
                const reqPct = tInfo?.metrics?.required_coverage_pct;
                return `<button type="button" class="chip-btn ${tk === activeTopo ? "active" : ""}" data-map-topo="${escapeHtml(tk)}">${escapeHtml(tLabel)}${reqPct != null ? ` (必須 ${reqPct}%)` : ""}</button>`;
              })
              .join("")}
          </div>`
        : "";

      const linkChips = links.length > 1
        ? `<div class="control-row" style="margin-bottom:10px">
            <strong>対象連携リンク:</strong>
            ${links
              .map(
                (l) => `<button type="button" class="chip-btn ${l.link_id === link.link_id ? "active" : ""}" data-link="${escapeHtml(l.link_id)}">${escapeHtml(l.label)} (必須 ${l.covered_required}/${l.total_required})</button>`
              )
              .join("")}
          </div>`
        : "";

      const selectedTables = (sc.comparison?.kind === "topologies")
        ? (topologies.find((t) => t.topology === activeTopo)?.selected_tables || [])
        : [];

      renderPanel(panel, `
        <div class="panel-card">
          <h2>${escapeHtml(link.label)}</h2>
          ${topoChips}
          ${linkChips}
          <section id="review-workspace"></section>
        </div>
        <div class="panel-card">
          <h2>意味的フィールドマッピング図</h2>
          <div class="control-row">
            <span class="badge badge-direct">緑: 直接対応 (Direct / 中間DB)</span>
            <span class="badge badge-transform">青: 変換・集約・連結 (Transform/Composite)</span>
            <span class="badge badge-lookup">紫: 照合API / ミドルウェア変換表 (Lookup)</span>
            <span class="badge badge-confirm">橙: 要確認・仮定 / 新設変換表</span>
            <span class="badge badge-gap">赤: 対応不能 (Gap)</span>
          </div>
          <div class="mapping-workspace">
            <div class="mapping-svg-wrap" tabindex="0">
              <svg viewBox="0 0 796 ${svgH}" width="796" height="${svgH}" aria-label="フィールドマッピング対応図">
                ${edgesSvg}
                ${srcNodesSvg}
                ${tgtNodesSvg}
              </svg>
            </div>
            <div id="mapping-inspector" class="panel-card" style="margin-bottom:0">
              <h3>項目詳細インスペクター</h3>
              <p>左図の右列（連携先フィールド）をクリックすると、選択根拠、変換DSL AST、利用された変換テーブル/API、Ruri候補スコア、Z3検証結果を表示します。</p>
            </div>
          </div>
        </div>

        ${selectedTables.length ? `
          <div class="panel-card">
            <h2>CP-SAT によって選出された中間ミドルウェア変換テーブル (${selectedTables.length}表)</h2>
            <p class="hint">単なるAPI同士の直接対応で成立しないコード変換・複合キールーティングを、共有コンバージョンテーブルの自動選出（固定構築費の複数リンク共有）によって成立させています。</p>
            <table class="data-table">
              <thead><tr><th>変換テーブルID</th><th>名称</th><th>種別</th><th>状態</th><th>共有リンク</th><th>成立させた項目</th><th>構築/月次保守</th></tr></thead>
              <tbody>
                ${selectedTables
                  .map(
                    (t) => `<tr>
                      <td><code>${escapeHtml(t.table_id)}</code></td>
                      <td>${escapeHtml(t.name)}</td>
                      <td><code>${escapeHtml(t.kind)}</code></td>
                      <td><span class="badge ${t.availability === "existing" ? "badge-proven" : "badge-confirm"}">${escapeHtml(t.availability)} (${t.approved ? "承認済" : "要承認"})</span></td>
                      <td><code>${escapeHtml(t.used_by_links.join(", "))}</code></td>
                      <td><code>${escapeHtml(t.used_by_fields.join(", "))}</code></td>
                      <td>${t.setup_cost_hours}h / ${t.maintenance_cost_hours_per_month}h</td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>` : ""}

        <div class="panel-card">
          <h2>リンク別 マッピング＆類似度マトリックス (${escapeHtml(link.target_api_id)})</h2>
          <div class="table-scroll" tabindex="0">
            <table class="data-table">
              <thead>
                <tr>
                  <th>連携先項目</th>
                  <th>Fit &amp; Gap</th>
                  <th>試算の入力元 (API / 中間DB / 変換表)</th>
                  <th>選択したDSL</th>
                  <th>依存リソース</th>
                  <th>候補の評点</th>
                  <th>確信度</th>
                </tr>
              </thead>
              <tbody>
                ${targetFields
                  .map((tf) => {
                    const fg = fitByTarget[tf.field_id] || { category: "Gap" };
                    const sel = selectedMap[tf.field_id];
                    const field = link.review.fields[tf.field_id];
                    const candidate = field && review.selected(field);
                    const srcDisplay = sel?.source_field_ids?.length
                      ? sel.source_field_ids.map(shortName).join(" + ")
                      : "保留";
                    return `<tr>
                      <td><code>${escapeHtml(tf.name)}</code></td>
                      <td><span class="badge ${fitBadgeClass(fg.category)}">${escapeHtml(fg.category)}</span></td>
                      <td><code>${escapeHtml(srcDisplay)}</code></td>
                      <td><code>${sel ? escapeHtml(sel.dsl.op) : "NONE"}</code></td>
                      <td><code>${escapeHtml((sel?.required_apis || []).join(", ") || "-")}</code></td>
                      <td>${sel ? (sel.semantic_score/100).toFixed(2)+"点" : "—"}</td>
                      <td>${sel ? review.confidence(candidate) : "—"}</td>
                    </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `);

      const compare = review.mount(document.getElementById("review-workspace"),sc,original,state,renderLink);
      function inspectTarget(targetId) {
        const tf = targetFields.find((f) => f.field_id === targetId);
        if (!tf) return;
        const sel = selectedMap[targetId];
        const fg = fitByTarget[targetId] || { category: "Gap", rationale: "-" };
        const cands = retrievalMap[targetId] || [];
        const proofs = proofsByTarget[targetId] || [];
        const rejected = (link.rejected_candidates || []).filter((r) => r.target_field_id === targetId);

        document.getElementById("mapping-inspector").innerHTML = `
          <h3>${escapeHtml(tf.name)} <span class="badge ${fitBadgeClass(fg.category)}">${escapeHtml(fg.category)}</span></h3>
          <p>${escapeHtml(tf.ja_definition)} (${escapeHtml(tf.data_type)}${tf.unit ? `, 単位: ${escapeHtml(tf.unit)}` : ""}${tf.timezone ? `, TZ: ${escapeHtml(tf.timezone)}` : ""})</p>
          <p><strong>選択理由:</strong> ${escapeHtml(sel?.rationale || fg.rationale)}</p>
          ${sel?.required_apis?.length ? `<p><strong>依存リソース:</strong> <code>${escapeHtml(sel.required_apis.join(", "))}</code></p>` : ""}
          ${sel ? `<p><strong>変換DSL AST:</strong></p><pre class="code-block">${escapeHtml(JSON.stringify(sel.dsl, null, 2))}</pre>` : ""}
          <h4>上位検索候補 (Ruri Embedding / Reranker)</h4>
          <ul>
            ${cands
              .slice(0, 5)
              .map(
                (c) => `<li><code>${escapeHtml(shortName(c.source_field_id))}</code> — Emb: ${c.embedding_score ?? "-"}, Rerank: ${c.reranker_score ?? "-"}, 状態: ${escapeHtml(c.decision_status)} ${(c.reasons || []).length ? `(${escapeHtml(c.reasons.join("; "))})` : ""}</li>`
              )
              .join("") || "<li>直接検索候補なし（変換表/中間DBルールで成立）</li>"}
          </ul>
          ${rejected.length ? `<h4>制約により除外された誤認候補</h4><ul>${rejected.slice(0, 5).map((r) => `<li>${escapeHtml(r.reason)}</li>`).join("")}</ul>` : ""}
          ${proofs.length ? `<h4>Z3 形式検証</h4><ul>${proofs.map((p) => `<li><span class="badge ${p.status === "PROVEN" ? "badge-proven" : "badge-counter"}">${p.status}</span> ${escapeHtml(p.property_name)}: ${escapeHtml(p.violation_detail || p.scope)}</li>`).join("")}</ul>` : ""}
        `;
      }

      panel.querySelectorAll("[data-map-topo]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeTopo = btn.dataset.mapTopo;
          const nextLinks = currentLinks();
          activeLinkId = nextLinks[0]?.link_id || "";
          renderLink();
        });
      });
      panel.querySelectorAll("[data-link]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeLinkId = btn.dataset.link;
          renderLink();
        });
      });
      panel.querySelectorAll('.mapping-node[data-side="target"]').forEach((node) => {
        node.addEventListener("click", () => { inspectTarget(node.dataset.id); compare(node.dataset.id); });
      });
      if (targetFields.length) {
        const preferred =
          targetFields.find((f) =>
            ["quantity_pcs", "carrier_service_code", "gl_account_code", "shipped_qty"].includes(f.name)
          ) || targetFields[0];
        inspectTarget(state.focusId || preferred.field_id);
      }
    }

    renderLink();
  };
})();
