(() => {
  "use strict";

  const node = typeof module === "object";
  const { create: batchPreset } = node ? require("../global-batch-scheduling/presets.js") : globalThis.BatchPresets;
  const { batchContext } = node ? require("../../src/kakudo/js/incident/architecture.js") : globalThis.Kakudo.incident.architecture;
  const ledger = node ? require("./ledger-data.js") : globalThis.IncidentLedger;
  const { unique } = node ? require("../../src/kakudo/js/incident/topology.js") : globalThis.Kakudo.incident.topology;
  const estimate = (key) => ledger.estimates[key];
  const sites = batchPreset("outage").sites;
  const siteIds = sites.map(({ id }) => id);
  const [first, ...remaining] = siteIds;
  const jobs = (ids) => ids.map((id) => id + "-batch");
  const apis = (ids) => ids.map((id) => "service/" + id);
  const firstEight = siteIds.slice(0, 8);
  const otherSites = siteIds.slice(8);
  const permissions = ["infra:read", "network:read", "application:read", "database:read", "target:read", "infra:write",
    "network:write", "application:write", "job:write", "config:write", "data:replay", "database:write"];

  const presets = {
    s01: ["8拠点で受注連携が停止", "8拠点で応答が途絶え、ほかの16拠点では連携が継続しています。"],
    s02: ["複数システムが接続不能", "同じ時間帯に各地のServiceで接続エラーが発生しました。"],
    s03: ["一つのBatchプロセスが停止", "東京のBatchが途中で止まり、Serviceは応答しています。"],
    s04: ["同一VMのBatchとServiceが停止", "東京でBatchの異常に続いて、同じVM上のServiceも応答しなくなりました。"],
    s05: ["複数拠点のAPIが応答しない", "拠点横断で受注APIがタイムアウトしています。"],
    s06: ["一部のBatchがタイムアウト", "特定の処理だけタイムアウトし、同じDBを使うほかの処理は継続しています。"],
    s07: ["連携先の応答が拠点により異なる", "一部拠点の連携リクエストが拒否されています。"],
    s08: ["接続開始時の認証エラー", "複数拠点で通信の確立に失敗しました。"],
    s09: ["リリース直後のService障害", "変更の時間帯に、新しい版のServiceでエラーが増えました。"],
    s10: ["新バージョンの配信中に通信断", "デプロイと通信の異常が近い時刻に記録されました。"],
    s11: ["連携先の処理結果が確認できない", "送信後に応答が失われ、受注のコミット結果が分かりません。"],
    s12: ["途中で止まった1,000件の受注連携", "960件のコミット、30件の未実行を確認。結果が不明だった10件は連携先へ照会しました。"],
    s13: ["共有システムの停止で96ジョブが滞留", "24拠点で共通の連携先を利用しています。復帰後の処理能力から滞留解消時間を試算します。"],
    s14: ["複数地域で異なる症状が同時発生", "連携停止と、一部Batchのタイムアウトが別の拠点で記録されました。"],
    s15: ["一部のログやメトリクスが欠落", "東京の応答遅延が報告されました。調査に必要なログの一部が届いていません。"],
    s16: ["監視からの情報が途切れる", "外部の確認経路から、監視のハートビートが止まったと通知されました。"],
    s17: ["区別できないタイムアウト", "受信側からは、どの通信区間で応答が途絶えたか確認できません。"],
    s18: ["原因モデルに当てはまらない異常", "一般的なエラーと、分類できていないメッセージが残っています。"],
  };

  function topology() {
    const nodes = [], edges = [];
    function add(id, kind, name, fields = {}) {
      nodes.push({ id, kind, name, resourceId: "demo/" + id, owner: "合成環境の運用担当", ...fields });
    }
    function edge(from, to, kind = "depends_on", fields = {}) {
      edges.push({ from, to, kind, ...fields });
    }
    const shared = [
      ["gateway-a", "VPN Gateway", "Regional Gateway A"], ["gateway-b", "VPN Gateway", "Regional Gateway B"],
      ["gateway-dr", "VPN Gateway", "待機 Gateway"], ["firewall-a", "Firewall", "拠点群A Firewall"],
      ["firewall-b", "Firewall", "拠点群B Firewall"], ["edge-router-a", "Router", "拠点群A Router"],
      ["dns", "DNS", "業務DNS"], ["cert", "Certificate", "業務TLS証明書"], ["auth", "Authentication Service", "共通認証"],
      ["db", "Database", "受注DB"], ["orders-table", "Database Table", "受注テーブル"], ["db-dr", "Database", "受注DB待機系"],
      ["partner", "External API", "外部ERP API"], ["shared-queue", "Message Queue", "連携キュー"],
      ["ops-monitor", "Process", "監視転送プロセス", { monitor: true }], ["object-storage", "Storage", "再処理用の正本エクスポート"],
    ];
    shared.forEach((args) => add(...args));
    const readiness = { reachable: true, capacityVerified: true, dataReady: true, rpoMinutes: 0 };
    edge("gateway-a", "gateway-dr", "failover_to", { readiness });
    edge("db", "db-dr", "failover_to", { readiness: { ...readiness, capacityVerified: false, rpoMinutes: 10 } });
    edge("db", "db-dr", "replicates_to");
    edge("gateway-a", "firewall-a", "routes_through");
    edge("gateway-a", "edge-router-a", "routes_through");
    edge("gateway-b", "firewall-b", "routes_through");
    edge("auth", "cert", "authenticates_via");
    edge("orders-table", "db", "runs_on");
    for (const site of sites) {
      const { id, name, region, timeZone } = site;
      const fields = { siteId: id, region };
      add(id, "Site", name, { region, timeZone });
      add("vm/" + id, "VM", name + " Integration VM", fields);
      add("worker/" + id, "Worker", name + " Worker", fields);
      add("service/" + id, "API Service", name + " 受注Service", fields);
      add(id + "-batch", "Batch Job", name + " 受注同期", { ...fields, integration: true });
      add("orders/" + id, "Business Transaction", name + " 受注登録", fields);
      add("sync/" + id, "Business Transaction", name + " ERP連携", { ...fields, integration: true });
      edge("service/" + id, "vm/" + id, "runs_on");
      edge("worker/" + id, "vm/" + id, "runs_on");
      edge(id + "-batch", "worker/" + id, "runs_on");
      edge(id + "-batch", firstEight.includes(id) ? "gateway-a" : "gateway-b", "routes_through");
      edge(id + "-batch", "partner", "connects_to");
      edge(id + "-batch", "shared-queue", "shares_resource");
      edge(id + "-batch", "orders-table", "writes_to");
      edge("service/" + id, "dns");
      edge("service/" + id, "auth", "authenticates_via");
      edge("service/" + id, "orders-table", "reads_from");
      edge("orders/" + id, "service/" + id);
      edge("sync/" + id, id + "-batch");
    }
    return { nodes, edges, complete: true };
  }

  const timestamp = (seconds) => new Date(Date.parse("2026-03-09T01:10:00Z") + seconds * 1000).toISOString();
  function create(which = "s01") {
    if (!Object.hasOwn(presets, which)) throw new Error("指定された合成ケースが見つかりません。");
    const [name, description] = presets[which];
    const input = { schemaVersion: "kakudo.incident-input.v1", source: "synthetic", name, description,
      asOf: timestamp(900), incidentStartedAt: timestamp(-60), topology: topology(), observations: [], transactions: [],
      permissions: permissions.slice(), rtoMinutes: 45, rpoMinutes: 0,
      timing: { seed: 2026, trials: 400, detection: estimate("E-008"), investigation: estimate("E-009"), additionalInformation: { low: 0, base: 1, high: 4 },
        sharedDelayMultiplier: { low: 0.85, base: 1, high: 1.35 }, provenance: "synthetic" },
      processing: { lookupMinutesEach: estimate("E-004").base, lookupConcurrency: 2, lookupCostEach: 0.4 },
      monitoringChannels: ["アプリケーションログ", "ジョブ実行状態"],
      architecture: { standbyVerified: true },
      recovery: { goals: [], actions: [], approvals: [], routes: [],
        conditions: { inventoryVerified: true, quiescenceVerified: true, restartImpactVerified: true,
          pathValidated: true, rollbackCompatible: true, capacityVerified: true, backlogRateVerified: true },
        selectiveReplay: { target: "db", minutesPerRecord: estimate("E-007"), costPerRecord: 0.08, failureProbability: 0.03 } } };
    function observe(componentId, eventType, second, options = {}) {
      const id = "sample-" + (input.observations.length + 1);
      input.observations.push({ id, componentId, eventType, occurredAt: timestamp(second), receivedAt: timestamp(second + 25),
        severity: "ERROR", reliability: 0.95, source: "合成監視", ...options });
    }
    function symptom(ids, type, group, second = 18) {
      ids.forEach((id, index) => observe(id, type, second + index, { correlationId: group, source: "ジョブ履歴・アプリ監視",
        message: type === "job_failed" ? "更新手続きの応答を取得できません。" : "業務チェックが時間内に完了しません。" }));
    }
    function good(ids) {
      ids.forEach((id, index) => observe(id, "component_healthy", 180 + index, { severity: "INFO", source: "稼働点検" }));
    }
    function action(id, type, target, restores, minutes, options = {}) {
      input.recovery.actions.push({ id, type, target, restores, minutes, rpoMinutes: 0, cost: 8,
        safety: { dataLoss: false, duplicates: false, invariantsPreserved: true },
        verify: "対象の稼働と依存先の応答、処理件数・重複の有無を確認",
        rollback: true, failureProbability: 0.04, ...options });
      input.recovery.approvals.push(id);
    }
    function goal(ids) {
      input.recovery.goals = unique([...input.recovery.goals, ...ids]);
    }
    function issue(target, signal, ids, type, options = {}) {
      observe(target, signal, 0, options);
      symptom(ids, type, "alert-window-" + (input.observations.length + 1));
      goal(ids);
    }
    function transaction(index, state, options = {}) {
      return { id: "order-" + (index + 1), state, type: "TRANSACTION", componentId: "db", stateVerified: state !== "UNKNOWN_OUTCOME",
        invariantsVerified: true, replayInputsVerified: true, originalStopped: true, lateRequestsDrained: true,
        idempotencyVerified: true, idempotencyKey: "dedup-order-" + (index + 1), ...options };
    }

    observe("vm/" + first, "cpu_sample", -20, { severity: "INFO", reliability: 0.85, value: 41, normalRange: [0, 80], source: "CloudWatch" });
    switch (which) {
      case "s01": {
        const affected = jobs(firstEight);
        issue("gateway-a", "peer_session_lost", affected, "job_failed", { source: "VPN監視", eventId: "notice-482",
          value: { activePeers: 0 }, message: "接続監視でセッション数が0になりました。" });
        observe("gateway-a", "peer_session_lost", 4, { source: "ネットワークイベント転送", eventId: "notice-482", clockUncertaintySeconds: 3 });
        good([...jobs(otherSites), "gateway-dr"]);
        action("restore-current", "ROLLBACK_CONFIG", "gateway-a", ["gateway-a", ...affected], { low: 8, base: 13, high: 22 },
          { cost: 5, failureProbability: 0.015, sharedDelayGroup: "wan" });
        action("switch-standby", "FAILOVER", "gateway-a", affected, estimate("E-003"),
          { failoverTo: "gateway-dr", cost: 14, sharedDelayGroup: "wan" });
        action("repair-primary", "ROLLBACK_CONFIG", "gateway-a", ["gateway-a"], { low: 10, base: 16, high: 25 },
          { dependsOn: ["switch-standby"], permanent: true, cost: 9, sharedDelayGroup: "wan" });
        input.recovery.routes.push(
          { id: "current", label: "現行経路を復旧", actionIds: ["restore-current"] },
          { id: "standby", label: "待機経路へ切替", actionIds: ["switch-standby"], temporary: true },
          { id: "two-stage", label: "待機経路へ切替後に現行経路を修復", actionIds: ["switch-standby", "repair-primary"], temporaryThenPermanent: true },
        );
        break;
      }
      case "s02": {
        const affected = apis(siteIds);
        observe("dns", "configuration_changed", -14, { severity: "INFO", source: "構成変更履歴", clockUncertaintySeconds: 5 });
        issue("dns", "resolver_failure", affected, "service_unavailable", { source: "DNS監視", value: "SERVFAIL" });
        action("rollback-dns", "ROLLBACK_CONFIG", "dns", ["dns", ...affected], { low: 6, base: 10, high: 17 });
        break;
      }
      case "s03":
      case "s04": {
        const worker = "worker/" + first, vm = "vm/" + first, service = "service/" + first;
        const affected = which === "s04" ? [...jobs([first]), service] : jobs([first]);
        issue(which === "s04" ? vm : worker, "kernel_process_killed", jobs([first]), "job_failed", { source: "systemd",
          message: "メモリ制限に到達し、メインプロセスが終了しました。" });
        if (which === "s04") symptom([service], "service_unavailable", "alert-window-app");
        else good([service]);
        goal(affected);
        action("restart-worker", "RESTART_WORKER", worker, [worker, ...jobs([first])], estimate("E-001"),
          { interrupts: [worker], cost: 4 });
        action("restart-vm", "RESTART_VM", vm, [vm, worker, service, ...jobs([first])], estimate("E-002"),
          { interrupts: [vm], cost: 18 });
        break;
      }
      case "s05": {
        const affected = apis(siteIds);
        issue("db", "connection_limit_reached", affected, "service_unavailable",
          { source: "DB Statistics", value: 200, normalRange: [0, 180] });
        action("limit-connections", "LIMIT_REQUESTS", "db", ["db", ...affected], { low: 4, base: 9, high: 16 });
        action("restore-db", "RESTORE_DB", "db", ["db", ...affected], 60,
          { safety: { dataLoss: true, duplicates: false, invariantsPreserved: true }, rpoMinutes: 30 });
        break;
      }
      case "s06": {
        const affectedSites = siteIds.slice(9, 12);
        const affected = jobs(affectedSites);
        issue("orders-table", "lock_wait_threshold", affected, "job_failed", { source: "DB Statistics", affectedSites, value: 38 });
        good(jobs(siteIds.filter((id) => !affectedSites.includes(id))));
        action("pause-lock-holder", "PAUSE_JOBS", "orders-table", ["orders-table", ...affected], { low: 4, base: 8, high: 15 });
        break;
      }
      case "s07": {
        const siteGroup = siteIds.slice(13);
        const affected = jobs(siteGroup);
        issue("partner", "quota_rejected", affected, "job_failed", { source: "External API Log", affectedSites: siteGroup, value: 429 });
        good(jobs(siteIds.slice(0, 13)));
        action("shape-egress", "LIMIT_REQUESTS", "partner", ["partner", ...affected], { low: 4, base: 9, high: 15 });
        break;
      }
      case "s08": {
        const affected = apis(siteIds);
        issue("cert", "certificate_validity_failed", affected, "auth_failure", { source: "接続点検", value: "validity window exceeded" });
        action("restore-certificate", "ROLLBACK_CONFIG", "cert", ["cert", ...affected], { low: 6, base: 14, high: 24 });
        break;
      }
      case "s09": {
        const affected = apis([first]);
        observe(affected[0], "deployment_applied", -10, { severity: "INFO", source: "デプロイ履歴", value: "build-182" });
        issue(affected[0], "canary_version_error", affected, "service_unavailable", { source: "OpenTelemetry", value: { build: "182", errors: 12 } });
        action("rollback-app", "ROLLBACK_APPLICATION", affected[0], affected, { low: 5, base: 10, high: 20 });
        break;
      }
      case "s10": {
        const affected = jobs(firstEight);
        observe("worker/" + first, "deployment_applied", 21, { severity: "WARN", source: "デプロイ履歴", clockOffsetSeconds: 6,
          clockUncertaintySeconds: 12 });
        observe("worker/" + first, "probe_result", 200, { probeType: "deploymentHistory", outcome: "normal", source: "版別点検" });
        issue("edge-router-a", "route_unreachable", affected, "request_timeout", { source: "Azure Network Watcher" });
        good(["gateway-dr", ...jobs(otherSites)]);
        action("route-around", "SWITCH_ROUTE", "gateway-a", affected, estimate("E-003"), { failoverTo: "gateway-dr" });
        break;
      }
      case "s11":
        issue("db", "commit_ack_missing", ["orders/" + first], "transaction_timeout", { transactionId: "order-1", source: "連携トレース" });
        input.transactions = [transaction(0, "UNKNOWN_OUTCOME", { originalStopped: false, lateRequestsDrained: false })];
        action("query-orders", "RECONCILE", "db", [], 5);
        break;
      case "s12":
        observe("partner", "request_timeout", 0, { source: "連携トレース" });
        good(["db"]);
        goal(["db"]);
        input.transactions = Array.from({ length: 1000 }, (_, index) => {
          if (index < 960) return transaction(index, "COMMITTED");
          if (index < 990) return transaction(index, "NOT_STARTED");
          const row = transaction(index, "UNKNOWN_OUTCOME");
          row.statusChecks = [{ id: "lookup-" + (index - 989), transactionId: row.id, checkedAt: timestamp(400 + index - 990),
            state: index < 997 ? "COMMITTED" : "NOT_STARTED", reliability: 0.98, authoritative: true, side: "target" }];
          return row;
        });
        input.recovery.approvals.push("selective-replay");
        break;
      case "s13": {
        const batch = batchPreset("outage");
        const { outage } = batchContext(batch);
        input.batchScenario = batch;
        input.backlog = { initial: outage.jobs, arrivalPerMinute: outage.arrivalPerMinute, recoveryPerMinute: outage.recoveryPerMinute,
          scheduledRuns: outage.runs };
        input.rtoMinutes = 120;
        issue("partner", "server_unavailable", jobs(siteIds), "job_failed", { source: "External API Log", value: 503 });
        action("upstream-return", "QUERY_STATE", "partner", [], 2);
        action("restore-flow", "LIMIT_REQUESTS", "partner", ["partner", ...jobs(siteIds)], { low: 8, base: 15, high: 28 },
          { sharedDelayGroup: "partner", dependsOn: ["upstream-return"], conditions: ["partnerRecoveryConfirmed"] });
        action("drain-queue", "DRAIN_BACKLOG", "shared-queue", [], 2, { sharedDelayGroup: "partner", dependsOn: ["restore-flow"] });
        input.recovery.conditions.partnerRecoveryConfirmed = true;
        break;
      }
      case "s14": {
        const west = siteIds.slice(17, 20);
        issue("gateway-a", "peer_session_lost", jobs(firstEight), "job_failed", { source: "VPN監視" });
        issue("orders-table", "db_wait_chain", jobs(west), "job_failed", { source: "DB Statistics", affectedSites: west });
        good(jobs(otherSites.filter((id) => !west.includes(id))));
        action("restore-gateway", "ROLLBACK_CONFIG", "gateway-a", ["gateway-a", ...jobs(firstEight)], { low: 4, base: 11, high: 18 });
        action("resolve-lock", "PAUSE_JOBS", "orders-table", ["orders-table", ...jobs(west)], { low: 3, base: 8, high: 16 });
        break;
      }
      case "s15":
        input.topology.edges.push({ from: "service/" + first, to: "partner", kind: "connects_to", confirmed: false });
        observe("service/" + first, "request_timeout", 19, { source: "断片的なアプリログ", clockUncertaintySeconds: 75 });
        observe("db", "component_healthy", -7200, { source: "DB Monitor", severity: "INFO" });
        input.recovery.conditions.inventoryVerified = false;
        goal(["service/" + first]);
        break;
      case "s16":
        observe("ops-monitor", "process_exited", 3, { source: "ホスト側のsystemd" });
        observe("ops-monitor", "monitor_unavailable", 40, { source: "外部ハートビート", monitor: "アプリケーションログ" });
        goal(["ops-monitor"]);
        break;
      case "s17":
        symptom(jobs(firstEight), "request_timeout", "alert-window-803");
        good(jobs(otherSites));
        goal(jobs(firstEight));
        break;
      case "s18":
        observe("service/" + first, "decoder_stalled_without_exception", 10, { value: "応答データの読取が途中で停止" });
        symptom(["service/" + first], "request_timeout", "alert-window-811");
        good(["db", "dns", "auth", "vm/" + first]);
        goal(["service/" + first]);
        break;
    }
    return input;
  }

  const api = { create, presets };
  if (node) module.exports = api;
  else globalThis.IncidentScenarios = api;
})();
