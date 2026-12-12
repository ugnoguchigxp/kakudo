(function (model, scheduling, input, fermi, evidence) {
  "use strict";

  const { requireValue: check, stream, stats, triangular } = model;
  const { STAGES, UNITS, MAX_SCENARIOS, prepare, matchesFactor } = input;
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

    const rows = collect(confirmed, MAX_SCENARIOS + 1);
    check(rows.length, "確定した回答を同時に満たす条件がありません。");
    if (rows.length <= MAX_SCENARIOS) return { rows, complete: true };

    const seen = new Set([JSON.stringify(rows[0])]);
    const representative = [rows[0]];
    for (const [id, options] of alternatives) {
      if (Object.hasOwn(confirmed, id)) continue;
      for (const option of options) {
        if (option === rows[0][id]) continue;
        const candidate = collect({ ...confirmed, [id]: option }, 1)[0];
        const key = JSON.stringify(candidate);
        if (candidate && !seen.has(key) && representative.length < MAX_SCENARIOS) {
          seen.add(key);
          representative.push(candidate);
        }
      }
    }
    return { rows: representative, complete: false };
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
    const windows = environment.windows.map(slot => calendar.window(slot.date, slot.from, slot.to))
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
    const selectedTests = [...tests.values()].filter(test => matches(test.when, answers));
    for (const test of selectedTests) {
      const ids = [...(test.setup ?? []), ...test.execution, ...(test.recovery ?? [])];
      check(ids.every(id => enabledIds.has(id)), test.label + " の作業がこの回答では選ばれていません。");
      if (test.coverage?.verification.status === "unsatisfiable") {
        for (const id of test.execution) stopTask(id, test.label + "の試験条件を満たす組み合わせがありません。");
      }
    }
    for (const requirement of prepared.requirements.values()) {
      check(selectedTests.some(test => test.requirements.includes(requirement.id)),
        "この回答では「" + requirement.label + "」の受入試験が定義されていません。");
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
    for (const item of lines) {
      if (!enabledIds.has(item.task.id)) continue;
      const factor = effectiveFactor(prepared, item, active);
      [item.quantity, item.count, factor?.coefficient].forEach(use);
      const activities = work.get(item.task.id);
      if (!activities.has(item.activity)) activities.set(item.activity, { items: [] });
      activities.get(item.activity).items.push({ ...item, factor });
    }
    const orderedWork = enabled.map(task => ({ ...task, work: [...work.get(task.id)] }));
    return { prepared, answers, options, active, stops, selectedTests, limits, calendar, reservations, work: orderedWork,
      inputs: [...inputs].filter(([key]) => references.has(key)),
      derived: prepared.derived.filter(entry => references.has(entry.id)) };
  }

  function newReads(scenario) {
    const seed = scenario.prepared.bundle.settings.seed;
    return new Map(scenario.inputs.map(([id]) => [id, stream(seed, "system/" + id)]));
  }

  function scenarioValues(scenario, kind, draws = null) {
    const values = new Map(scenario.inputs.map(([id, spec]) => {
      let value = spec.base;
      if (spec.kind === "bounds" && kind === "low") value = spec.low;
      if (spec.kind === "bounds" && kind === "high") value = spec.high;
      if (draws && spec.kind === "triangular" && spec.low !== spec.high) value = triangular(spec, draws.get(id)());
      if (draws && spec.kind === "empirical") value = spec.observations[Math.floor(draws.get(id)() * spec.observations.length)];
      return [id, spec.integer ? Math.round(value) : value];
    }));
    for (const { id, inputs, compiled } of scenario.derived) {
      values.set(id, fermi.compute(compiled, inputs.map(id => values.get(id))).get("result"));
    }
    return ref => typeof ref === "string" ? values.get(ref) : ref;
  }

  function totals() {
    return { hours: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, equipmentHours: 0, agentHours: 0,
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
      const rate = prepared.models.get(owner);
      if (kind === "output") {
        result.outputTokens = quantity;
        result.aiCost = quantity * rate.outputRate / 1e6;
      } else {
        result.inputTokens = quantity;
        result.cachedTokens = kind === "cached" ? quantity : 0;
        result.aiCost = quantity * (kind === "cached" ? rate.cachedRate : rate.inputRate) / 1e6;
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
        for (const item of activity.items) {
          const [quantityLow, quantityHigh] = range(item.quantity);
          const [countLow, countHigh] = range(item.count ?? 1);
          const [factorLow, factorHigh] = range(item.factor?.coefficient ?? 1);
          low += amount(item, quantityLow * countLow * factorLow, scenario.prepared).cost;
          high += amount(item, quantityHigh * countHigh * factorHigh, scenario.prepared).cost;
        }
      }
    }
    return [Math.min(low, representativeCost), Math.max(high, representativeCost)];
  }

  function evaluate(scenario, value, { detail = false, neutral = false, omit = null, projected = false } = {}) {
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
      const wait = task.wait == null ? 0 : value(task.wait);
      if (wait > 0) phases.push({ name: "vendor", duration: wait });
      for (const [key, activity] of task.work) {
        const portion = totals();
        const daysByResource = new Map();
        for (const item of activity.items) {
          const base = value(item.quantity) * (item.count == null ? 1 : value(item.count));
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
              kind: item.kind, owner: item.owner ?? null, unit: UNITS[item.kind], count: item.count == null ? 1 : value(item.count),
              countRef: typeof item.count === "string" ? item.count : null,
              quantityRef: typeof item.quantity === "string" ? item.quantity : null,
              source: item.source ?? null, quantityPerUnit: value(item.quantity), base, quantity, coefficient, cost: row.cost };
            entries.push(entry);
            if (selected) {
              const before = amount(item, base, prepared);
              corrections.push({ ...entry, factor: selected.id, version: selected.version, conditions: selected.conditions,
                reason: selected.reason, groups, delta: quantity - base, costDelta: row.cost - before.cost });
            }
          }
        }
        add(own, portion);
        portions.set(key, portion);
        const booking = reservations.size ? activeReservation(activity, daysByResource, reservations) : null;
        phases.push({ name: "work", key, duration: Math.max(0, ...daysByResource.values()),
          resources: Object.fromEntries([...daysByResource].map(([resource]) => [resource, 1])),
          ...booking });
      }
      add(total, own);
      if (detail) taskRows.push({ id: task.id, label: task.label, stage: task.stage, requirements: task.requirements,
        acceptance: task.acceptance, dependencies: task.dependencies, wait, entries, ...own });
    }

    // Order is fixed by dependencies and the recorded task order for every trial.
    const tracked = detail || !projected && (reservations.size > 0 || scenario.stops.size > 0);
    const schedule = scheduling.schedule(work, phaseMap, limits, calendar, tracked, projected ? undefined : scenario.stops,
      { relaxWindows: projected });
    const blocked = schedule.blocked ?? [];
    const accepted = blocked.length === 0;
    const spent = accepted ? total : totals();
    if (!accepted) {
      const blockedIds = new Set(blocked.map(row => row.id));
      for (const trace of schedule.trace) {
        if (!blockedIds.has(trace.id)) {
          add(spent, expected.get(trace.id));
          continue;
        }
        for (const phase of trace.phases) {
          if (phase.key) add(spent, allocations.get(trace.id).get(phase.key));
        }
      }
    }
    return { ...total, accepted, days: schedule.calendarDays, workDays: schedule.workDays, finish: schedule.date,
      spent, ...(detail ? { taskRows, corrections, schedule, blocked } : {}),
      ...(schedule.relaxedWindows ? { relaxedWindows: schedule.relaxedWindows } : {}) };
  }

  function acceptanceQuantile(trials, field, probability) {
    const accepted = trials.filter(row => row.accepted).map(row => row[field]).sort((a, b) => a - b);
    return accepted[Math.ceil(trials.length * probability) - 1] ?? null;
  }

  function summarize(rows, budget) {
    const completed = rows.filter(row => row.accepted);
    const p50 = acceptanceQuantile(rows, "cost", 0.5);
    const p80 = acceptanceQuantile(rows, "cost", 0.8);
    return { acceptanceRate: completed.length / rows.length,
      budgetProbability: budget == null ? null : completed.filter(row => row.cost <= budget).length / rows.length,
      acceptanceP50: p50, acceptanceP80: p80, reserve: p80 == null || p50 == null ? null : p80 - p50,
      cost: stats(rows.map(row => row.spent.cost)), hours: stats(rows.map(row => row.spent.hours)),
      inputTokens: stats(rows.map(row => row.spent.inputTokens)), outputTokens: stats(rows.map(row => row.spent.outputTokens)),
      equipmentHours: stats(rows.map(row => row.spent.equipmentHours)),
      duration: stats(completed.map(row => row.days)), workDays: stats(completed.map(row => row.workDays)) };
  }

  function simulation(scenario, point, evaluation = {}) {
    const settings = scenario.prepared.bundle.settings;
    const stochastic = scenario.inputs.some(([, row]) => row.kind === "empirical" || row.kind === "triangular" && row.low !== row.high);
    const draws = newReads(scenario);
    const sampling = stochastic
      ? Array.from({ length: settings.trials }, () => evaluate(scenario, scenarioValues(scenario, "base", draws), evaluation))
      : [point];
    return { summary: summarize(sampling, settings.budget), sampling };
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
      const execution = total(test.execution, "hours");
      const recovery = total(test.recovery, "hours");
      return { ...test, cases, reruns, executions: cases + reruns, setupHours: setup,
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

  function scenarioResult(scenario, comparison, samples) {
    const values = scenarioValues(scenario, "base");
    const point = evaluate(scenario, values, { detail: true });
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
    const projected = point.accepted ? null : evaluate(scenario, values, { projected: true });
    const key = answerKey(scenario.answers);
    samples?.set(key, sim.sampling);
    const priced = scenario.options.filter(([question]) => !question.unpriced);
    return { id: key, answers: scenario.answers, label: priced.length
      ? priced.map(([, option]) => option.label).join(" ／ ") : "基準の前提",
      point, summary: sim.summary, neutral, neutralPoint,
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
    const budget = bundle.settings.budget;
    return { source: spec.source, available: true, asOf: spec.availableAt,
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
      }).sort((a, b) => a.also.length - b.also.length);
      const stopped = new Set(question.options.flatMap(option => option.blocks ?? []));
      return { ...question, selected: prepared.bundle.answers?.[question.id] ?? null, changes,
        stops: [...prepared.tasks.values()].filter(task => stopped.has(task.id) || typeof task.wait === "string"
          && question.options.some(option => Object.hasOwn(option.values ?? {}, task.wait))).map(task => ({ id: task.id, label: task.label })) };
    }).sort((a, b) => Number(Boolean(a.selected)) - Number(Boolean(b.selected))
      || Number(b.stops.length > 0) - Number(a.stops.length > 0)
      || Math.max(0, ...b.changes.map(row => Math.abs(row.cost))) - Math.max(0, ...a.changes.map(row => Math.abs(row.cost)))
      || (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999")
      || (a.checkHours ?? 0) - (b.checkHours ?? 0));
  }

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
    return evidence.availableBefore(dated.filter(item => item.comparable && item.id !== bundle.project.id), bundle.project.asOf)
      .map(row => ({ ...row, scale: row.scale ?? 1 }));
  }

  function estimate(bundle, { detailedComparison = false } = {}) {
    const prepared = prepare(bundle);
    const choice = scenarioChoices(prepared);
    const samples = bundle.scenarioWeights ? new Map() : null;
    const scenarios = choice.rows.map(answers => scenarioResult(prepareScenario(prepared, answers), detailedComparison, samples));
    const costs = scenarios.flatMap(row => row.costBounds ?? [row.point.cost]);
    return { version: input.VERSION, assumptionIds: [...prepared.inputs.keys()],
      quotes: Object.fromEntries(prepared.quotes), scenarios, exhaustive: choice.complete,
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
    return { ...bundle, answers };
  }

  const api = { estimate, updateAnswer, acceptanceQuantile };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemEstimate = api;
})(...(typeof module === "object" && module.exports
  ? [require("./model.js"), require("./schedule.js"), require("./system-input.js"),
    require("../estimation/fermi.js"), require("./evidence.js")]
  : [globalThis.Kakudo.effort.model, globalThis.Kakudo.effort.schedule, globalThis.Kakudo.effort.systemInput,
    globalThis.Kakudo.estimation.fermi, globalThis.Kakudo.effort.evidence]));
