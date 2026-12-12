(() => {
  "use strict";

  const { randomGenerator, triangular, quantile } = typeof module === "object" && module.exports
    ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const { summarizeIntervals } = typeof module === "object" && module.exports
    ? require("./arrival-intervals.js") : globalThis.Kakudo.workload.arrivalIntervals;
  const day = 86400;
  const month = 30;
  const kibPerGib = 1024 ** 2;
  const gbPerGib = 1024 ** 3 / 1e9;
  const ranges = {
    daily_users: ["1日あたりの利用者数", "人", [800, 1000, 1250]],
    operations_per_user: ["1人あたりの操作回数", "回/日", [3, 5, 8]],
    api_calls_per_operation: ["操作あたりのAPI呼び出し", "回", [1, 2, 3]],
    peak_multiplier: ["ピーク負荷倍率", "倍", [2, 4, 7]],
    input_items: ["処理対象データ数 n", "件", [30, 100, 240]],
    secondary_items: ["別の入力 m 以降のデータ数", "件", [5, 30, 80]],
    database_rows: ["DBのレコード総数", "件", [60000, 100000, 180000]],
    batch_runs_per_day: ["バッチ1種類あたりの実行頻度", "回/日", [0.5, 1, 2]],
    cpu_fixed_ms: ["処理1回の基礎CPU時間", "ms", [1, 3, 10]],
    cpu_at_reference_ms: ["基準件数での追加CPU時間", "ms", [2, 12, 40]],
    base_memory_mib: ["アプリ1個の基礎メモリ", "MiB", [64, 128, 256]],
    fixed_memory_kib: ["同時処理1件の基礎追加メモリ", "KiB", [8, 32, 96]],
    memory_at_reference_kib: ["基準件数での処理データ用メモリ", "KiB", [16, 128, 512]],
    sql_factor: ["検出したSQL件数の補正倍率", "倍", [0.75, 1, 1.5]],
    unknown_sql: ["未確認の処理1回で追加するSQL", "回", [0, 0, 0]],
    db_wait_ms: ["SQL1回の待ち時間", "ms", [1, 4, 20]],
    external_wait_ms: ["外部API1回の待ち時間", "ms", [25, 90, 330]],
    request_kib: ["受信API1回の送受信量", "KiB", [1, 8, 32]],
    external_kib: ["外部API1回の送受信量", "KiB", [1, 5, 30]],
    egress_fraction: ["全通信に占めるインターネット向け送信", "割合", [0.25, 0.5, 0.75]],
    unknown_external: ["未確認の処理1回で追加する外部API", "回", [0, 0, 0]],
    database_row_kib: ["DBレコード1件の平均サイズ", "KiB", [0.4, 1, 3]],
    storage_factor: ["索引などを含めるストレージ倍率", "倍", [1, 1.5, 3]],
    batch_window_seconds: ["バッチ1回の処理時間枠", "秒", [60, 300, 900]],
  };
  const bounds = { peak_multiplier: 1, storage_factor: 1, batch_window_seconds: 1 };
  const maxima = { egress_fraction: 1 };
  const presets = {
    low: { daily_users: [80, 100, 125], peak_multiplier: [1, 2, 4], input_items: [3, 10, 24], database_rows: [6000, 10000, 18000] },
    standard: {},
    high: { daily_users: [8000, 10000, 12500], peak_multiplier: [4, 8, 12], input_items: [300, 1000, 2400], database_rows: [600000, 1000000, 1800000] },
  };
  const metrics = {
    daily_users: ["1日あたりの利用者数", "人/日"],
    average_rps: ["平均RPS", "回/秒"],
    peak_rps: ["ピークRPS", "回/秒"],
    monthly_requests: ["月間APIリクエスト", "回/月"],
    operations_per_day: ["処理イベント数", "件/日"],
    external_calls_per_day: ["外部API呼び出し", "回/日"],
    cpu_ms_per_request: ["リクエストあたりのCPU処理時間", "ms"],
    elapsed_ms_per_request: ["リクエストあたりの経過時間", "ms"],
    cpu_seconds_per_day: ["1日あたりのCPU処理時間", "秒/日"],
    average_cpu_cores: ["平均CPU需要", "コア相当"],
    peak_cpu_cores: ["ピークCPU需要", "コア相当"],
    peak_memory_mib: ["ピークメモリ需要", "MiB"],
    peak_concurrent_operations: ["ピーク同時処理数", "件"],
    db_queries_per_day: ["DBクエリ数", "回/日"],
    peak_db_qps: ["ピークDBクエリ到着率", "回/秒"],
    db_reads_per_day: ["DB読み取り", "回/日"],
    db_writes_per_day: ["DB書き込み", "回/日"],
    db_other_per_day: ["種別不明のDB操作", "回/日"],
    network_gib_per_month: ["月間ネットワーク転送量", "GiB/月"],
    internet_egress_gib_per_month: ["月間インターネット向け送信量", "GiB/月"],
    storage_gib: ["DB永続ストレージ需要", "GiB"],
  };

  const assumptions = [
    "初期値は合成値です。実測があれば基準件数とCPU時間・メモリ・待ち時間の範囲を調整してください。",
    "1か月は30日。APIのピークは1日平均に倍率を掛け、実行する各バッチは指定した処理時間枠でAPIピークと重なると仮定します。",
    "各試行の利用者数・主入力 n・DBレコード数を関連する計算で共有します。別の入力 m 以降は同じ範囲から個別に抽選します。",
    "CPUは基礎時間と基準件数での追加時間を設定し、観測できた計算量で追加分を補正します。DB・外部APIの待ち時間は同時処理数に反映します。",
    "メモリはアプリ1個の基礎使用量に、ピーク時の処理中データとバッチの追加分を加えます。CPU時間・メモリの初期係数は各処理で共通です。",
    "排他的な分岐は試行ごとに一方を選びます。実行率が未確認の場合は50%を仮定します。並列グループの待ち時間は、各枝の直列待ちの最大値です。SQL件数、実行計画、IOPSは別々の指標です。",
    "通信量はアプリの受信APIと外部APIの送受信です。そのうちインターネット向け送信の割合を別に設定します。ストレージはDB行数×行サイズ×補正倍率です。DB通信・ログ・バックアップ・ファイル保存は未確認です。",
  ];

  function defaults(preset = "standard") {
    return Object.fromEntries(Object.entries(ranges).map(([key, [, , values]]) => [key, [...(presets[preset][key] ?? values)]]));
  }

  function apiRoutes(scan) {
    return scan.processes.flatMap(process => process.routes.map(({ method, line }, index) => {
      const repeatedMethod = process.routes.some((route, other) => other !== index && route.method === method);
      const label = `${method} ${process.name}` + (repeatedMethod ? `（${line}行目）` : "");
      return { id: `${process.id}:${index + 1}`, process: process.id, label, file: process.file, line,
        csvTarget: `${process.file}#${process.name}@${method}:${line}` };
    }));
  }

  const calibrationFields = {
    cpu_ms: ["CPU時間", "ms"], memory_kib: ["同時処理1件の追加メモリ", "KiB"],
    wait_ms: ["処理全体のI/O待ち", "ms"], external_calls: ["外部API", "回/処理"],
    sql_reads: ["SQL読み取り", "回/処理"], sql_writes: ["SQL書き込み", "回/処理"],
  };
  const inputSizeMetrics = new Set(["cpu_ms", "wait_ms"]);
  const isInputItemCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e9;
  const basisLabels = { default: "初期値", assumption: "利用者の想定", measured: "実測" };

  function basisKind(value, fallback = "assumption") {
    return typeof value === "string" && Object.hasOwn(basisLabels, value) ? value : fallback;
  }

  function inputBasis(input, distributions, mix, operations, database, note) {
    const kinds = input.input_basis ?? {};
    const measurements = {};
    function recordBasis(kind, path, inputItems) {
      const origin = basisKind(kind);
      const evidence = kinds.measurements?.[path];
      if (origin === "measured" && evidence && typeof evidence.csv_file === "string" && Number.isSafeInteger(evidence.csv_line) &&
          evidence.csv_line > 1 && typeof evidence.source === "string" && typeof evidence.conditions === "string" && typeof evidence.input_unit === "string") {
        const { label, csv_file, csv_line, source, conditions, input_unit } = evidence;
        measurements[path] = { csv_file, csv_line, source, conditions, input_unit,
          ...(inputItems == null ? {} : { input_items: inputItems }),
          ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}) };
      }
      return origin;
    }
    const fieldBasis = (values, sources, path) => Object.fromEntries(Object.entries(values).map(([key, value]) => {
      const kind = sources?.[key];
      const field = `${path}.${key}`;
      if (!value.points) return [key, recordBasis(kind, field)];
      for (const { input_items: count } of value.points) recordBasis(kind, `${field}.${count}`, count);
      return [key, basisKind(kind)];
    }));
    const api_calibrations = {};
    for (const { process, calibration } of mix) {
      if (Object.keys(calibration).length && !Object.hasOwn(api_calibrations, process)) {
        api_calibrations[process] = fieldBasis(calibration, kinds.api_calibrations?.[process], `api_calibrations.${process}`);
      }
    }
    const basis = {
      distributions: fieldBasis(distributions, kinds.distributions, "distributions"),
      reference_items: basisKind(kinds.reference_items),
      api_weights: Object.fromEntries(mix.map(({ id }) =>
        [id, basisKind(kinds.api_weights?.[id], input.weights?.[id] == null ? "default" : "assumption")])),
      api_calibrations,
      operations: operations.map(({ calibration }, index) => ({
        frequency: recordBasis(kinds.operations?.[index]?.frequency, `operations.${index}.frequency`),
        calibration: fieldBasis(calibration, kinds.operations?.[index]?.calibration, `operations.${index}.calibration`),
      })),
      database: Object.fromEntries(["iops", "connections"].filter(key => database[key] != null)
        .map(key => [key, basisKind(kinds.database?.[key])])),
      ...(note ? { note } : {}),
    };
    if (Object.keys(measurements).length) basis.measurements = measurements;
    return basis;
  }

  function distributionInput(values, label, unit, min = 0, max = 1e9) {
    const [low, base, high] = values ?? [];
    if (values?.length !== 3 || ![low, base, high].every(Number.isFinite) || low < min || low > base || base > high || high > max) {
      throw new RangeError(`${label}の範囲を確認してください。小さめ ≤ 標準 ≤ 多めの順で入力します。`);
    }
    return { distribution: "triangular", low, base, high, unit };
  }

  function timeAtInputSize(points, count) {
    const index = points.findIndex(point => point.input_items >= count);
    if (points[index]?.input_items === count) return points[index];
    const right = index < 0 ? points.length - 1 : Math.max(1, index);
    const [a, b] = [points[right - 1], points[right]];
    const fraction = (count - a.input_items) / (b.input_items - a.input_items);
    const linear = key => a[key] + (b[key] - a[key]) * fraction;
    const base = Math.max(0, linear("base"));
    return { low: Math.max(0, Math.min(base, linear("low"))), base, high: Math.max(base, linear("high")) };
  }

  function calibration(values = {}, label = "処理", inputItems) {
    return Object.fromEntries(Object.entries(calibrationFields).filter(([key]) => values[key] != null)
      .map(([key, [name, unit]]) => {
        const field = `${label}の${name}`;
        const value = values[key];
        if (value.points === undefined) return [key, distributionInput(value, field, unit)];
        if (inputItems == null || !inputSizeMetrics.has(key) || !Array.isArray(value.points) || value.points.length < 2) {
          throw new RangeError(`${field}の件数別計測には、APIのCPU時間またはI/O待ちと2点以上の計測値が必要です。`);
        }
        const points = value.points.map(point => {
          if (!isInputItemCount(point?.input_items)) throw new RangeError(`${field}の入力件数は0〜10億の整数で指定してください。`);
          return { input_items: point.input_items, ...distributionInput(point.values, field, unit) };
        }).sort((a, b) => a.input_items - b.input_items);
        if (points.some((point, index) => index > 0 && point.input_items === points[index - 1].input_items)) {
          throw new RangeError(`${field}に重複する入力件数があります。`);
        }
        const { low, base, high } = timeAtInputSize(points, inputItems);
        return [key, { distribution: "triangular", low, base, high, unit, points }];
      }));
  }

  function apiLatency(input, mix) {
    const routes = new Map(mix.map(route => [route.id, route]));
    return Object.entries(input ?? {}).map(([route, distributions]) => {
      const api = routes.get(route);
      if (!api || !Array.isArray(distributions) || !distributions.length) throw new RangeError("API別の遅延分布の対象を確認してください。");
      const sizes = new Set();
      for (const histogram of distributions) {
        const { input_items, bins } = histogram ?? {};
        if ((input_items !== null && !isInputItemCount(input_items)) || sizes.has(input_items) ||
            (input_items === null && distributions.length > 1) || !Array.isArray(bins) || !bins.length ||
            bins.some(bin => !Number.isFinite(bin?.ms) || bin.ms < 0 || bin.ms > 1e9 || !Number.isSafeInteger(bin.count) || bin.count < 1 || bin.count > 1e9)) {
          throw new RangeError(`${api.label}の遅延分布の入力件数・処理時間・観測回数を確認してください。`);
        }
        sizes.add(input_items);
      }
      return { route, process: api.process, label: api.label, distributions };
    });
  }

  function parameters(input, scan) {
    const { trials, seed, reference_items: reference, limits, weights, preset } = input;
    if (!Number.isInteger(trials) || trials < 1 || trials > 50000) throw new RangeError("試行回数は1〜50,000回で指定してください。");
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) throw new RangeError("シードは0〜4,294,967,295の整数で指定してください。");
    if (!Number.isInteger(reference) || reference < 1 || reference > 1e9) throw new RangeError("基準データ数は1〜10億件で指定してください。");
    const distributions = {};
    for (const [key, [label, unit]] of Object.entries(ranges)) {
      distributions[key] = distributionInput(limits[key], label, unit, bounds[key], maxima[key]);
    }
    const mix = apiRoutes(scan).map(({ csvTarget, ...route }) => ({ ...route, weight: weights?.[route.id] ?? 1,
      calibration: calibration(input.calibrations?.[route.process], route.label, Math.round(distributions.input_items.base)) }));
    const total = mix.reduce((sum, route) => sum + route.weight, 0);
    if (mix.some(({ weight }) => !Number.isFinite(weight) || weight < 0 || weight > 1e9)) {
      throw new RangeError("APIの重みは0以上で指定してください。");
    }
    const byId = new Map(scan.processes.map((process) => [process.id, process]));
    const operations = (input.operations ?? []).map((item) => {
      const process = byId.get(item.process);
      const label = item.name?.trim() || process?.name;
      if (!label || label.length > 120 || !["http", "cli", "background"].includes(item.trigger) || item.process && !process) {
        throw new RangeError("処理イベントの名前・種類・スキャン根拠を確認してください。");
      }
      return { label, trigger: item.trigger, process: process?.id ?? null,
        ...(process ? { file: process.file, line: process.line } : {}),
        frequency: distributionInput(item.frequency, `${label}の頻度`, "回/日"),
        calibration: calibration(item.calibration, label) };
    });
    const db = input.database ?? {};
    const mode = db.mode ?? "auto";
    if (!["auto", "none", "embedded", "managed"].includes(mode) || mode === "managed" &&
      !["postgres", "mysql", "sqlserver"].includes(db.engine)) throw new RangeError("DBの構成を確認してください。");
    for (const value of [db.iops, db.connections]) {
      if (value != null && (!Number.isFinite(value) || value < 0)) throw new RangeError("DBのIOPSと接続数を確認してください。");
    }
    const database = { mode, engine: mode === "embedded" ? "sqlite" : db.engine ?? null,
      iops: db.iops ?? null, connections: db.connections ?? null,
      complexity: ["observed", "estimated"].includes(db.complexity) ? db.complexity : "unknown" };
    const note = typeof input.note === "string" ? input.note.trim().slice(0, 1000) : "";
    const latency = apiLatency(input.api_latency, mix);
    const arrivals = input.arrival_intervals;
    const arrivalSummary = arrivals && summarizeIntervals(arrivals.intervals_ms, arrivals.processing_ms, arrivals.route_ids);
    if (arrivals && !arrivalSummary) throw new RangeError("到着間隔の計測値と、同じリクエストに対応する処理時間を確認してください。");
    return { trials, seed, reference_items: reference, days_per_month: month, distributions, operations, database,
      ...(typeof preset === "string" && Object.hasOwn(presets, preset) ? { preset } : {}),
      api_mix: mix.map((route) => ({ ...route, share: total ? route.weight / total : 0 })),
      ...(latency.length ? { api_latency: latency } : {}),
      ...(arrivalSummary ? { arrival_intervals: { intervals_ms: arrivals.intervals_ms, measured_rps: arrivalSummary.measuredRps,
        ...(arrivals.processing_ms ? { processing_ms: arrivals.processing_ms } : {}),
        ...(arrivals.route_ids ? { route_ids: arrivals.route_ids } : {}),
        measurements: arrivals.measurements ?? [] } } : {}),
      input_basis: inputBasis(input, distributions, mix, operations, database, note),
      notes: note ? [...assumptions, note] : [...assumptions] };
  }

  const database = new Set(["read", "write", "other"]);

  function compile(process, values = {}) {
    const statements = [];
    let unknown = !process;
    for (const event of process?.events ?? []) {
      if ((database.has(event.kind) || event.kind === "external") && event.factors && event.multiplier) {
        statements.push({ kind: event.kind, path: event.path ?? [], parallel: event.parallel ?? [],
          conditional: event.conditional, factors: event.factors, multiplier: event.multiplier });
      }
      unknown ||= event.kind === "unknown" || event.factors === null || event.tags.includes("発行数不明");
    }
    return { time: process?.time.terms ?? [[]], space: process?.space.terms ?? [[]], statements, unknown, values };
  }

  function factorSize(factor, sizes) {
    if (factor.startsWith("log ")) return Math.log2(Math.max(1, sizes[factor.slice(4)]));
    if (factor.startsWith("first ")) return Math.min(1, sizes[factor.slice(6)]);
    return sizes[factor];
  }
  const product = (terms, value) => terms.reduce((result, factor) => result * value(factor), 1);

  function relativeWork(terms, sizes, reference) {
    if (!terms.length) return 1;
    return terms.reduce((total, term) => total + product(term, (factor) => factorSize(factor, sizes) /
      (factor.startsWith("log ") ? Math.log2(Math.max(2, reference)) : reference)), 0) / terms.length;
  }

  function waitTree() { return { serial: 0, groups: new Map() }; }

  function addWait(tree, path, ms) {
    for (const [group, lane] of path) {
      if (!tree.groups.has(group)) tree.groups.set(group, new Map());
      const branches = tree.groups.get(group);
      if (!branches.has(lane)) branches.set(lane, waitTree());
      tree = branches.get(lane);
    }
    tree.serial += ms;
  }

  function waitTime(tree) {
    let ms = tree.serial;
    for (const lanes of tree.groups.values()) ms += Math.max(...[...lanes.values()].map(waitTime));
    return ms;
  }

  function cost(process, values, sizes, reference, random, dbMode) {
    const statements = { read: 0, write: 0, other: 0, external: 0 };
    const branches = new Map();
    const waits = waitTree();
    const calibrated = (key) => process.values[key] != null;
    const ignored = { read: dbMode === "none" || calibrated("sql_reads"), write: dbMode === "none" || calibrated("sql_writes"),
      other: dbMode === "none" || (calibrated("sql_reads") && calibrated("sql_writes")), external: calibrated("external_calls") };
    for (const event of process.statements) {
      if (ignored[event.kind]) continue;
      const taken = event.path.every(([id, choice]) => {
        if (!branches.has(id)) branches.set(id, random() < 0.5);
        return branches.get(id) === choice;
      });
      if (!taken || event.conditional && !event.path.length && random() >= 0.5) continue;
      const external = event.kind === "external";
      const count = event.multiplier * product(event.factors, (factor) => factorSize(factor, sizes)) * (external ? 1 : values.sql_factor);
      statements[event.kind] += count;
      addWait(waits, event.parallel, count * (external ? values.external_wait_ms : values.db_wait_ms));
    }
    const sample = (key, fallback = 0) => {
      const value = process.values[key];
      if (value == null) return fallback;
      return triangular(value.points ? timeAtInputSize(value.points, sizes.n) : value, random());
    };
    const reads = dbMode === "none" ? 0 : sample("sql_reads", statements.read);
    const writes = dbMode === "none" ? 0 : sample("sql_writes", statements.write);
    const extraDb = !ignored.other && process.unknown ? values.unknown_sql : 0;
    const extraExternal = !ignored.external && process.unknown ? values.unknown_external : 0;
    const external = sample("external_calls", statements.external) + extraExternal;
    const other = statements.other + extraDb;
    const cpu = sample("cpu_ms", values.cpu_fixed_ms + values.cpu_at_reference_ms * relativeWork(process.time, sizes, reference)) / 1000;
    const memory = sample("memory_kib", values.fixed_memory_kib + values.memory_at_reference_kib * relativeWork(process.space, sizes, reference)) / 1024;
    const extraWait = (reads - statements.read + writes - statements.write + extraDb) * values.db_wait_ms
      + (external - statements.external) * values.external_wait_ms;
    return { reads, writes, other, cpu, memory, external, latency: cpu + sample("wait_ms", waitTime(waits) + extraWait) / 1000 };
  }

  function mixture(mix, processById) {
    // Merge equivalent cost models before drawing any trials.
    const groups = new Map();
    for (const { process, share, calibration } of mix) {
      if (share === 0) continue;
      const compiled = compile(processById.get(process), calibration);
      const key = JSON.stringify(compiled);
      const group = groups.get(key) ?? { compiled, share: 0 };
      group.share += share;
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  function trial(values, sizes, reference, routes, batches, operations, random, dbMode) {
    let requests = routes.length ? values.daily_users * values.operations_per_user * values.api_calls_per_operation : 0;
    const requestsFromMix = requests;
    const peak = requestsFromMix / day * values.peak_multiplier;
    let requestCpu = 0, requestElapsed = 0, requestMemory = 0, requestQueries = 0;
    let dailyCpu = 0, peakCpu = 0, concurrency = 0, activeMemory = 0;
    let reads = 0, writes = 0, other = 0, peakQueries = 0, dailyTransfer = 0, totalOperations = 0, externalCalls = 0;
    const independent = { cpuVcpu: 0, memConcurrentGB: 0, dbQps: 0, operationsPerDay: 0 };

    function accumulate(process, perDay, perSecond, inFlight, fixed = false) {
      const { cpu, memory, external, reads: r, writes: w, other: o } = process;
      dailyCpu += perDay * cpu;
      peakCpu += perSecond * cpu;
      activeMemory += inFlight * memory;
      concurrency += inFlight;
      reads += perDay * r;
      writes += perDay * w;
      other += perDay * o;
      peakQueries += perSecond * (r + w + o);
      dailyTransfer += perDay * external * values.external_kib;
      externalCalls += perDay * external;
      totalOperations += perDay;
      if (fixed) {
        independent.cpuVcpu += perSecond * cpu;
        independent.memConcurrentGB += inFlight * memory * gbPerGib / 1024;
        independent.dbQps += perSecond * (r + w + o);
        independent.operationsPerDay += perDay;
      }
    }

    function addHttp(process, perDay) {
      requestCpu += perDay * process.cpu;
      requestElapsed += perDay * process.latency;
      requestMemory += perDay * process.memory;
      requestQueries += perDay * (process.reads + process.writes + process.other);
    }

    for (const { compiled, share } of routes) {
      const process = cost(compiled, values, sizes, reference, random, dbMode);
      addHttp(process, requestsFromMix * share);
      accumulate(process, requestsFromMix * share, peak * share, peak * share * process.latency);
    }
    for (const { compiled, trigger, frequency } of operations) {
      const fixed = trigger === "background";
      const perDay = triangular(frequency, random()) * (fixed ? 1 : values.daily_users);
      if (!perDay) continue;
      const perSecond = perDay / day * values.peak_multiplier;
      const process = cost(compiled, values, sizes, reference, random, dbMode);
      if (trigger === "http") {
        requests += perDay;
        addHttp(process, perDay);
      }
      accumulate(process, perDay, perSecond, perSecond * process.latency, fixed);
    }
    for (const { compiled, totals } of batches) {
      if (values.batch_runs_per_day === 0) break;
      const process = cost(compiled, values, sizes, reference, random, dbMode);
      const overlapping = Math.max(1, values.batch_runs_per_day * values.batch_window_seconds / day);
      accumulate(process, values.batch_runs_per_day, overlapping / values.batch_window_seconds, overlapping, true);
      totals.samples++;
      totals.cpuSeconds += process.cpu;
      totals.memoryGb += process.memory * gbPerGib / 1024;
      totals.dbReads += process.reads;
      totals.dbWrites += process.writes;
      totals.dbQueries += process.reads + process.writes + process.other;
      totals.externalCalls += process.external;
      totals.networkGb += process.external * values.external_kib / kibPerGib * gbPerGib;
    }
    if (requests) {
      requestCpu /= requests;
      requestElapsed /= requests;
      requestMemory /= requests;
      requestQueries /= requests;
    }
    const average = requests / day;
    dailyTransfer += requests * values.request_kib;
    const network = dailyTransfer * month / kibPerGib;
    const databaseSize = dbMode === "none" ? 0 : values.database_rows * values.database_row_kib / kibPerGib;
    const metrics = {
      daily_users: values.daily_users, average_rps: average, peak_rps: average * values.peak_multiplier, monthly_requests: requests * month,
      operations_per_day: totalOperations, external_calls_per_day: externalCalls,
      cpu_ms_per_request: requestCpu * 1000, elapsed_ms_per_request: requestElapsed * 1000,
      cpu_seconds_per_day: dailyCpu, average_cpu_cores: dailyCpu / day,
      peak_cpu_cores: peakCpu, peak_memory_mib: values.base_memory_mib + activeMemory, peak_concurrent_operations: concurrency,
      db_queries_per_day: reads + writes + other, peak_db_qps: peakQueries, db_reads_per_day: reads,
      db_writes_per_day: writes, db_other_per_day: other, network_gib_per_month: network,
      internet_egress_gib_per_month: network * values.egress_fraction, storage_gib: databaseSize * values.storage_factor,
    };
    const sizing = { cpuVcpu: peakCpu, memFixedGB: values.base_memory_mib * gbPerGib / 1024,
      memConcurrentGB: activeMemory * gbPerGib / 1024, dbQps: peakQueries, elapsedSec: requestElapsed,
      cpuSec: requestCpu, peakRps: metrics.peak_rps, memPerInvocationGB: requestMemory * gbPerGib / 1024,
      operationsPerDay: totalOperations, independent };
    return { metrics, sizing, requestQueries };
  }

  function distribution(values, unit) {
    values.sort((a, b) => a - b);
    const min = values[0];
    const max = values.at(-1);
    const bins = min === max ? 1 : 12;
    const width = (max - min) / bins;
    const histogram = Array.from({ length: bins }, (_, index) => ({ low: min + width * index,
      high: index === bins - 1 ? max : min + width * (index + 1), count: 0 }));
    for (const value of values) histogram[bins === 1 || width === 0 ? 0 : Math.min(bins - 1, Math.floor((value - min) / width))].count++;
    return { unit, mean: values.reduce((sum, value) => sum + value / values.length, 0), p50: quantile(values, 0.5),
      p80: quantile(values, 0.8), p90: quantile(values, 0.9), min, max, histogram };
  }

  function requirements(scan) {
    const evidence = { resident_process: [], scheduled_batch: [], persistent_storage: [], gpu: [] };
    const add = (key, file, line, signal) => evidence[key].push({ file, line, signal });
    for (const process of scan.processes) {
      if (process.kind === "api") add("resident_process", process.file, process.routes[0].line, "API");
      if (process.kind === "batch") add("scheduled_batch", process.file, process.line, "バッチ候補");
      for (const event of process.events) {
        if (database.has(event.kind)) add("persistent_storage", process.file, event.line, "DB操作");
        if (event.tags.includes("常駐処理")) add("resident_process", process.file, event.line, "常駐処理");
        if (event.tags.includes("GPU候補")) add("gpu", process.file, event.line, "GPU候補");
      }
    }
    for (const { file, line, tag } of scan.manifest_evidence) {
      if (tag === "スキーマ") add("persistent_storage", file, line, tag);
      if (tag === "常駐処理") add("resident_process", file, line, tag);
      if (tag === "GPU候補") add("gpu", file, line, tag);
    }
    return Object.fromEntries(Object.entries(evidence).map(([key, locations]) => [key, {
      status: locations.length ? "candidate" : "unknown", evidence: locations,
    }]));
  }

  function sizingProfile(scan, model, estimates, trials, sizingInputs, capabilities, unverified, dbDemand) {
    const { mode: dbMode, ...dbEvidence } = dbDemand;
    const point = (key) => estimates[key]?.p50 ?? null;
    const qpsAtPeak = point("peak_db_qps");
    const median = (values) => quantile(values.sort((a, b) => a - b), 0.5);
    const seconds = (key) => estimates[key] ? { type: "triangular", low: estimates[key].min / 1000, base: point(key) / 1000,
      high: estimates[key].max / 1000 } : 0;
    const runtime = scan.project.runtime.find(({ name }) => name === scan.project.primary_language) ?? scan.project.runtime[0];
    return {
      name: scan.project.name, source: "workload-analysis", runtime: { Python: "python", "Node.js": "node", Bun: "bun" }[runtime?.name] ?? null,
      containerized: scan.manifest_evidence.some(({ tag }) => tag === "コンテナ定義") || null,
      needsResident: model.operations.some(({ trigger }) => trigger !== "http") ||
        capabilities.resident_process.evidence.some(({ signal }) => signal === "常駐処理") || null,
      needsPersistentLocalStorage: dbMode === "embedded" || null, needsGpu: capabilities.gpu.status === "candidate" || null,
      scheduledBatch: capabilities.scheduled_batch.status === "candidate" && model.distributions.batch_runs_per_day.high > 0 || null,
      users: Math.round(point("daily_users")), avgRps: point("average_rps"), peakRps: point("peak_rps"),
      monthlyRequests: point("monthly_requests"), monthlyOperations: point("operations_per_day") * month, hoursPerMonth: model.days_per_month * 24,
      cpuSecondsPerRequest: seconds("cpu_ms_per_request"), elapsedSecondsPerRequest: seconds("elapsed_ms_per_request"),
      memory: { baseGB: median(trials.map(({ memFixedGB }) => memFixedGB)),
        perConcurrentGB: median(trials.map(({ memPerInvocationGB }) => memPerInvocationGB)), alreadyIncludesOverhead: true },
      db: { mode: dbMode, engine: dbMode === "embedded" ? "sqlite" : model.database.engine,
        qpsAtPeak, queriesPerRequest: point("monthly_requests") > 0 && qpsAtPeak !== null ? median(sizingInputs.requestQueries) : null,
        ...dbEvidence,
        readRatio: point("db_queries_per_day") ? point("db_reads_per_day") / point("db_queries_per_day") : null,
        dataGB: point("storage_gib") === null ? null : point("storage_gib") * gbPerGib,
        connections: model.database.connections, complexity: model.database.complexity, requiredIops: model.database.iops },
      storageGB: point("storage_gib") === null ? null : point("storage_gib") * gbPerGib,
      egressGBPerMonth: point("internet_egress_gib_per_month") * gbPerGib,
      assumptions: [...model.notes, "クラウド入力の代表値はP50です。需要は条件付きの値で、入力の根拠はスキャン結果と処理別の係数を参照してください。"],
      unknowns: unverified, coverage: scan.coverage.inventory_incomplete ? null : scan.coverage.analysed_fraction, trials,
    };
  }

  function inputSizeCalibrations(mix) {
    const apis = new Map(mix.map(route => [route.process, route]));
    return [...apis.values()].flatMap(({ process, label, calibration }) => Object.entries(calibration)
      .filter(([, value]) => value.points).map(([metric, { points }]) => ({ process, metric,
        label: `${label}の${calibrationFields[metric][0]}`, method: "piecewise_linear",
        measured_input_items: { min: points[0].input_items, max: points.at(-1).input_items },
        evaluated_input_items: null, extrapolated: false,
      })));
  }

  function simulate(scan, input) {
    const model = parameters(input, scan);
    const sizeCalibrations = inputSizeCalibrations(model.api_mix);
    if (sizeCalibrations.length) model.input_size_calibrations = sizeCalibrations;
    const activeApis = new Set(model.api_mix.filter(({ share }) => share > 0).map(({ process }) => process));
    const evaluatedCalibrations = sizeCalibrations.filter(({ process }) => activeApis.has(process));
    const service = typeof input.deployment_service === "string" ? input.deployment_service.trim().slice(0, 160) : "";
    const deployment = service ? { deployment_service: service } : {};
    const processById = new Map(scan.processes.map((process) => [process.id, process]));
    const routes = mixture(model.api_mix, processById);
    const batches = model.distributions.batch_runs_per_day.high ? scan.processes.filter(({ kind }) => kind === "batch")
      .map((process) => ({ id: process.id, name: process.name, file: process.file, line: process.line, compiled: compile(process),
        totals: { samples: 0, cpuSeconds: 0, memoryGb: 0, dbReads: 0, dbWrites: 0, dbQueries: 0, externalCalls: 0, networkGb: 0 } })) : [];
    const operations = model.operations.filter(({ frequency }) => frequency.high > 0)
      .map((item) => ({ ...item, compiled: compile(processById.get(item.process), item.calibration) }));
    if (!routes.length && !batches.length && !operations.length) {
      const { coverage, ...evidence } = scan;
      const issue = "需要を試算できる処理がありません。解析範囲や処理イベントの仮定を確認してください。";
      return { schema_version: "kakudo.workload-profile.v1", ...evidence, ...deployment, name: scan.project.name,
        source: "workload-analysis", estimate_status: "analysis_only", coverage: coverage.analysed_fraction,
        scan_coverage: coverage, simulation: model, trials: [], requirements: requirements(scan),
        estimates: Object.fromEntries(Object.keys(metrics).map((key) => [key, null])), unknowns: [issue],
        unverified: [issue], uncertainties: [], assumptions: model.notes };
    }
    const active = [...routes, ...batches, ...operations].map(({ compiled }) => compiled);
    const dbEvidence = active.some((operation) => operation.statements.some(({ kind }) => database.has(kind))
      || operation.values.sql_reads?.high || operation.values.sql_writes?.high);
    const dbUnresolved = active.some((operation) => operation.unknown &&
      (operation.values.sql_reads == null || operation.values.sql_writes == null));
    const embeddedEvidence = scan.manifest_evidence.some(({ tag }) => tag === "組み込みSQLite");
    const dbMode = model.database.mode === "auto" ? (dbEvidence ? (embeddedEvidence ? "embedded" : "managed") : dbUnresolved ? "unknown" : "none") : model.database.mode;
    const dbCountsUnknown = dbMode === "unknown" || (dbUnresolved && dbMode !== "none" && !model.distributions.unknown_sql.high);
    const dbDemand = { mode: dbMode };
    const axes = [...new Set(scan.processes.flatMap((process) => Object.keys(process.inputs)))].filter((axis) => axis !== "n");
    const random = randomGenerator(model.seed);
    const sampled = Object.entries(model.distributions);
    const results = Object.fromEntries(Object.keys(metrics).map((key) => [key, []]));
    const trials = [];
    const sizingInputs = { requestQueries: [] };
    const evaluatedItems = { min: Infinity, max: -Infinity };
    for (let index = 0; index < model.trials; index++) {
      const values = Object.fromEntries(sampled.map(([key, range]) => [key, triangular(range, random())]));
      const sizes = { n: Math.round(values.input_items) };
      if (evaluatedCalibrations.length && values.daily_users > 0 && values.operations_per_user > 0 && values.api_calls_per_operation > 0) {
        evaluatedItems.min = Math.min(evaluatedItems.min, sizes.n);
        evaluatedItems.max = Math.max(evaluatedItems.max, sizes.n);
      }
      axes.forEach((axis, index) => { sizes[axis] = Math.round(index === 0 ? values.secondary_items :
        triangular(model.distributions.secondary_items, random())); });
      const run = trial(values, sizes, model.reference_items, routes, batches, operations, random, dbMode);
      for (const [key, value] of Object.entries(run.metrics)) {
        if (!Number.isFinite(value)) throw new RangeError("推定値が計算範囲を超えました。入力件数と基準件数を確認してください。");
        results[key].push(value);
      }
      if (dbCountsUnknown) {
        run.sizing.dbQps = null;
        run.sizing.independent.dbQps = null;
      }
      trials.push(run.sizing);
      sizingInputs.requestQueries.push(run.requestQueries);
    }
    if (Number.isFinite(evaluatedItems.min)) {
      for (const series of evaluatedCalibrations) {
        series.evaluated_input_items = evaluatedItems;
        series.extrapolated = evaluatedItems.min < series.measured_input_items.min || evaluatedItems.max > series.measured_input_items.max;
      }
    }
    const estimates = Object.fromEntries(Object.entries(results).map(([key, values]) => [key, distribution(values, metrics[key][1])]));
    if (!routes.length && !operations.some(({ trigger }) => trigger === "http")) {
      estimates.cpu_ms_per_request = estimates.elapsed_ms_per_request = null;
    }
    const knownDbQps = dbCountsUnknown && dbEvidence ? estimates.peak_db_qps.p50 : null;
    if (dbCountsUnknown) {
      for (const key of ["db_queries_per_day", "peak_db_qps", "db_reads_per_day", "db_writes_per_day", "db_other_per_day"]) estimates[key] = null;
    }
    if (dbMode === "unknown") estimates.storage_gib = null;
    const uncertainties = ["利用者数・操作頻度・ピーク倍率と入力件数", "基準件数でのCPU時間と追加メモリの実測値",
      "SQLの実発行回数、DBの実行計画、通信の待ち時間と転送サイズ", "バッチの実スケジュールと重なり"];
    const unverified = [];
    if (!routes.length && !operations.some(({ trigger }) => trigger === "http")) unverified.push("処理イベントはCLIまたは背景処理として計算しました。");
    if (dbCountsUnknown) {
      unverified.push("対象全体のSQL発行回数は未確認です。");
      if (knownDbQps !== null) {
        Object.assign(dbDemand, { qpsCoverage: "partial", knownCallsQpsAtPeak: knownDbQps });
        unverified.push(`検出・指定できた発行分のみのピークは ${knownDbQps} QPSです。`);
      }
    } else if (dbUnresolved && dbMode !== "none") {
      dbDemand.qpsCoverage = "assumed";
      unverified.push("未確認のSQL発行分を指定の補正値で試算しています。");
    }
    if (scan.coverage.status !== "complete") unverified.push("未解析箇所の負荷は確認できていません。解析カバレッジを参照してください。");
    if (scan.coverage.omitted_processes > 0) unverified.push("入口に絞って詳細を解析しました。一般処理を個別に実行する場合は需要を確認してください。");
    if (scan.coverage.limited_processes > 0) unverified.push("個別の解析上限に達した処理の需要は未確認です。");
    if (scan.processes.some((process) => process.time.category === "UNKNOWN" || process.space.category === "UNKNOWN")) {
      unverified.push("UNKNOWNの処理は確認できた項だけでスケールし、未確認分を概算係数に含めています。");
    }
    if (dbMode === "managed" && !model.database.engine) unverified.push("外部DBの種類は未確認です。");
    if (dbMode !== "none" && model.database.iops === null) unverified.push("DBの必要IOPSは未確認です。");
    if (dbMode === "managed" && model.database.connections === null) unverified.push("DBの必要接続数は未確認です。");
    if (dbMode !== "none" && model.database.complexity === "unknown") unverified.push("DBのクエリ特性は未確認です。");
    unverified.push("最大実行時間、SLAと必要な冗長化は未確認です。");
    const { coverage, ...evidence } = scan;
    const capabilities = requirements(scan);
    const batchJobs = batches.filter(({ totals }) => totals.samples > 0).map(({ id, name, file, line, compiled, totals }) => {
      const mean = (key) => totals[key] / totals.samples;
      const countsKnown = dbMode === "none" || (!dbCountsUnknown && !compiled.unknown);
      return { id, name, file, line, source: "estimate", samples: totals.samples,
        cpuSeconds: mean("cpuSeconds"), memoryGb: mean("memoryGb"),
        dbReads: countsKnown ? mean("dbReads") : null, dbWrites: countsKnown ? mean("dbWrites") : null,
        dbQueries: countsKnown ? mean("dbQueries") : null,
        externalCalls: compiled.unknown ? null : mean("externalCalls"), networkGb: compiled.unknown ? null : mean("networkGb") };
    });
    return { schema_version: "kakudo.workload-profile.v1", ...evidence, ...deployment, scan_coverage: coverage,
      estimate_status: coverage.status !== "complete" ? "partial" : operations.length || coverage.omitted_processes > 0 ? "scenario" : "estimated",
      ...sizingProfile(scan, model, estimates, trials, sizingInputs, capabilities, unverified, dbDemand),
      requirements: capabilities, simulation: model, estimates, batchJobs, uncertainties, unverified };
  }

  const api = { ranges, bounds, maxima, calibrationFields, basisLabels, presetKeys: Object.keys(presets.high), defaults, metrics, apiRoutes,
    distributionInput, inputSizeMetrics, isInputItemCount, parameters, simulate };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).workload ??= {}).simulation = api;
})();
