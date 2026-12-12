(() => {
  "use strict";

  const symptomEvents = ["service_unavailable", "job_failed", "request_timeout", "auth_failure", "transaction_timeout", "queue_growth", "throughput_drop"];
  const infrastructure = "インフラ";
  const network = "ネットワーク・認証";
  const application = "アプリケーション・ミドルウェア";
  const data = "DB・外部システム";
  const operations = "運用";
  const faults = [];

  function fault(id, label, layer, kinds, signals, probe, action, prevention, symptoms, partial = false) {
    faults.push({ id, label, layer, kinds, signals, symptoms, probe, action, prevention, partial,
      possibleEvents: [...signals, ...symptoms], supportingEvidence: signals,
      contradictingEvidence: partial ? ["対象範囲での調査結果が正常"] : ["対象範囲での調査結果が正常", "対象の稼働確認"],
      impact: "依存関係と影響拠点の入力から算出" });
  }

  fault("CLOUD_PLATFORM", "クラウド基盤障害", infrastructure, ["Region", "Availability Zone", "Physical Host"],
    ["provider_health_degraded", "system_status_check_failed"], "cloudHealth", "FAILOVER", "基盤ヘルス通知とゾーン分散を検証", ["service_unavailable", "job_failed"]);
  fault("HOST_FAILURE", "物理ホスト障害", infrastructure, ["Physical Host"],
    ["host_unreachable", "hardware_health_failed"], "cloudHealth", "FAILOVER", "別ホストへの移行条件を検証", ["service_unavailable", "job_failed"]);
  fault("VM_STOPPED", "VM停止", infrastructure, ["VM"],
    ["instance_state_stopped", "instance_status_check_failed"], "vmHealth", "RESTART_VM", "インスタンスの稼働状態を監視", ["service_unavailable", "job_failed"]);
  fault("OS_REBOOT", "OS再起動", infrastructure, ["OS", "VM"],
    ["boot_id_changed"], "osEvents", "RESTART_APPLICATION", "予定外の再起動を監視", ["service_unavailable", "job_failed"]);
  fault("CPU_EXHAUSTION", "CPU枯渇", infrastructure, ["VM", "Container", "Physical Host"],
    ["cpu_saturated", "cpu_throttling"], "utilization", "LIMIT_REQUESTS", "CPU予約と使用率上限を負荷試験で検証", ["request_timeout", "throughput_drop"], true);
  fault("MEMORY_PRESSURE", "メモリ不足", infrastructure, ["VM", "OS", "Container"],
    ["memory_pressure"], "utilization", "LIMIT_REQUESTS", "常駐メモリとピーク時の余裕を計測", ["request_timeout", "throughput_drop"], true);
  fault("OOM_KILL", "OOM Killerによる停止", infrastructure, ["OS", "VM", "Container", "Worker"],
    ["kernel_process_killed"], "osEvents", "RESTART_WORKER", "メモリ上限とOOMの影響範囲を試験", ["job_failed", "service_unavailable", "request_timeout"], true);
  fault("DISK_FULL", "ディスク容量不足", infrastructure, ["Storage", "VM", "OS", "Container"],
    ["filesystem_no_space", "disk_usage_limit"], "diskSpace", "LIMIT_REQUESTS", "容量監視とログローテーションを確認", ["job_failed", "service_unavailable"]);
  fault("STORAGE_LATENCY", "ストレージI/O遅延", infrastructure, ["Storage", "Database", "VM"],
    ["io_latency_threshold"], "utilization", "FAILOVER", "I/O遅延とキュー深度を監視", ["request_timeout", "throughput_drop"], true);

  fault("VPN_DOWN", "VPN切断", network, ["VPN Gateway"],
    ["peer_session_lost", "tunnel_handshake_failed"], "vpnStatus", "SWITCH_ROUTE", "トンネル監視と経路切替試験", ["request_timeout", "job_failed", "service_unavailable"]);
  fault("DNS_FAILURE", "DNS名前解決失敗", network, ["DNS"],
    ["resolver_failure", "resolver_answer_changed"], "dnsLookup", "ROLLBACK_CONFIG", "複数拠点から名前解決を監視", ["request_timeout", "service_unavailable"], true);
  fault("FIREWALL_CONFIG", "Firewall設定不備", network, ["Firewall"],
    ["traffic_policy_denied"], "firewallHistory", "ROLLBACK_CONFIG", "反映前に許可経路を検証", ["request_timeout", "job_failed", "service_unavailable"], true);
  fault("ROUTE_FAILURE", "ルーティング異常", network, ["Router", "VPN Gateway", "Load Balancer"],
    ["route_unreachable", "next_hop_changed"], "tcpConnect", "SWITCH_ROUTE", "想定経路の到達性を検証", ["request_timeout", "service_unavailable"], true);
  fault("NAT_EXHAUSTION", "NATの接続枯渇", network, ["Router", "Firewall", "VPN Gateway"],
    ["nat_ports_exhausted"], "tcpConnect", "LIMIT_REQUESTS", "NATの空きポートと接続数を監視", ["request_timeout", "throughput_drop"], true);
  fault("NETWORK_LATENCY", "ネットワーク遅延", network, ["Router", "VPN Gateway", "Load Balancer"],
    ["rtt_threshold"], "tcpConnect", "SWITCH_ROUTE", "拠点別の往復時間を計測", ["request_timeout", "throughput_drop"], true);
  fault("PACKET_LOSS", "パケットロス", network, ["Router", "VPN Gateway", "Firewall"],
    ["packet_loss_threshold"], "tcpConnect", "SWITCH_ROUTE", "経路別にパケットロスを監視", ["request_timeout", "throughput_drop"], true);
  fault("CERT_EXPIRED", "TLS証明書期限切れ", network, ["Certificate"],
    ["certificate_validity_failed"], "tlsConnect", "ROLLBACK_CONFIG", "有効期限と更新後の接続を監視", ["auth_failure", "service_unavailable"]);
  fault("TOKEN_EXPIRED", "認証トークン失効", network, ["Authentication Service", "API Service"],
    ["token_refresh_failed", "token_expired_at_validation"], "apiResponse", "ROLLBACK_CONFIG", "更新結果と失効のアラートを接続試験で確認", ["auth_failure"], true);
  fault("PERMISSION_CHANGED", "権限変更", network, ["Authentication Service", "API Service", "Database"],
    ["permission_change_denied"], "configHistory", "ROLLBACK_CONFIG", "最小権限の回帰試験", ["auth_failure", "job_failed"], true);

  fault("PROCESS_STOPPED", "プロセス停止", application, ["Process", "API Service", "Container"],
    ["process_exited"], "osEvents", "RESTART_APPLICATION", "終了理由とヘルスチェックを記録", ["service_unavailable", "job_failed"]);
  fault("WORKER_STOPPED", "Worker停止", application, ["Worker"],
    ["worker_heartbeat_lost", "process_exited"], "jobHistory", "RESTART_WORKER", "Workerのハートビートと処理中断点を監視", ["job_failed", "queue_growth"]);
  fault("APPLICATION_EXCEPTION", "アプリケーション例外", application, ["API Service", "Process", "Worker"],
    ["stacktrace_new", "source_handler_exception"], "apiResponse", "RESTART_APPLICATION", "例外経路の回帰テスト", ["service_unavailable", "job_failed"], true);
  fault("MEMORY_LEAK", "メモリリーク", application, ["Process", "API Service", "Worker", "Container"],
    ["heap_growth_after_gc"], "utilization", "RESTART_APPLICATION", "長時間でのヒープ増加を計測", ["request_timeout", "service_unavailable"], true);
  fault("DEADLOCK", "処理デッドロック", application, ["Process", "API Service", "Worker"],
    ["thread_wait_cycle"], "osEvents", "RESTART_APPLICATION", "競合制御の並行実行テスト", ["request_timeout", "job_failed"], true);
  fault("BAD_CONFIG", "設定ファイル不備", application, ["API Service", "Process", "Worker", "Batch Job"],
    ["config_validation_failed"], "configHistory", "ROLLBACK_CONFIG", "設定のスキーマ検査と事前適用試験", ["service_unavailable", "job_failed"]);
  fault("DEPLOY_REGRESSION", "デプロイによる不具合", application, ["API Service", "Process", "Worker", "Batch Job"],
    ["canary_version_error", "error_rate_changed_by_version"], "deploymentHistory", "ROLLBACK_APPLICATION", "版別カナリアとロールバック互換性を検証", ["service_unavailable", "job_failed"], true);
  fault("POOL_EXHAUSTION", "コネクションプール枯渇", application, ["API Service", "Process", "Worker"],
    ["pool_checkout_timeout"], "dbConnections", "LIMIT_REQUESTS", "DBとプールの待機数を同時に監視", ["request_timeout", "throughput_drop"], true);
  fault("QUEUE_BACKLOG", "Queue滞留", application, ["Message Queue"],
    ["queue_age_threshold", "consumer_lag_increasing"], "queueDepth", "DRAIN_BACKLOG", "滞留時間と消費能力を計測", ["queue_growth", "throughput_drop"], true);

  fault("DB_DOWN", "DB停止", data, ["Database"],
    ["database_health_failed"], "dbConnections", "FAILOVER", "DBの復旧とRPOを定期検証", ["service_unavailable", "job_failed"]);
  fault("DB_CONNECTION_LIMIT", "DB接続数上限", data, ["Database"],
    ["connection_limit_reached"], "dbConnections", "LIMIT_REQUESTS", "DB接続枠を負荷試験で確認", ["service_unavailable", "request_timeout"], true);
  fault("DB_LOCK_CONTENTION", "DBロック競合", data, ["Database", "Database Table"],
    ["lock_wait_threshold", "db_wait_chain"], "dbLocks", "PAUSE_JOBS", "ロック待ちと実行計画を点検", ["job_failed", "request_timeout"], true);
  fault("TRANSACTION_ERROR", "トランザクション異常", data, ["Database", "Business Transaction", "External System"],
    ["commit_ack_missing", "transaction_aborted"], "transactionStatus", "QUERY_STATE", "コミット結果を相関IDまたは冪等キーで照会", ["transaction_timeout", "job_failed"], true);
  fault("DATA_INCONSISTENCY", "データ不整合", data, ["Database", "Database Table", "Business Transaction", "External System"],
    ["invariant_check_failed", "record_hash_mismatch"], "transactionStatus", "RECONCILE", "正本と複製間の突合テスト", ["job_failed", "transaction_timeout"], true);
  fault("EXTERNAL_API_DOWN", "外部API停止", data, ["External API", "External System"],
    ["upstream_health_failed", "server_unavailable"], "apiResponse", "FAILOVER", "接続先の稼働確認と縮退手順を検証", ["request_timeout", "service_unavailable", "job_failed"]);
  fault("EXTERNAL_RATE_LIMIT", "外部APIレート制限", data, ["External API", "External System"],
    ["quota_rejected"], "apiResponse", "LIMIT_REQUESTS", "契約上限と時間窓に沿った流量制御を検証", ["job_failed", "request_timeout", "throughput_drop"], true);
  fault("EXTERNAL_CONTRACT", "外部システムの仕様変更", data, ["External API", "External System"],
    ["response_schema_mismatch"], "apiResponse", "ROLLBACK_CONFIG", "スキーマ差分の契約テスト", ["job_failed", "service_unavailable"], true);

  fault("BATCH_DUPLICATION", "Batch処理の重複", operations, ["Batch Job", "Worker"],
    ["job_execution_overlap", "duplicate_run_key"], "jobHistory", "PAUSE_JOBS", "スケジュールと排他制御の重複テスト", ["job_failed", "queue_growth"], true);
  fault("RETRY_STORM", "リトライ集中", operations, ["Batch Job", "Worker", "API Service", "Message Queue"],
    ["retry_rate_threshold"], "jobHistory", "LIMIT_REQUESTS", "ジッターとリトライ上限を検証", ["queue_growth", "throughput_drop"], true);
  fault("JOB_DEPENDENCY", "ジョブ依存関係の異常", operations, ["Batch Job"],
    ["predecessor_missing", "dependency_cycle"], "jobHistory", "ROLLBACK_CONFIG", "ジョブ依存グラフを検査", ["job_failed"], true);
  fault("BAD_SCHEDULE", "スケジュール設定不備", operations, ["Batch Job"],
    ["trigger_window_invalid", "schedule_misfire"], "jobHistory", "ROLLBACK_CONFIG", "現地時刻とDST境界で起動時刻を確認", ["job_failed", "queue_growth"], true);
  fault("MAINTENANCE", "メンテナンスによる停止", operations, ["VM", "Database", "External API", "API Service", "Batch Job"],
    ["maintenance_window_active"], "configHistory", "QUERY_STATE", "メンテナンスと業務カレンダーを照合", ["service_unavailable", "job_failed"], true);

  const unknown = { id: "UNKNOWN_OTHER", label: "未登録または未確認の原因", layer: "未確認", kinds: [],
    signals: [], symptoms: symptomEvents, possibleEvents: symptomEvents, partial: true, probe: null,
    action: "QUERY_STATE", prevention: "不足している観測と依存関係を確認", supportingEvidence: [],
    contradictingEvidence: [], impact: "観測された範囲を表示" };

  const probeCatalog = {
    cloudHealth: ["クラウド基盤のヘルス確認", 5, "infra:read", "クラウド基盤ヘルス"],
    vmHealth: ["VM稼働状態の確認", 2, "infra:read", "クラウド基盤ヘルス"],
    osEvents: ["OSイベントの確認", 6, "infra:read", "OSイベント"],
    utilization: ["CPU・メモリ・I/O使用量の確認", 4, "infra:read", "OSメトリクス"],
    diskSpace: ["ディスク容量の確認", 3, "infra:read", "OSメトリクス"],
    dnsLookup: ["DNS名前解決の確認", 2, "network:read", "DNS診断"],
    tcpConnect: ["TCP接続と経路の確認", 3, "network:read", "ネットワーク監視"],
    tlsConnect: ["TLS接続と証明書の確認", 2, "network:read", "証明書有効期限"],
    vpnStatus: ["VPNセッション状態の確認", 2, "network:read", "ネットワーク監視"],
    firewallHistory: ["Firewall変更履歴と拒否ログの確認", 6, "network:read", "構成変更履歴"],
    apiResponse: ["API応答・エラー分布の確認", 4, "application:read", "分散トレース"],
    dbConnections: ["DB接続数と待機数の確認", 4, "database:read", "DBメトリクス"],
    dbLocks: ["DBのロック待ちの確認", 4, "database:read", "DBメトリクス"],
    queueDepth: ["Queueの滞留数と経過時間の確認", 3, "application:read", "ジョブ実行状態"],
    jobHistory: ["ジョブとWorkerの実行履歴確認", 4, "application:read", "ジョブ実行状態"],
    deploymentHistory: ["デプロイ履歴と版別エラーの確認", 5, "application:read", "構成変更履歴"],
    configHistory: ["設定変更履歴の確認", 5, "application:read", "構成変更履歴"],
    transactionStatus: ["連携先のコミット状態を照会", 5, "target:read", "トランザクション状態"],
    monitorStatus: ["監視経路のハートビート確認", 3, "infra:read", "監視の稼働確認"],
  };

  const metricSignals = { cpu_sample: "cpu_saturated", memory_sample: "memory_pressure", disk_usage_sample: "disk_usage_limit",
    io_latency_sample: "io_latency_threshold", rtt_sample: "rtt_threshold", packet_loss_sample: "packet_loss_threshold",
    db_lock_wait_sample: "lock_wait_threshold", queue_age_sample: "queue_age_threshold" };
  const api = { faults, unknown, probeCatalog, symptomEvents, metricSignals };
  if (typeof module === "object") module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).catalog = api;
})();
