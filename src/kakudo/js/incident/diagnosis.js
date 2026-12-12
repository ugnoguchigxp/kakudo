(() => {
  "use strict";

  const node = typeof module === "object";
  const { unique, requireThat, own } = node ? require("./topology.js") : globalThis.Kakudo.incident.topology;
  const { trusted } = node ? require("./observations.js") : globalThis.Kakudo.incident.observations;
  const { faults, unknown, probeCatalog, symptomEvents, metricSignals } = node ? require("./catalog.js") : globalThis.Kakudo.incident.catalog;
  const byFault = new Map(faults.map((fault) => [fault.id, fault]));
  const severityWeight = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, CRITICAL: 4, UNKNOWN: 0 };
  const outcomes = ["abnormal", "normal", "inconclusive"];
  const confirmedDownEvents = new Set(["component_down", "service_unavailable", "job_failed", "instance_state_stopped",
    "database_health_failed", "upstream_health_failed", "peer_session_lost"]);

  function measureHealth(graph, events) {
    const reports = new Map();
    for (const event of events) {
      if (!event.componentId || !trusted(event)) continue;
      let status;
      if (["component_healthy", "job_completed", "service_check_ok", "business_resumed"].includes(event.eventType)) status = "healthy";
      if (confirmedDownEvents.has(event.eventType)) status = "down";
      if ((symptomEvents.includes(event.eventType) || event.eventType === "component_degraded") && !status) status = "degraded";
      if (!status) continue;
      const previous = reports.get(event.componentId);
      if (previous && previous.event.earliestUtc > event.latestUtc) continue;
      const conflict = previous && previous.status !== status && previous.event.latestUtc >= event.earliestUtc;
      if (conflict) {
        reports.set(event.componentId, { status: "unknown", event, conflict: true });
      } else {
        reports.set(event.componentId, { status, event, conflict: false });
      }
    }
    const healthy = new Set(), failed = [], anomalies = [];
    for (const [id, item] of reports) {
      if (item.status === "healthy") healthy.add(id);
      if (item.status === "down") failed.push({ id, sites: item.event.affectedSites });
      if (item.status === "down" || item.status === "degraded") anomalies.push(item.event);
    }
    const status = Object.fromEntries([...graph.nodes].map(([id]) => [id, reports.get(id)?.status ?? "unknown"]));
    return { healthy, failed, anomalies, reports, status };
  }

  function evidenceFor(fault, target, rows, context) {
    const supports = [], contradicts = [];
    for (const event of rows) {
      if (!trusted(event)) continue;
      const isProbe = event.eventType === "probe_result" && event.probeType === fault.probe;
      const matches = fault.signals.includes(event.eventType);
      const threshold = own(metricSignals, event.eventType) && fault.signals.includes(metricSignals[event.eventType]) &&
        Number.isFinite(event.value) && Array.isArray(event.normalRange) && event.normalRange.length === 2 &&
        event.normalRange.every(Number.isFinite) && event.normalRange[0] <= event.normalRange[1] && event.value > event.normalRange[1];
      const suggestive = fault.id === "DEPLOY_REGRESSION" && event.eventType === "deployment_applied";
      const disproves = isProbe && event.outcome === "normal" || !fault.partial &&
        context.reports.get(target)?.event === event && context.healthy.has(target);
      if (disproves) contradicts.push({ event, weight: event.reliability,
        reason: isProbe ? "対象の調査が正常" : "対象が稼働している観測" });
      if (!matches && !threshold && !suggestive && !(isProbe && event.outcome === "abnormal")) continue;
      const related = context.anomalies.find((symptom) => fault.symptoms.includes(symptom.eventType) &&
        context.graph.dependencies(symptom.componentId).has(target));
      if (suggestive && related && event.earliestUtc > related.latestUtc) {
        contradicts.push({ event, weight: event.reliability, reason: "変更が関連する異常より後に発生" });
      } else {
        supports.push({ event, weight: event.reliability * (suggestive ? 0.16 : threshold ? 0.65 : isProbe ? 0.78 : 1),
          reason: suggestive ? "変更時期が近接" : threshold ? "観測値が指定された正常範囲の上限を超過" :
            isProbe ? "対象の調査が異常" : "原因モデルに対応する観測" });
      }
    }
    return { supports, contradicts };
  }

  function distinctEvidence(items) {
    const groups = new Map();
    for (const { event, weight, reason } of items) {
      const prior = groups.get(event.groupId);
      if (!prior || prior.weight < weight) groups.set(event.groupId, { id: event.id, groupId: event.groupId, weight, reason });
    }
    return [...groups.values()];
  }

  const weightOf = (evidence) => evidence.reduce((sum, { weight }) => sum + weight, 0);
  function strengthFor(supports, contradicts) {
    if (contradicts >= 0.6 && contradicts >= supports * 0.8) return "CONTRADICTED";
    if (supports >= 0.8 && contradicts < 0.55) return "STRONGLY_SUPPORTED";
    if (supports >= 0.55 && supports > contradicts) return "SUPPORTED";
    return "POSSIBLE";
  }

  function candidates(context, nominatedIds) {
    const { graph, anomalies, events, healthy } = context;
    const upstream = new Set(anomalies.flatMap(({ componentId }) => [...graph.dependencies(componentId)]));
    const observed = new Map();
    for (const event of events) {
      if (!event.componentId) continue;
      if (!observed.has(event.componentId)) observed.set(event.componentId, []);
      observed.get(event.componentId).push(event);
    }
    const symptomIds = unique(anomalies.map(({ componentId }) => componentId));
    const symptomCount = symptomIds.length;
    const impacts = new Map();
    const result = [];
    for (const [componentId, target] of graph.nodes) {
      const rows = observed.get(componentId) ?? [];
      const relevant = upstream.has(componentId) || rows.some((event) => trusted(event) && event.eventType !== "component_healthy");
      for (const fault of faults) {
        const id = fault.id + "@" + componentId, nominated = nominatedIds.has(id);
        if ((!relevant && !nominated) || !fault.kinds.includes(target.kind)) continue;
        const { supports, contradicts } = evidenceFor(fault, componentId, rows, context);
        const scopedSignals = supports.filter(({ event }) => event.affectedSites?.length);
        const sites = fault.partial && supports.length && scopedSignals.length === supports.length
          ? unique(scopedSignals.flatMap(({ event }) => event.affectedSites)).sort() : undefined;
        const impactId = JSON.stringify([componentId, sites]);
        if (!impacts.has(impactId)) impacts.set(impactId, graph.impact([{ id: componentId, sites }], { healthy }));
        const impact = impacts.get(impactId);
        const affected = new Set(impact.nodes);
        const explains = symptomIds.filter((id) => affected.has(id) &&
          anomalies.some((event) => event.componentId === id && (id === componentId || fault.symptoms.includes(event.eventType))));
        const surviving = [...healthy].filter((id) => id !== componentId && affected.has(id));
        if (!explains.length && !supports.length && !contradicts.length && !nominated) continue;
        const positive = distinctEvidence(supports);
        const negative = distinctEvidence(contradicts);
        const support = weightOf(positive);
        const against = weightOf(negative);
        const coverage = explains.length / (symptomCount || 1);
        const survivingPenalty = Math.min(3, surviving.length * (fault.partial ? 0.08 : 0.25));
        const latestClear = contradicts.some(({ event }) => event.eventType === "probe_result");
        const probeMissing = !rows.some((event) => trusted(event) && event.eventType === "probe_result" &&
          event.probeType === fault.probe && event.outcome !== "inconclusive");
        const strength = strengthFor(support, against);
        result.push({ id, faultId: fault.id, components: [componentId], label: fault.label,
          layer: fault.layer, impact, explains, surviving, sites, supports: positive, contradicts: negative,
          score: 6 * support - 5 * against + 3 * coverage - survivingPenalty, strength,
          topologyScore: 3 * coverage - survivingPenalty, severityScore: Math.max(0, ...supports.map(({ event }) => severityWeight[event.severity])),
          missing: probeMissing ? [probeCatalog[fault.probe][0], ...(graph.complete ? [] : ["未確認の依存関係"])] : [],
          rationale: ["説明可能な異常 " + explains.length + "件", "想定影響内で稼働を確認 " + surviving.length + "件",
            ...(fault.partial && surviving.length ? ["拠点別の部分障害の可能性を保持"] : []),
            ...(latestClear ? ["対象を絞った正常応答を考慮"] : [])],
          prevention: fault.prevention, recoveryMethod: fault.action });
      }
    }
    return result.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  }

  function pairCandidates(singles, context, nominated) {
    const shortlist = singles.filter(({ strength, explains }) => strength !== "CONTRADICTED" && explains.length).slice(0, 18);
    const pairs = new Map();
    const distinct = (items) => [...new Map(items.sort((a, b) => a.weight - b.weight).map((item) => [item.groupId, item])).values()];
    const symptomCount = new Set(context.anomalies.map(({ componentId }) => componentId)).size;
    function combine(a, b, prior = false) {
      if (!a || !b || a.components[0] === b.components[0]) return;
      const explains = unique([...a.explains, ...b.explains]);
      if (!prior && explains.length <= Math.max(a.explains.length, b.explains.length)) return;
      const id = [a.id, b.id].sort().join("+");
      if (pairs.has(id)) return;
      const supports = distinct([...a.supports, ...b.supports]);
      // Correlated evidence for a single fault must not give the second fault a full score.
      const independent = supports.length >= 2 && weightOf(a.supports) >= 0.5 && weightOf(b.supports) >= 0.5;
      const supportingWeight = independent ? weightOf(supports) : Math.max(weightOf(a.supports), weightOf(b.supports));
      const contradicts = distinct([...a.contradicts, ...b.contradicts]);
      const coverage = explains.length / (symptomCount || 1);
      const impact = context.graph.impact([a, b].map(({ components, sites }) => ({ id: components[0], sites })), { healthy: context.healthy });
      const surviving = impact.nodes.filter((component) => context.healthy.has(component));
      const strengths = [a.strength, b.strength];
      const strength = strengths.includes("CONTRADICTED") ? "CONTRADICTED" : !independent ? "POSSIBLE" :
        strengths.every((value) => value === "STRONGLY_SUPPORTED") ? "STRONGLY_SUPPORTED" : "SUPPORTED";
      pairs.set(id, { id, label: a.label + " ＋ " + b.label, members: [a.id, b.id],
        components: [...a.components, ...b.components], layer: "複合原因", explains, surviving, supports, contradicts, strength, impact,
        score: 6 * supportingWeight - 5 * weightOf(contradicts) + 3 * coverage - Math.min(3, 0.12 * surviving.length) - 3.5,
        missing: unique([...a.missing, ...b.missing]), rationale: [prior ? "確率モデルで指定された複合仮説" : "各原因が別の異常を説明する二原因の組み合わせ"] });
    }
    for (let index = 0; index < shortlist.length; index++) {
      for (const b of shortlist.slice(index + 1)) {
        combine(shortlist[index], b);
      }
    }
    const searched = [...pairs.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 10);
    const known = new Map(singles.map((item) => [item.id, item]));
    for (const id of nominated) {
      const [a, b, ...others] = id.split("+");
      if (b && !others.length) combine(known.get(a), known.get(b), true);
    }
    return [...new Map([...searched, ...nominated.map((id) => pairs.get(id)).filter(Boolean)].map((item) => [item.id, item])).values()];
  }

  function entropy(probabilities) {
    return -probabilities.reduce((sum, probability) => sum + (probability > 0 ? probability * Math.log2(probability) : 0), 0);
  }

  function informationGain(priors, likelihoods) {
    requireThat(priors.length > 0 && likelihoods.length === priors.length && likelihoods[0]?.length > 0,
      "情報利得の仮説と結果を指定してください。");
    requireThat(priors.every((p) => Number.isFinite(p) && p >= 0) &&
      Math.abs(priors.reduce((total, p) => total + p, 0) - 1) < 1e-8 &&
      likelihoods.every((row) => row.length === likelihoods[0].length && row.every((p) => Number.isFinite(p) && p >= 0) &&
        Math.abs(row.reduce((total, p) => total + p, 0) - 1) < 1e-8), "確率の合計は1である必要があります。");
    let conditionalEntropy = 0;
    for (let index = 0; index < likelihoods[0].length; index++) {
      const joint = priors.map((probability, row) => probability * likelihoods[row][index]);
      const observed = joint.reduce((total, value) => total + value, 0);
      if (observed) conditionalEntropy += observed * entropy(joint.map((p) => p / observed));
    }
    return Math.max(0, entropy(priors) - conditionalEntropy);
  }

  function outcomeModel(raw, ids) {
    if (!raw || !ids.every((id) => own(raw, id))) return null;
    const rows = ids.map((id) => outcomes.map((value) => raw[id]?.[value] ?? 0));
    informationGain(ids.map(() => 1 / ids.length), rows);
    return rows;
  }

  function modelPosterior(model, hypotheses, events) {
    if (model == null) return { method: "qualitative", basis: "定性的な支持度" };
    const known = new Set(hypotheses.map(({ id }) => id));
    const entries = Object.entries(model.priors ?? {});
    requireThat(typeof model.basis === "string" && model.basis.trim() && model.exclusive === true &&
      model.independentGroups === true && own(model.priors ?? {}, unknown.id) && entries.length >= 2 &&
      entries.every(([id, value]) => known.has(id) && Number.isFinite(value) && value > 0),
    "確率モデルには根拠・相互排他・証拠グループ間の条件付き独立・UNKNOWN_OTHERを含む正の事前確率が必要です。");
    const ids = entries.map(([id]) => id);
    const total = entries.reduce((sum, [, prior]) => sum + prior, 0);
    requireThat(Number.isFinite(total) && Math.abs(total - 1) < 1e-8, "事前確率の合計は1である必要があります。");
    const logScores = entries.map(([, prior]) => Math.log(prior));
    const applied = new Set();
    for (const event of events) {
      if (!trusted(event) || applied.has(event.groupId)) continue;
      const joint = model.groupLikelihoods && own(model.groupLikelihoods, event.groupId) ? model.groupLikelihoods[event.groupId] : null;
      let likelihood = joint && ids.map((id) => joint[id]);
      if (!likelihood && event.eventType === "probe_result") {
        const probeId = event.probeType + "@" + event.componentId;
        if (model.probeOutcomes && own(model.probeOutcomes, probeId)) {
          const modelRows = outcomeModel(model.probeOutcomes[probeId], ids);
          const outcome = outcomes.indexOf(event.outcome);
          if (modelRows && outcome !== -1) {
            likelihood = modelRows.map((row) => event.reliability * row[outcome] + (1 - event.reliability) / outcomes.length);
          }
        }
      }
      if (!likelihood) continue;
      requireThat(likelihood.every((value) => Number.isFinite(value) && value >= 0 && value <= 1), "証拠グループの尤度を確認してください。");
      likelihood.forEach((value, index) => { logScores[index] += Math.log(value); });
      applied.add(event.groupId);
    }
    const max = Math.max(...logScores);
    if (!Number.isFinite(max)) return { method: "qualitative", basis: "全仮説の尤度が0になったため定性的に評価" };
    const weights = logScores.map((log) => Math.exp(log - max));
    const normalization = weights.reduce((sum, value) => sum + value, 0);
    return {
      method: "bayesian", basis: model.basis, probabilities: Object.fromEntries(ids.map((id, index) => [id, weights[index] / normalization])),
      priors: model.priors, appliedGroups: [...applied],
      omittedGroups: unique(events.map(({ groupId }) => groupId)).filter((id) => !applied.has(id)),
      assumptions: "指定した相互排他的な仮説集合内の確率。組み合わせは一つの仮説として指定。証拠グループ間の条件付き独立を仮定。",
    };
  }

  function diagnose(graph, observationSet, probabilityModel) {
    const events = observationSet.events;
    const health = measureHealth(graph, events);
    const context = { graph, events, ...health };
    const nominations = Object.keys(probabilityModel?.priors ?? {});
    const singles = candidates(context, new Set(nominations.flatMap((id) => id.split("+"))));
    const pairs = pairCandidates(singles, context, nominations);
    const symptoms = unique(health.anomalies.map(({ componentId }) => componentId));
    const unknownCandidate = { ...unknown, faultId: unknown.id, components: [], impact: graph.impact(health.failed, health),
      strength: "UNKNOWN", supports: [], contradicts: [], explains: symptoms, score: singles.some(({ strength }) =>
        ["STRONGLY_SUPPORTED", "SUPPORTED"].includes(strength)) ? 0.9 : 3.4,
      missing: ["未確認の依存関係・観測経路・登録外の故障を確認"],
      rationale: ["観測不足やモデル外の原因の可能性を保持"] };
    const ranked = [...singles, ...pairs, unknownCandidate].sort((a, b) =>
      Number(a.strength === "CONTRADICTED") - Number(b.strength === "CONTRADICTED") || b.score - a.score || a.id.localeCompare(b.id));
    const probability = modelPosterior(probabilityModel, ranked, events);
    if (probability.method === "bayesian") {
      const value = (id) => own(probability.probabilities, id) ? probability.probabilities[id] : -1;
      ranked.sort((a, b) => value(b.id) - value(a.id) || b.score - a.score);
    }
    ranked.forEach((hypothesis, index) => {
      hypothesis.rank = index + 1;
      hypothesis.probability = probability.probabilities?.[hypothesis.id] ?? null;
    });
    const unavailable = graph.impact(health.failed, health);
    const impact = graph.impact(health.anomalies.map((event) => ({ id: event.componentId, sites: event.affectedSites })), health);
    const downstreamSymptoms = symptoms.filter((id) => !symptoms.some((other) => id !== other &&
      graph.dependencies(other).has(id) && !graph.dependencies(id).has(other)));
    const common = graph.commonDependencies(downstreamSymptoms);
    const singlePoints = common.filter((id) => {
      const affected = new Set(graph.impact([id], health).nodes);
      return downstreamSymptoms.every((symptom) => affected.has(symptom));
    });
    const baseline = (key) => singles.slice().sort((a, b) => b[key] - a[key] || a.id.localeCompare(b.id))
      .filter((item) => item[key] > 0).map(({ id }) => id);
    return { health, report: { ranked, probability, status: ranked[0].faultId === unknown.id ? "UNKNOWN" : "HYPOTHESES",
      topologyComplete: graph.complete, health: health.status, observedImpact: impact, confirmedUnavailable: unavailable, symptoms, commonDependencies: common,
      singlePoints, exploration: { maxCauses: 2, pairShortlist: 18, maxPairs: 10 },
      baseline: { severity: baseline("severityScore"), topology: baseline("topologyScore") } } };
  }

  function probes(diagnosis, graph, observationSet, options) {
    const { ranked, probability } = diagnosis;
    const considered = ranked.filter(({ strength }) => strength !== "CONTRADICTED").slice(0, 18);
    const ids = Object.keys(probability.probabilities ?? {});
    const priors = ids.map((id) => probability.probabilities[id]);
    const permissions = new Set(options.permissions ?? []);
    const overrides = options.probeOverrides ?? {};
    const modeled = options.probabilityModel?.probeOutcomes ?? {};
    const choices = new Map();
    function add(type, target, hypothesis, mandatory = false) {
      const id = type + "@" + target;
      if (!choices.has(id)) {
        const [label, minutes, permission, channel] = probeCatalog[type];
        const override = own(overrides, id) ? overrides[id] : {};
        const time = override.minutes ?? minutes;
        const reliability = override.reliability ?? 0.8;
        const cost = override.cost ?? 0;
        requireThat(Number.isFinite(time) && time > 0 && Number.isFinite(reliability) && reliability >= 0 && reliability <= 1 &&
          Number.isFinite(cost) && cost >= 0, "調査時間・信頼性・費用を確認してください。");
        choices.set(id, { id, type, target, label, minutes: time, permission, channel, cost, reliability, outcomes,
          sideEffects: override.sideEffects ?? "読み取り",
          feasible: override.feasible !== false && permissions.has(permission), safe: override.sideEffects == null || override.sideEffects === "読み取り",
          distinguishes: [], mandatory, done: false });
      }
      const item = choices.get(id);
      if (hypothesis && !item.distinguishes.includes(hypothesis)) item.distinguishes.push(hypothesis);
      item.mandatory ||= mandatory;
    }
    for (const hypothesis of considered) {
      if (hypothesis.faultId && byFault.has(hypothesis.faultId)) {
        add(byFault.get(hypothesis.faultId).probe, hypothesis.components[0], hypothesis.id);
      }
      for (const member of hypothesis.members ?? []) {
        const source = ranked.find(({ id }) => id === member);
        add(byFault.get(source.faultId).probe, source.components[0], hypothesis.id);
      }
    }
    for (const event of observationSet.events.filter(trusted)) {
      if (event.eventType === "monitor_unavailable" && event.componentId) add("monitorStatus", event.componentId, null, true);
      if (event.eventType === "invariant_check_failed" && event.componentId) add("transactionStatus", event.componentId, null, true);
      if (event.eventType === "probe_result" && event.componentId && own(probeCatalog, event.probeType)) {
        add(event.probeType, event.componentId, null);
      }
    }
    for (const target of options.pendingTransactionTargets ?? []) add("transactionStatus", target, null, true);
    if (!choices.size || (diagnosis.status === "UNKNOWN" && !diagnosis.symptoms.length)) {
      const monitor = [...graph.nodes.values()].find((item) => item.monitor === true);
      add("monitorStatus", monitor?.id ?? diagnosis.symptoms[0] ?? graph.nodes.keys().next().value, null, true);
    }
    for (const choice of choices.values()) {
      const matching = observationSet.events.filter((event) => trusted(event) && event.componentId === choice.target &&
        event.eventType === "probe_result" && event.probeType === choice.type);
      choice.done = matching.length > 0 && ["abnormal", "normal"].includes(matching.at(-1).outcome);
      const model = ids.length && own(modeled, choice.id) ? outcomeModel(modeled[choice.id], ids) : null;
      choice.informationGainBits = model ? informationGain(priors,
        model.map((row) => row.map((value) => choice.reliability * value + (1 - choice.reliability) / outcomes.length))) : null;
      const distinguished = choice.distinguishes.length;
      choice.distinguishedPairs = distinguished * Math.max(0, considered.length - distinguished);
      choice.efficiency = choice.informationGainBits === null ? null : choice.informationGainBits / choice.minutes;
      choice.heuristic = choice.distinguishedPairs * choice.reliability / choice.minutes;
      choice.relationship = { abnormal: choice.distinguishes, normal: choice.distinguishes, inconclusive: [] };
    }
    const sorted = [...choices.values()].sort((a, b) => Number(b.feasible && b.safe) - Number(a.feasible && a.safe) ||
      Number(a.done) - Number(b.done) || Number(b.mandatory) - Number(a.mandatory) ||
      Number(b.efficiency > 0) - Number(a.efficiency > 0) ||
      (b.efficiency ?? b.heuristic) - (a.efficiency ?? a.heuristic) || a.id.localeCompare(b.id));
    return { required: sorted.filter(({ mandatory, done }) => mandatory && !done),
      recommended: sorted.filter(({ mandatory, done, feasible, safe }) => !mandatory && !done && feasible && safe),
      all: sorted, candidates: considered.map(({ id }) => id) };
  }

  function observability(diagnosis, observationSet, probeReport, channels = []) {
    requireThat(Array.isArray(channels), "monitoringChannels を配列で指定してください。");
    const unavailable = unique(observationSet.events.filter((event) => trusted(event) &&
      event.eventType === "monitor_unavailable").map((event) => event.monitor ?? event.source));
    const monitored = channels.filter((channel) => !unavailable.includes(channel));
    const present = new Set(observationSet.events.filter(trusted).map(({ eventType }) => eventType));
    const selected = diagnosis.ranked.filter(({ faultId, strength }) => byFault.has(faultId) && strength !== "CONTRADICTED").slice(0, 12);
    const columns = unique([...symptomEvents.filter((eventType) => present.has(eventType)),
      ...selected.flatMap(({ faultId }) => byFault.get(faultId).signals)]);
    const rows = selected.map(({ id, label, faultId, components }) => {
      const fault = byFault.get(faultId);
      return { id, label, target: components[0], values: columns.map((key) => fault.signals.includes(key) ? 2 : Number(fault.symptoms.includes(key))),
        channel: probeCatalog[fault.probe][3] };
    });
    const ambiguous = [];
    let distinguishable = 0;
    for (let i = 0; i < rows.length; i++) {
      for (const row of rows.slice(i + 1)) {
        const a = rows[i];
        const separable = columns.some((key, index) => present.has(key) && a.values[index] !== row.values[index]) ||
          (a.channel !== row.channel && monitored.some((channel) => channel === a.channel || channel === row.channel));
        if (separable) distinguishable++;
        else ambiguous.push([a.id, row.id]);
      }
    }
    const upgrades = [...new Set(rows.map(({ channel }) => channel))].filter((channel) => !monitored.includes(channel)).map((channel) => {
      const affected = new Set(rows.filter((row) => row.channel === channel).map(({ id }) => id));
      const probesForChannel = probeReport.all.filter((probe) => probe.channel === channel);
      return { channel, newDistinguishablePairs: ambiguous.filter(([a, b]) => affected.has(a) !== affected.has(b)).length,
        informationGainBits: probesForChannel.some(({ informationGainBits }) => informationGainBits !== null)
          ? Math.max(...probesForChannel.map(({ informationGainBits }) => informationGainBits ?? 0)) : null,
        addedMonitoringCost: null, estimatedInvestigationMinutesSaved: null };
    }).sort((a, b) => b.newDistinguishablePairs - a.newDistinguishablePairs || a.channel.localeCompare(b.channel));
    return { columns, rows, distinguishable, indistinguishable: ambiguous.length, ambiguous, unavailable, monitored, upgrades,
      missing: unique([...upgrades.map(({ channel }) => channel), ...unavailable.map((source) => source + " の監視経路"),
        ...(diagnosis.topologyComplete ? [] : ["未確認の依存関係"]), ...(present.size ? [] : ["現在の正常性を裏付ける新しい観測"])]),
      basis: "上位12の単一仮説を対象に観測の識別パターンを比較" };
  }

  const api = { diagnose, probes, observability, entropy, informationGain, measureHealth };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).diagnosis = api;
})();
