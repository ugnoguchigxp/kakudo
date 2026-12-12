(() => {
  "use strict";

  const { SECOND, DAY, milliseconds } = typeof module === "object" ? require("./model.js") : globalThis.Kakudo.batch.model;
  const formatters = new Map(), offsets = new Map();

  function localStamp(time, zone) {
    if (!formatters.has(zone)) formatters.set(zone, new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }));
    const fields = Object.fromEntries(formatters.get(zone).formatToParts(time).map(({ type, value }) => [type, value]));
    return Date.parse(fields.year.padStart(4, "0") + "-" + fields.month + "-" + fields.day + "T" +
      fields.hour + ":" + fields.minute + ":" + fields.second + "Z") + ((time % SECOND + SECOND) % SECOND);
  }

  function toUtc(wall, zone, { gap, fold }) {
    const date = Math.floor(wall / DAY);
    if (!offsets.has(zone)) offsets.set(zone, new Map());
    const byDate = offsets.get(zone);
    if (!byDate.has(date)) {
      const candidates = new Set();
      for (let hours = -24; hours <= 48; hours += 12) {
        const time = date * DAY + hours * 3600 * SECOND;
        candidates.add(localStamp(time, zone) - time);
      }
      byDate.set(date, [...candidates]);
    }
    const instants = byDate.get(date).map((offset) => {
      const time = wall - offset;
      return { time, shift: localStamp(time, zone) - wall };
    });
    const matches = instants.filter(({ shift }) => shift === 0).map(({ time }) => time).sort((left, right) => left - right);
    if (matches.length) return fold === "later" ? matches.at(-1) : matches[0];
    if (gap === "skip") return null;
    const next = instants.filter(({ shift }) => shift > 0).sort((left, right) => left.shift - right.shift)[0];
    return next?.time ?? null;
  }

  function firstAfter(items, time, key) {
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const middle = (lo + hi) >>> 1;
      if (key(items[middle]) <= time) lo = middle + 1;
      else hi = middle;
    }
    return lo;
  }

  function union(intervals) {
    const sorted = intervals.slice().sort((left, right) => left[0] - right[0]);
    const output = [];
    for (const [from, to] of sorted) {
      const tail = output.at(-1);
      if (to <= from) continue;
      if (tail && from <= tail[1]) tail[1] = Math.max(tail[1], to);
      else output.push([from, to]);
    }
    return output;
  }

  function intersect(first, second) {
    const intersections = [];
    let index = 0;
    for (const [from, to] of first) {
      while (index < second.length && second[index][1] <= from) index++;
      for (let cursor = index; cursor < second.length && second[cursor][0] < to; cursor++) {
        intersections.push([Math.max(from, second[cursor][0]), Math.min(to, second[cursor][1])]);
      }
    }
    return intersections;
  }

  function subtract(first, second) {
    const output = [];
    let index = 0;
    for (const [from, to] of first) {
      let cursor = from;
      while (index < second.length && second[index][1] <= cursor) index++;
      for (let next = index; next < second.length && second[next][0] < to; next++) {
        const [blockedFrom, blockedTo] = second[next];
        if (cursor < blockedFrom) output.push([cursor, blockedFrom]);
        cursor = Math.max(cursor, blockedTo);
      }
      if (cursor < to) output.push([cursor, to]);
    }
    return output;
  }

  function datesBetween(start, end, zone) {
    const dates = [];
    const first = Math.floor(localStamp(start, zone) / DAY) * DAY - DAY;
    const last = Math.floor(localStamp(end, zone) / DAY) * DAY + DAY;
    for (let date = first; date <= last; date += DAY) dates.push(date);
    return dates;
  }

  function intervals(site, dates, windows, excludeHolidays) {
    const output = [];
    for (const date of dates) {
      if (excludeHolidays && site.holidays.has(date)) continue;
      const weekday = new Date(date).getUTCDay();
      for (const { from, to, days } of windows) {
        if (!days.includes(weekday)) continue;
        const start = toUtc(date + from, site.tz, { gap: "forward", fold: "earlier" });
        const finish = toUtc(date + to + (to < from ? DAY : 0), site.tz, { gap: "forward", fold: "later" });
        if (start !== null && finish !== null && start < finish) output.push([start, finish]);
      }
    }
    return union(output);
  }

  function nextWindow(windows, time, duration) {
    const first = firstAfter(windows, time, (interval) => interval[1]);
    for (let index = first; index < windows.length; index++) {
      const [from, to] = windows[index];
      const start = Math.max(time, from);
      if (start + duration <= to) return start;
    }
    return Infinity;
  }

  function releases(job, start, end, dates, byJob, dst, omissions) {
    const { trigger } = job;
    if (trigger.kind === "after") return byJob.get(trigger.parent).filter(({ release }) => release >= start).map((parent) => [parent.release, parent]);
    const output = [];
    if (trigger.kind === "elapsed") {
      let time = trigger.anchor + Math.ceil((start - trigger.anchor) / trigger.period) * trigger.period;
      for (; time < end; time += trigger.period) output.push([time, null]);
    } else if (trigger.kind === "once") {
      for (const time of trigger.times) {
        if (start <= time && time < end) output.push([time, null]);
      }
    } else {
      for (const date of dates) {
        if (!trigger.days.includes(new Date(date).getUTCDay()) || (trigger.dates && !trigger.dates.has(date))) continue;
        for (const local of trigger.times) {
          const time = toUtc(date + local, job.site.tz, dst);
          if (time !== null && time >= start && time < end) output.push([time, null]);
          if (time === null && dst.gap === "skip") {
            const equivalent = toUtc(date + local, job.site.tz, { ...dst, gap: "forward" });
            if (equivalent !== null) omissions.push({ jobId: job.id, siteId: job.site.id, timeZone: job.site.tz,
              localTime: date + local, equivalent, reason: "nonexistent-local-time" });
          }
        }
      }
    }
    return output.sort((left, right) => left[0] - right[0]);
  }

  function prepare(model) {
    const { start, end, jobs, resources } = model;
    const lifetime = (job) => job.latest + milliseconds(job.duration.high * model.uncertainty.duration.high * job.volume);
    const queueWarmup = 2 * Math.max(...jobs.map(lifetime));
    const maxWindow = Math.max(0, ...[...resources.values()].map((resource) => Math.max(resource.window ?? 0, resource.burstWindow)));
    const historyStarts = new Map(jobs.map((job) => [job.id, start - maxWindow - queueWarmup]));
    const byId = new Map(jobs.map((job) => [job.id, job]));
    // A prerequisite can come from an earlier cycle than its dependent job.
    // That extra history applies to the prerequisite, not every minute job.
    for (const job of jobs.slice().reverse()) {
      for (const id of job.dependencies) {
        const parent = byId.get(id);
        const cutoff = historyStarts.get(job.id);
        const trigger = parent.trigger;
        let preceding = cutoff - (trigger.period ?? 7 * DAY);
        if (trigger.kind === "once") {
          const prior = trigger.times.filter((time) => time <= cutoff);
          preceding = prior.length ? Math.max(...prior) : cutoff;
        }
        historyStarts.set(id, Math.min(historyStarts.get(id), preceding - lifetime(parent)));
      }
    }
    const historyStart = Math.min(...historyStarts.values());
    const planningEnd = end + Math.max(...jobs.map((job) =>
      Math.max(job.latest, job.current) + milliseconds(job.duration.high * model.uncertainty.duration.high * job.volume)));
    const dates = new Map(), calendars = new Map(), availability = new Map(), byJob = new Map(), occurrences = [], omissions = [];
    for (const site of model.sites.values()) {
      const localDates = datesBetween(historyStart, planningEnd, site.tz);
      dates.set(site.id, localDates);
      calendars.set(site.id, {
        business: intervals(site, localDates, site.business, true),
        shift: intervals(site, localDates, site.shifts, true),
        maintenance: intervals(site, localDates, site.maintenance, false),
        workdays: intervals(site, localDates, [{ from: 0, to: DAY, days: site.workdays }], true),
      });
    }
    for (const job of jobs) {
      const calendar = calendars.get(job.site.id), full = [[historyStart, planningEnd]];
      const localDates = dates.get(job.site.id);
      const eligible = {
        any: full, business: calendar.business, shift: calendar.shift,
        "outside-business": subtract(full, calendar.business),
      };
      let windows = eligible[job.availability];
      if (job.onlyWorkdays) windows = intersect(windows, calendar.workdays);
      if (job.windows.length) windows = intersect(windows, intervals(job.site, localDates, job.windows, false));
      availability.set(job.id, subtract(windows, calendar.maintenance));

      const own = [];
      const inputs = releases(job, historyStarts.get(job.id), planningEnd, localDates, byJob, model.dst, omissions);
      for (const [release, parent] of inputs) {
        const previous = own.at(-1);
        const needs = job.dependencies.map((id) => {
          if (parent?.job.id === id) return parent.index;
          const predecessors = byJob.get(id);
          const position = firstAfter(predecessors, release, (item) => item.release) - 1;
          return position < 0 ? -1 : predecessors[position].index;
        });
        const op = { index: occurrences.length, job, release, previous: previous?.index ?? -1,
          parent: parent?.index ?? -1, needs, next: -1 };
        if (previous) previous.next = op.index;
        own.push(op);
        occurrences.push(op);
      }
      byJob.set(job.id, own);
    }
    return { calendars, availability, byJob, occurrences, historyStart, loadStart: start - maxWindow,
      omissions: omissions.filter(({ equivalent }) => equivalent >= start && equivalent < end) };
  }

  const api = { localStamp, toUtc, firstAfter, union, intersect, subtract, nextWindow, prepare };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).calendar = api;
})();
