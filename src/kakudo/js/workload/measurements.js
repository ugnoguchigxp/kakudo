(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { csvRows } = node ? require("../data/csv.js") : globalThis.Kakudo.data.csv;
  const { MAX_ARRIVAL_INTERVALS, summarizeIntervals } = node ? require("./arrival-intervals.js") : globalThis.Kakudo.workload.arrivalIntervals;
  const { ranges, bounds, maxima, calibrationFields, distributionInput, inputSizeMetrics, isInputItemCount, apiRoutes } =
    node ? require("./simulation.js") : globalThis.Kakudo.workload.simulation;
  const MAX_CSV_BYTES = 8 * 1024 * 1024;
  const arrivalMetric = "arrival_interval_ms";
  const requiredColumns = ["metric", "unit", "source", "conditions"];
  const rangeColumns = ["low", "base", "high"];
  const columns = new Set([...requiredColumns, "target", "input_items", "value", "count", "processing_ms", ...rangeColumns]);
  const timeUnits = new Map([["ms", 1], ["s", 1000], ["us", 0.001], ["µs", 0.001], ["μs", 0.001], ["ns", 0.000001]]);
  const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

  function addTarget(index, target, destination) {
    const matches = index.get(target) ?? [];
    matches.push(destination);
    index.set(target, matches);
  }

  function targetIndex(processes, events) {
    const index = new Map();
    for (const { id, name, file, line, routes } of processes) {
      if (!routes.length) continue;
      const target = `${file}#${name}`;
      const destination = { process: id, label: `${name}（${file}:${line}）` };
      addTarget(index, target, destination);
      addTarget(index, `${target}:${line}`, destination);
    }
    events.forEach((name, event) => {
      if (name) addTarget(index, `event:${name}`, { event, label: name });
    });
    return index;
  }

  function latencyTargetIndex(processes) {
    const index = new Map();
    const handlers = new Map(processes.map(process => [process.id, process]));
    for (const { id, process, file, line, label, csvTarget } of apiRoutes({ processes })) {
      const handler = handlers.get(process);
      const handlerTarget = `${file}#${handler.name}`;
      const destination = { route: id, csvTarget, label: `${label}（${file}:${line}）` };
      for (const target of [handlerTarget, `${handlerTarget}:${handler.line}`, csvTarget]) addTarget(index, target, destination);
    }
    return index;
  }

  function measurementValues(row, unit, label) {
    const factor = unit === "ms" ? timeUnits.get(row.unit) : unit === row.unit ||
      row.metric === "daily_users" && ["人/日", "users/day"].includes(row.unit) ? 1 : undefined;
    if (factor === undefined) throw new Error(`${label}の単位を確認してください。設定単位は ${unit} です。`);
    const limited = rangeColumns.map(key => row[key] ?? "");
    const fixed = row.value ?? "";
    if (fixed && limited.some(Boolean)) throw new Error("value と low・base・high はどちらか一方を入力してください。");
    const cells = fixed ? [fixed, fixed, fixed] : limited;
    if (!cells.every(cell => numeric.test(cell))) throw new Error("value または low・base・high の3列に数値を入力してください。");
    const values = cells.map(cell => Number(cell) * factor);
    distributionInput(values, label, unit, bounds[row.metric], maxima[row.metric]);
    return values;
  }

  function addLatency(measurement, row, inputItems, ms, evidence) {
    const count = row.count ? Number(row.count) : 1;
    if (row.count && (!numeric.test(row.count) || !Number.isSafeInteger(count) || count < 1 || count > 1e9)) {
      throw new Error("count は1〜10億の整数で指定してください。");
    }
    const distributions = measurement.distributions;
    if (distributions.some(item => (item.input_items === null) !== (inputItems === null))) {
      throw new Error("同じAPIの遅延分布に件数の指定あり・なしが混在しています。");
    }
    let histogram = distributions.find(item => item.input_items === inputItems);
    if (!histogram) {
      histogram = { input_items: inputItems, bins: [], measurements: [] };
      distributions.push(histogram);
    }
    histogram.bins.push({ ms, count });
    if (!histogram.measurements.some(item => item.source === evidence.source && item.conditions === evidence.conditions && item.input_unit === evidence.input_unit)) {
      histogram.measurements.push(evidence);
    }
  }

  function parseMeasurements(text, filename, processes, events = []) {
    const [head, ...records] = csvRows(text.replace(/^\uFEFF/, ""));
    const header = head?.fields.map(value => value.trim()) ?? [];
    if (!requiredColumns.every(key => header.includes(key)) || !header.every(key => columns.has(key)) ||
        new Set(header).size !== header.length || (!header.includes("value") && !rangeColumns.every(key => header.includes(key)))) {
      throw new Error("CSVの列を確認してください。metric・unit・source・conditions と、value または low・base・high が必要です。");
    }
    if (!records.length) throw new Error("CSVに実測値の行がありません。");
    const metricColumn = header.indexOf("metric");
    const arrivalCount = records.filter(({ fields }) => fields[metricColumn]?.trim() === arrivalMetric).length;
    if (arrivalCount > MAX_ARRIVAL_INTERVALS) throw new Error("一度に取り込める到着間隔は50,000行までです。");
    if (records.length - arrivalCount > 500) throw new Error("到着間隔以外の実測値は一度に500行までです。");
    const csv_file = filename.split(/[/\\]/).at(-1);
    const targets = targetIndex(processes, events);
    let latencyTargets;
    const measurements = new Map();
    for (const { fields, line } of records) {
      try {
        if (fields.length !== header.length) throw new Error("列数がヘッダーと一致しません。");
        const row = Object.fromEntries(header.map((key, index) => [key, fields[index].trim()]));
        const { metric, target, source, conditions } = row;
        const latency = metric === "latency_ms";
        const arrival = metric === arrivalMetric;
        let destination = {};
        let field;
        if (arrival) {
          if (row.input_items || row.count) throw new Error("到着間隔の input_items・count は空欄にしてください。");
          if (target && !row.processing_ms) throw new Error("到着間隔の target は空欄にするか、processing_ms と一緒に指定してください。");
          field = ["到着間隔", "ms"];
        } else if (Object.hasOwn(ranges, metric)) {
          if (target) throw new Error("共通の入力項目は target を空欄にしてください。");
          field = ranges[metric];
        } else if (latency) {
          latencyTargets ??= latencyTargetIndex(processes);
          const matches = latencyTargets.get(target) ?? [];
          if (matches.length !== 1) throw new Error(matches.length ? "target が複数のAPIに一致します。ファイル#処理名@HTTPメソッド:ルートの行番号で指定してください。"
            : "latency_ms は検出済みのAPIを指定してください。");
          destination = matches[0];
          field = ["処理時間の分布", "ms"];
        } else if (Object.hasOwn(calibrationFields, metric) || metric === "frequency") {
          const matches = targets.get(target) ?? [];
          if (matches.length !== 1) throw new Error(matches.length ? "target が複数の処理に一致します。ファイル・処理名・行番号を確認してください。"
            : "target にスキャンで検出したAPI、または登録済みの処理イベントを指定してください。");
          destination = matches[0];
          if (metric === "frequency" && destination.event == null) throw new Error("frequency は登録済みの処理イベントを指定してください。");
          field = metric === "frequency" ? ["実行頻度", "回/日"] : calibrationFields[metric];
        } else {
          throw new Error("metric に指定できる入力項目を確認してください。");
        }
        if (row.processing_ms && !arrival) throw new Error("processing_ms は到着間隔と同じリクエストの処理時間に指定してください。");
        if (!source || !conditions || source.length > 512 || conditions.length > 2000) {
          throw new Error("計測元 source（512文字まで）と計測条件 conditions（2,000文字まで）を入力してください。");
        }
        const key = JSON.stringify([destination.process, destination.event, destination.route, metric]);
        const previous = measurements.get(key);
        const [title, unit] = field;
        const label = destination.label ? `${destination.label}の${title}` : title;
        if ((latency || arrival) && !row.value) throw new Error(`${metric} は計測した時間を value に指定してください。`);
        if (!latency && row.count) throw new Error("count は latency_ms の観測回数に指定してください。");
        const values = measurementValues(row, unit, label);
        const evidence = { label, csv_file, csv_line: line, source, conditions, input_unit: row.unit };
        const measurement = { ...destination, metric, label, unit };
        const count = row.input_items ? Number(row.input_items) : null;
        if (count !== null && (!numeric.test(row.input_items) || !isInputItemCount(count))) {
          throw new Error("input_items は0〜10億の整数で指定してください。");
        }
        if (arrival) {
          const series = previous ?? { ...measurement, intervals_ms: [], records: new Map() };
          const paired = Boolean(row.processing_ms);
          if (previous && Boolean(series.processing_ms) !== paired) {
            throw new Error("同じ到着間隔の記録に処理時間を指定した行と未指定の行が混在しています。");
          }
          if (previous && Boolean(series.route_ids) !== Boolean(target)) {
            throw new Error("到着間隔の対象APIを指定する場合は全行に target を指定してください。");
          }
          if (target) {
            latencyTargets ??= latencyTargetIndex(processes);
            const matches = latencyTargets.get(target) ?? [];
            if (matches.length !== 1) throw new Error("到着間隔の target に検出済みのAPIを一意に指定してください。");
            (series.route_ids ??= []).push(matches[0].route);
          }
          if (paired) {
            const duration = Number(row.processing_ms);
            if (!numeric.test(row.processing_ms) || !Number.isFinite(duration) || duration < 0 || duration > 1e9) {
              throw new Error("processing_ms は0〜10億ミリ秒で指定してください。");
            }
            (series.processing_ms ??= []).push(duration);
          }
          series.intervals_ms.push(values[0]);
          const context = JSON.stringify([source, conditions, row.unit]);
          if (!series.records.has(context)) series.records.set(context, evidence);
          measurements.set(key, series);
        } else if (latency) {
          const distributions = previous ?? { ...measurement, distributions: [] };
          addLatency(distributions, row, count, values[0], evidence);
          measurements.set(key, distributions);
        } else if (count !== null) {
          if (destination.process == null || !inputSizeMetrics.has(metric)) {
            throw new Error("input_items は検出済みAPIの cpu_ms・wait_ms・latency_ms に指定してください。");
          }
          if (previous && !previous.points) throw new Error("同じ項目に件数を指定した行と指定しない行が混在しています。");
          const series = previous ?? { ...measurement, points: [] };
          if (series.points.some(({ input_items }) => input_items === count)) throw new Error("同じ入力件数が複数の行にあります。");
          series.points.push({ input_items: count, values, evidence: { ...evidence, label: `${label}（入力${count}件）`, input_items: count } });
          measurements.set(key, series);
        } else {
          if (previous?.points) throw new Error("同じ項目に件数を指定した行と指定しない行が混在しています。");
          if (previous) throw new Error("同じ項目と処理が複数の行にあります。");
          measurements.set(key, { ...measurement, values, evidence });
        }
      } catch (error) {
        throw new Error(`CSV ${line}行目 ${error.message}`);
      }
    }
    return [...measurements.values()].map(measurement => {
      const { points } = measurement;
      if (measurement.intervals_ms) {
        const { records, ...series } = measurement;
        const summary = summarizeIntervals(series.intervals_ms, series.processing_ms, series.route_ids);
        if (!summary) throw new Error(series.processing_ms ? "到着間隔と処理時間はそれぞれ平均が0より大きい値を指定してください。" :
          "到着間隔には、平均が0より大きく計測時の到着率を求められる値を指定してください。");
        return { ...series, measured_rps: summary.measuredRps, measurements: [...records.values()] };
      }
      if (measurement.distributions) {
        measurement.distributions.sort((a, b) => a.input_items - b.input_items);
        for (const { bins } of measurement.distributions) bins.sort((a, b) => a.ms - b.ms);
      }
      if (!points) return measurement;
      if (points.length < 2) throw new Error(`CSV ${points[0].evidence.csv_line}行目の${measurement.label}には、2つ以上の異なる入力件数を指定してください。`);
      points.sort((a, b) => a.input_items - b.input_items);
      return measurement;
    });
  }

  async function readMeasurementCsv(file) {
    if (file.size > MAX_CSV_BYTES) throw new Error("実測値CSVは8 MiBまでです。");
    const content = await file.arrayBuffer();
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    } catch {
      throw new Error("UTF-8のCSVを選んでください。");
    }
  }

  function measurementRecords() {
    const ranges = new Map();
    const latency = new Map();
    return {
      ranges, latency, arrival: null,
      clear() {
        ranges.clear();
        latency.clear();
        this.arrival = null;
      },
    };
  }

  const api = { MAX_CSV_BYTES, parseMeasurements, readMeasurementCsv, measurementRecords };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).workload ??= {}).measurements = api;
})();
