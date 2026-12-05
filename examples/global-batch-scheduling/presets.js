(() => {
  "use strict";

  const ledger = typeof module === "object" ? require("./ledger-data.js") : globalThis.BatchLedger;
  const estimate = (id) => {
    const { low, base, high } = ledger.estimates[id];
    return { low, base, high };
  };
  const epoch = "2026-03-09T00:00:00Z";
  // Positions are representative city points from Natural Earth 50m populated places (v5.1.2).
  const cities = [
    ["tokyo", "東京", "日本", "Asia", "Asia/Tokyo", 35.6870, 139.7495],
    ["osaka", "大阪", "日本", "Asia", "Asia/Tokyo", 34.6911, 135.5038],
    ["seoul", "ソウル", "韓国", "Asia", "Asia/Seoul", 37.5683, 126.9978],
    ["taipei", "台北", "台湾", "Asia", "Asia/Taipei", 25.0358, 121.5683],
    ["singapore", "シンガポール", "シンガポール", "Asia", "Asia/Singapore", 1.2950, 103.8539],
    ["bangkok", "バンコク", "タイ", "Asia", "Asia/Bangkok", 13.7519, 100.5147],
    ["manila", "マニラ", "フィリピン", "Asia", "Asia/Manila", 14.6061, 120.9803],
    ["bengaluru", "ベンガルール", "インド", "Asia", "Asia/Kolkata", 12.9719, 77.5581],
    ["sydney", "シドニー", "オーストラリア", "Asia", "Australia/Sydney", -33.8714, 151.2125],
    ["london", "ロンドン", "英国", "Europe", "Europe/London", 51.5019, -0.1187],
    ["paris", "パリ", "フランス", "Europe", "Europe/Paris", 48.8581, 2.3530],
    ["berlin", "ベルリン", "ドイツ", "Europe", "Europe/Berlin", 52.5238, 13.3996],
    ["madrid", "マドリード", "スペイン", "Europe", "Europe/Madrid", 40.4020, -3.6853],
    ["rome", "ローマ", "イタリア", "Europe", "Europe/Rome", 41.8979, 12.4813],
    ["warsaw", "ワルシャワ", "ポーランド", "Europe", "Europe/Warsaw", 52.2309, 21.0053],
    ["helsinki", "ヘルシンキ", "フィンランド", "Europe", "Europe/Helsinki", 60.1638, 24.9325],
    ["new-york", "ニューヨーク", "米国", "Americas", "America/New_York", 40.7216, -73.9957],
    ["toronto", "トロント", "カナダ", "Americas", "America/Toronto", 43.6646, -79.3895],
    ["chicago", "シカゴ", "米国", "Americas", "America/Chicago", 41.8480, -87.6352],
    ["denver", "デンバー", "米国", "Americas", "America/Denver", 39.7411, -104.9860],
    ["los-angeles", "ロサンゼルス", "米国", "Americas", "America/Los_Angeles", 34.0492, -118.2320],
    ["mexico-city", "メキシコシティ", "メキシコ", "Americas", "America/Mexico_City", 19.4444, -99.1329],
    ["sao-paulo", "サンパウロ", "ブラジル", "Americas", "America/Sao_Paulo", -23.5567, -46.6270],
    ["vancouver", "バンクーバー", "カナダ", "Americas", "America/Vancouver", 49.2754, -123.1236],
  ];

  const presets = {
    global: ["現地時間で計画済みの24拠点", "各拠点は現地の営業時間に合わせて日次同期を計画済みです。開始可能な範囲で、共有APIに負荷が集まる時間帯を分散します。"],
    stagger: ["理論比較・均質な15分周期", "24拠点の同時起動を分散し、CPU処理量を保ちながらピークを下げる手計算ケースです。"],
    synchronized: ["同時開始が必須", "全24拠点の最遅開始を0秒に固定し、分散できない場合を比べます。"],
    variability: ["拠点ごとに処理時間が異なる", "60〜400秒の処理と共有要因の変動を同じ試行条件で比較します。"],
    api: ["共通APIのレート制限", "60秒窓の上限と最初の1秒のバースト上限を個別に評価します。"],
    nightly: ["現地営業時間外の日次処理", "拠点ごとの営業時間・交代勤務・メンテナンスを適用します。"],
    nonstop: ["24時間稼働の工場", "終日営業の拠点で、営業時間外のみという条件が成立するか確認します。"],
    overlap: ["ServiceとBatchのピーク重複", "営業ピークに日次処理が重なり、独立保守が必要な条件です。"],
    complementary: ["ServiceとBatchのピーク分離", "別々の時間帯のCPU需要から、共用時に必要なSKUを比べます。"],
    memory: ["Batchのメモリが競合", "大きな常駐メモリとBatch需要が重なる構成を評価します。"],
    intermittent: ["低稼働率のオンデマンドBatch", "日次Batchの起動時間・最低課金・停止中費用を含めて比較します。"],
    database: ["VMを分離しても共有DBが不足", "Serviceと全拠点が同じDBの接続枠を使います。"],
    outage: ["外部API停止で96件滞留", "1時間の停止と復旧後3件/分の処理能力から、解消時間を比較します。"],
    "retry-storm": ["復旧後の一斉リトライ", "同じ間隔に集中するリトライと、ジッターや拠点順の処理を比べます。"],
    dst: ["夏時間切替をまたぐ日次処理", "3月8日の北米を含む現地02:30。欠落時刻には時差分を繰り下げます。"],
    infeasible: ["完了期限までに処理が終わらない", "標準120秒の処理に対して完了期限・最大鮮度を90秒に設定します。"],
  };

  function exampleSites() {
    return cities.map(([id, name, country, region, timeZone, latitude, longitude], index) => {
      const workdays = index % 7 === 0 ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5];
      return {
        id, name, country, region, timeZone, location: { latitude, longitude }, workdays, holidays: [],
        businessHours: [index % 5 === 0 ? ["07:00", "16:00"] : ["08:00", "18:00"]],
        shifts: index % 8 === 0 ? [{ start: "00:00", end: "24:00", days: [0, 1, 2, 3, 4, 5, 6] }] :
          index % 3 === 0 ? [["06:00", "14:00"], ["14:00", "22:00"]] : [["08:00", "17:00"]],
        maintenance: [{ start: "04:00", end: "04:20", days: [0] }],
        volume: 1, priority: index % 4, environment: "central",
        systems: { database: "orders-primary", external: "partner-api" },
        network: { centralMs: 20 + index * 7, regionalMs: 11 + index % 5 * 3, crossRegionFraction: region === "Asia" ? 0.1 : 0.6 },
        service: { cpu: 0.38 + index % 3 * 0.05, baseMemoryGb: 0.14, requestMemoryGb: 0.16,
          requestsPerSecond: 2 + index % 3, users: 180 + index * 5, offHoursFactor: 0.18, io: 0.15,
          usage: { "db-connections": 0.65, "db-queries": 11, "db-read": 0.08, "db-write": 0.025, api: 0.25 } },
      };
    });
  }

  function base() {
    const sites = exampleSites();
    return {
      schema_version: "kakudo.batch-scenario.v1", source: "synthetic", start: epoch, end: "2026-03-10T00:00:00Z",
      dst: { gap: "skip", fold: "earlier" }, resolutionSeconds: 30, timeLimitMs: 5000, trials: 200, seed: 42,
      sites, profile: { runtime: "python", containerized: true, db: { engine: "postgres", mode: "managed",
        complexity: "indexed", dataGB: 50, requiredIops: 900 } },
      resources: [
        { id: "db-connections", kind: "db", scope: "system", system: "database", capacity: 85, unit: "connections" },
        { id: "db-queries", kind: "db", scope: "system", system: "database", mode: "rate", capacity: 475, unit: "queries/s" },
        { id: "db-read", kind: "db", scope: "system", system: "database", mode: "rate", capacity: 9, unit: "MB/s" },
        { id: "db-write", kind: "db", scope: "system", system: "database", mode: "rate", capacity: 3, unit: "MB/s" },
        { id: "api", kind: "api", scope: "system", system: "external", mode: "rate", capacity: 60,
          windowSeconds: 60, windowLimit: 700, burstSeconds: 1, burstLimit: 320, unit: "calls/s" },
        { id: "wan", kind: "network", scope: "region", mode: "rate", capacity: 22, unit: "MB/s" },
      ],
      jobs: sites.map((site, index) => ({
        id: site.id + "-batch", name: "受注差分同期", siteId: site.id, type: "同期",
        schedule: { kind: "elapsed", periodSeconds: 900, anchor: epoch }, currentOffsetSeconds: 0,
        latestStartSeconds: 900, deadlineSeconds: 1080, maxFreshnessSeconds: 1080, durationSeconds: estimate("E-001"),
        cpu: 1, memoryGb: 0.55, io: 0.2, temporaryGb: 0.06 + index % 3 * 0.01, networkGb: 0.008,
        usage: { "db-connections": 2, "db-queries": 720, "db-read": 18, "db-write": 7,
          api: { total: 84, bursts: [{ atSeconds: 0, count: 12 }] }, wan: 8 },
        retry: { limit: 4, intervalSeconds: 60, timeoutSeconds: 450, policy: "jitter", idempotent: true },
        interruptible: true,
      })),
      architecture: {
        targetCpuUtilization: ledger.estimates["E-002"].base, targetReliability: 0.9,
        provider: "AWS", region: "ap-northeast-1", allowRegionalPriceProxy: true,
        regions: { Asia: "ap-northeast-1", Europe: "eu-central-1", Americas: "us-east-1" },
        minReplicas: 1, maxReplicas: 10, osMemoryGb: 0.65, workersPerVm: 16, ioPerVm: 12,
        controls: { serviceReservedCpu: 0.7 }, onDemand: { startupSeconds: estimate("E-003"),
          prewarmSeconds: 80, minBillingSeconds: 60, idleShutdownSeconds: 20 },
        costs: { storageGb: 75, dbMonthly: 90, egressGbPerMonth: 78, monitoringMonthly: 14, licenseMonthly: 0,
          operationsPerPoolMonthly: 6, interRegionUsdPerGb: 0.01, stoppedStorageGb: 24 },
      },
      assumptions: ["運用費・DB契約費・通信条件を含む合成入力。外部API・DBの未指定の発行時刻は処理中に均等配分。"],
    };
  }

  function localDaily(job, clock) {
    job.schedule = { kind: "local", times: [clock] };
    job.deadlineSeconds = 8 * 3600;
    job.maxFreshnessSeconds = job.deadlineSeconds;
    job.latestStartSeconds = job.deadlineSeconds - 300;
  }

  function internationalDaily(input) {
    input.start = "2026-10-20T04:00:00Z";
    input.end = "2026-10-21T04:00:00Z";
    input.resolutionSeconds = 300;
    input.resources.find(({ id }) => id === "api").windowLimit = 780;
    // The local data cutoff and the delays in minutes for the current start,
    // earliest start, latest start and deadline; the last value is run time.
    const timing = {
      tokyo: ["17:00", 205, 170, 260, 420, 62], osaka: ["17:40", 125, 100, 185, 345, 44],
      seoul: ["18:10", 137, 110, 185, 330, 68], taipei: ["17:00", 135, 100, 180, 340, 73],
      singapore: ["18:20", 110, 80, 180, 300, 51], bangkok: ["16:50", 100, 70, 160, 280, 79],
      manila: ["17:30", 151, 65, 195, 350, 38], bengaluru: ["18:30", 105, 105, 105, 305, 57],
      sydney: ["16:00", 233, 233, 233, 355, 71], london: ["17:10", 171, 90, 260, 380, 52],
      paris: ["16:45", 194, 110, 255, 345, 78], berlin: ["17:25", 152, 85, 245, 335, 64],
      madrid: ["18:10", 130, 75, 205, 335, 54], rome: ["17:15", 206, 115, 260, 340, 48],
      warsaw: ["17:25", 105, 85, 210, 320, 66], helsinki: ["16:40", 155, 100, 220, 335, 76],
      "new-york": ["17:00", 155, 95, 230, 330, 48], toronto: ["17:50", 137, 90, 205, 280, 53],
      chicago: ["17:30", 125, 65, 170, 280, 69], denver: ["17:10", 104, 85, 210, 335, 57],
      "los-angeles": ["16:20", 157, 90, 220, 320, 70], "mexico-city": ["17:40", 106, 80, 180, 300, 54],
      "sao-paulo": ["18:05", 112, 85, 192, 325, 82], vancouver: ["16:50", 138, 115, 220, 325, 56],
    };
    const sites = new Map(input.sites.map((site) => [site.id, site]));
    input.jobs.forEach((job, index) => {
      const [cutoff, current, earliest, latest, deadline, minutes] = timing[job.siteId];
      const duration = minutes * 60;
      sites.get(job.siteId).volume = 0.85 + (index * 7 % 9) * 0.035;
      Object.assign(job, {
        schedule: { kind: "local", times: [cutoff], weekdays: [1, 2, 3, 4, 5] }, availability: "outside-business",
        currentOffsetSeconds: current * 60, earliestStartSeconds: earliest * 60, latestStartSeconds: latest * 60,
        deadlineSeconds: deadline * 60, maxFreshnessSeconds: deadline * 60,
        durationSeconds: { low: duration * 0.88, base: duration, high: duration * 1.12 },
        cpu: 0.65 + index % 5 * 0.16, memoryGb: 0.4 + index % 6 * 0.11,
        retry: { ...job.retry, timeoutSeconds: 7200 },
        usage: { ...job.usage, "db-queries": minutes * 370, "db-connections": 2 + index % 3,
          "db-read": minutes * 12, "db-write": minutes * 4,
          api: { total: minutes * 103 + 420 * (index % 4), bursts: [{ atSeconds: 0, count: 48 + 7 * (index % 4) }] } },
      });
    });
    input.assumptions.push("現行計画も現地の営業時間外に設定済み。シドニーとベンガルールは引継ぎ時刻に合わせて開始を固定。",
      "処理時間の試行範囲は拠点別の代表時間の前後12%。共有APIの契約上限は60秒あたり780回と仮定。");
  }

  function dailyAt(input, seconds) {
    for (const job of input.jobs) {
      job.schedule = { kind: "elapsed", periodSeconds: 86400, anchor: input.start };
      job.currentOffsetSeconds = seconds;
      job.earliestStartSeconds = seconds;
      job.latestStartSeconds = seconds + 75;
      job.deadlineSeconds = seconds + 240;
      job.maxFreshnessSeconds = job.deadlineSeconds;
    }
  }

  function peakService(input, overlapped, memory = false) {
    for (const site of input.sites) site.service = null;
    const start = new Date(input.start).getTime();
    const at = (hours) => new Date(start + hours * 3600000).toISOString();
    input.sites[0].service = { timeline: [
      { start: at(0), end: at(2), cpu: overlapped ? 4 : 1, baseMemoryGb: memory ? 12 : 1, requestMemoryGb: 0.4,
        usage: { "db-connections": 8, "db-queries": 20, api: 1 }, requestsPerSecond: 60, users: 1700 },
      { start: at(2), end: at(24), cpu: overlapped ? 1 : 4, baseMemoryGb: memory ? 12 : 1, requestMemoryGb: 0.4,
        usage: { "db-connections": 8, "db-queries": 20, api: 1 }, requestsPerSecond: 60, users: 1700 },
    ] };
    dailyAt(input, 3600);
    for (const job of input.jobs) {
      job.cpu = 4 / 24;
      job.memoryGb = memory ? 0.65 : 0.15;
      job.usage.api = { total: 20, bursts: [{ atSeconds: 0, count: 2 }] };
    }
  }

  function create(id = "global") {
    if (!Object.hasOwn(presets, id)) throw new Error("プリセットが見つかりません (" + id + ")。");
    const input = base();
    input.name = presets[id][0];
    input.description = presets[id][1];
    if (["synchronized", "outage", "retry-storm"].includes(id)) {
      for (const job of input.jobs) job.latestStartSeconds = 0;
    }
    switch (id) {
      case "global":
        internationalDaily(input);
        break;
      case "synchronized":
        input.resources.find(({ id }) => id === "api").windowLimit = 2000;
        break;
      case "variability":
        input.jobs.forEach((job, index) => {
          const base = 65 + index % 7 * 37;
          job.durationSeconds = { low: base * 0.7, base, high: base * 1.4 };
          job.cpu = 0.5 + (index % 5) * 0.25;
          job.volume = 0.75 + (index % 7) * 0.1;
          input.sites[index].volume = job.volume;
        });
        input.uncertainty = { sharedDurationMultiplier: { low: 0.92, base: 1, high: 1.22 },
          batchDemandMultiplier: { low: 0.9, base: 1, high: 1.12 }, serviceDemandMultiplier: { low: 0.85, base: 1, high: 1.15 } };
        break;
      case "api": {
        const api = input.resources.find(({ id }) => id === "api");
        api.burstLimit = 32;
        api.windowLimit = 410;
        api.capacity = 15;
        break;
      }
      case "nightly":
      case "nonstop":
        input.jobs.forEach((job, index) => {
          localDaily(job, index % 3 === 0 ? "15:00" : "18:00");
          job.availability = "outside-business";
          job.onlyWorkdays = true;
        });
        if (id === "nonstop") {
          input.sites[0].businessHours = [["00:00", "24:00"]];
          input.sites[0].workdays = [0, 1, 2, 3, 4, 5, 6];
        }
        break;
      case "overlap":
        peakService(input, true);
        input.architecture.independentMaintenance = true;
        input.architecture.onDemand.prewarmSeconds = 0;
        input.architecture.onDemand.startupSeconds = 150;
        break;
      case "complementary":
        peakService(input, false);
        input.architecture.onDemand.prewarmSeconds = 0;
        input.architecture.onDemand.startupSeconds = 150;
        break;
      case "memory":
        peakService(input, true, true);
        input.architecture.controls.batchMemoryGb = 8;
        break;
      case "intermittent":
        dailyAt(input, 3 * 3600);
        input.jobs.forEach((job) => {
          job.cpu = 0.25;
          job.durationSeconds = { low: 70, base: 90, high: 105 };
          job.usage.api = { total: 20, bursts: [{ atSeconds: 0, count: 2 }] };
        });
        break;
      case "database":
        input.resources.find(({ id }) => id === "db-connections").capacity = 6;
        break;
      case "outage":
      case "retry-storm":
        input.outage = { start: "2026-03-09T01:00:00Z", end: "2026-03-09T02:00:00Z", resource: "api",
          recoveryPerMinute: ledger.estimates["E-004"].base };
        input.uncertainty = { apiOutageProbability: id === "retry-storm" ? 0.2 : 0.1 };
        input.jobs.forEach((job) => {
          job.retry.limit = id === "retry-storm" ? 15 : 12;
          job.retry.intervalSeconds = 300;
        });
        break;
      case "dst":
        input.start = "2026-03-07T06:00:00Z";
        input.end = "2026-03-10T08:00:00Z";
        input.dst.gap = "forward";
        input.jobs.forEach((job) => localDaily(job, "02:30"));
        break;
      case "infeasible":
        input.jobs.forEach((job) => { job.deadlineSeconds = 90; job.maxFreshnessSeconds = 90; });
        break;
    }
    return input;
  }

  const api = { presets, create };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.BatchPresets = api;
})();
