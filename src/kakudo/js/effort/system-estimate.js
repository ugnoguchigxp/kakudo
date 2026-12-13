(function (model, scheduling, input, fermi, evidence) {
  "use strict";

  const { requireValue: check, stream, stats, triangular } = model;
  const { STAGES, UNITS, MAX_SCENARIOS, prepare, matchesFactor, tokens: tokenModel } = input;
  const matches = (rule, answers) => Object.entries(rule ?? {}).every(([key, value]) => answers[key] === value);
  const answerKey = answers => JSON.stringify(Object.entries(answers).sort());
  const sortedKey = values => [...values].sort().join("/");
  const scopeFields = ["task", "part", "environment", "stage", "owner"];
  const isUnpricedAnswer = (question, answer) => question.unpriced && answer !== question.defaultOption;

  function scenarioChoices(prepared) {
    const { bundle, questions } = prepared;
    const excluded = bundle.exclusions ?? [];
    const confirmed = bundle.answers ?? {};
    for (const [id, option] of Object.entries(confirmed)) {
      const question = questions.get(id);
      check(!isUnpricedAnswer(question, option), "「" + question.label
        + "」の回答による金額・日程の影響は未算定です。RFPに回答を追記して再見積もりしてください。");
    }
    const alternatives = [...questions.values()].map(question => [question.id, [
      question.defaultOption, ...question.options.filter(option => !question.unpriced && option.id !== question.defaultOption).map(option => option.id),
    ]]);
    function collect(fixed, limit) {
      const rows = [];
      let checks = 0;
      const assign = (index, answers) => {
        check(++checks <= 100000, "回答の制約を絞り込めません。依存する回答を一つの質問にまとめてください。");
        if (rows.length >= limit || excluded.some(rule => matches(rule, answers))) return;
        if (index === alternatives.length) {
          rows.push(answers);
          return;
        }
        const [id, options] = alternatives[index];
        for (const option of Object.hasOwn(fixed, id) ? [fixed[id]] : options) {
          assign(index + 1, { ...answers, [id]: option });
          if (rows.length >= limit) break;
        }
      };
      assign(0, {});
      return rows;
    }

    const random = [...prepared.inputs.values()].some(r => r.kind === "triangular" || r.kind === "empirical");
    const effort = (random ? bundle.settings.trials : 1) * Math.max(prepared.lines.length + prepared.usage.parts.length, prepared.tasks.size);
    const limit = Math.min(MAX_SCENARIOS, Math.max(2, Math.floor(3000000 / Math.max(1, effort))));
    const rows = collect(confirmed, limit + 1);
    check(rows.length, "確定した回答を同時に満たす条件がありません。");
    if (rows.length <= limit) return { rows, complete: true };

    const seen = new Set([JSON.stringify(rows[0])]);
    const representative = [rows[0]];
    const combined = Object.fromEntries(alternatives.map(([id, options]) => [id, options.at(-1)]));
    const extreme = collect({ ...combined, ...confirmed }, 1)[0];
    if (extreme && !seen.has(JSON.stringify(extreme))) {
      seen.add(JSON.stringify(extreme));
      representative.push(extreme);
    }
    for (const [id, options] of alternatives) {
      if (Object.hasOwn(confirmed, id)) continue;
      for (const option of options) {
        if (option === rows[0][id]) continue;
        const candidate = collect({ ...confirmed, [id]: option }, 1)[0];
        const key = JSON.stringify(candidate);
        if (candidate && !seen.has(key) && representative.length < limit) {
          seen.add(key);
          representative.push(candidate);
        }
      }
    }
    for (const row of rows) if (!seen.has(JSON.stringify(row)) && representative.length < limit) representative.push(row);
    return { rows: representative, complete: false, limit };
  }

  function moreSpecific(row, alternative, prepared) {
    function scope(factor) {
      const task = prepared.tasks.get(factor.task);
      const part = task?.items.find(item => item.id === factor.part);
      return { ...factor, environment: factor.environment ?? task?.environment,
        stage: factor.stage ?? task?.stage, owner: factor.owner ?? part?.owner };
    }
    const a = scope(row);
    const b = scope(alternative);
    return scopeFields.every(key => b[key] == null || a[key] === b[key])
      && scopeFields.some(key => a[key] != null && b[key] == null);
  }

  function effectiveFactor(prepared, item, active) {
    const candidates = new Map();
    for (const factor of prepared.factors) {
      if (!matchesFactor(factor, item) || !factor.conditions.every(id => active.has(id) && !item.included?.includes(id))) continue;
      const key = sortedKey(factor.conditions);
      if (!candidates.has(key)) candidates.set(key, []);
      candidates.get(key).push(factor);
    }
    if (!candidates.size) return null;
    const union = new Set([...candidates.values()].flatMap(group => group[0].conditions));
    const group = candidates.get(sortedKey(union));
    check(group, item.task.label + "／" + item.id + " に条件が重なっています。両条件を含む一つの係数か、重ならない明細を指定してください。");
    const best = group.filter(row => !group.some(other => moreSpecific(other, row, prepared)));
    check(best.every(row => row.coefficient === best[0].coefficient),
      item.task.label + "／" + item.id + " の同じ条件に異なる係数が指定されています。");
    return best[0];
  }

  function intersectWindows(a, b) {
    if (a === null) return b;
    if (b === null) return a;
    const union = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const from = Math.max(a[i][0], b[j][0]);
      const to = Math.min(a[i][1], b[j][1]);
      if (from < to) union.push([from, to]);
      if (a[i][1] < b[j][1]) i++;
      else j++;
    }
    return union;
  }

  function equipmentWindows(environment, calendar) {
    if (!environment.windows) return null;
    const windows = environment.windows.filter(slot => slot.status !== "expired" && (!slot.expires || slot.date <= slot.expires)).map(slot => calendar.window(slot.date, slot.from, slot.to))
      .filter(Boolean).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [from, to] of windows) {
      const previous = merged.at(-1);
      if (previous && from < previous[1] && Math.floor(previous[0]) === Math.floor(from)) {
        previous[1] = Math.max(previous[1], to);
      } else if (previous && from === previous[1] && !Number.isInteger(from)) {
        previous[1] = to;
      } else {
        merged.push([from, to]);
      }
    }
    return merged;
  }

  function activeReservation(activity, resources, reservations) {
    const required = [...resources.keys()].filter(key => reservations.has(key));
    if (!required.length) return null;
    const key = required.join(",");
    if (activity.lastReservation?.key === key) return activity.lastReservation.booking;
    const rows = required.map(id => reservations.get(id));
    const booking = {
      windows: rows.reduce((current, row) => intersectWindows(current, row.windows), null),
      windowReason: rows.map(row => row.label).join("・") + "の予約枠が不足しています。",
    };
    activity.lastReservation = { key, booking };
    return booking;
  }

  function prepareScenario(prepared, answers) {
    const { bundle, resources, questions, conditions, order, lines, tests } = prepared;
    const settings = bundle.settings;
    const options = input.optionsForAnswers(questions.values(), answers);
    const inputs = input.rangesForOptions(prepared.inputs, options, bundle.project.asOf);
    const stops = new Map();
    function stopTask(id, reason) {
      if (!stops.has(id)) stops.set(id, []);
      stops.get(id).push(reason);
    }
    for (const [question, option] of options) {
      for (const id of option.blocks ?? []) stopTask(id, question.label + "／" + option.label);
    }

    const enabled = order.filter(task => matches(task.when, answers));
    const enabledIds = new Set(enabled.map(task => task.id));
    for (const task of enabled) {
      check(task.dependencies.every(id => enabledIds.has(id)), task.label + " の依存作業がこの回答では選ばれていません。");
    }
    check(enabled.length, "この回答に対応する開発作業がありません。");
    const missing = [];
    const selectedTests = [...tests.values()].filter(test => matches(test.when, answers));
    for (const test of selectedTests) {
      const ids = [...(test.setup ?? []), ...test.execution, ...(test.additional ?? []), ...(test.recovery ?? [])];
      check(ids.every(id => enabledIds.has(id)), test.label + " の作業がこの回答では選ばれていません。");
      if (test.coverage?.verification.status === "unsatisfiable") {
        for (const id of test.execution) stopTask(id, test.label + "の試験条件を満たす組み合わせがありません。");
      }
    }
    for (const requirement of prepared.requirements.values()) {
      if (!requirement.waiver && !selectedTests.some(test => test.requirements.includes(requirement.id))) {
        missing.push(requirement.label + "の受入試験が未算定です。");
      }
    }

    const active = new Set([...conditions.values()].filter(item => matches(item.when, answers)).map(item => item.id));
    const calendar = scheduling.calendar(settings.start, settings.holidays);
    const limits = new Map([...resources].map(([key, resource]) => [key, resource.slots]));
    const reservations = new Map();
    for (const [key, environment] of prepared.environments) {
      const windows = equipmentWindows(environment, calendar);
      if (windows !== null) reservations.set("equipment/" + key, { windows, label: environment.label });
    }
    const work = new Map(enabled.map(task => [task.id, new Map()]));
    const references = new Set();
    const derivedById = new Map(prepared.derived.map(row => [row.id, row]));
    function use(ref) {
      if (typeof ref !== "string" || references.has(ref)) return;
      references.add(ref);
      derivedById.get(ref)?.inputs.forEach(use);
    }
    for (const task of enabled) use(task.wait);
    for (const test of selectedTests) {
      use(test.cases);
      use(test.reruns);
    }
    const { usage } = prepared;
    const tokens = [];
    for (const item of [...lines, ...usage.parts]) {
      if (!enabledIds.has(item.task.id)) continue;
      const factor = item.usage ? null : effectiveFactor(prepared, item, active);
      if (tokenModel.isToken(item)) {
        tokens.push({ ...item, factor });
        if (usage.mode === "detail" ? !item.usage && usage.byTask.has(item.task.id) : item.usage) continue;
      }
      [item.quantity, item.count, usage.mode === "base" ? null : item.tokenMultiplier,
        item.usage?.runs, item.usage?.calls, factor?.coefficient].forEach(use);
      const activities = work.get(item.task.id);
      if (!activities.has(item.activity)) activities.set(item.activity, { items: [] });
      activities.get(item.activity).items.push({ ...item, factor });
    }
    const orderedWork = enabled.map(task => ({ ...task, remaining: bundle.progress?.[task.id]?.remaining ?? 1,
      work: [...work.get(task.id)] }));
    const progress = Object.entries(bundle.progress ?? {});
    for (const [key, row] of progress) {
      check(enabledIds.has(key), "進捗がある作業が無効な条件です。");
      if (row.remaining === 0) stops.delete(key);
    }
    const spent = key => progress.some(([, row]) => row[key] == null) ? null : model.sum(progress.map(([, row]) => row[key]));
    const actualCost = spent("actualCost"), actualHours = spent("actualHours");
    const budget = settings.budget == null ? null : settings.budgetMode === "remaining" ? settings.budget :
      actualCost == null ? null : settings.budget - actualCost;
    return { prepared, tokens, allInputs: inputs, answers, options, missing, actualCost, actualHours, budget, active, stops, selectedTests, limits, calendar, reservations, work: orderedWork,
      inputs: [...inputs].filter(([key]) => references.has(key)),
      derived: prepared.derived.filter(entry => references.has(entry.id)) };
  }

  function newReads(scenario) {
    const seed = scenario.prepared.bundle.settings.seed;
    return new Map(scenario.inputs.map(([id]) => [id, stream(seed, "system/" + id)]));
  }

  function scenarioValues(scenario, kind, draws = null, override = null) {
    const values = new Map(scenario.inputs.map(([id, spec]) => {
      let value = spec.base;
      if (spec.kind === "bounds" && kind === "low") value = spec.low;
      if (spec.kind === "bounds" && kind === "high") value = spec.high;
      if (draws && spec.kind === "triangular" && spec.low !== spec.high) value = triangular(spec, draws.get(id)());
      if (draws && spec.kind === "empirical") value = spec.observations[Math.floor(draws.get(id)() * spec.observations.length)];
      if (override?.id === id) value = override.value;
      return [id, spec.integer ? Math.round(value) : value];
    }));
    for (const { id, inputs, compiled } of scenario.derived) {
      values.set(id, fermi.compute(compiled, inputs.map(id => values.get(id))).get("result"));
    }
    return ref => typeof ref === "string" ? values.get(ref) : ref;
  }

  function totals() {
    return { hours: 0, inputTokens: 0, cachedTokens: 0, writeTokens: 0, writeLongTokens: 0, outputTokens: 0, equipmentHours: 0, agentHours: 0,
      laborCost: 0, aiCost: 0, equipmentCost: 0, externalCost: 0, cost: 0 };
  }

  function add(total, amount) {
    for (const field of Object.keys(total)) total[field] += amount[field];
    return total;
  }

  function amount(item, quantity, prepared) {
    const result = totals();
    const { kind, owner } = item;
    if (kind === "human") {
      result.hours = quantity;
      result.laborCost = quantity * prepared.roles.get(owner).rate;
    } else if (kind === "equipment") {
      result.equipmentHours = quantity;
      result.equipmentCost = quantity * prepared.environments.get(owner).rate;
    } else if (kind === "agent") {
      result.agentHours = quantity;
    } else if (kind === "fee") {
      result.externalCost = quantity;
    } else {
      const modelRate = prepared.models.get(owner);
      const rate = item.requestInputTokens > modelRate.threshold ? modelRate.longContext : modelRate;
      if (kind === "output") {
        result.outputTokens = quantity;
        result.aiCost = quantity * rate.outputRate / 1e6;
      } else {
        result.inputTokens = quantity;
        result.cachedTokens = kind === "cached" ? quantity : 0;
        if (kind === "write" || kind === "writeLong") result[kind + "Tokens"] = quantity;
        result.aiCost = quantity * rate[kind + "Rate"] / 1e6;
      }
    }
    result.cost = result.laborCost + result.aiCost + result.equipmentCost + result.externalCost;
    return result;
  }

  function costBounds(scenario, representativeCost) {
    const bounds = new Map(scenario.inputs.map(([id, spec]) => [id,
      spec.kind === "bounds" ? [spec.low, spec.high] : [spec.base, spec.base]]));
    for (const { id, inputs, compiled } of scenario.derived) {
      bounds.set(id, fermi.computeBounds(compiled, inputs.map(key => bounds.get(key))).get("result"));
    }
    const range = ref => typeof ref === "string" ? bounds.get(ref) : [ref, ref];
    let low = 0;
    let high = 0;
    for (const task of scenario.work) {
      for (const [, activity] of task.work) {
        let maxHours = 0;
        const overhead = new Map();
        for (const item of activity.items) {
          const [quantityLow, quantityHigh] = range(item.quantity);
          const endpoint = index => {
            const value = ref => range(ref)[index];
            const { count, remaining } = tokenModel.repetitions(item, value, task.remaining);
            const { mode, factor } = scenario.prepared.usage;
            return count * remaining * tokenModel.multiplier(item, value, mode, factor) * value(item.factor?.coefficient ?? 1);
          };
          low += amount(item, quantityLow * endpoint(0), scenario.prepared).cost;
          const max = amount(item, quantityHigh * endpoint(1), scenario.prepared);
          high += max.cost;
          maxHours += max.equipmentHours;
          if (task.split && scenario.prepared.resources.has(item.kind + "/" + item.owner)) {
            overhead.set(item.kind + "/" + item.owner, amount(item, task.split.setupHours ?? 0, scenario.prepared).cost);
          }
        }
        if (task.split && maxHours) high += Math.max(0, Math.ceil(maxHours / task.split.unitHours) - 1)
          * ((task.split.setupCost ?? 0) + model.sum([...overhead.values()]));
      }
    }
    return [Math.min(low, representativeCost), Math.max(high, representativeCost)];
  }

  function testGaps(scenario, value) {
    const issues = [...scenario.missing];
    for (const test of scenario.selectedTests) {
      const needed = value(test.cases) + value(test.reruns ?? 0);
      if (!value(test.cases) || !test.mandatory?.length && !test.coverage?.uniqueCases) {
        issues.push(test.label + "の件数・判定基準を確認してください。");
      }
      let runs = 0, resources = false;
      for (const id of test.execution) {
        const items = scenario.prepared.tasks.get(id).items.filter(i => ["human", "agent", "equipment"].includes(i.kind));
        const counts = items.filter(i => value(i.quantity) > 0).map(i => value(i.count ?? 1));
        if (counts.length) resources = true;
        if (new Set(counts).size > 1) issues.push(test.label + "の資源別実行件数が一致しません。");
        runs += counts[0] ?? 0;
      }
      if (!resources || runs !== Math.ceil(needed / (test.batchSize ?? 1))) {
        issues.push(test.label + "の必要件数 " + needed + " 件に対し実行明細は " + runs + " 回です。");
      }
      if (test.coverage && test.coverage.verification.status !== "complete") issues.push(test.label + "の網羅性は未確認です。");
    }
    return issues;
  }

  // Keep the recorded allocation and starts of all other work fixed. The gap to the next use
  // of any shared resource is a conservative limit even if parallel capacity remains available.
  function annotateSchedule(schedule, work, phaseMap) {
    const rows = new Map(schedule.trace.map(t => [t.id, t]));
    const nextUse = new Map();
    for (const row of rows.values()) {
      row.freeWorkDays = schedule.blocked ? null : Math.max(0, schedule.workDays - row.end);
      for (const phase of row.phases) {
        for (const resource of Object.keys(phase.resources ?? {})) {
          if (!nextUse.has(resource)) nextUse.set(resource, []);
          nextUse.get(resource).push({ id: row.id, start: phase.start, end: phase.end });
        }
      }
    }
    if (schedule.blocked) return;
    for (const list of nextUse.values()) {
      list.sort((a, b) => a.start - b.start);
      for (let i = 0; i < list.length - 1; i++) {
        const row = rows.get(list[i].id);
        if (row.id !== list[i + 1].id) {
          row.freeWorkDays = Math.min(row.freeWorkDays, Math.max(0, list[i + 1].start - list[i].end));
        }
      }
    }
    for (const task of work) {
      const row = rows.get(task.id);
      if (phaseMap.get(task.id).some(p => p.windows || p.name === "vendor")) row.freeWorkDays = 0;
      for (const id of task.dependencies) {
        const prior = rows.get(id);
        prior.freeWorkDays = Math.min(prior.freeWorkDays, Math.max(0, row.start - prior.end));
      }
    }
  }

  function evaluate(scenario, value, { detail = false, neutral = false, omit = null, projected = false, collectStages = false } = {}) {
    const { prepared, work, limits, calendar, reservations } = scenario;
    const total = totals();
    const phaseMap = new Map();
    const expected = new Map();
    const allocations = new Map();
    const corrections = [];
    const taskRows = [];
    for (const task of work) {
      const own = totals();
      const phases = [];
      const portions = new Map();
      const entries = [];
      expected.set(task.id, own);
      allocations.set(task.id, portions);
      phaseMap.set(task.id, phases);
      const wait = task.wait == null || task.remaining === 0 ? 0 : value(task.wait);
      if (wait > 0) phases.push({ name: "vendor", duration: wait });
      for (const [key, activity] of task.work) {
        const portion = totals();
        const daysByResource = new Map();
        for (const item of activity.items) {
          const tokenMultiplier = tokenModel.multiplier(item, value, prepared.usage.mode, prepared.usage.factor);
          const { count, remaining } = tokenModel.repetitions(item, value, task.remaining);
          const base = value(item.quantity) * count * tokenMultiplier * remaining;
          const groups = item.factor?.conditions.map(id => prepared.conditions.get(id).group) ?? [];
          const selected = item.factor && !neutral && !(omit && groups.includes(omit)) ? item.factor : null;
          const coefficient = selected ? value(selected.coefficient) : 1;
          const quantity = base * coefficient;
          const row = amount(item, quantity, prepared);
          add(portion, row);
          const resource = item.kind + "/" + item.owner;
          if (quantity > 0 && prepared.resources.has(resource)) {
            const resourceDays = quantity / prepared.resources.get(resource).dailyHours;
            daysByResource.set(resource, (daysByResource.get(resource) ?? 0) + resourceDays);
          }
          if (detail) {
            const entry = { id: item.id, task: task.id, taskLabel: task.label, label: item.label ?? item.id,
              kind: item.kind, owner: item.owner ?? null, unit: UNITS[item.kind], count,
              countRef: typeof item.count === "string" ? item.count : null,
              quantityRef: typeof item.quantity === "string" ? item.quantity : null,
              ...(item.tokenMultiplier == null && tokenMultiplier === 1 ? {} : { tokenMultiplier }),
              ...(item.usage ? { usageId: item.usage.id, purpose: item.usage.purpose } : {}),
              remaining, alreadyAdjusted: Boolean(item.alreadyAdjusted),
              ...(UNITS[item.kind] === "トークン" ? { requestInputTokens: item.requestInputTokens ?? null,
                tier: item.requestInputTokens > prepared.models.get(item.owner).threshold ? "long" : "standard" } : {}),
              included: item.included ?? [], source: item.source ?? null, quantityPerUnit: value(item.quantity), base, quantity, coefficient, cost: row.cost };
            entries.push(entry);
            if (selected) {
              const before = amount(item, base, prepared);
              corrections.push({ ...entry, factor: selected.id, version: selected.version, conditions: selected.conditions,
                reason: selected.reason, groups, delta: quantity - base, costDelta: row.cost - before.cost });
            }
          }
        }
        add(own, portion);
        const booking = reservations.size ? activeReservation(activity, daysByResource, reservations) : null;
        const duration = Math.max(0, ...daysByResource.values());
        const units = task.split && portion.equipmentHours > 0 ? portion.equipmentHours / task.split.unitHours : 1;
        check(Math.abs(units - Math.round(units)) < 1e-8 && units <= 5000 && units >= 1, "設備時間を指定の単位で分割できません。");
        const parts = Math.round(units);
        for (let i = 0; i < parts; i++) {
          const partKey = parts === 1 ? key : key + "/" + (i + 1);
          const fraction = Object.fromEntries(Object.entries(portion).map(([k, v]) => [k, v / parts]));
          const extra = i > 0 ? task.split.setupHours ?? 0 : 0;
          const fee = i > 0 ? task.split.setupCost ?? 0 : 0;
          let overhead = 0;
          if (extra || fee) {
            const additions = [];
            if (fee) additions.push(["fee", null, fee]);
            if (extra) for (const resource of daysByResource.keys()) {
              const [kind, owner] = resource.split("/");
              additions.push([kind, owner, extra]);
              overhead = Math.max(overhead, extra / prepared.resources.get(resource).dailyHours);
            }
            for (const [kind, owner, quantity] of additions) {
              const line = amount({ kind, owner }, quantity, prepared);
              add(fraction, line);
              add(own, line);
              if (detail) entries.push({ id: partKey + "/" + kind, task: task.id, taskLabel: task.label, label: "分割時の再準備",
                kind, owner, unit: UNITS[kind], count: 1, quantityPerUnit: quantity, base: quantity, quantity, coefficient: 1, cost: line.cost });
            }
          }
          portions.set(partKey, fraction);
          phases.push({ name: "work", key: partKey, duration: duration / parts + overhead,
            resources: Object.fromEntries([...daysByResource].map(([resource]) => [resource, 1])),
            ...booking });
        }
      }
      add(total, own);
      if (detail) taskRows.push({ id: task.id, label: task.label, stage: task.stage, requirements: task.requirements,
        acceptance: task.acceptance, dependencies: task.dependencies, wait, entries, ...own });
    }

    // Order is fixed by dependencies and the recorded task order for every trial.
    const tracked = detail || !projected && (reservations.size > 0 || scenario.stops.size > 0);
    const schedule = scheduling.schedule(work, phaseMap, limits, calendar, tracked, projected ? undefined : scenario.stops,
      { relaxWindows: projected });
    if (detail) annotateSchedule(schedule, work, phaseMap);
    const blocked = schedule.blocked ?? [];
    const scheduleFeasible = blocked.length === 0;
    const gaps = testGaps(scenario, value);
    const accepted = scheduleFeasible && !gaps.length;
    const spent = scheduleFeasible ? total : totals();
    const stageUsage = collectStages ? {} : null;
    if (scheduleFeasible && collectStages) {
      for (const task of work) add(stageUsage[task.stage] ??= totals(), expected.get(task.id));
    }
    if (!scheduleFeasible) {
      const taskStages = collectStages ? new Map(work.map(t => [t.id, t.stage])) : null;
      const blockedIds = new Set(blocked.map(row => row.id));
      for (const trace of schedule.trace) {
        const used = blockedIds.has(trace.id)
          ? trace.phases.filter(p => p.key).reduce((sum, p) => add(sum, allocations.get(trace.id).get(p.key)), totals())
          : expected.get(trace.id);
        add(spent, used);
        if (collectStages) add(stageUsage[taskStages.get(trace.id)] ??= totals(), used);
      }
    }
    const { settings, inspection, qualityEvidence } = prepared.bundle;
    const quality = accepted && qualityEvidence && matches(qualityEvidence.answers, scenario.answers)
      ? qualityEvidence.passed / qualityEvidence.observed : null;
    const deadline = settings.deadline ? scheduling.dateNumber(settings.deadline) - scheduling.dateNumber(settings.start)
      + (settings.deadlineFraction ?? 1) : null;
    const onTime = deadline == null ? null : accepted && schedule.calendarDays <= deadline + 1e-8;
    const finish = scheduleFeasible ? schedule.date : null;
    return { ...total, accepted, scheduleFeasible, onTime, days: schedule.calendarDays, workDays: schedule.workDays, finish,
      actualCost: scenario.actualCost, actualHours: scenario.actualHours, remainingBudget: scenario.budget,
      totalCost: scenario.actualCost == null ? null : scenario.actualCost + total.cost,
      totalHours: scenario.actualHours == null ? null : scenario.actualHours + total.hours,
      budgetDelta: scenario.budget == null ? null : scenario.budget - total.cost,
      deadlineDelta: deadline == null || !finish ? null : scheduling.dateNumber(settings.deadline) - scheduling.dateNumber(finish),
      ...(detail ? { testPlan: { sufficient: !gaps.length, issues: gaps }, qualityProbability: quality,
        unbookedEquipmentHours: Math.max(0, total.equipmentHours - spent.equipmentHours),
        inspection: inspection ?? { status: "pending" }, unspentCost: total.cost - spent.cost } : {}),
      spent, ...(collectStages ? { stageUsage } : {}), ...(detail ? { taskRows, corrections, schedule, blocked } : {}),
      ...(schedule.relaxedWindows ? { relaxedWindows: schedule.relaxedWindows } : {}) };
  }

  function acceptanceQuantile(trials, field, probability) {
    const accepted = trials.filter(row => row.accepted).map(row => row[field]).sort((a, b) => a - b);
    return accepted[Math.ceil(trials.length * probability) - 1] ?? null;
  }

  function summarize(rows, budget, deadline = null) {
    const completed = rows.filter(row => row.accepted);
    const p50 = acceptanceQuantile(rows, "cost", 0.5);
    const p80 = acceptanceQuantile(rows, "cost", 0.8);
    return { acceptanceRate: completed.length / rows.length,
      onTimeProbability: deadline == null ? null : completed.filter(row => row.onTime).length / rows.length,
      jointProbability: deadline == null || budget == null ? null : completed.filter(row => row.onTime && row.cost <= budget).length / rows.length,
      budgetProbability: budget == null ? null : completed.filter(row => row.cost <= budget).length / rows.length,
      acceptanceP50: p50, acceptanceP80: p80, reserve: p80 == null || p50 == null ? null : p80 - p50,
      cost: stats(rows.map(row => row.spent.cost)), hours: stats(rows.map(row => row.spent.hours)),
      totalTokens: stats(rows.map(row => row.spent.inputTokens + row.spent.outputTokens)),
      aiCost: stats(rows.map(row => row.spent.aiCost ?? 0)),
      inputTokens: stats(rows.map(row => row.spent.inputTokens)), outputTokens: stats(rows.map(row => row.spent.outputTokens)),
      equipmentHours: stats(rows.map(row => row.spent.equipmentHours)),
      writeTokens: stats(rows.map(row => row.spent.writeTokens ?? 0)), writeLongTokens: stats(rows.map(row => row.spent.writeLongTokens ?? 0)),
      agentHours: stats(rows.map(row => row.spent.agentHours)), cachedTokens: stats(rows.map(row => row.spent.cachedTokens)),
      duration: stats(completed.map(row => row.days)), workDays: stats(completed.map(row => row.workDays)) };
  }

  function simulation(scenario, point, evaluation = {}) {
    const settings = scenario.prepared.bundle.settings;
    const stochastic = scenario.inputs.some(([, row]) => row.kind === "empirical" || row.kind === "triangular" && row.low !== row.high);
    const draws = newReads(scenario);
    const collectStages = stochastic && !evaluation.neutral && !evaluation.omit;
    const sampling = stochastic
      ? Array.from({ length: settings.trials }, () => evaluate(scenario, scenarioValues(scenario, "base", draws), { ...evaluation, collectStages }))
      : [point];
    const summary = summarize(sampling, scenario.budget, settings.deadline);
    const bounds = scenario.inputs.filter(([, s]) => s.kind === "bounds" && s.low !== s.high).map(([id]) => id);
    Object.assign(summary, { mode: stochastic ? "sampled" : bounds.length ? "bounds" : "fixed", configured: settings.trials,
      evaluations: sampling.length, draws: stochastic ? sampling.length : 0, fixedAtBase: bounds });
    if (!stochastic) Object.assign(summary, { acceptanceRate: null, acceptanceP50: null, acceptanceP80: null,
      reserve: null, budgetProbability: null, onTimeProbability: null, jointProbability: null });
    if (collectStages) {
      summary.stages = {};
      for (const stage of new Set(scenario.work.map(t => t.stage))) {
        const values = sampling.map(row => row.stageUsage[stage] ?? totals());
        summary.stages[stage] = Object.fromEntries(Object.keys(totals()).map(key => [key, stats(values.map(row => row[key]))]));
        summary.stages[stage].totalTokens = stats(values.map(row => row.inputTokens + row.outputTokens));
      }
      for (const row of sampling) delete row.stageUsage;
    }
    return { summary, sampling };
  }

  function testDetail(scenario, point, values) {
    const rows = new Map(point.taskRows.map(task => [task.id, task]));
    function total(ids, field) {
      return (ids ?? []).reduce((sum, id) => sum + rows.get(id)[field], 0);
    }
    return scenario.selectedTests.map(test => {
      const cases = values(test.cases);
      const reruns = test.reruns == null ? 0 : values(test.reruns);
      const setup = total(test.setup, "hours");
      const execution = total(test.execution, "hours") + total(test.additional, "hours");
      const recovery = total(test.recovery, "hours");
      return { ...test, cases, reruns, executions: cases + reruns, setupHours: setup,
        allocatedSetupHours: (test.setup ?? []).reduce((sum, id) => sum + rows.get(id).hours / scenario.selectedTests.filter(t => t.setup?.includes(id)).length, 0),
        executionHours: execution, recoveryHours: recovery, perCaseHours: cases ? (execution + recovery) / cases : null,
        sharedSetup: (test.setup ?? []).some(id => scenario.selectedTests.some(other => test !== other && other.setup?.includes(id))),
        equipmentHours: total([...(test.setup ?? []), ...test.execution, ...(test.recovery ?? [])], "equipmentHours") };
    });
  }

  function stageDetail(point) {
    const grouped = new Map();
    for (const task of point.taskRows) {
      if (!grouped.has(task.stage)) grouped.set(task.stage, totals());
      add(grouped.get(task.stage), task);
    }
    return Object.entries(STAGES).filter(([id]) => grouped.has(id))
      .map(([id, label]) => ({ id, label, ...grouped.get(id) }));
  }

  function assessment(scenario, point) {
    const { bundle, environments } = scenario.prepared;
    const { settings } = bundle;
    const entries = point.taskRows.flatMap(task => task.entries);
    const issues = (bundle.constraints ?? []).filter(row => row.status !== "applied").map(row => row.raw + "　" + row.reason);
    for (const topic of bundle.scopeReview ?? []) if (topic.status === "unknown") issues.push(topic.topic + "　" + topic.reason);
    const assumptions = (bundle.constraints ?? []).filter(c => c.caveat).map(c => c.raw + "　" + c.caveat);
    const conditions = new Map([["settings", settings], ...[...bundle.pricing.environments, ...bundle.pricing.roles,
      ...bundle.inputs, ...bundle.questions].map(item => [item.id, item])]);
    for (const row of bundle.constraints ?? []) if (row.status === "applied") {
      for (const path of row.destinations) {
        const [key, field] = path.split(".");
        const value = conditions.get(key)?.[field];
        const current = Array.isArray(value) ? value : [value];
        if (!current.some(v => JSON.stringify(v) === JSON.stringify(row.normalized))) {
          issues.push(row.raw + "　原文と異なる指定値 " + JSON.stringify(value) + "（" + path + "）");
        }
      }
    }
    const roleHours = {};
    for (const entry of entries) if (entry.kind === "human") roleHours[entry.owner] = (roleHours[entry.owner] ?? 0) + entry.quantity;
    for (const row of bundle.intake?.adjustments ?? []) assumptions.push(row.field + "　" + row.reason);
    for (const env of environments.values()) {
      const usage = model.sum(entries.filter(e => e.kind === "equipment" && e.owner === env.id).map(e => e.quantity));
      if (usage && env.rate === 0 && env.rateBasis === "unknown") issues.push(env.label + "利用" + usage + "時間・単価未確認");
      if (usage && env.windows?.some(w => w.status !== "confirmed")) assumptions.push(env.label + "の予約確定・有効期限を確認");
    }
    if (entries.some(e => e.tier && e.requestInputTokens == null && e.quantity > 0 && scenario.prepared.models.get(e.owner).threshold)) {
      assumptions.push("1回の入力は27.2万トークン以下と仮定。個別指定のないキャッシュ書込みは未算定");
    }
    for (const task of point.taskRows) if (!task.requirements.length && task.entries.length) {
      issues.push(task.label + "の対応要求または共通作業の範囲を確認してください");
    }
    const traceability = bundle.requirements.map(req => {
      const tasks = point.taskRows.filter(t => t.requirements.includes(req.id));
      if (bundle.requirements.some(other => other.id !== req.id && other.label === req.label && other.acceptance === req.acceptance)) {
        issues.push(req.label + "と同じ要求・受入条件が複数あります");
      }
      if (!tasks.some(t => t.stage !== "test")) issues.push(req.label + "の開発作業が未対応です");
      return { requirement: req.id, tasks: tasks.map(t => t.id), tests: scenario.selectedTests.filter(t => t.requirements.includes(req.id)).map(t => t.id),
        linkedCost: model.sum(tasks.map(t => t.cost)), sharedCost: model.sum(tasks.filter(t => t.requirements.length > 1).map(t => t.cost)) };
    });
    const { price, taxRate, reserve } = settings.offer ?? {};
    const tax = taxRate != null && price != null ? price * taxRate : null;
    const gross = tax == null ? null : price + tax;
    const ai = point.ai;
    if (ai.unknown.length) issues.push("AI使用量が未確認　" + ai.unknown.join("、"));
    if (ai.gaps.length) assumptions.push("AIの明細なし。利用の有無を確認　" + ai.gaps.join("、"));
    if (ai.mode === "scale") assumptions.push(ai.label + "は現行の入出力量に対する仮定。補正済みの明細は固定");
    if (ai.mode === "detail") assumptions.push("用途別に積み上げた明細は共通倍率の対象外。用途を設定していない作業は現行の明細を使用");
    const unpriced = ai.unknown.length > 0 || (ai.mode === "detail" && ai.gaps.length > 0) || entries.some(entry => entry.kind === "equipment" && entry.quantity > 0 &&
      environments.get(entry.owner).rateBasis === "unknown" && environments.get(entry.owner).rate === 0);
    return { issues, assumptions, roleHours, traceability, unpriced,
      personDays: settings.personDayHours ? point.hours / settings.personDayHours : null,
      quote: { cost: point.totalCost, reserve: reserve ?? null, price: price ?? null, tax, gross,
        rounded: gross == null ? null : Math.round(gross), adjustment: gross == null ? null : Math.round(gross) - gross,
        capDelta: settings.cap == null || price == null ? null : settings.cap - price } };
  }

  function pairedSensitivity(scenario, id, range, draws) {
    if (!draws) return null;
    // Each side starts at the same position in every input's stream. Recompute derived quantities after the intervention.
    const endpoint = value => {
      const reads = newReads(scenario);
      return () => evaluate(scenario, scenarioValues(scenario, "base", reads, { id, value }));
    };
    const lower = endpoint(range.low), upper = endpoint(range.high);
    let cost = 0, days = 0, acceptedPairs = 0;
    for (let i = 0; i < draws; i++) {
      const low = lower(), high = upper();
      cost += high.cost - low.cost;
      if (low.accepted && high.accepted) {
        days += high.days - low.days;
        acceptedPairs++;
      }
    }
    return { draws, acceptedPairs, meanCostDelta: cost / draws, meanDaysDelta: acceptedPairs ? days / acceptedPairs : null };
  }

  function sensitivity(scenario, point, trials) {
    const inputs = scenario.inputs.filter(([, r]) => r.low !== r.high).slice(0, 80);
    if (!inputs.length) return [];
    const size = Math.max(scenario.prepared.lines.length, scenario.work.length, 1);
    const draws = Math.min(trials, 32, Math.max(1, Math.floor(40000 / (inputs.length * size))));
    return inputs.map(([id, r]) => {
      const end = value => evaluate(scenario, scenarioValues(scenario, "base", null, { id, value }), { detail: true });
      const low = end(r.low), high = end(r.high);
      return { id, label: r.label, costDelta: high.cost - low.cost, daysDelta: high.accepted && low.accepted ? high.days - low.days : null,
        paired: pairedSensitivity(scenario, id, r, draws),
        tasks: point.taskRows.filter((t, i) => low.taskRows[i].cost !== high.taskRows[i].cost ||
          low.taskRows[i].wait !== high.taskRows[i].wait).map(t => t.id) };
    }).sort((a, b) => Math.abs(b.costDelta) - Math.abs(a.costDelta));
  }

  function representative(scenario, values) {
    const point = evaluate(scenario, values, { detail: true });
    // Inactive comparison inputs never introduce randomness or sensitivity into the selected estimate.
    const all = scenarioValues({ inputs: [...scenario.allInputs], derived: scenario.prepared.derived }, "base");
    point.ai = tokenModel.compare(scenario, point, all, amount);
    return point;
  }

  function scenarioResult(scenario, comparison, samples, first) {
    const values = scenarioValues(scenario, "base");
    const point = representative(scenario, values);
    const uncertain = scenario.inputs.filter(([, row]) => row.kind === "bounds" && row.low !== row.high).map(([id]) => id);
    const ends = uncertain.length ? ["low", "high"].map(kind => {
      const row = evaluate(scenario, scenarioValues(scenario, kind));
      return { kind, cost: row.cost, hours: row.hours, days: row.days, accepted: row.accepted };
    }) : [];
    const sim = simulation(scenario, point);
    const neutralPoint = evaluate(scenario, values, { neutral: true });
    const neutral = simulation(scenario, neutralPoint, { neutral: true }).summary;
    const ablations = {};
    if (comparison) {
      for (const group of new Set(point.corrections.filter(row => row.coefficient !== 1).flatMap(row => row.groups))) {
        const omitted = evaluate(scenario, values, { omit: group });
        ablations[group] = simulation(scenario, omitted, { omit: group }).summary;
      }
    }
    const projected = point.scheduleFeasible ? null : evaluate(scenario, values, { projected: true });
    const key = answerKey(scenario.answers);
    samples?.set(key, sim.sampling);
    const priced = scenario.options.filter(([question]) => !question.unpriced);
    const review = assessment(scenario, point);
    if (review.unpriced) for (const summary of [sim.summary, neutral, ...Object.values(ablations)]) {
      if (point.ai.unknown.length || (point.ai.mode === "detail" && point.ai.gaps.length)) summary.incompleteTokens = true;
      Object.assign(summary, { budgetProbability: null, jointProbability: null, acceptanceP50: null, acceptanceP80: null, reserve: null, incompleteCost: true });
    }
    return { id: key, answers: scenario.answers, label: priced.length
      ? priced.map(([, option]) => option.label).join(" ／ ") : "基準の前提",
      point, assessment: review, sensitivity: first ? sensitivity(scenario, point, sim.summary.draws) : [],
      sensitivityInputs: scenario.inputs.filter(([, r]) => r.low !== r.high).length,
      summary: sim.summary, neutral, neutralPoint,
      ablations, uncertain, ends, ...(uncertain.length ? { costBounds: costBounds(scenario, point.cost) } : {}),
      projected, tests: testDetail(scenario, point, values), stages: stageDetail(point) };
  }

  function mixture({ bundle, questions }, choice, results, samples) {
    const spec = bundle.scenarioWeights;
    if (!spec) return null;
    const counted = spec.rows.filter(row => matches(bundle.answers, row.answers));
    check(spec.rows.every(row => !(bundle.exclusions ?? []).some(rule => matches(rule, row.answers))),
      "同時に成立しない回答に確率が指定されています。");
    const weights = new Map();
    for (const row of counted) {
      if (Object.entries(row.answers).some(([id, option]) => isUnpricedAnswer(questions.get(id), option))) {
        if (row.probability > 0) return { source: spec.source, available: false, reason: "unpriced" };
      } else {
        weights.set(answerKey(row.answers), row.probability);
      }
    }
    check(!choice.complete || results.length === weights.size && results.every(row => weights.has(row.id)),
      "観測頻度は成立しうる回答の組み合わせすべてに指定してください。");
    const incompleteCost = results.some(r => r.assessment.unpriced && weights.get(r.id) > 0);
    if (incompleteCost) return { source: spec.source, available: false, reason: "unpriced" };
    const probability = model.sum([...weights.values()]);
    if (!choice.complete || probability <= 0) return { source: spec.source, available: false };
    const weighted = results.flatMap(result => {
      const observed = weights.get(result.id) / probability;
      const rows = samples.get(result.id);
      return observed > 0 ? rows.map(row => ({ row, weight: observed / rows.length })) : [];
    });
    const finished = weighted.filter(entry => entry.row.accepted);
    const accumulation = (rows, value, target) => {
      let total = 0;
      for (const entry of rows.slice().sort((a, b) => value(a.row) - value(b.row))) {
        total += entry.weight;
        if (total + 1e-10 >= target) return value(entry.row);
      }
      return null;
    };
    const cost = row => row.cost;
    const spent = row => row.spent.cost;
    const p50 = accumulation(finished, cost, .5);
    const p80 = accumulation(finished, cost, .8);
    const budget = results[0].point.remainingBudget;
    const probabilityOf = filter => model.sum(finished.filter(entry => filter(entry.row)).map(entry => entry.weight));
    return { source: spec.source, available: true, asOf: spec.availableAt,
      onTimeProbability: bundle.settings.deadline ? probabilityOf(row => row.onTime) : null,
      jointProbability: budget != null && bundle.settings.deadline ? probabilityOf(row => row.onTime && row.cost <= budget) : null,
      assumptionsAtBase: results.some(row => weights.get(row.id) > 0 && row.uncertain.length),
      acceptanceRate: model.sum(finished.map(entry => entry.weight)),
      budgetProbability: budget == null ? null : model.sum(finished.filter(entry => cost(entry.row) <= budget).map(entry => entry.weight)),
      acceptanceP50: p50, acceptanceP80: p80, reserve: p80 == null || p50 == null ? null : p80 - p50,
      spending: [.1, .5, .9].map(p => accumulation(weighted, spent, p)) };
  }

  function differences(prepared, results) {
    const first = results[0];
    return [...prepared.questions.values()].map(question => {
      const alternatives = results.filter(row => row.answers[question.id] !== first.answers[question.id]);
      const changes = alternatives.map(row => {
        const also = Object.keys(first.answers).filter(id => id !== question.id && first.answers[id] !== row.answers[id]);
        return { scenarioId: row.id, option: row.answers[question.id], also, cost: row.point.cost - first.point.cost,
          hours: row.point.hours - first.point.hours, days: row.point.accepted && first.point.accepted ? row.point.days - first.point.days : null,
          accepted: row.point.accepted };
      }).sort((a, b) => a.also.length - b.also.length || Number(a.accepted) - Number(b.accepted)
        || Math.abs(b.cost) - Math.abs(a.cost) || Math.abs(b.days) - Math.abs(a.days));
      const stopped = new Set(question.options.flatMap(option => option.blocks ?? []));
      const priority = stopped.size || question.gate === "wait" ? "着手条件" : question.deadline ? "回答期限あり" :
        question.unpriced ? "影響未算定" : changes[0]?.also.length ? "他の回答と連動" : "単独変更の費用差";
      return { ...question, priority, selected: prepared.bundle.answers?.[question.id] ?? null, changes,
        stops: [...prepared.tasks.values()].filter(task => stopped.has(task.id) || typeof task.wait === "string"
          && question.options.some(option => Object.hasOwn(option.values ?? {}, task.wait))).map(task => ({ id: task.id, label: task.label })) };
    }).sort((a, b) => Number(Boolean(a.selected)) - Number(Boolean(b.selected))
      || Number(b.stops.length > 0) - Number(a.stops.length > 0)
      || (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999")
      || Math.abs(b.changes[0]?.cost ?? 0) - Math.abs(a.changes[0]?.cost ?? 0)
      || (a.checkHours ?? Infinity) - (b.checkHours ?? Infinity));
  }

  const similarityFields = ["sizeUnit", "quality", "method", "ai", "team", "dependency"];

  function observedReferences(bundle) {
    const dated = input.list(bundle.references ?? [], "類似案件", 300);
    for (const item of dated) {
      input.line(item.id, "実績の案件ID");
      input.line(item.type, "類似させる作業・受入条件・AI利用条件");
      input.line(item.source, "実績の出典");
      input.timestamp(item.availableAt, "実績の利用可能日時");
      model.bounded(item.scale ?? 1, 0.001, 1000, "実績の規模換算係数");
      for (const metric of ["hours", "inputTokens", "outputTokens", "cost", "days"]) {
        if (item[metric] != null) model.bounded(item[metric], 0, 1e14, "実績の " + metric);
      }
      if (item.comparable) input.line(item.reason, "比較できる根拠", 700);
    }
    const project = bundle.project;
    const compatible = row => similarityFields.every(key =>
      !project.profile?.[key] || row.profile?.[key] === project.profile[key]);
    const eligible = dated.filter(item => item.comparable === true && !item.holdout && !item.synthetic &&
      item.id !== project.id && item.projectId !== project.id && item.parentProjectId !== project.id &&
      !(item.familyId && item.familyId === project.familyId) && compatible(item));
    return evidence.availableBefore(eligible, project.asOf).map(row => ({ ...row, scale: row.scale ?? 1 }));
  }

  function estimate(bundle, { detailedComparison = false } = {}) {
    const prepared = prepare(bundle);
    const choice = scenarioChoices(prepared);
    const samples = bundle.scenarioWeights ? new Map() : null;
    const scenarios = choice.rows.map((answers, i) => scenarioResult(prepareScenario(prepared, answers), detailedComparison, samples, i === 0));
    const costs = scenarios.flatMap(row => row.costBounds ?? [row.point.cost]);
    const unpriced = [...prepared.questions.values()].filter(q => q.unpriced).length;
    const extremes = new Set([0]);
    for (const metric of [r => r.point.cost, r => -r.point.cost, r => r.point.days, r => r.point.budgetDelta == null ? 0 : -r.point.budgetDelta,
      r => Number(!r.point.accepted), r => r.costBounds?.[1] ?? r.point.cost]) {
      extremes.add(scenarios.reduce((best, r, i) => metric(r) > metric(scenarios[best]) ? i : best, 0));
    }
    const display = [...new Set([...extremes, ...scenarios.keys()])].slice(0, 16).sort((a, b) => a - b);
    const search = { feasible: choice.complete && !unpriced ? scenarios.length : null, evaluated: scenarios.length,
      display, unpriced, reason: !choice.complete ? "探索上限に到達。回答を確定して再探索してください。" : unpriced ? "影響未算定の回答を除外" : null };
    return { version: input.VERSION, search, assumptionIds: [...prepared.inputs.keys()],
      quotes: Object.fromEntries(prepared.quotes), scenarios, exhaustive: choice.complete && !unpriced,
      comparedCosts: [Math.min(...costs), Math.max(...costs)], questions: differences(prepared, scenarios),
      references: observedReferences(bundle), scheduling: "固定割当・依存順・資源と予約枠",
      mixture: mixture(prepared, choice, scenarios, samples),
      synthetic: Boolean(bundle.project.synthetic), trials: bundle.settings.trials };
  }

  function updateAnswer(bundle, id, answer) {
    const question = (bundle.questions ?? []).find(row => row.id === id);
    check(question && (answer === null || question.options.some(row => row.id === answer)), "回答する確認質問を確認してください。");
    const answers = { ...bundle.answers };
    if (answer) answers[id] = answer;
    else delete answers[id];
    if (answerKey(answers) === answerKey(bundle.answers ?? {})) return { ...bundle, answers };
    const inputs = [...bundle.inputs];
    const tests = (bundle.tests ?? []).map(test => {
      if (!test.coverage) return test;
      const index = inputs.findIndex(r => r.id === test.cases);
      if (index >= 0 && test.coverage.original) inputs[index] = test.coverage.original;
      const { coverage, ...rest } = test;
      return rest;
    });
    return { ...bundle, answers, inputs, tests };
  }

  function replayPoint(prepared, answers) {
    const scenario = prepareScenario(prepared, answers);
    return representative(scenario, scenarioValues(scenario, "base"));
  }
  function compareInvestment(before, after, options) {
    const key = b => JSON.stringify([b.project.id, b.pricing.currency, b.settings.start, b.settings.deadline, b.settings.seed,
      b.settings.trials, b.settings.budget, b.settings.budgetMode, b.settings.holidays, b.requirements,
      b.tests.map(t => [t.id, t.requirements, t.cases, t.mandatory, t.coverageModel])]);
    check(key(before) === key(after), "案件範囲、試験条件、暦、予算、乱数条件をそろえてください。");
    const rows = [before, after].map(b => estimate(b).scenarios[0]);
    check(rows[0].tests.length === rows[1].tests.length, "試験群をそろえてください。");
    // The first scenario is the submitted plan for each estimate.
    check(rows[0].id === rows[1].id && rows[0].tests.every((t, i) => t.cases === rows[1].tests[i].cases),
      "同じ回答と試験件数を指定してください。");
    for (const key of ["initial", "maintenance"]) model.bounded(options[key], 0, 1e14, key);
    model.integer(options.annualProjects, 1, 1000, "年間件数");
    model.integer(options.years, 1, 100, "評価年数");
    model.bounded(options.discount, 0, 1, "割引率");
    if (rows.some(r => !r.point.accepted || r.point.inspection.status === "failed" || r.assessment.unpriced || r.point.totalCost == null ||
      r.point.onTime === false || r.point.budgetDelta < 0)) return { available: false, reason: "受入条件・単価・予算・納期の確認が必要です" };
    const savings = rows[0].point.totalCost - rows[1].point.totalCost;
    return { available: true, basis: "同じ受入計画に対する代表原価の差を仮定", ...evidence.investment(savings, options) };
  }

  function previewUsage(bundle, answers) {
    const prepared = prepare(bundle);
    input.validateAnswers(answers, prepared.questions, "表示中の回答");
    check(Object.keys(answers).length === prepared.questions.size && matches(bundle.answers, answers) &&
      !(bundle.exclusions ?? []).some(rule => matches(rule, answers)), "比較できる回答の組み合わせを指定してください。");
    return replayPoint(prepared, answers);
  }
  const api = { estimate, previewUsage, updateAnswer, acceptanceQuantile, summarize, amount, replayPoint, compareInvestment };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemEstimate = api;
})(...(typeof module === "object" && module.exports
  ? [require("./model.js"), require("./schedule.js"), require("./system-input.js"),
    require("../estimation/fermi.js"), require("./evidence.js")]
  : [globalThis.Kakudo.effort.model, globalThis.Kakudo.effort.schedule, globalThis.Kakudo.effort.systemInput,
    globalThis.Kakudo.estimation.fermi, globalThis.Kakudo.effort.evidence]));
