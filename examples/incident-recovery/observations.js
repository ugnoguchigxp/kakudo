(() => {
  "use strict";

  const node = typeof module === "object";
  const { identifier, requireThat } = node ? require("./topology.js") : globalThis.IncidentTopology;
  const { toUtc } = node ? require("../global-batch-scheduling/calendar.js") : globalThis.BatchTime;
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/i;
  const severities = ["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL", "UNKNOWN"];

  const secretField = /password|passwd|secret|authorization|credential|api.?key|token|email|phone|address|full.?name|customer.?name|credit.?card|^cookie$|^set-cookie$/i;
  function mask(text) {
    return text
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[masked key]")
      .replace(/\b(?:https?|postgres(?:ql)?|mysql):\/\/[^/\s@]+@/gi, (match) => match.replace(/\/\/.*@/, "//[masked]@"))
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9.+/=_-]+/gi, "[masked authorization]")
      .replace(/(["']?(?:password|passwd|secret|(?:access|refresh)[_-]?token|token|api[_-]?key|authorization|cookie|set-cookie|email|phone|address|full[_-]?name|customer[_-]?name|credit[_-]?card)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,\s;&}]+)/gi, "$1[masked]")
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[masked key]")
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[masked email]")
      .replace(/(?:\+81[- ]?\d{1,4}[- ]\d{1,4}[- ]\d{3,4}|\b0\d{1,3}-\d{2,4}-\d{4}\b|\b\d{3}-\d{2}-\d{4}\b)/g, "[masked personal data]");
  }

  function sanitize(value) {
    if (typeof value === "string") return mask(value);
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, content]) =>
        [mask(key), secretField.test(key) ? "[masked]" : sanitize(content)]));
    }
    return value ?? null;
  }

  function time(value, zone) {
    const match = typeof value === "string" ? value.match(iso) : null;
    if (!match) throw new Error("日時は秒まで含むISO 8601形式で指定してください。");
    const wall = Date.parse(match[1] + (match[2] ?? "") + "Z");
    if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== match[1].toUpperCase()) {
      throw new Error("日時の範囲を確認してください。");
    }
    if (match[3]) {
      const instant = Date.parse(value);
      if (!Number.isFinite(instant)) throw new Error("UTCオフセットの範囲を確認してください。");
      return { at: instant, latest: instant, zone: zone ?? match[3].toUpperCase() };
    }
    if (!zone) throw new Error("UTCオフセットまたは timeZone が必要です。");
    const at = toUtc(wall, zone, { gap: "skip", fold: "earlier" });
    const latest = toUtc(wall, zone, { gap: "skip", fold: "later" });
    if (at === null) throw new Error("現地時刻が夏時間の欠落区間にあります。");
    return { at, latest, zone };
  }

  function utc(value) {
    const result = time(value);
    return result.at;
  }

  const indicators = [
    [/oom.kill|out of memory: kill|killed process \d+/i, "kernel_process_killed"],
    [/ENOTFOUND|SERVFAIL|NXDOMAIN|temporary failure in name resolution/i, "resolver_failure"],
    [/certificate has expired|CERT_HAS_EXPIRED|certificate expired/i, "certificate_validity_failed"],
    [/too many connections|remaining connection slots/i, "connection_limit_reached"],
    [/lock wait timeout|blocked by lock/i, "lock_wait_threshold"],
    [/\b429\b|too many requests/i, "quota_rejected"],
    [/\btimeout\b|timed out|deadline exceeded/i, "request_timeout"],
    [/failed with result|main process exited/i, "process_exited"],
  ];

  function textLine(line) {
    const header = line.match(/^(\S+)\s+\[([^\]]+)\]\s+([A-Z]+)\s+(.*)$/);
    const message = header ? header[4] : line;
    const eventType = indicators.find(([pattern]) => pattern.test(message))?.[1] ?? "unclassified_log";
    const base = { eventType, message, reliability: 0.6 };
    if (!header || !iso.test(header[1])) return base;
    return { ...base, occurredAt: header[1], componentId: header[2], severity: header[3] };
  }

  function csvRows(input) {
    const rows = [];
    let fields = [], field = "", quoted = false, closed = false, rowStart = 1, line = 1;
    function endField() {
      fields.push(field);
      field = "";
      closed = false;
    }
    function endRow() {
      endField();
      if (fields.some((cell) => cell.trim())) rows.push({ fields, line: rowStart });
      fields = [];
    }
    for (let index = 0; index < input.length; index++) {
      const char = input[index];
      if (quoted) {
        if (char === '"' && input[index + 1] === '"') {
          field += '"';
          index++;
        } else if (char === '"') {
          quoted = false;
          closed = true;
        } else {
          field += char;
          if (char === "\n") line++;
        }
      } else if (char === ",") {
        endField();
      } else if (char === "\n" || char === "\r") {
        if (char === "\r" && input[index + 1] === "\n") index++;
        endRow();
        rowStart = ++line;
      } else if (char === '"' && !field && !closed) {
        quoted = true;
      } else if (char === '"' || closed) {
        throw new Error("CSV " + line + "行目の引用符を確認してください。");
      } else {
        field += char;
      }
    }
    requireThat(!quoted, "CSVの引用符が閉じられていません。");
    endRow();
    return rows;
  }

  function parseFile(content, filename, receivedAt) {
    const name = mask(filename.split(/[/\\]/).at(-1));
    const input = content.replace(/^\uFEFF/, "");
    const issues = [];
    let rows;
    if (/\.json$/i.test(name)) {
      let contents;
      try {
        contents = JSON.parse(input);
      } catch {
        throw new Error("JSONの構文を確認してください。");
      }
      const observations = Array.isArray(contents) ? contents : contents?.observations;
      requireThat(Array.isArray(observations), "JSONに観測配列または observations が必要です。");
      rows = observations.map((row, index) => ({ row, record: index + 1 }));
    } else if (/\.csv$/i.test(name)) {
      const [header, ...body] = csvRows(input);
      const columns = header?.fields.map((field) => field.trim()) ?? [];
      requireThat(columns.includes("eventType") && columns.includes("componentId") && new Set(columns).size === columns.length,
        "CSVヘッダーに重複のない eventType と componentId が必要です。");
      rows = [];
      for (const { fields, line } of body) {
        if (fields.length !== columns.length) {
          issues.push({ file: name, line, reason: "列数がヘッダーと一致しません。" });
          continue;
        }
        rows.push({ row: Object.fromEntries(columns.map((key, index) => [key, fields[index]])), line });
      }
    } else {
      requireThat(/\.(jsonl|ndjson|txt|log)$/i.test(name), "観測ファイルはCSV、JSON、JSONL、テキストを選択してください。");
      const jsonl = /\.(jsonl|ndjson)$/i.test(name);
      rows = [];
      input.split(/\r?\n/).forEach((line, index) => {
        if (!line.trim()) return;
        try {
          rows.push({ row: jsonl ? JSON.parse(line) : textLine(line), line: index + 1 });
        } catch {
          issues.push({ file: name, line: index + 1, reason: "JSONLの構文を確認してください。" });
        }
      });
    }
    return { observations: rows.map(({ row, line, record }) => ({ ...row, file: name, line, record,
      receivedAt: row?.receivedAt || receivedAt })), issues };
  }

  function number(value, fallback, min, max) {
    if (value == null || value === "") return fallback;
    const decoded = typeof value === "string" && value.trim() ? Number(value) : value;
    requireThat(Number.isFinite(decoded) && decoded >= min && decoded <= max, "観測値の数値範囲を確認してください。");
    return decoded;
  }

  function normalizeOne(row, asOf, order, graph, maxAgeMinutes) {
    requireThat(row && identifier(row.eventType), "eventType を指定してください。");
    const componentId = graph.nodes.has(row.componentId) ? row.componentId : null;
    const zone = row.timeZone || graph.nodes.get(graph.siteOf(componentId))?.timeZone;
    const received = row.receivedAt ? time(row.receivedAt, zone).latest : asOf;
    const occurrence = row.occurredAt ? time(row.occurredAt, iso.exec(row.occurredAt)?.[3] ? row.timeZone : zone) : null;
    const skew = occurrence ? number(row.clockOffsetSeconds, 0, -86400, 86400) * 1000 : 0;
    const error = number(row.clockUncertaintySeconds, 0, 0, 86400) * 1000;
    const transport = number(row.transportDelayMaxSeconds, null, 0, 604800);
    const earliest = occurrence ? occurrence.at - skew - error : transport === null ? null : received - transport * 1000;
    const latest = occurrence ? occurrence.latest - skew + error : transport === null ? null : received;
    const asIso = (value) => value === null ? null : new Date(value).toISOString();
    const observedAge = earliest === null ? null : (asOf - earliest) / 60000;
    const timingConflict = earliest !== null && (earliest > received || received > asOf);
    const freshness = earliest === null || timingConflict ? "unknown" :
      observedAge > number(row.maxAgeMinutes, maxAgeMinutes, 0, 10000000) ? "stale" : "fresh";
    const sev = String(row.severity ?? "UNKNOWN").toUpperCase();
    const boundedSites = typeof row.affectedSites === "string" ? row.affectedSites.split(";") : row.affectedSites;
    if (boundedSites != null) {
      requireThat(Array.isArray(boundedSites) && boundedSites.length && boundedSites.every((id) => graph.nodes.get(id)?.kind === "Site"),
        "affectedSites は確認できる拠点を指定してください。");
    }
    const metricValue = (value) => typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : sanitize(value);
    const csvRange = typeof row.normalRange === "string" ? row.normalRange.split(";") : row.normalRange;
    const normalRange = Array.isArray(csvRange) && csvRange.length === 2 ? csvRange.map(metricValue) : sanitize(row.normalRange);
    const reliability = number(row.reliability, 0.7, 0, 1);
    return {
      id: mask(identifier(row.id) ? row.id : "obs-" + (order + 1)), componentId,
      reportedComponent: mask(String(row.componentId ?? "")) || null,
      eventType: mask(row.eventType), severity: severities.includes(sev) ? sev : "UNKNOWN",
      source: mask(String(row.source || "import")), file: typeof row.file === "string" ? mask(row.file.split(/[/\\]/).at(-1)) : null,
      line: Number.isSafeInteger(row.line) && row.line > 0 ? row.line : null, record: row.record ?? null,
      message: mask(String(row.message ?? "")), value: typeof row.value === "number" || Array.isArray(normalRange) ? metricValue(row.value) : sanitize(row.value),
      normalRange,
      traceId: sanitize(row.traceId), correlationId: sanitize(row.correlationId), jobId: sanitize(row.jobId),
      transactionId: sanitize(row.transactionId), eventId: sanitize(row.eventId), evidenceGroup: sanitize(row.evidenceGroup),
      probeType: sanitize(row.probeType), outcome: sanitize(row.outcome), monitor: sanitize(row.monitor),
      affectedSites: boundedSites ?? null, reliability, observedAgeMinutes: observedAge, freshness,
      clockOffsetSeconds: skew / 1000, clockUncertaintySeconds: error / 1000, transportDelayMaxSeconds: transport,
      transmissionSeconds: occurrence ? (received - (occurrence.at - skew)) / 1000 : null,
      occurredAt: occurrence ? asIso(occurrence.at - skew) : null, originalTimeZone: occurrence?.zone ?? row.timeZone ?? null,
      earliestUtc: asIso(earliest), latestUtc: asIso(latest), receivedAt: asIso(received),
      timingConflict,
    };
  }

  function groupObservations(events) {
    const groups = new Map();
    const fallback = new Map();
    for (const event of events) {
      const { evidenceGroup, correlationId, traceId, eventId, componentId, eventType, earliestUtc, latestUtc } = event;
      const supplied = evidenceGroup || correlationId || traceId || eventId;
      const inferredKey = JSON.stringify([componentId, eventType, event.probeType, event.outcome]);
      const neighboring = fallback.get(inferredKey);
      // Only equal readings of the same component from distinct sources are inferred to be duplicate reports.
      const inferred = !supplied && componentId && earliestUtc && neighboring &&
        !neighboring.sources.has(event.source) && neighboring.value === JSON.stringify(event.value) &&
        Date.parse(earliestUtc) <= neighboring.latest + 15000 && Date.parse(latestUtc) >= neighboring.earliest - 15000;
      const key = supplied ? "event:" + supplied : inferred ? neighboring.key : "observation:" + event.id;
      if (!groups.has(key)) groups.set(key, { id: key, observationIds: [] });
      groups.get(key).observationIds.push(event.id);
      if (!supplied && earliestUtc) {
        const sources = inferred ? neighboring.sources : new Set();
        sources.add(event.source);
        fallback.set(inferredKey, { key, sources, value: JSON.stringify(event.value),
          earliest: inferred ? neighboring.earliest : Date.parse(earliestUtc),
          latest: inferred ? neighboring.latest : Date.parse(latestUtc) });
      }
      event.groupId = key;
    }
    return [...groups.values()];
  }

  function normalize(rows, graph, asOf, maxAgeMinutes = 60) {
    requireThat(Array.isArray(rows), "observations は配列で指定してください。");
    requireThat(Number.isFinite(maxAgeMinutes) && maxAgeMinutes >= 0, "maxAgeMinutes を確認してください。");
    const events = [], issues = [], ids = new Set(), nextSuffix = new Map();
    rows.forEach((row, index) => {
      try {
        const event = normalizeOne(row, asOf, index, graph, maxAgeMinutes);
        const location = { file: event.file, line: event.line, record: event.record };
        if (ids.has(event.id)) {
          // File exports often use IDs local to an emitter. Preserve both rows for deduplication below.
          const base = event.id;
          let suffix = nextSuffix.get(base) ?? 2;
          while (ids.has(base + "/" + suffix)) suffix++;
          event.id = base + "/" + suffix;
          nextSuffix.set(base, suffix + 1);
        }
        if (!event.componentId) issues.push({ ...location, id: event.id, reason: "対象コンポーネントを特定できません。" });
        if (event.timingConflict) issues.push({ ...location, id: event.id, reason: "発生時刻と取得時刻の前後関係が矛盾しています。" });
        if (!event.earliestUtc) issues.push({ ...location, id: event.id, reason: "発生時刻を確定できません。" });
        ids.add(event.id);
        events.push(event);
      } catch (error) {
        issues.push({ file: typeof row?.file === "string" ? mask(row.file.split(/[/\\]/).at(-1)) : null,
          line: row?.line ?? null, record: row?.record ?? index + 1, reason: error instanceof RangeError
            ? "日時またはタイムゾーンを確認してください。" : error.message });
      }
    });
    events.sort((a, b) => (a.earliestUtc ?? "z").localeCompare(b.earliestUtc ?? "z"));
    const groups = groupObservations(events);
    return { events, groups, issues };
  }

  function trusted(event) {
    return event.reliability >= 0.6 && event.freshness === "fresh";
  }

  function timeline(events) {
    let previousLimit = "";
    return events.map((event) => {
      const orderUncertain = !event.earliestUtc || event.earliestUtc < event.latestUtc || event.timingConflict ||
        previousLimit > event.earliestUtc;
      if (event.latestUtc > previousLimit) previousLimit = event.latestUtc;
      const { id, occurredAt, earliestUtc, latestUtc, receivedAt, componentId, eventType, message, groupId } = event;
      return { id, occurredAt, earliestUtc, latestUtc, receivedAt, componentId, eventType, message, groupId, orderUncertain };
    });
  }

  const api = { normalize, parseFile, mask, sanitize, utc, timeline, trusted, time };
  if (node) module.exports = api;
  else globalThis.IncidentObservations = api;
})();
