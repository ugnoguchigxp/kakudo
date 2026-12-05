"use strict";
/* 合成シナリオ A–F。特定構成が常に有利にはならないよう設計した。
   数値は全て合成値。実測値がない項目は unknowns / freshnessSec: null で明示する。 */
(function () {
  const U = () => ({
    users: { low: 0.8, base: 1, high: 1.5 }, queryFreq: { low: 0.7, base: 1, high: 1.6 },
    growth: { low: 0.8, base: 1, high: 1.4 }, cpuPerQuery: { low: 0.7, base: 1, high: 1.8 },
    compression: { low: 0.3, base: 0.5, high: 0.9 }, cacheHit: { low: 0.5, base: 0.7, high: 0.9 },
    syncLag: { low: 0.8, base: 1, high: 2.5 },
  });
  const ds = (id, table, meaning, o) => ({ id, table, meaning, records: 0, bytesPerRecord: 1000, dailyGrowthGB: 0, updatePerDay: 0, deletePerDay: 0, retentionDays: 365, replicable: true, archivable: true, sensitivity: "normal", ...o });
  const q = (id, purpose, o) => ({ id, purpose, tables: [], operation: "SELECT", joins: 0, groupBy: false, scanRecords: 0, execPerDay: 100, freshnessSec: 86400, consistency: "eventual", preAggregatable: false, granularity: "detail", transactionDependent: false, ...o });

  const scenarios = [
    {
      id: "G", name: "サンプル: 成長した販売管理システム（現実的な課題）",
      profile: {
        name: "ダミーサンプル: 販売管理システムのデータ基盤課題", source: "synthetic", users: 1200, budgetMonthly: 6000, liveCapacityCpuSecPerDay: 6000,
        datasets: [
          ds("D1", "products", "商品マスター", { kind: "master", records: 30000, currentGB: 0.06, dailyGrowthGB: 0.0002 }),
          ds("D2", "orders", "受注（処理中の取引）", { kind: "transaction_active", records: 800000, currentGB: 1.6, dailyGrowthGB: 0.06, updatePerDay: 30000 }),
          ds("D3", "order_history", "完了済み受注履歴（5年分が蓄積）", { records: 400000000, bytesPerRecord: 1000, currentGB: 400, dailyGrowthGB: 1.2, retentionDays: 1825 }),
          ds("D4", "inventory", "在庫（現在の業務状態）", { kind: "current_state", records: 120000, currentGB: 0.24, dailyGrowthGB: 0.005, updatePerDay: 80000 }),
          ds("D5", "audit_log", "監査ログ（7年保存）", { records: 800000000, bytesPerRecord: 500, currentGB: 400, dailyGrowthGB: 0.8, retentionDays: 2555 }),
        ],
        queries: [
          q("Q1", "受注登録", { operation: "INSERT", tables: ["orders"], execPerDay: 30000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "在庫引当のための在庫確認", { tables: ["inventory", "orders"], execPerDay: 25000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong", transactionDependent: true }),
          q("Q3", "商品参照", { tables: ["products"], execPerDay: 60000, cpuSecPerExec: 0.005, freshnessSec: 3600 }),
          q("Q4", "日別売上集計（業務時間帯に実行され受注処理を圧迫）", { tables: ["order_history"], groupBy: true, scanRecords: 60000000, readGBPerExec: 6, execPerDay: 96, cpuSecPerExec: 30, preAggregatable: true, granularity: "aggregate", freshnessSec: 3600 }),
          q("Q5", "経営ダッシュボード", { tables: ["order_history"], groupBy: true, scanRecords: 60000000, readGBPerExec: 5, execPerDay: 400, cpuSecPerExec: 12, preAggregatable: true, granularity: "aggregate", freshnessSec: 1800 }),
          q("Q6", "拠点別売上ダッシュボード", { tables: ["order_history"], groupBy: true, scanRecords: 40000000, readGBPerExec: 4, execPerDay: 400, cpuSecPerExec: 10, preAggregatable: true, granularity: "aggregate", freshnessSec: 1800 }),
          q("Q7", "過去取引の明細検索（問い合わせ対応）", { tables: ["order_history"], scanRecords: 5000000, readGBPerExec: 1, execPerDay: 300, cpuSecPerExec: 3, freshnessSec: 86400 }),
          q("Q8", "監査検索", { tables: ["audit_log"], scanRecords: 10000000, readGBPerExec: 2, execPerDay: 10, cpuSecPerExec: 4, freshnessSec: 604800 }),
          q("Q9", "月次売上レポート", { tables: ["order_history"], groupBy: true, scanRecords: 80000000, readGBPerExec: 8, execPerDay: 30, cpuSecPerExec: 20, preAggregatable: true, granularity: "aggregate", freshnessSec: 86400 }),
          q("Q10", "顧客別売上集計（利用は月数回）", { tables: ["order_history"], groupBy: true, scanRecords: 50000000, readGBPerExec: 5, execPerDay: 3, cpuSecPerExec: 10, preAggregatable: true, granularity: "aggregate", freshnessSec: 86400 }),
        ],
        martCandidates: [
          { id: "M1", name: "日別売上", type: "materialized", queries: ["Q4", "Q9"], storageGB: 0.73, refreshPerDay: 24, refreshCpuSec: 120 },
          { id: "M2", name: "拠点別売上・経営KPI", type: "materialized", queries: ["Q5", "Q6"], storageGB: 1.2, refreshPerDay: 48, refreshCpuSec: 150 },
          { id: "M3", name: "顧客別売上（低頻度）", type: "materialized", queries: ["Q10"], storageGB: 0.4, refreshPerDay: 24, refreshCpuSec: 120 },
        ],
        uncertainty: U(),
        assumptions: [
          "課題設定（ダミー）: 受注履歴が5年分・約400GBまで肥大化し、日別集計と経営ダッシュボードが業務時間帯の受注処理を圧迫している",
          "在庫引当は最新の在庫を参照しなければならず、古い複製へは移せない",
          "監査ログは7年保存が必要で、参照は稀",
          "クエリあたりCPU・頻度は合成仮定であり実測ではない",
        ],
        unknowns: ["実測のクエリ頻度とCPUは未取得（合成値）", "ダッシュボードの鮮度要求（30分）は業務確認待ち"],
      },
    },
    {
      id: "A", name: "A: 小規模業務システム",
      profile: {
        name: "合成シナリオA: 小規模業務システム", source: "synthetic", users: 50, budgetMonthly: 800,
        datasets: [
          ds("D1", "items", "商品マスター", { kind: "master", records: 5000, currentGB: 0.01, dailyGrowthGB: 0.0001 }),
          ds("D2", "orders", "受注（現在の業務状態）", { kind: "current_state", records: 20000, currentGB: 0.04, dailyGrowthGB: 0.001, updatePerDay: 300 }),
          ds("D3", "order_history", "完了済み受注履歴", { records: 100000, currentGB: 0.2, dailyGrowthGB: 0.001, retentionDays: 730 }),
          ds("D4", "app_log", "アプリケーションログ", { records: 1000000, currentGB: 0.5, dailyGrowthGB: 0.005, retentionDays: 180 }),
        ],
        queries: [
          q("Q1", "受注登録", { operation: "INSERT", tables: ["orders"], execPerDay: 300, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "在庫引当のための在庫確認", { tables: ["orders", "items"], execPerDay: 300, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong", transactionDependent: true }),
          q("Q3", "商品参照", { tables: ["items"], execPerDay: 2000, cpuSecPerExec: 0.005, freshnessSec: 3600 }),
          q("Q4", "月次売上レポート", { tables: ["order_history"], groupBy: true, scanRecords: 100000, execPerDay: 1, cpuSecPerExec: 2, preAggregatable: true, granularity: "aggregate" }),
        ],
        martCandidates: [
          { id: "M1", name: "月別売上", type: "materialized", queries: ["Q4"], storageGB: 0.01, refreshPerDay: 1, refreshCpuSec: 20 },
        ],
        uncertainty: U(),
        assumptions: ["クエリあたりCPUは合成仮定", "単価は合成単価"],
        unknowns: ["実測のクエリ頻度は未取得（合成値）"],
      },
    },
    {
      id: "B", name: "B: 成長する販売管理システム",
      profile: {
        name: "合成シナリオB: 成長する販売管理", source: "synthetic", users: 800, budgetMonthly: 3000, liveCapacityCpuSecPerDay: 2000,
        datasets: [
          ds("D1", "stores", "店舗マスター", { kind: "master", records: 100, currentGB: 0.001 }),
          ds("D2", "orders", "受注（更新される取引）", { kind: "transaction_active", records: 500000, currentGB: 1, dailyGrowthGB: 0.05, updatePerDay: 20000 }),
          ds("D3", "order_history", "完了済み取引履歴", { records: 365000000, bytesPerRecord: 1000, currentGB: 365, dailyGrowthGB: 1, retentionDays: 1095 }),
          ds("D4", "audit_log", "監査データ", { records: 50000000, currentGB: 25, dailyGrowthGB: 0.1, retentionDays: 2555 }),
        ],
        queries: [
          q("Q1", "受注確定", { operation: "UPDATE", tables: ["orders"], execPerDay: 10000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "在庫引当の在庫確認", { tables: ["orders"], execPerDay: 8000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong", transactionDependent: true }),
          q("Q3", "日別売上集計", { tables: ["order_history"], groupBy: true, scanRecords: 50000000, readGBPerExec: 5, execPerDay: 50, cpuSecPerExec: 30, preAggregatable: true, granularity: "aggregate" }),
          q("Q4", "過去取引の明細検索", { tables: ["order_history"], scanRecords: 5000000, readGBPerExec: 1, execPerDay: 200, cpuSecPerExec: 5 }),
          q("Q5", "監査検索", { tables: ["audit_log"], scanRecords: 1000000, execPerDay: 5, cpuSecPerExec: 2, freshnessSec: 604800 }),
        ],
        martCandidates: [
          { id: "M1", name: "日別売上", type: "materialized", queries: ["Q3"], storageGB: 0.73, refreshPerDay: 24, refreshCpuSec: 100 },
        ],
        uncertainty: U(),
        assumptions: ["履歴は1日100万件・1件1,000バイトで増加する合成仮定"],
        unknowns: ["過去データの実参照頻度は未確認"],
      },
    },
    {
      id: "C", name: "C: 大規模ダッシュボード",
      profile: {
        name: "合成シナリオC: 大規模ダッシュボード", source: "synthetic", users: 5000, budgetMonthly: 5000, liveCapacityCpuSecPerDay: 5000,
        datasets: [
          ds("D1", "sales", "売上取引", { kind: "transaction_active", records: 10000000, currentGB: 20, dailyGrowthGB: 0.5, updatePerDay: 50000 }),
          ds("D2", "sales_history", "売上履歴", { records: 365000000, currentGB: 365, dailyGrowthGB: 1, retentionDays: 730 }),
        ],
        queries: [
          q("Q1", "売上登録", { operation: "INSERT", tables: ["sales"], execPerDay: 20000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "経営ダッシュボード集計", { tables: ["sales_history"], groupBy: true, scanRecords: 100000000, readGBPerExec: 3, execPerDay: 1000, cpuSecPerExec: 5, preAggregatable: true, granularity: "aggregate", freshnessSec: 3600 }),
          q("Q3", "店舗別売上ダッシュボード", { tables: ["sales_history"], groupBy: true, scanRecords: 50000000, readGBPerExec: 2, execPerDay: 800, cpuSecPerExec: 4, preAggregatable: true, granularity: "aggregate", freshnessSec: 3600 }),
        ],
        martCandidates: [
          { id: "M1", name: "日別・店舗別売上", type: "materialized", queries: ["Q2", "Q3"], storageGB: 0.73, refreshPerDay: 24, refreshCpuSec: 100 },
          { id: "M2", name: "売上参照View（事前計算なし）", type: "view", queries: ["Q2"], storageGB: 0, refreshPerDay: 0, refreshCpuSec: 0 },
        ],
        uncertainty: U(),
        assumptions: ["集計データは全店舗100×カテゴリ100×日別、1件200バイトの合成仮定"],
        unknowns: [],
      },
    },
    {
      id: "D", name: "D: 高鮮度の業務監視",
      profile: {
        name: "合成シナリオD: 高鮮度業務監視", source: "synthetic", users: 300, budgetMonthly: 4000, liveCapacityCpuSecPerDay: 1000,
        datasets: [
          ds("D1", "inventory", "在庫（現在の業務状態）", { kind: "current_state", records: 100000, currentGB: 0.2, dailyGrowthGB: 0.01, updatePerDay: 100000 }),
          ds("D2", "events", "時系列イベント", { kind: "timeseries", records: 100000000, currentGB: 100, dailyGrowthGB: 2, retentionDays: 365 }),
        ],
        queries: [
          q("Q1", "在庫引当", { tables: ["inventory"], execPerDay: 20000, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong", transactionDependent: true }),
          q("Q2", "業務監視ダッシュボード", { tables: ["events"], groupBy: true, scanRecords: 10000000, execPerDay: 500, cpuSecPerExec: 3, preAggregatable: true, granularity: "aggregate", freshnessSec: 30 }),
          q("Q3", "異常イベント検索", { tables: ["events"], scanRecords: 5000000, execPerDay: 100, cpuSecPerExec: 2, freshnessSec: 60 }),
        ],
        martCandidates: [
          { id: "M1", name: "分単位稼働状況", type: "materialized", queries: ["Q2"], storageGB: 0.05, refreshPerDay: 1440, refreshCpuSec: 5 },
        ],
        uncertainty: U(),
        assumptions: ["監視鮮度要求は30秒（業務要件として入力）"],
        unknowns: ["CDCの実遅延分布は未計測"],
      },
    },
    {
      id: "E", name: "E: ログ・監査データの長期保存",
      profile: {
        name: "合成シナリオE: ログ・監査長期保存", source: "synthetic", users: 100, budgetMonthly: 2500,
        datasets: [
          ds("D1", "orders", "受注", { kind: "transaction_active", records: 100000, currentGB: 0.2, dailyGrowthGB: 0.01, updatePerDay: 2000 }),
          ds("D2", "audit_log", "監査ログ", { records: 6000000000, bytesPerRecord: 500, currentGB: 3000, dailyGrowthGB: 5, retentionDays: 2555, updatePerDay: 0 }),
        ],
        queries: [
          q("Q1", "監査ログ書込み", { operation: "INSERT", tables: ["audit_log"], execPerDay: 1000000, cpuSecPerExec: 0.002, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "監査検索（低頻度）", { tables: ["audit_log"], scanRecords: 10000000, execPerDay: 2, cpuSecPerExec: 3, freshnessSec: 604800 }),
          q("Q3", "受注参照", { tables: ["orders"], execPerDay: 5000, cpuSecPerExec: 0.005, freshnessSec: 3600 }),
        ],
        martCandidates: [],
        uncertainty: U(),
        assumptions: ["監査保存期間7年は入力値"],
        unknowns: ["監査検索の将来頻度は未確認"],
      },
    },
    {
      id: "F", name: "F: 過剰なデータ基盤",
      profile: {
        name: "合成シナリオF: 過剰なデータ基盤", source: "synthetic", users: 80, budgetMonthly: 1500,
        datasets: [
          ds("D1", "orders", "受注", { kind: "transaction_active", records: 50000, currentGB: 0.1, dailyGrowthGB: 0.002, updatePerDay: 500 }),
          ds("D2", "order_history", "受注履歴", { records: 500000, currentGB: 0.5, dailyGrowthGB: 0.002, retentionDays: 730 }),
        ],
        queries: [
          q("Q1", "受注登録", { operation: "INSERT", tables: ["orders"], execPerDay: 500, cpuSecPerExec: 0.01, freshnessSec: 0, consistency: "strong" }),
          q("Q2", "月別売上集計", { tables: ["order_history"], groupBy: true, scanRecords: 500000, execPerDay: 2, cpuSecPerExec: 5, preAggregatable: true, granularity: "aggregate" }),
          q("Q3", "顧客別集計", { tables: ["order_history"], groupBy: true, scanRecords: 500000, execPerDay: 1, cpuSecPerExec: 4, preAggregatable: true, granularity: "aggregate" }),
          q("Q4", "カテゴリ別集計", { tables: ["order_history"], groupBy: true, scanRecords: 500000, execPerDay: 1, cpuSecPerExec: 4, preAggregatable: true, granularity: "aggregate" }),
        ],
        martCandidates: [
          { id: "M1", name: "月別売上", type: "materialized", queries: ["Q2"], storageGB: 0.05, refreshPerDay: 24, refreshCpuSec: 100 },
          { id: "M2", name: "顧客別売上", type: "materialized", queries: ["Q3"], storageGB: 0.05, refreshPerDay: 24, refreshCpuSec: 100 },
          { id: "M3", name: "カテゴリ別売上", type: "materialized", queries: ["Q4"], storageGB: 0.05, refreshPerDay: 24, refreshCpuSec: 100 },
        ],
        uncertainty: U(),
        assumptions: ["低頻度Martの便益が更新費用を下回る合成ケース"],
        unknowns: [],
      },
    },
  ];
  const api = { scenarios };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.DataArchScenarios = api;
})();
