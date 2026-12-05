(() => {
  "use strict";

  const ledgerData = typeof crowdLedgerData !== "undefined" ? crowdLedgerData : null;
  const fundamental = crowdFundamental;
  const network = crowdNetwork;
  const optimizer = crowdOptimizer;
  const mapRenderer = crowdMap;
  const charts = crowdCharts;

  const state = {
    presetId: "standard",
    policyId: "composite",
    objectiveId: "balanced",
    settings: network.createDefaultSettings(),
    comparison: null,
    selectedLinkId: "BR_C",
    currentMinute: 0,
    playing: false,
    speed: 4,
    animPhase: 0,
    lastRafTs: 0,
    baseLayer: null,
    layers: {
      showHeatmap: true,
      showFlows: true,
      showHubs: true,
      showExclusions: true,
    },
  };

  const el = {
    policyButtons: document.getElementById("policy-buttons"),
    objective: document.getElementById("objective"),
    presets: document.getElementById("presets"),
    presetDesc: document.getElementById("preset-description"),
    simAlert: document.getElementById("sim-alert"),
    map: document.getElementById("map"),
    policyBadge: document.getElementById("active-policy-badge"),
    legendMax: document.getElementById("legend-max"),
    legendCrit: document.getElementById("legend-crit"),
    showHeatmap: document.getElementById("show-heatmap"),
    showFlows: document.getElementById("show-flows"),
    showHubs: document.getElementById("show-hubs"),
    showExclusions: document.getElementById("show-exclusions"),
    play: document.getElementById("play"),
    playSpeed: document.getElementById("play-speed"),
    resetPlayback: document.getElementById("reset-playback"),
    clock: document.getElementById("clock"),
    timeReadout: document.getElementById("time-readout"),
    completedReadout: document.getElementById("completed-readout"),
    highlinksReadout: document.getElementById("highlinks-readout"),
    kpiCompletion: document.getElementById("kpi-completion"),
    kpiMean: document.getElementById("kpi-mean"),
    kpiP95: document.getElementById("kpi-p95"),
    kpiDensity: document.getElementById("kpi-density"),
    kpiHighDur: document.getElementById("kpi-high-dur"),
    kpiQueue: document.getElementById("kpi-queue"),
    deltaCompletion: document.getElementById("delta-completion"),
    deltaMean: document.getElementById("delta-mean"),
    deltaP95: document.getElementById("delta-p95"),
    deltaDensity: document.getElementById("delta-density"),
    deltaHighDur: document.getElementById("delta-high-dur"),
    deltaQueue: document.getElementById("delta-queue"),
    hubSubtitle: document.getElementById("hubs-subtitle"),
    hubBars: document.getElementById("hub-bars"),
    policyRationale: document.getElementById("policy-rationale"),
    findingsList: document.getElementById("findings-list"),
    chartCompletion: document.getElementById("chart-completion"),
    chartFundamental: document.getElementById("chart-fundamental"),
    chartPareto: document.getElementById("chart-pareto"),
    completionLegend: document.getElementById("completion-legend"),
    fundamentalNote: document.getElementById("fundamental-note"),
    paretoNote: document.getElementById("pareto-note"),
    comparisonRows: document.getElementById("comparison-rows"),
    conservationBadge: document.getElementById("conservation-badge"),
    resetDefaults: document.getElementById("reset-defaults"),
    inputTotalPeople: document.getElementById("input-total-people"),
    valTotalPeople: document.getElementById("val-total-people"),
    inputV0: document.getElementById("input-v0"),
    valV0: document.getElementById("val-v0"),
    inputDepMean: document.getElementById("input-dep-mean"),
    valDepMean: document.getElementById("val-dep-mean"),
    inputDepSpread: document.getElementById("input-dep-spread"),
    valDepSpread: document.getElementById("val-dep-spread"),
    inputCompliance: document.getElementById("input-compliance"),
    valCompliance: document.getElementById("val-compliance"),
    inputModeAccept: document.getElementById("input-mode-accept"),
    valModeAccept: document.getElementById("val-mode-accept"),
    zoneInputs: document.getElementById("zone-inputs"),
    inputSeed: document.getElementById("input-seed"),
    applySeed: document.getElementById("apply-seed"),
    quickRoadButtons: document.getElementById("quick-road-buttons"),
    selectRoad: document.getElementById("select-road"),
    inputRoadWidth: document.getElementById("input-road-width"),
    valRoadWidth: document.getElementById("val-road-width"),
    inputRoadClosed: document.getElementById("input-road-closed"),
    roadInfoNote: document.getElementById("road-info-note"),
    hubControls: document.getElementById("hub-controls"),
    inputTransitBoost: document.getElementById("input-transit-boost"),
    valTransitBoost: document.getElementById("val-transit-boost"),
    runSensitivity: document.getElementById("run-sensitivity"),
    sensitivityStatus: document.getElementById("sensitivity-status"),
    sensitivityResults: document.getElementById("sensitivity-results"),
    ledgerSummary: document.getElementById("ledger-summary"),
  };

  function fmtInt(n) {
    return Math.round(n).toLocaleString("ja");
  }

  function fmtDelta(val, unit, lowerBetter = true) {
    if (Math.abs(val) < 0.05) return { text: "基準と同等", cls: "" };
    const sign = val > 0 ? "+" : "";
    const good = lowerBetter ? val < 0 : val > 0;
    return { text: `自由比 ${sign}${val.toFixed(1)}${unit}`, cls: good ? "good" : "warn" };
  }

  function activePolicyResult() {
    return state.comparison.byId[state.policyId] ?? state.comparison.policies[0];
  }

  function frameAtMinute(policyRes, minute) {
    const frames = policyRes.frames;
    if (!frames || frames.length === 0) return null;
    const idx = Math.min(frames.length - 1, Math.max(0, Math.round(minute)));
    return frames[idx];
  }

  function rebuildAndRender() {
    state.comparison = optimizer.comparePolicies(state.settings, state.objectiveId, {
      dt: 15,
      cellLength: 50,
      horizonMin: 240,
      recordFrames: true,
    });
    const policyRes = activePolicyResult();
    state.baseLayer = mapRenderer.buildBaseLayer(policyRes.graph, state.layers);

    const maxMin = Math.max(30, Math.ceil(policyRes.metrics.completionMin));
    el.clock.max = String(policyRes.frames.length - 1);
    if (state.currentMinute > policyRes.frames.length - 1) {
      state.currentMinute = 0;
    }
    el.clock.value = String(Math.round(state.currentMinute));
    el.presetDesc.textContent =
      network.PRESETS.find((p) => p.id === state.presetId)?.description ?? "カスタム条件で計算しています。";

    renderAllViews();
  }

  function renderAllViews() {
    const policyRes = activePolicyResult();
    const freeRes = state.comparison.byId.free;
    const frame = frameAtMinute(policyRes, state.currentMinute);
    const m = policyRes.metrics;
    const fm = freeRes.metrics;

    // Policy & preset pressed states
    for (const btn of el.policyButtons.querySelectorAll("button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.policy === state.policyId));
    }
    for (const btn of el.presets.querySelectorAll("button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === state.presetId));
    }

    el.policyBadge.textContent = `${policyRes.policyLabel}${state.comparison.bestPolicyId === state.policyId ? "（選択指標1位）" : ""}`;

    // Alert banner for unreachable or incomplete scenarios
    if (m.completionStatus === "unreachable") {
      el.simAlert.hidden = false;
      el.simAlert.textContent = "通行止め等により、すべての目的地へ到達できない観客が発生しています。道路の通行可否を見直してください。";
    } else if (m.completionStatus === "partial_unreachable") {
      el.simAlert.hidden = false;
      el.simAlert.textContent = `一部の観覧エリア（${fmtInt(m.unreachableCount)}人）から目的地への経路が遮断されています。`;
    } else if (m.completionStatus === "incomplete") {
      el.simAlert.hidden = false;
      el.simAlert.textContent = `240分の計算時間内に帰宅が完了しません（残存 ${fmtInt(m.remainingCount)}人）。輸送能力や混雑条件を確認してください。`;
    } else {
      el.simAlert.hidden = true;
    }

    // KPI cards
    el.kpiCompletion.textContent = m.completionStatus === "completed" ? `${m.completionMin.toFixed(1)} 分` : `> ${m.completionMin.toFixed(0)} 分`;
    el.kpiMean.textContent = `${m.meanMin.toFixed(1)} 分`;
    el.kpiP95.textContent = `${m.p95Min.toFixed(1)} 分`;
    el.kpiDensity.textContent = `${m.maxDensity.toFixed(2)} 人/m²`;
    el.kpiHighDur.textContent = `${m.highDensityMin.toFixed(1)} 分`;
    el.kpiQueue.textContent = `${fmtInt(m.peakQueue)} 人`;

    const applyDelta = (node, res) => {
      node.textContent = res.text;
      node.className = res.cls;
    };
    applyDelta(el.deltaCompletion, fmtDelta(m.completionMin - fm.completionMin, "分"));
    applyDelta(el.deltaMean, fmtDelta(m.meanMin - fm.meanMin, "分"));
    applyDelta(el.deltaP95, fmtDelta(m.p95Min - fm.p95Min, "分"));
    applyDelta(el.deltaDensity, fmtDelta(m.maxDensity - fm.maxDensity, "人/m²"));
    applyDelta(el.deltaHighDur, fmtDelta(m.highDensityMin - fm.highDensityMin, "分"));
    applyDelta(el.deltaQueue, fmtDelta(m.peakQueue - fm.peakQueue, "人"));

    // Rationale & findings
    el.policyRationale.textContent = state.comparison.explanations[state.policyId] ?? "";
    el.findingsList.replaceChildren(
      ...state.comparison.findings.map((text) => {
        const li = document.createElement("li");
        li.textContent = text;
        return li;
      })
    );

    // Comparison table
    const rows = state.comparison.policies.map((p) => {
      const tr = document.createElement("tr");
      if (p.policyId === state.policyId) tr.className = "active-row";
      tr.dataset.policy = p.policyId;
      tr.tabIndex = 0;
      const pm = p.metrics;
      const isBest = p.policyId === state.comparison.bestPolicyId;
      const statusLabel =
        pm.completionStatus === "completed" ? "完了" : pm.completionStatus === "incomplete" ? "未完了" : "到達不能あり";
      const cells = [
        `${p.policyLabel}${isBest ? '<span class="best-pill">推奨</span>' : ""}`,
        pm.completionStatus === "completed" ? `${pm.completionMin.toFixed(1)}分` : `>${pm.completionMin.toFixed(0)}分`,
        `${pm.meanMin.toFixed(1)}分`,
        `${pm.p95Min.toFixed(1)}分`,
        `${pm.maxDensity.toFixed(2)}`,
        `${pm.highDensityMin.toFixed(1)}分`,
        `${fmtInt(pm.peakQueue)}人`,
        `+${Math.round(pm.extraWalkM)}m`,
        `${pm.guidanceWaitMin.toFixed(1)}分`,
        statusLabel,
      ];
      cells.forEach((html, idx) => {
        const td = document.createElement("td");
        if (idx === 0) td.innerHTML = html;
        else td.textContent = html;
        tr.append(td);
      });
      const activate = () => {
        state.policyId = p.policyId;
        state.currentMinute = Math.min(state.currentMinute, p.frames.length - 1);
        renderAllViews();
      };
      tr.addEventListener("click", activate);
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      });
      return tr;
    });
    el.comparisonRows.replaceChildren(...rows);

    const maxErr = Math.max(...state.comparison.policies.map((p) => p.metrics.conservationMaxError));
    el.conservationBadge.textContent = `人数保存誤差 ≤ ${maxErr.toExponential(1)} 人`;

    // Pareto note
    const paretoCount = state.comparison.paretoCandidates.filter((c) => c.isPareto).length;
    el.paretoNote.textContent = `複合施策探索 ${state.comparison.paretoCandidates.length}案のうち ${paretoCount}案がパレート最適面（非劣解）を構成。選択中: ${state.comparison.compositeConfig.desc}`;

    renderFrameDependentViews(policyRes, frame);
  }

  function renderFrameDependentViews(policyRes = activePolicyResult(), frame = frameAtMinute(policyRes, state.currentMinute)) {
    const minRounded = Math.round(state.currentMinute);
    el.timeReadout.textContent = `${minRounded}分`;
    const completed = frame?.completedCount ?? 0;
    const total = Math.max(1, policyRes.metrics.totalPeople);
    const pct = (completed / total) * 100;
    el.completedReadout.textContent = `${fmtInt(completed)} / ${fmtInt(total)}人 (${pct.toFixed(1)}%)`;
    el.highlinksReadout.textContent = `${frame?.activeHighLinks ?? 0}本`;
    el.hubSubtitle.textContent = `現在時点（${minRounded}分）の構内滞留と発車間隔`;

    // Hub bars
    const bars = policyRes.graph.hubs.map((hub, idx) => {
      const occ = frame?.hubOccupancy?.[idx] ?? 0;
      const ratio = Math.min(100, (occ / Math.max(1, hub.holdCapacity)) * 100);
      const wrap = document.createElement("div");
      const head = document.createElement("div");
      head.className = "hub-row-head";
      const left = document.createElement("strong");
      left.textContent = `${hub.name}（${hub.headwayMin.toFixed(1)}分間隔 / 定員${Math.round(hub.vehicleCapacity)}人）`;
      const right = document.createElement("span");
      right.textContent = `${fmtInt(occ)} / ${fmtInt(hub.holdCapacity)}人`;
      head.append(left, right);

      const meter = document.createElement("div");
      meter.className = "hub-meter";
      const fill = document.createElement("div");
      fill.className = `hub-meter-fill${ratio > 88 ? " full" : ratio > 60 ? " near-full" : ""}`;
      fill.style.width = `${ratio.toFixed(1)}%`;
      meter.append(fill);

      wrap.append(head, meter);
      return wrap;
    });
    el.hubBars.replaceChildren(...bars);

    // Map
    const staggerMin =
      state.policyId === "stagger"
        ? state.comparison.staggerConfig.staggerMin
        : state.policyId === "composite"
        ? state.comparison.compositeConfig.staggerMin
        : {};
    mapRenderer.renderMap(el.map, policyRes.graph, frame, {
      baseLayer: state.baseLayer,
      layers: state.layers,
      selectedLinkId: state.selectedLinkId,
      animPhase: state.animPhase,
      staggerMin,
    });

    // Charts
    charts.drawCompletionChart(el.chartCompletion, state.comparison, state.currentMinute, state.policyId);
    charts.drawFundamentalChart(
      el.chartFundamental,
      policyRes.graph.fundamentalParams,
      frame,
      policyRes.graph,
      state.settings.highDensityThreshold
    );
    charts.drawParetoChart(el.chartPareto, state.comparison, state.policyId);

    const crit = fundamental.criticalPoint(policyRes.graph.fundamentalParams);
    el.legendMax.textContent = `${state.settings.rhoMax.toFixed(1)} 人/m²`;
    el.legendCrit.textContent = `(臨界 ${crit.rhoC.toFixed(2)})`;
    el.fundamentalNote.textContent = `臨界密度 ${crit.rhoC.toFixed(2)} 人/m² で最大比流量 ${crit.qMax.toFixed(2)} 人/(m·s)（歩行速度 ${crit.vC.toFixed(2)} m/s）。網掛け領域はモデル上の高密度指標閾値（${state.settings.highDensityThreshold.toFixed(1)} 人/m²以上）。`;
  }

  function syncInputsFromSettings() {
    const s = state.settings;
    el.inputTotalPeople.value = String(s.totalPeople);
    el.valTotalPeople.textContent = `${fmtInt(s.totalPeople)}人`;
    el.inputV0.value = s.v0.toFixed(2);
    el.valV0.textContent = `${s.v0.toFixed(2)} m/s`;
    el.inputDepMean.value = String(s.departureMeanMin);
    el.valDepMean.textContent = `${s.departureMeanMin}分`;
    el.inputDepSpread.value = String(s.departureSpreadMin);
    el.valDepSpread.textContent = `${s.departureSpreadMin}分`;
    el.inputCompliance.value = String(Math.round(s.complianceRate * 100));
    el.valCompliance.textContent = `${Math.round(s.complianceRate * 100)}%`;
    el.inputModeAccept.value = String(Math.round(s.modeShiftAcceptance * 100));
    el.valModeAccept.textContent = `${Math.round(s.modeShiftAcceptance * 100)}%`;
    el.inputSeed.value = String(s.seed);
    el.inputTransitBoost.value = String(s.transitBoostPct);
    el.valTransitBoost.textContent = `${s.transitBoostPct}%`;

    for (const z of network.ZONES) {
      const inp = document.getElementById(`zone-${z.id}`);
      const out = document.getElementById(`val-zone-${z.id}`);
      if (inp && out) {
        const val = s.zonePopulations[z.id] ?? 0;
        inp.value = String(val);
        out.textContent = `${fmtInt(val)}人`;
      }
    }

    syncSelectedRoadUI();

    for (const h of network.HUBS) {
      const cfg = s.hubs[h.id];
      const holdInp = document.getElementById(`hub-hold-${h.id}`);
      if (holdInp) holdInp.value = String(cfg.holdCapacity);
      if (h.mode === "rail") {
        const hwInp = document.getElementById(`hub-hw-${h.id}`);
        const capInp = document.getElementById(`hub-cap-${h.id}`);
        if (hwInp) hwInp.value = String(cfg.headwayMin);
        if (capInp) capInp.value = String(cfg.vehicleCapacity);
      } else {
        const busInp = document.getElementById(`hub-bus-${h.id}`);
        if (busInp) busInp.value = String(cfg.busHourlyCapacity ?? 6400);
      }
    }
  }

  function syncSelectedRoadUI() {
    const link = network.LINKS.find((l) => l.id === state.selectedLinkId) ?? network.LINKS[0];
    state.selectedLinkId = link.id;
    el.selectRoad.value = link.id;
    const width = state.settings.roadWidths[link.id] ?? link.widthM;
    const closed = Boolean(state.settings.closedRoads[link.id]);
    el.inputRoadWidth.value = String(width);
    el.valRoadWidth.textContent = `${width.toFixed(1)} m`;
    el.inputRoadClosed.checked = closed;
    const crit = fundamental.criticalPoint(state.settings);
    const maxPerMin = closed ? 0 : Math.round(width * crit.qMax * 60);
    el.roadInfoNote.textContent = `${link.name}（延長 ${link.lengthM}m / ${link.isBridge ? "橋梁" : "一般道路"}）: 理論最大通過容量 ${maxPerMin.toLocaleString("ja")} 人/分`;
    for (const btn of el.quickRoadButtons.querySelectorAll("button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.link === link.id));
    }
  }

  function initStaticControls() {
    // Policy buttons
    el.policyButtons.replaceChildren(
      ...optimizer.POLICY_META.map((p) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.policy = p.id;
        btn.textContent = p.label;
        btn.setAttribute("aria-pressed", String(p.id === state.policyId));
        btn.addEventListener("click", () => {
          state.policyId = p.id;
          state.currentMinute = Math.min(state.currentMinute, activePolicyResult().frames.length - 1);
          renderAllViews();
        });
        return btn;
      })
    );

    // Objective dropdown
    el.objective.replaceChildren(
      ...optimizer.OBJECTIVES.map((o) => {
        const opt = document.createElement("option");
        opt.value = o.id;
        opt.textContent = o.label;
        return opt;
      })
    );
    el.objective.value = state.objectiveId;
    el.objective.addEventListener("change", () => {
      state.objectiveId = el.objective.value;
      rebuildAndRender();
    });

    // Presets
    el.presets.replaceChildren(
      ...network.PRESETS.map((preset) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.preset = preset.id;
        btn.textContent = preset.label;
        btn.setAttribute("aria-pressed", String(preset.id === state.presetId));
        btn.addEventListener("click", () => {
          state.presetId = preset.id;
          state.settings = preset.apply();
          state.currentMinute = 0;
          syncInputsFromSettings();
          rebuildAndRender();
        });
        return btn;
      })
    );

    // Completion chart legend
    el.completionLegend.replaceChildren(
      ...optimizer.POLICY_META.map((p) => {
        const span = document.createElement("span");
        const dot = document.createElement("span");
        dot.className = "legend-dot";
        dot.style.background = charts.POLICY_COLORS[p.id];
        span.append(dot, document.createTextNode(p.shortLabel));
        return span;
      })
    );

    // Zone population sliders
    el.zoneInputs.replaceChildren(
      ...network.ZONES.map((z) => {
        const div = document.createElement("div");
        div.className = "field";
        const label = document.createElement("label");
        label.htmlFor = `zone-${z.id}`;
        label.textContent = z.name + " ";
        const out = document.createElement("output");
        out.id = `val-zone-${z.id}`;
        label.append(out);
        const inp = document.createElement("input");
        inp.id = `zone-${z.id}`;
        inp.type = "range";
        inp.min = "1000";
        inp.max = "40000";
        inp.step = "500";
        inp.addEventListener("input", () => {
          state.presetId = "custom";
          state.settings.zonePopulations[z.id] = Number(inp.value);
          state.settings.totalPeople = Object.values(state.settings.zonePopulations).reduce((a, b) => a + b, 0);
          syncInputsFromSettings();
        });
        inp.addEventListener("change", rebuildAndRender);
        div.append(label, inp);
        return div;
      })
    );

    // Road selector & quick buttons
    const keyLinks = ["BR_C", "BR_W", "BR_E", "L_I6_I8", "L_I8_S2", "L_I4_B1"];
    el.quickRoadButtons.replaceChildren(
      ...keyLinks.map((id) => {
        const l = network.LINKS.find((x) => x.id === id);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.link = id;
        btn.textContent = l.name;
        btn.addEventListener("click", () => {
          state.selectedLinkId = id;
          syncSelectedRoadUI();
          renderFrameDependentViews();
        });
        return btn;
      })
    );

    el.selectRoad.replaceChildren(
      ...network.LINKS.map((l) => {
        const opt = document.createElement("option");
        opt.value = l.id;
        opt.textContent = `${l.name} (${l.widthM}m)`;
        return opt;
      })
    );
    el.selectRoad.addEventListener("change", () => {
      state.selectedLinkId = el.selectRoad.value;
      syncSelectedRoadUI();
      renderFrameDependentViews();
    });

    // Hub controls
    el.hubControls.replaceChildren(
      ...network.HUBS.map((h) => {
        const box = document.createElement("div");
        box.className = "hub-box";
        const h3 = document.createElement("h3");
        h3.textContent = h.name;
        box.append(h3);

        const mkNum = (id, text, min, max, step, onChange) => {
          const lbl = document.createElement("label");
          lbl.textContent = text;
          const inp = document.createElement("input");
          inp.type = "number";
          inp.id = id;
          inp.min = String(min);
          inp.max = String(max);
          inp.step = String(step);
          inp.addEventListener("change", () => {
            state.presetId = "custom";
            onChange(Math.max(min, Math.min(max, Number(inp.value) || min)));
            syncInputsFromSettings();
            rebuildAndRender();
          });
          lbl.append(inp);
          box.append(lbl);
        };

        mkNum(`hub-hold-${h.id}`, "構内収容(人)", 400, 10000, 200, (v) => {
          state.settings.hubs[h.id].holdCapacity = v;
        });
        if (h.mode === "rail") {
          mkNum(`hub-hw-${h.id}`, "発車間隔(分)", 2, 20, 0.5, (v) => {
            state.settings.hubs[h.id].headwayMin = v;
          });
          mkNum(`hub-cap-${h.id}`, "列車定員(人)", 400, 3000, 100, (v) => {
            state.settings.hubs[h.id].vehicleCapacity = v;
          });
        } else {
          mkNum(`hub-bus-${h.id}`, "輸送能力(人/時)", 1500, 20000, 400, (v) => {
            state.settings.hubs[h.id].busHourlyCapacity = v;
            state.settings.hubs[h.id].vehicleCapacity = Math.round((v * state.settings.hubs[h.id].headwayMin) / 60);
          });
        }
        return box;
      })
    );

    // Populate assumption ledger summary
    if (ledgerData?.entries) {
      const kindLabels = {
        fact: "出典・事実",
        estimate: "合成・推定値",
        question: "未確認事項",
        constraint: "制約",
        objective: "目的",
        hypothesis: "仮説",
        decision: "判断方針",
      };
      el.ledgerSummary.replaceChildren(
        ...ledgerData.entries.map((entry) => {
          const item = document.createElement("div");
          item.className = "ledger-item";
          const strong = document.createElement("strong");
          strong.textContent = `${entry.id} [${kindLabels[entry.kind] ?? entry.kind}]`;
          const text = document.createTextNode(entry.statement);
          item.append(strong, text);
          if (entry.kind === "estimate") {
            const detail = document.createElement("div");
            detail.style.color = "#51665e";
            detail.textContent = `範囲: ${entry.low} 〜 ${entry.high} ${entry.unit}（標準 ${entry.typical}）`;
            item.append(detail);
          }
          return item;
        })
      );
    }
  }

  function bindEvents() {
    // Total population slider proportionally scales zones
    el.inputTotalPeople.addEventListener("input", () => {
      state.presetId = "custom";
      const nextTotal = Number(el.inputTotalPeople.value);
      const curSum = Object.values(state.settings.zonePopulations).reduce((a, b) => a + b, 0) || 1;
      let acc = 0;
      network.ZONES.forEach((z, idx) => {
        if (idx === network.ZONES.length - 1) {
          state.settings.zonePopulations[z.id] = Math.max(500, nextTotal - acc);
        } else {
          const val = Math.max(500, Math.round((nextTotal * state.settings.zonePopulations[z.id]) / curSum));
          state.settings.zonePopulations[z.id] = val;
          acc += val;
        }
      });
      state.settings.totalPeople = Object.values(state.settings.zonePopulations).reduce((a, b) => a + b, 0);
      syncInputsFromSettings();
    });
    el.inputTotalPeople.addEventListener("change", rebuildAndRender);

    const bindRange = (input, key, scale = 1, transform = Number) => {
      input.addEventListener("input", () => {
        state.presetId = "custom";
        state.settings[key] = transform(input.value) / scale;
        syncInputsFromSettings();
      });
      input.addEventListener("change", rebuildAndRender);
    };
    bindRange(el.inputV0, "v0", 1);
    bindRange(el.inputDepMean, "departureMeanMin", 1);
    bindRange(el.inputDepSpread, "departureSpreadMin", 1);
    bindRange(el.inputCompliance, "complianceRate", 100);
    bindRange(el.inputModeAccept, "modeShiftAcceptance", 100);
    bindRange(el.inputTransitBoost, "transitBoostPct", 1);

    el.applySeed.addEventListener("click", () => {
      state.presetId = "custom";
      state.settings.seed = Math.max(1, Math.round(Number(el.inputSeed.value) || 20261205));
      syncInputsFromSettings();
      rebuildAndRender();
    });

    el.inputRoadWidth.addEventListener("input", () => {
      state.presetId = "custom";
      state.settings.roadWidths[state.selectedLinkId] = Number(el.inputRoadWidth.value);
      syncSelectedRoadUI();
    });
    el.inputRoadWidth.addEventListener("change", rebuildAndRender);

    el.inputRoadClosed.addEventListener("change", () => {
      state.presetId = "custom";
      state.settings.closedRoads[state.selectedLinkId] = el.inputRoadClosed.checked;
      syncSelectedRoadUI();
      rebuildAndRender();
    });

    el.resetDefaults.addEventListener("click", () => {
      state.presetId = "standard";
      state.settings = network.createDefaultSettings();
      state.currentMinute = 0;
      syncInputsFromSettings();
      rebuildAndRender();
    });

    // Map click to select road
    el.map.addEventListener("click", (event) => {
      const rect = el.map.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * network.MAP_WIDTH;
      const y = ((event.clientY - rect.top) / rect.height) * network.MAP_HEIGHT;
      const hit = mapRenderer.hitTestLink(activePolicyResult().graph, x, y);
      if (hit) {
        state.selectedLinkId = hit;
        syncSelectedRoadUI();
        renderFrameDependentViews();
      }
    });

    // Layer toggles
    for (const [checkbox, key] of [
      [el.showHeatmap, "showHeatmap"],
      [el.showFlows, "showFlows"],
      [el.showHubs, "showHubs"],
      [el.showExclusions, "showExclusions"],
    ]) {
      checkbox.addEventListener("change", () => {
        state.layers[key] = checkbox.checked;
        if (key === "showExclusions") {
          state.baseLayer = mapRenderer.buildBaseLayer(activePolicyResult().graph, state.layers);
        }
        renderFrameDependentViews();
      });
    }

    // Timeline playback
    el.play.addEventListener("click", () => {
      state.playing = !state.playing;
      el.play.textContent = state.playing ? "一時停止" : "再生";
      if (state.playing) {
        if (state.currentMinute >= activePolicyResult().frames.length - 1) state.currentMinute = 0;
        state.lastRafTs = performance.now();
        requestAnimationFrame(tickPlayback);
      }
    });
    el.playSpeed.addEventListener("change", () => {
      state.speed = Number(el.playSpeed.value) || 4;
    });
    el.resetPlayback.addEventListener("click", () => {
      state.playing = false;
      el.play.textContent = "再生";
      state.currentMinute = 0;
      el.clock.value = "0";
      renderFrameDependentViews();
    });
    el.clock.addEventListener("input", () => {
      state.currentMinute = Number(el.clock.value) || 0;
      renderFrameDependentViews();
    });

    // Accessible Tabs
    const tabs = Array.from(document.querySelectorAll('.tab-bar [role="tab"]'));
    const activateTab = (tab) => {
      tabs.forEach((t) => {
        const active = t === tab;
        t.setAttribute("aria-selected", String(active));
        const panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !active;
      });
    };
    tabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => activateTab(tab));
      tab.addEventListener("keydown", (e) => {
        let next = null;
        if (e.key === "ArrowRight") next = tabs[(idx + 1) % tabs.length];
        else if (e.key === "ArrowLeft") next = tabs[(idx - 1 + tabs.length) % tabs.length];
        else if (e.key === "Home") next = tabs[0];
        else if (e.key === "End") next = tabs[tabs.length - 1];
        if (next) {
          e.preventDefault();
          next.focus();
          activateTab(next);
        }
      });
    });

    // Sensitivity analysis
    el.runSensitivity.addEventListener("click", () => {
      el.sensitivityStatus.textContent = "12回のモンテカルロ試算を実行中です…";
      setTimeout(() => {
        const sens = optimizer.runSensitivityAnalysis(state.settings, state.objectiveId, { trials: 12 });
        el.sensitivityStatus.textContent = `試行完了（${sens.trials}回・シード ${state.settings.seed} 基準）。`;
        el.sensitivityResults.hidden = false;

        const flipDiv = document.createElement("div");
        flipDiv.className = "sens-flip";
        flipDiv.textContent = sens.flipNote;

        const wrap = document.createElement("div");
        wrap.className = "sens-table-wrap";
        const tbl = document.createElement("table");
        tbl.innerHTML =
          "<thead><tr><th>施策</th><th>1位回数</th><th>平均完了</th><th>完了範囲</th><th>平均最大密度</th></tr></thead>";
        const tb = document.createElement("tbody");
        for (const row of sens.summary) {
          const tr = document.createElement("tr");
          tr.innerHTML = `<td>${row.label}</td><td>${row.wins}/${sens.trials} (${Math.round(row.winRate * 100)}%)</td><td>${row.meanCompletion.toFixed(1)}分</td><td>${row.minCompletion.toFixed(0)}〜${row.maxCompletion.toFixed(0)}分</td><td>${row.meanMaxDensity.toFixed(2)} 人/m²</td>`;
          tb.append(tr);
        }
        tbl.append(tb);
        wrap.append(tbl);
        el.sensitivityResults.replaceChildren(flipDiv, wrap);
      }, 20);
    });
  }

  function tickPlayback(now) {
    if (!state.playing) return;
    const dtWall = Math.min(0.1, (now - state.lastRafTs) / 1000);
    state.lastRafTs = now;
    const frames = activePolicyResult().frames;
    const maxFrame = frames.length - 1;
    state.currentMinute = Math.min(maxFrame, state.currentMinute + dtWall * state.speed * 1.4);
    state.animPhase = (state.animPhase + dtWall * 0.45 * Math.sqrt(state.speed)) % 1;
    el.clock.value = String(Math.round(state.currentMinute));
    renderFrameDependentViews();
    if (state.currentMinute >= maxFrame) {
      state.playing = false;
      el.play.textContent = "再生";
      return;
    }
    requestAnimationFrame(tickPlayback);
  }

  initStaticControls();
  bindEvents();
  syncInputsFromSettings();
  rebuildAndRender();
})();
