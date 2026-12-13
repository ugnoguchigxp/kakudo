(function (input, engine) {
  "use strict";

  // A portable checksum for accidental corruption. Financial reconciliation is independent.
  function checksum(value) {
    const text = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    let a = 2166136261, b = 5381;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 16777619);
      b = Math.imul(b, 33) ^ text.charCodeAt(i);
    }
    return [a, b].map(n => (n >>> 0).toString(16).padStart(8, "0")).join("");
  }

  function verify(report) {
    const fail = () => { throw new Error("保存版の見積結果が欠けているか、明細・合計・条件が一致しません。"); };
    const check = ok => { if (!ok) fail(); };
    check(report.schemaVersion === 2 && Array.isArray(report.ancestors));
    input.timestamp(report.savedAt, "見積版の保存日時");
    const { integrity, ...contents } = report;
    const { result, config: { bundle }, modelVersion: version } = report;
    check(["system-estimate-2.0.0", "system-estimate-2.0.1", "system-estimate-2.1.0", "system-estimate-2.2.0", input.VERSION].includes(version) && result.version === version);
    const modern = version === input.VERSION || version === "system-estimate-2.2.0";
    if (version !== input.VERSION) check(bundle.aiUsage == null);
    if (integrity || modern) check(integrity === checksum(contents));
    const prepared = input.prepare(bundle);
    check(result.scenarios?.length > 0 && result.scenarios.length <= input.MAX_SCENARIOS);
    check(result.questions.length === prepared.questions.size && result.questions.every(q =>
      q.selected === (bundle.answers?.[q.id] ?? null) && prepared.questions.get(q.id)?.defaultOption === q.defaultOption));
    const near = (a, b) => check(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-7 + Math.abs(b) * 1e-12);
    const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
    const fields = ["cost", "hours", "laborCost", "aiCost", "inputTokens", "cachedTokens", "outputTokens",
      "equipmentHours", "equipmentCost", "externalCost"];
    if (modern) fields.push("agentHours", "writeTokens", "writeLongTokens");
    const compare = (totals, rows) => { for (const field of fields) near(totals[field], sum(rows, field)); };
    check(report.parent === (report.ancestors.at(-1)?.id ?? null));
    report.ancestors.forEach((row, i) => check(row.id === bundle.project.id + "/" + (i + 1) + "/" + row.savedAt));
    check(report.id === bundle.project.id + "/" + (report.ancestors.length + 1) + "/" + report.savedAt);
    const keys = new Set();
    for (const row of result.scenarios) {
      const { point, answers } = row;
      const key = JSON.stringify(Object.entries(answers).sort());
      check(row.id === key && !keys.has(key));
      keys.add(key);
      input.validateAnswers(answers, prepared.questions, "保存版の回答");
      check(Object.keys(answers).length === prepared.questions.size);
      const matches = values => Object.entries(values ?? {}).every(([id, answer]) => answers[id] === answer);
      check(matches(bundle.answers) && !(bundle.exclusions ?? []).some(matches));
      const tasks = point.taskRows;
      check(new Set(tasks.map(t => t.id)).size === tasks.length);
      check(prepared.order.filter(t => matches(t.when)).length === tasks.length);
      for (const task of tasks) {
        const source = prepared.tasks.get(task.id);
        check(source && source.stage === task.stage && matches(source.when));
        compare(task, task.entries.map(entry => {
          near(entry.quantity, entry.count * entry.quantityPerUnit * (entry.tokenMultiplier ?? 1) * entry.coefficient * (entry.remaining ?? 1));
          const calculated = engine.amount(entry, entry.quantity, prepared);
          near(entry.cost, calculated.cost);
          return calculated;
        }));
      }
      compare(point, tasks);
      compare(point, row.stages);
      for (const stage of row.stages) compare(stage, tasks.filter(t => t.stage === stage.id));
      check(point.accepted === (!point.blocked.length && point.testPlan?.sufficient !== false));
      if (!point.blocked.length) compare(point.spent, tasks);
      else check(point.spent.cost <= point.cost + 1e-6);
      near(point.schedule.calendarDays, point.days);
      near(point.schedule.workDays, point.workDays);
      if (point.finish) check(point.schedule.date === point.finish);
      for (const t of row.tests) check(JSON.stringify(t.coverage) === JSON.stringify(prepared.tests.get(t.id)?.coverage));
    }
    if (report.submission) check(report.submission.scenarioId === result.scenarios[0].id);
    // Re-evaluate only the points with the matching engine. Never reprice historical formats.
    if (modern) {
      // Early 2.3 snapshots stored these fields on the usage inputs only.
      const added = ["basis", "availableAt", "cachedPerCall", "writePerCall", "writeLongPerCall"];
      const earlierRows = version === "system-estimate-2.3.0" && result.scenarios.every(({ point }) =>
        point.ai?.rows?.every(item => added.every(key => !Object.hasOwn(item, key))));
      for (const row of result.scenarios) {
        const point = engine.replayPoint(prepared, row.answers);
        if (version !== input.VERSION) delete point.ai;
        else if (earlierRows) for (const item of point.ai.rows) for (const key of added) delete item[key];
        check(checksum(point) === checksum(row.point));
      }
    }
    return report;
  }

  function rebase(previous, proposal) {
    const next = structuredClone(proposal);
    next.project.id = previous.project.id;
    for (const key of ["familyId", "cohort", "profile", "synthetic"]) {
      if (previous.project[key] !== undefined) next.project[key] = structuredClone(previous.project[key]);
    }
    if (previous.answerHistory) next.answerHistory = structuredClone(previous.answerHistory);
    const review = next.reconciliation = [];
    const issue = (field, before, after, status = "review") => review.push({ field, before, after, status });
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const applied = (next.constraints ?? []).filter(c => c.status === "applied");
    function inherit(target, source, field, path) {
      if (source[field] == null || same(target[field], source[field])) return;
      if (field === "holidays" && !source[field].length) return;
      if (source.rateBasis === "unknown" && target.rateBasis === "stated" && ["rate", "rateBasis"].includes(field)) return;
      const conflict = applied.find(c => c.destinations.includes(path));
      if (conflict) {
        issue(path, source[field], target[field]);
        conflict.status = "pending";
        conflict.reason = "保存済みの値と競合。保存済みの値を仮使用";
      } else issue(path, source[field], target[field], "retained");
      target[field] = structuredClone(source[field]);
    }
    for (const key of Object.keys(previous.settings)) inherit(next.settings, previous.settings, key, "settings." + key);
    const unique = (rows, probe) => {
      const hits = rows.filter(probe);
      return hits.length === 1 ? hits[0] : null;
    };
    for (const key of ["source", "date", "rounding"]) inherit(next.pricing, previous.pricing, key, "pricing." + key);
    for (const group of ["roles", "models", "environments"]) {
      for (const resource of next.pricing[group]) {
        const old = unique(previous.pricing[group], r => group === "environments" ? resource.label === r.label : resource.id === r.id);
        if (!old) { issue(resource.label, null, resource.label, "added"); continue; }
        for (const field of Object.keys(old)) {
          if (!["id", "tokenMultiplier"].includes(field)) inherit(resource, old, field, resource.id + "." + field);
        }
      }
    }
    const verifiedCounts = new Set(previous.tests.filter(t => t.coverage).map(t => t.cases));
    const inputKey = row => [row.label, row.unit];
    for (const row of next.inputs) {
      const old = unique(previous.inputs, prior => same(inputKey(row), inputKey(prior)));
      if (!old || verifiedCounts.has(old.id) || !["actual", "analog", "confirmed"].includes(old.basis)
          && !previous.pricing.models.some(m => m.tokenMultiplier === old.id)) continue;
      if (row.basis === "stated" && old.base !== row.base) issue(row.label, old.base, row.base);
      else Object.assign(row, structuredClone(old), { id: row.id });
    }
    const questionKey = (bundle, q) => [q.label, q.owner, q.quote, q.impact, q.gate, (q.targets ?? []).map(id => bundle.tasks.find(t => t.id === id)?.label).sort(),
      q.options.map(o => [o.label, Object.keys(o.values ?? {}).map(k => bundle.inputs.find(v => v.id === k)?.unit).sort()]).sort()];
    const matched = new Set();
    for (const prior of previous.questions) {
      const oldAnswer = prior.options.find(o => o.id === previous.answers?.[prior.id]);
      const key = questionKey(previous, prior);
      const current = unique(next.questions, q => same(questionKey(next, q), key));
      if (!current || !unique(previous.questions, q => same(questionKey(previous, q), key))) {
        issue(prior.label, oldAnswer?.label ?? null, null, oldAnswer ? "review" : "removed");
        continue;
      }
      matched.add(current.id);
      if (!oldAnswer) continue;
      const choice = unique(current.options, o => o.label === oldAnswer.label);
      if (!choice || current.unpriced && choice.id !== current.defaultOption) issue(prior.label, oldAnswer.label, null);
      else {
        next.answers[current.id] = choice.id;
        issue(prior.label, oldAnswer.label, choice.label, "retained");
      }
    }
    for (const q of next.questions) if (!matched.has(q.id)) issue(q.label, null, q.label, "added");
    for (const rule of next.exclusions ?? []) {
      if (Object.entries(rule).every(([k, v]) => next.answers[k] === v)) {
        for (const k of Object.keys(rule)) {
          issue(k, next.answers[k], "排他条件");
          delete next.answers[k];
        }
      }
    }
    const usageMap = new Map();
    if (previous.aiUsage) {
      const oldUsage = previous.aiUsage;
      const proposed = next.aiUsage?.lines ?? [];
      const taskKey = (a, b) => a.label === b.label && a.stage === b.stage;
      const remap = (ref, items) => {
        if (typeof ref !== "string") return ref;
        const original = [...previous.inputs, ...(previous.derived ?? [])].find(r => r.id === ref);
        return original && unique(items, r => same(inputKey(r), inputKey(original)))?.id;
      };
      const carry = [];
      for (const old of oldUsage.lines ?? []) {
        const before = previous.tasks.find(t => t.id === old.task);
        const target = before && unique(next.tasks, t => taskKey(before, t));
        const matches = u => u.task === target?.id && u.purpose === old.purpose && u.label === old.label &&
          (u.owner ?? "ai") === (old.owner ?? "ai");
        const candidate = unique(proposed, matches);
        if (!target || !unique(previous.tasks, t => taskKey(before, t))) {
          issue("AI用途 " + old.id, old.source, null);
          continue;
        }
        if (candidate) usageMap.set(old.id, candidate.id);
        if (old.basis === "provisional" && candidate && !previous.progress?.[old.task]?.remainingCalls) continue;
        if (!candidate && proposed.some(u => u.id === old.id)) {
          issue("AI用途 " + old.id, old.source, null);
          continue;
        }
        const copy = { ...old, id: candidate?.id ?? old.id, task: target.id };
        const inputs = [...next.inputs, ...(next.derived ?? [])];
        for (const key of ["count", "runs", "calls"]) if (old[key] != null) copy[key] = remap(old[key], inputs);
        if (["count", "runs", "calls"].some(k => old[k] != null && copy[k] == null) ||
            !next.pricing.models.some(m => m.id === (old.owner ?? "ai"))) {
          issue("AI用途 " + old.id, old.source, candidate?.source ?? null);
          continue;
        }
        usageMap.set(old.id, copy.id);
        carry.push({ copy, candidate });
      }
      for (const { copy, candidate } of carry) {
        if (copy.includedIn) {
          const target = usageMap.get(copy.includedIn);
          if (!target) { issue("AI計上先 " + copy.id, copy.includedIn, null); continue; }
          copy.includedIn = target;
        }
        if (candidate) {
          if (candidate.status !== copy.status) issue("AI用途 " + copy.id, copy.source, candidate.source);
          proposed[proposed.indexOf(candidate)] = copy;
        } else proposed.push(copy);
      }
      next.aiUsage = { ...oldUsage, lines: proposed };
    }
    if (previous.progress) {
      next.progress = {};
      for (const [id, progress] of Object.entries(previous.progress)) {
        const old = previous.tasks.find(t => t.id === id);
        const task = unique(next.tasks, t => old && old.label === t.label && old.stage === t.stage);
        if (task) {
          const tracked = next.progress[task.id] = structuredClone(progress);
          if (progress.remainingCalls) {
            tracked.remainingCalls = {};
            for (const [key, n] of Object.entries(progress.remainingCalls)) {
              const mapped = usageMap.get(key);
              if (mapped && next.aiUsage?.lines.some(u => u.id === mapped && u.task === task.id && u.status === "priced"))
                tracked.remainingCalls[mapped] = n;
              else issue("AI残回数 " + key, n, null);
            }
          }
        }
        else issue(id, progress, null);
      }
    }
    return next;
  }

  function summary({ bundle, snapshot, scenarioId, confirmed = false, validUntil }) {
    if (Boolean(bundle) === Boolean(snapshot)) throw new Error("見積入力か保存版を一つ指定してください。");
    if (snapshot) bundle = verify(snapshot).config.bundle;
    const result = snapshot?.result ?? engine.estimate(bundle);
    const row = scenarioId == null ? result.scenarios[0] : result.scenarios.find(r => r.id === scenarioId);
    if (!row) throw new Error("見積版に対象案がありません。");
    const { point, assessment } = row;
    const reasons = [...new Set([...point.blocked.map(b => b.reason), ...(point.testPlan?.issues ?? []),
      ...(assessment?.issues ?? []), ...(bundle.reconciliation ?? []).filter(r => r.status === "review").map(r => r.field),
      ...result.questions.filter(q => !q.selected || q.unpriced).map(q => q.label)])];
    if (bundle.project.source.selection) reasons.push("資料から抽出した範囲のみの概算");
    if (point.inspection?.status === "failed") reasons.push("検収不合格");
    if (bundle.progress && point.totalCost == null) reasons.push("既消化額未確認");
    if (assessment?.quote?.capDelta < 0) reasons.push("契約上限超過");
    if (bundle.settings.cap != null && assessment?.quote?.price == null) reasons.push("提示価格未設定");
    if (!confirmed || bundle.project.synthetic || row !== result.scenarios[0]) reasons.push("探索用・未承認");
    if (!result.exhaustive) reasons.push("回答の一部は未評価");
    if (result.version !== input.VERSION) reasons.push("旧版の検証未収集項目あり");
    if (point.onTime === false || point.budgetDelta < 0) reasons.push("納期または予算の条件を未達");
    const assumptions = [...(assessment?.assumptions ?? []), ...bundle.inputs.filter(i => i.basis === "provisional").map(i => i.label)];
    const versionId = snapshot?.id ?? bundle.project.id + "/input/" + checksum(bundle);
    const detailRef = versionId + "#" + checksum(row.answers);
    return { status: reasons.length || assumptions.length ? "conditional" : "complete",
      data: { projectId: bundle.project.id, versionId, engine: result.version, scenarioId: row.id, detailRef,
        asOf: bundle.project.asOf, start: bundle.settings.start, validUntil: validUntil ?? null,
        currency: "JPY", effortUnit: "人時", durationUnit: "暦日", cost: point.cost, hours: point.hours,
        inputTokens: point.inputTokens, cachedTokens: point.cachedTokens, outputTokens: point.outputTokens,
        totalTokens: point.inputTokens + point.outputTokens, aiCost: point.aiCost, agentHours: point.agentHours ?? null,
        tokenMode: point.ai?.mode ?? "legacy", tokenFactor: point.ai?.factor ?? null, tokenIssues: [...(point.ai?.unknown ?? []), ...(point.ai?.gaps ?? [])],
        totalCost: point.totalCost === undefined ? point.cost : point.totalCost, spent: point.spent.cost,
        days: point.accepted ? point.days : null, finish: point.accepted ? point.finish : null,
        feasible: point.accepted, acceptance: point.inspection?.status ?? "unrecorded",
        reasons, requirements: bundle.requirements.map(r => r.acceptance) },
      assumptions, seed: bundle.settings.seed, trials: row.summary.draws ?? 0 };
  }

  const api = { checksum, verify, rebase, summary };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemRecord = api;
})(...(typeof module === "object" && module.exports
  ? [require("./system-input.js"), require("./system-estimate.js")]
  : [globalThis.Kakudo.effort.systemInput, globalThis.Kakudo.effort.systemEstimate]));
