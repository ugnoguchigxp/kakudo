(function (model) {
  "use strict";

  const { requireValue, dependencyOrder, canAssign } = model;
  const DAY = 86400000;
  const EPSILON = 1e-8;

  function dateNumber(text) {
    const day = Date.parse(text + "T00:00:00Z") / DAY;
    requireValue(Number.isFinite(day) && new Date(day * DAY).toISOString().slice(0, 10) === text,
      "日付は YYYY-MM-DD で指定してください。");
    return day;
  }

  function calendar(start, holidays = []) {
    const origin = dateNumber(start);
    const limit = dateNumber("9999-12-31");
    function isWeekday(day) {
      const weekday = ((day + 4) % 7 + 7) % 7;
      return weekday !== 0 && weekday !== 6;
    }
    const closed = new Set(holidays.map(dateNumber).filter(day => day >= origin && isWeekday(day)));
    const exceptions = [...closed].sort((a, b) => a - b);
    const cache = new Map();

    function countBefore(day) {
      const fullWeeks = Math.floor((day - origin) / 7);
      let count = fullWeeks * 5;
      for (let i = origin + fullWeeks * 7; i < day; i++) if (isWeekday(i)) count++;
      let low = 0;
      let high = exceptions.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (exceptions[mid] < day) low = mid + 1;
        else high = mid;
      }
      return count - low;
    }

    function dayAt(index) {
      if (cache.has(index)) return cache.get(index);
      let low = origin;
      let high = Math.min(limit, origin + Math.ceil((index + exceptions.length + 1) / 5) * 7 + 7);
      requireValue(countBefore(high + 1) > index, "試算の完了日がカレンダーの範囲を超えました。");
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (countBefore(mid + 1) <= index) low = mid + 1;
        else high = mid;
      }
      cache.set(index, low);
      return low;
    }

    function finishInstant(work) {
      if (work === 0) return origin;
      const index = Math.floor(work);
      if (index > 0 && work - index < EPSILON) return dayAt(index - 1) + 1;
      return dayAt(index) + work - index;
    }

    function wait(work, days, readyAt = finishInstant(work)) {
      const wake = Math.max(finishInstant(work), readyAt) + days;
      const date = Math.floor(wake);
      requireValue(date <= limit, "外部待ちにより日付がカレンダーの範囲を超えました。");
      return { work: countBefore(date) + (isWeekday(date) && !closed.has(date) ? wake - date : 0), wake };
    }

    function completedAt(work, wake = -Infinity) {
      const instant = Math.max(finishInstant(work), wake);
      const day = Math.max(origin, Math.ceil(instant - EPSILON) - 1);
      return { calendarDays: Math.max(0, instant - origin), date: new Date(day * DAY).toISOString().slice(0, 10) };
    }

    function window(date, from, to) {
      const day = dateNumber(date);
      if (day < origin || !isWeekday(day) || closed.has(day)) return null;
      const work = countBefore(day);
      return [work + from, work + to];
    }

    return { wait, completedAt, finishInstant, window };
  }

  function priorityOrder(tasks) {
    const { order, following } = dependencyOrder(tasks);
    const weight = new Map();
    for (const task of order.slice().reverse()) {
      weight.set(task.id, task.effort.base + (task.wait?.base ?? 0) + Math.max(0, ...following.get(task.id).map(id => weight.get(id))));
    }
    const remaining = new Map(tasks.map(task => [task.id, task.dependencies.length]));
    const queue = order.filter(task => remaining.get(task.id) === 0);
    const byId = new Map(tasks.map(task => [task.id, task]));
    const result = [];
    while (queue.length) {
      queue.sort((a, b) => weight.get(b.id) - weight.get(a.id) || a.id.localeCompare(b.id));
      const task = queue.shift();
      result.push(task);
      for (const id of following.get(task.id)) {
        remaining.set(id, remaining.get(id) - 1);
        if (!remaining.get(id)) queue.push(byId.get(id));
      }
    }
    return result;
  }

  function capacities(people, resources) {
    return new Map([
      ...people.map(person => ["human/" + person.id, 1]),
      ...Object.entries(resources),
    ]);
  }

  function freeLanes(lanes, start, duration, count) {
    const available = [];
    let next = Infinity;
    let blockedBy = null;
    for (const lane of lanes) {
      const conflict = lane.find(interval => interval.end > start && interval.start < start + duration);
      if (!conflict) available.push(lane);
      else if (conflict.end < next) {
        next = conflict.end;
        blockedBy = conflict.taskId;
      }
    }
    return available.length >= count ? { lanes: available.slice(0, count) } : { next, blockedBy };
  }

  function schedule(ordered, phasesByTask, limits, working, detail = false, stops = new Map(), { relaxWindows = false } = {}) {
    const resources = new Map([...limits].map(([id, count]) => [id, Array.from({ length: count }, () => [])]));
    const finish = new Map();
    const trace = [];
    const blocked = new Map();
    const relaxedWindows = new Set();
    let workEnd = 0;
    let last = null;
    let lastInstant = working.finishInstant(0);
    let reviewWait = 0;
    let agentWait = 0;
    for (const task of ordered) {
      if (blocked.size || stops.has(task.id)) {
        const reasons = new Set([].concat(stops.get(task.id) ?? []));
        for (const id of task.dependencies) {
          for (const reason of blocked.get(id) ?? []) reasons.add(reason);
        }
        if (reasons.size) {
          blocked.set(task.id, reasons);
          continue;
        }
      }
      let start = 0;
      let instant = working.finishInstant(0);
      let predecessor = null;
      for (const id of task.dependencies) {
        const completed = finish.get(id);
        if (completed.work > start || completed.work === start && completed.instant >= instant) {
          start = completed.work;
          instant = completed.instant;
          predecessor = id;
        }
      }
      const taskStart = start;
      let firstStart;
      const tracePhases = [];
      for (const phase of phasesByTask.get(task.id)) {
        if (phase.duration <= 0) {
          if (detail && phase.key) tracePhases.push({ ...phase, start, end: start });
          continue;
        }
        const ready = start;
        if (phase.name === "vendor") {
          firstStart ??= start;
          const wait = working.wait(start, phase.duration, instant);
          start = wait.work;
          instant = wait.wake;
          if (detail) tracePhases.push({ ...phase, start: ready, end: start });
          continue;
        }
        const needs = Object.entries(phase.resources);
        let windows = phase.windows;
        const readyPredecessor = predecessor;
        for (;;) {
          if (windows) {
            const slot = windows.find(([from, to]) => Math.max(start, from) + phase.duration <= to + EPSILON);
            if (!slot) {
              if (!relaxWindows) {
                blocked.set(task.id, new Set([phase.windowReason]));
                break;
              }
              relaxedWindows.add(phase.windowReason);
              windows = null;
              start = ready;
              predecessor = readyPredecessor;
              continue;
            }
            start = Math.max(start, slot[0]);
          }
          const allocated = [];
          let next = start;
          let blocker;
          for (const [id, count] of needs) {
            const lanes = resources.get(id);
            requireValue(lanes && count <= lanes.length && Number.isInteger(count) && count >= 1,
              `${task.id} のリソース ${id} の容量が足りません。`);
            const found = freeLanes(lanes, start, phase.duration, count);
            if (found.lanes) allocated.push(...found.lanes);
            else if (found.next > next) {
              next = found.next;
              blocker = found.blockedBy;
            }
          }
          if (next > start) {
            start = next;
            if (blocker !== task.id) predecessor = blocker;
            continue;
          }
          const end = start + phase.duration;
          const interval = { taskId: task.id, start, end };
          for (const lane of allocated) {
            const index = lane.findIndex(item => item.start > start);
            if (index === -1) lane.push(interval);
            else lane.splice(index, 0, interval);
          }
          if (phase.name === "review") reviewWait += start - ready;
          if (phase.name === "agent") agentWait += start - ready;
          firstStart ??= start;
          if (detail) {
            const { windows, windowReason, ...phaseDetails } = phase;
            tracePhases.push({ ...phaseDetails, start, end, queue: start - ready });
          }
          start = end;
          instant = Math.max(instant, working.finishInstant(end));
          break;
        }
        if (blocked.has(task.id)) break;
      }
      finish.set(task.id, { work: start, instant });
      if (detail) trace.push({ id: task.id, ready: taskStart, start: firstStart ?? taskStart, end: start, predecessor, phases: tracePhases });
      if (instant >= lastInstant) {
        workEnd = start;
        lastInstant = instant;
        last = task.id;
      }
    }
    const criticalPath = [];
    if (detail) {
      const byId = new Map(trace.map(row => [row.id, row]));
      const visited = new Set();
      while (last && !visited.has(last)) {
        visited.add(last);
        criticalPath.unshift(last);
        last = byId.get(last).predecessor;
      }
    }
    return { ...working.completedAt(workEnd, lastInstant), workDays: workEnd, reviewWait, agentWait, trace, criticalPath,
      ...(relaxedWindows.size ? { relaxedWindows: [...relaxedWindows] } : {}),
      ...(blocked.size ? { blocked: [...blocked].map(([id, reasons]) => ({
        id, reason: [...reasons].join(" ／ "), ...(reasons.size > 1 ? { reasons: [...reasons] } : {}),
      })) } : {}) };
  }

  function compareValue(result, objective) {
    const values = {
      effort: result.effort, cost: result.cost, duration: result.days,
      deadline: -result.onTime, dependency: result.concentration,
      balanced: result.score,
    };
    return values[objective];
  }

  function assign(ordered, people, expected, evaluate, objective, fixed = {}, aiEnabled = true) {
    const byId = new Map(people.map(person => [person.id, person]));
    const options = ordered.map(task => {
      const candidates = people.filter(person => canAssign(task, person) && (!fixed[task.id] || fixed[task.id] === person.id));
      requireValue(candidates.length > 0, `${task.id}（${task.name}）を担当できる人員がいません。`);
      const choices = candidates.map(person => {
        const independent = people.filter(other => other.skills.includes("review") && other.id !== person.id);
        const reviewers = task.independentReview || aiEnabled && independent.length ? independent : [person];
        return { person: person.id, reviewers };
      }).filter(option => option.reviewers.length);
      requireValue(choices.length > 0, `${task.id} に独立レビュー担当者が必要です。`);
      return choices;
    });

    let best;
    let score;
    let considered = 0;
    function consider(allocation) {
      considered++;
      const result = evaluate(allocation);
      const value = compareValue(result, objective);
      if (!best || value < score - EPSILON || (Math.abs(value - score) <= EPSILON && result.days < best.result.days - EPSILON)) {
        best = { allocation, result };
        score = value;
      }
    }

    const combinations = options.reduce((product, choices) => product * choices.reduce((count, option) => count + option.reviewers.length, 0), 1);
    if (combinations <= 64 && ordered.length <= 40) {
      function enumerate(index, buffer) {
        if (index === ordered.length) {
          consider({ ...buffer });
          return;
        }
        for (const option of options[index]) {
          for (const reviewer of option.reviewers) {
            buffer[ordered[index].id] = { person: option.person, reviewer: reviewer.id };
            enumerate(index + 1, buffer);
          }
        }
      }
      enumerate(0, {});
      return { ...best, considered, strategy: "exhaustive-assignments" };
    }

    const priorities = objective === "balanced"
      ? ["duration", "cost", "effort", "dependency", "balanced"]
      : [...new Set([objective, "duration", "balanced", "effort", "cost", "dependency"])];
    const table = ordered.map((task, index) => options[index].map(option => ({ option, ...expected(task, byId.get(option.person)) })));
    for (const priority of priorities) {
      const loaded = new Map(people.map(person => [person.id, 0]));
      const reviewerLoad = new Map(loaded);
      const availability = new Map(people.map(person => [person.id, person.availability.base]));
      const allocation = {};
      for (let i = 0; i < ordered.length; i++) {
        const task = ordered[i];
        function value(candidate) {
          const person = candidate.option.person;
          const load = loaded.get(person);
          const time = (load + candidate.effort) / availability.get(person);
          if (priority === "effort") return candidate.effort;
          if (priority === "cost") return candidate.cost;
          if (priority === "dependency") return load + candidate.effort;
          if (priority === "balanced") return time + candidate.effort * 0.65;
          return time;
        }
        const chosen = table[i].reduce((a, b) => value(a) <= value(b) ? a : b);
        const { person, reviewers } = chosen.option;
        const reviewer = reviewers.reduce((a, b) => reviewerLoad.get(a.id) / a.availability.base
          <= reviewerLoad.get(b.id) / b.availability.base ? a : b).id;
        loaded.set(person, loaded.get(person) + chosen.effort);
        reviewerLoad.set(reviewer, reviewerLoad.get(reviewer) + chosen.review);
        allocation[task.id] = { person, reviewer };
      }
      consider(allocation);
    }
    return { ...best, considered, strategy: "priority-assignments" };
  }

  const api = { dateNumber, calendar, priorityOrder, capacities, schedule, assign };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).schedule = api;
})(typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model);
