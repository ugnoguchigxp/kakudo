(function () {
  "use strict";

  const purposes = Object.freeze({
    research: "事前調査・影響分析", plan: "設計・計画書", build: "初回実装", diagnose: "失敗解析",
    repair: "修正・再実装", review: "レビュー", refactor: "リファクタリング", test: "試験・再実行",
    recovery: "復旧", docs: "文書更新・引継ぎ", context: "再読・文脈の再構築", other: "その他",
  });
  const statuses = Object.freeze({ priced: "個別に計上", included: "他の明細に含む", none: "AI不使用", unknown: "未確認" });
  const modes = Object.freeze({ legacy: "現行", detail: "用途別", base: "共通補正前", scale: "現行比" });
  const scales = [3, 10, 20, 30];
  const isToken = item => ["input", "cached", "write", "writeLong", "output"].includes(item.kind);
  const requireValue = (ok, message) => { if (!ok) throw new Error(message); };
  const quantityKeys = ["inputTokens", "cachedTokens", "writeTokens", "writeLongTokens", "outputTokens"];
  const inputKinds = ["input", "cached", "write", "writeLong", "output"];

  // Cache reads/writes are partitions of input, not extra input tokens.
  function partitions(row, allowEmpty = false) {
    const amounts = quantityKeys.map(key => row[key] ?? 0);
    requireValue(amounts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12), "トークン数は0以上の整数で指定してください。");
    amounts[0] -= amounts[1] + amounts[2] + amounts[3];
    requireValue(amounts[0] >= 0, "キャッシュの読出し・書込みが入力総量を超えています。");
    requireValue(allowEmpty || amounts.some(n => n > 0), "個別計上するAIの入力または出力を指定してください。");
    return inputKinds.map((kind, i) => [kind, amounts[i]]).filter(([, n]) => n > 0);
  }

  function driver(task) {
    return task.aiActivation ?? task.items.find(i => isToken(i) && i.count != null)?.count ??
      task.items.find(i => i.count != null)?.count ?? 1;
  }

  function prepare(bundle, tasks, models, bounds, validators) {
    const { id, list, line, wholeNumber, validateEvidence, isObject } = validators;
    const spec = bundle.aiUsage ?? {};
    const mode = spec.mode ?? "legacy";
    requireValue(isObject(spec) && Object.hasOwn(modes, mode), "AI使用量の計算方式を確認してください。");
    requireValue(mode !== "scale" || scales.includes(spec.factor), "現行比の倍率は3・10・20・30から選択してください。");
    const lines = list(spec.lines ?? [], "AI用途", 2000);
    const byTask = new Map(), byId = new Map(), parts = [], purposesUsed = new Set();
    for (const row of lines) {
      requireValue(isObject(row) && tasks.has(row.task), "AI用途の対象作業が見つかりません。");
      id(row.id, "AI用途");
      requireValue(!byId.has(row.id), "AI用途のIDが重複しています。");
      requireValue(Object.hasOwn(purposes, row.purpose) && Object.hasOwn(statuses, row.status), "AIの用途と計上状態を確認してください。");
      validateEvidence({ basis: "provisional", ...row }, purposes[row.purpose], bundle.project.asOf);
      if (row.label != null) line(row.label, "AI用途の内訳", 120);
      const key = JSON.stringify([row.task, row.purpose, row.label ?? "", row.owner ?? "ai"]);
      requireValue(!purposesUsed.has(key), "同一作業のAI用途が重複しています。別の処理なら内訳名で区別してください。");
      purposesUsed.add(key);
      const task = tasks.get(row.task);
      requireValue(!task.items.some(item => isToken(item) && item.alreadyAdjusted),
        task.label + "の補正済みのAI量は固定です。用途別の明細は別の作業に指定してください。");
      const count = row.count ?? driver(task);
      requireValue(task.aiActivation == null || task.aiActivation === count, "追加作業のAI件数は回答の有効条件に連動させてください。");
      wholeNumber(count, bounds, "AIの対象件数");
      const usage = { ...row, count, owner: row.owner ?? "ai" };
      byId.set(row.id, usage);
      if (!byTask.has(row.task)) byTask.set(row.task, []);
      byTask.get(row.task).push(usage);
      if (row.status !== "priced") {
        requireValue(![...quantityKeys, "runs", "calls"].some(k => (row[k] ?? 0) !== 0), "個別計上以外のAI用途に使用量が重複しています。");
        continue;
      }
      requireValue(!row.includedIn && models.has(usage.owner), "AIモデルまたは計上先が不正です。");
      requireValue([row.inputTokens ?? 0, row.outputTokens ?? 0].every(Number.isInteger), "呼び出し単位の入出力量を指定してください。");
      const rate = models.get(usage.owner);
      const runs = row.runs ?? 1, calls = row.calls ?? 1;
      const limits = [count, runs, calls].map(key => wholeNumber(key, bounds, "AI呼び出しの件数"));
      requireValue(limits[1].high > 0 && limits[2].high > 0 && limits.reduce((n, r) => n * r.high, 1) <= 1e12,
        "AIの実行・呼び出し回数を確認してください。");
      const remainingCalls = bundle.progress?.[row.task]?.remainingCalls?.[row.id];
      Object.assign(usage, { runs, calls, remainingCalls });
      const tier = row.inputTokens > rate.threshold ? rate.longContext : rate;
      for (const [kind, quantity] of partitions(row)) {
        requireValue(Number.isFinite(tier?.[kind + "Rate"]) && tier[kind + "Rate"] >= 0, "AI料金区分の単価が未設定です。");
        const partId = "usage_" + row.id + "_" + kind;
        requireValue(!task.items.some(item => item.id === partId || item.activity === partId), "AI用途と資源明細のIDが重複しています。");
        parts.push({ task, id: partId, activity: partId, label: purposes[row.purpose] + (row.label ? "・" + row.label : ""),
          usage, kind, quantity, count, owner: usage.owner, requestInputTokens: row.inputTokens ?? 0,
          alreadyAdjusted: true, source: row.source });
      }
    }
    for (const usage of byId.values()) {
      if (usage.status === "included") {
        const target = byId.get(usage.includedIn);
        requireValue(target?.status === "priced", "含めた先には個別計上するAI用途のIDを指定してください。循環や再参照はできません。");
      } else requireValue(!usage.includedIn, "他の明細に含める場合だけ計上先を指定してください。");
    }
    for (const [taskId, progress] of Object.entries(bundle.progress ?? {})) {
      if (progress.remainingCalls == null) continue;
      requireValue(isObject(progress.remainingCalls), "AIの残り呼び出し数を用途IDごとに指定してください。");
      for (const [key, n] of Object.entries(progress.remainingCalls)) {
        const row = byId.get(key);
        requireValue(row?.task === taskId && row.status === "priced" && Number.isSafeInteger(n) && n >= 0 && n <= 1e12 &&
          (progress.remaining > 0 || n === 0), "AIの残り呼び出し数と進捗を確認してください。");
      }
    }
    return { mode, factor: spec.factor, parts, byTask, byId };
  }

  function repetitions(item, value, remaining) {
    const u = item.usage;
    if (!u) return { count: value(item.count ?? 1), remaining };
    if (u.remainingCalls != null) return { count: value(u.count) > 0 ? u.remainingCalls : 0, remaining: 1 };
    return { count: value(u.count) * value(u.runs) * value(u.calls), remaining };
  }

  function multiplier(item, value, mode, factor) {
    if (item.alreadyAdjusted || !isToken(item) || mode === "base") return 1;
    return value(item.tokenMultiplier ?? 1) * (mode === "scale" ? factor : 1);
  }

  function label(mode, factor) {
    return modes[mode] + (mode === "scale" ? factor + "倍" : "");
  }

  // Only the selected lines enter scheduling. Alternative views reprice the same
  // representative counts, stage assignments, progress and answers.
  function compare(scenario, point, value, amount) {
    const { prepared, tokens } = scenario;
    const { mode, factor, byId, byTask } = prepared.usage;
    const rows = [], unknown = [], gaps = [], rates = new Map();
    const tasks = new Map(point.taskRows.map(t => [t.id, t]));
    const blank = () => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, aiCost: 0 });
    const add = (a, b) => { for (const key of Object.keys(a)) a[key] += b[key]; };
    const old = blank(), fixed = blank(), base = blank(), detailed = blank();
    const byTaskCost = new Map();
    for (const item of tokens) {
      const id = item.task.id;
      const remaining = prepared.bundle.progress?.[id]?.remaining ?? 1;
      const times = repetitions(item, value, remaining);
      const quantity = value(item.quantity) * times.count * times.remaining * value(item.factor?.coefficient ?? 1);
      const raw = amount(item, quantity, prepared);
      const line = amount(item, quantity * value(item.tokenMultiplier ?? 1), prepared);
      if (!item.usage) {
        add(old, line);
        add(base, raw);
        if (item.alreadyAdjusted) add(fixed, line);
        byTaskCost.set(id, (byTaskCost.get(id) ?? 0) + line.aiCost);
      }
      if (item.usage || !byTask.has(id)) add(detailed, line);
      if (item.usage) {
        if (!rates.has(item.usage.id)) rates.set(item.usage.id, blank());
        add(rates.get(item.usage.id), line);
      }
    }
    for (const task of scenario.work) {
      const actual = tasks.get(task.id);
      const uses = byTask.get(task.id);
      if (!uses && task.remaining > 0 && (actual.hours || actual.agentHours || actual.equipmentHours) &&
        !actual.entries.some(e => isToken(e) && e.quantity)) gaps.push(task.label);
      for (const u of uses ?? []) {
        const totals = rates.get(u.id) ?? blank();
        const count = value(u.count);
        const repeat = u.status === "priced" ? repetitions({ usage: u }, value, task.remaining) : null;
        const calls = repeat && repeat.count * repeat.remaining;
        const active = task.remaining > 0 && count > 0;
        if (active && u.status === "unknown") unknown.push(task.label + "／" + purposes[u.purpose]);
        if (active && u.status === "included") {
          const target = byId.get(u.includedIn);
          const paid = rates.get(target.id);
          requireValue(paid && value(target.count) > 0 && (paid.inputTokens || paid.outputTokens ||
            target.remainingCalls === 0 || prepared.bundle.progress?.[target.task]?.remaining === 0),
            "この回答ではAIの計上先が有効ではありません。");
        }
        rows.push({ id: u.id, task: task.id, taskLabel: task.label, purpose: u.purpose, label: u.label ?? "",
          owner: u.owner, status: u.status, source: u.source, includedIn: u.includedIn ?? null, count, calls,
          basis: u.basis ?? "provisional", availableAt: u.availableAt ?? null,
          cachedPerCall: u.cachedTokens ?? 0, writePerCall: u.writeTokens ?? 0, writeLongPerCall: u.writeLongTokens ?? 0,
          inputPerCall: u.inputTokens ?? 0, outputPerCall: u.outputTokens ?? 0, remainingCalls: u.remainingCalls ?? null,
          runs: u.runs == null ? null : value(u.runs), callsPerRun: u.calls == null ? null : value(u.calls), ...totals });
      }
    }
    const sum = a => a.inputTokens + a.outputTokens;
    const view = (key, data, scale) => {
      const delta = data.aiCost - point.aiCost;
      return { mode: key, factor: scale ?? null, label: label(key, scale), ...data, totalTokens: sum(data),
        ratio: sum(old) ? sum(data) / sum(old) : null, cost: point.cost + delta,
        budgetDelta: point.budgetDelta == null ? null : point.budgetDelta - delta };
    };
    const options = [view("legacy", old), view("base", base)];
    if (rows.length || mode === "detail") options.push(view("detail", detailed));
    for (const scale of scales) {
      const scaled = blank();
      for (const k of Object.keys(scaled)) scaled[k] = fixed[k] + (old[k] - fixed[k]) * scale;
      options.push(view("scale", scaled, scale));
    }
    const changes = [...tasks.values()].map(t => ({ task: t.id, label: t.label, delta: t.aiCost - (byTaskCost.get(t.id) ?? 0) }))
      .filter(t => Math.abs(t.delta) > 1e-8).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const chosen = options.find(o => o.mode === mode && (mode !== "scale" || o.factor === factor));
    requireValue(chosen && ["inputTokens","outputTokens","cachedTokens","aiCost"].every(k =>
      Math.abs(chosen[k] - point[k]) <= 1e-6 + Math.abs(point[k]) * 1e-10), "AI使用量と開発原価の明細が一致しません。");
    return { mode, factor: mode === "scale" ? factor : null, label: label(mode, factor), options, rows, changes, unknown, gaps };
  }

  const api = { purposes, statuses, modes, scales, partitions, isToken, driver, prepare, repetitions, multiplier, compare, label };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemTokens = api;
})();
