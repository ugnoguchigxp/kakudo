(() => {
  "use strict";

  const record = (value) => value != null && typeof value === "object" && !Array.isArray(value);
  const text = (value) => typeof value === "string" && value.length > 0;
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  const number = (value) => Number.isFinite(value) && value >= 0;
  const timestamp = (value) => text(value) && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
  const strings = (value) => Array.isArray(value) && value.every(text);
  const counters = (value) => record(value) && Object.values(value).every(count);
  const distribution = (value) => record(value) && count(value.samples)
    && (value.samples === 0 ? value.p50_seconds === null && value.p90_seconds === null
      : number(value.p50_seconds) && number(value.p90_seconds) && value.p50_seconds <= value.p90_seconds);

  function validate(report) {
    if (!record(report) || report.schema_version !== "kakudo.process-mining.v1") {
      throw new Error("Kakudoの業務プロセス分析JSONを選んでください。");
    }
    const fail = () => { throw new Error("分析JSONの項目、参照先、または集計結果に不整合があります。"); };
    const { period, summary, inputs, approval_rule: rule, stages, flow, cases, issues, activities } = report;
    if (!text(report.name) || !text(report.run_id) || !text(report.timezone)
      || !record(period) || !timestamp(period.start) || !timestamp(period.end)
      || !record(summary) || !counters(summary.states) || !counters(summary.deadlines) || !counters(summary.approvals)
      || !count(summary.orders) || !count(summary.input_events) || !count(summary.accepted_events) || !distribution(summary.lead_time)
      || !record(inputs) || !Object.hasOwn(inputs, "orders") || !record(activities) || !Object.values(activities).every(text)
      || !record(rule) || !text(rule.version) || !count(rule.min_amount_jpy)
      || !Array.isArray(cases) || summary.orders !== cases.length || !Array.isArray(stages) || !Array.isArray(issues)
      || !record(flow) || !count(flow.observed_orders) || !counters(flow.excluded)
      || !Array.isArray(flow.variants) || !Array.isArray(flow.transitions)) fail();

    new Intl.DateTimeFormat("ja-JP", { timeZone: report.timezone });
    for (const input of Object.values(inputs)) {
      if (!record(input) || !text(input.file) || !text(input.label) || !counters(input.counts)
        || (input.coverage !== null && (!record(input.coverage) || !timestamp(input.coverage.start) || !timestamp(input.coverage.end)))) fail();
    }
    const caseById = new Map();
    const activity = (key) => text(key) && Object.hasOwn(activities, key);
    const row = (ref) => record(ref) && text(ref.source) && Object.hasOwn(inputs, ref.source) && count(ref.line);
    for (const item of cases) {
      if (!record(item) || !text(item.id) || caseById.has(item.id) || !arrayEvents(item.events, row, activity)
        || !row(item.order_row) || !timestamp(item.received_at)
        || (item.amount_jpy !== null && !count(item.amount_jpy))
        || (item.lead_seconds !== null && !number(item.lead_seconds))
        || ![item.promised_ship_at, item.terminal_at].every((time) => time === null || timestamp(time))
        || !text(item.deadline) || !text(item.deadline_reason) || !text(item.state) || !record(item.stages)
        || !record(item.approval) || !text(item.approval.status) || !text(item.approval.reason) || !strings(item.approval.event_keys)
        || (item.route === null ? !text(item.route_reason)
          : !Array.isArray(item.route) || item.route.length < 2 || !item.route.every(activity))) fail();
      const eventKeys = new Set(item.events.map((event) => event.key));
      const evidence = (keys) => strings(keys) && keys.every((key) => eventKeys.has(key));
      if (eventKeys.size !== item.events.length || !evidence(item.approval.event_keys)) fail();
      for (const intervals of Object.values(item.stages)) {
        if (!Array.isArray(intervals) || !intervals.every((interval) => record(interval) && text(interval.status)
          && evidence(interval.event_keys)
          && [interval.seconds, interval.work_seconds, interval.elapsed_seconds].every((value) => value === null || number(value)))) fail();
      }
      caseById.set(item.id, item);
    }
    const members = (ids) => strings(ids) && new Set(ids).size === ids.length && ids.every((id) => caseById.has(id));
    const stageIds = new Set();
    for (const stage of stages) {
      if (!record(stage) || !text(stage.id) || stageIds.has(stage.id) || !text(stage.label) || !activity(stage.start) || !activity(stage.end)
        || !members(stage.order_ids) || !count(stage.late_orders) || !count(stage.deadline_known)
        || !count(stage.measured_orders) || !distribution(stage.duration)) fail();
      stageIds.add(stage.id);
    }
    if (!flow.variants.every((variant) => record(variant) && Array.isArray(variant.activities) && variant.activities.every(activity)
      && members(variant.order_ids))
      || !flow.transitions.every((edge) => record(edge) && activity(edge.from) && activity(edge.to) && count(edge.orders) && count(edge.occurrences))
      || !issues.every((issue) => record(issue) && row(issue.row) && text(issue.code)
        && (issue.order_id === null || text(issue.order_id)))
      || !matchesCaseSummary(cases, summary, flow)
      || !matchesStageMembership(caseById, stages) || !matchesRouteMembership(caseById, flow)) fail();
    return report;
  }

  function matchesCounts(counts, values) {
    const totals = new Map();
    for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1);
    const nonempty = Object.entries(counts).filter(([, total]) => total > 0);
    return nonempty.length === totals.size && nonempty.every(([value, total]) => totals.get(value) === total);
  }

  function matchesCaseSummary(cases, summary, flow) {
    const events = cases.reduce((total, item) => total + item.events.length, 0);
    return summary.accepted_events === events && summary.input_events >= events
      && summary.lead_time.samples === cases.filter((item) => item.lead_seconds !== null).length
      && matchesCounts(summary.states, cases.map((item) => item.state))
      && matchesCounts(summary.deadlines, cases.map((item) => item.deadline))
      && matchesCounts(summary.approvals, cases.map((item) => item.approval.status))
      && matchesCounts(flow.excluded, cases.filter((item) => item.route === null).map((item) => item.route_reason));
  }

  function matchesStageMembership(caseById, stages) {
    const groups = new Map(stages.map((stage) => [
      stage.id, { orders: new Set(), deadlineKnown: 0, late: 0, measured: 0, samples: 0 },
    ]));
    for (const item of caseById.values()) {
      for (const [key, intervals] of Object.entries(item.stages)) {
        const group = groups.get(key);
        if (!group || !intervals.length) return false;
        group.orders.add(item.id);
        group.deadlineKnown += Number(item.deadline === "late" || item.deadline === "on_time");
        group.late += Number(item.deadline === "late");
        const samples = intervals.filter((interval) => interval.seconds !== null).length;
        group.measured += Number(samples > 0);
        group.samples += samples;
      }
    }
    return stages.every((stage) => {
      const group = groups.get(stage.id);
      return stage.order_ids.length === group.orders.size && stage.order_ids.every((id) => group.orders.has(id))
        && stage.deadline_known === group.deadlineKnown && stage.late_orders === group.late
        && stage.measured_orders === group.measured && stage.duration.samples === group.samples;
    });
  }

  function matchesRouteMembership(caseById, flow) {
    const grouped = new Set();
    const paths = new Set();
    for (const variant of flow.variants) {
      const path = JSON.stringify(variant.activities);
      if (paths.has(path) || !variant.order_ids.length) return false;
      paths.add(path);
      for (const id of variant.order_ids) {
        const route = caseById.get(id).route;
        if (grouped.has(id) || route === null || route.length !== variant.activities.length
          || route.some((activity, index) => activity !== variant.activities[index])) return false;
        grouped.add(id);
      }
    }
    if (grouped.size !== flow.observed_orders) return false;
    return Array.from(caseById.values()).every((item) => item.route === null || grouped.has(item.id));
  }

  function arrayEvents(events, row, activity) {
    return Array.isArray(events) && events.every((event) => record(event) && text(event.key) && text(event.id)
      && activity(event.activity) && timestamp(event.occurred_at) && row(event.row) && text(event.original_time));
  }

  const labels = {
    deadlines: { late: "期限超過", on_time: "期限内", pending: "期限前", unknown: "期限の判定保留", excluded: "期限の判定対象外" },
    approvals: { violation: "逸脱", unknown: "判定保留", compliant: "適合", not_required: "承認不要", pending: "出荷待ち", excluded: "対象外" },
    reasons: {
      excluded: "対象範囲外", cancelled: "取消", open: "未出荷", unknown: "出荷状態が未確定",
      receipt_records_uncertain: "受注記録が不足または不一致", milestone_order_uncertain: "工程の先後関係が未確定",
      milestone_coverage_incomplete: "元ログの取得範囲が不足",
      shipment_scope_single: "分納なし", shipment_scope_split: "分納あり", shipment_scope_unknown: "分納の有無が不明",
      multiple_shipments: "複数の出荷確定を観測", shipping_records_uncertain: "出荷記録が不正または衝突",
      terminal_before_receipt: "受注より前の出荷・取消を観測", shipping_cancellation_order: "出荷と取消の先後を確認できない",
      terminal_coverage_incomplete: "出荷・取消ログの取得範囲が不足", cancellation_confirmed: "受注取消を確認",
      missing_deadline: "出荷期限の記録がない", deadline_not_elapsed: "観測終了時点で期限前",
      open_after_deadline: "観測終了時点で未出荷", shipped_after_deadline: "出荷確定が期限後", shipped_by_deadline: "期限内の出荷確定",
      rule_version_unavailable: "受注時点に適用するルール版がない", missing_order_amount: "受注金額の記録がない",
      below_threshold: "受注金額が基準未満", awaiting_shipment: "出荷確定待ち",
      approved_before_shipping: "有効な承認が出荷より前", approval_shipping_order: "承認と出荷の先後を確認できない",
      approval_before_receipt: "受注より前の承認を観測", approval_records_uncertain: "承認記録が不正または衝突",
      no_approval_before_shipping: "取得済みの承認履歴に出荷前の承認がない",
      approval_coverage_incomplete: "出荷前の承認履歴の取得範囲が不足",
      missing_instance: "工程の実行IDがない", missing_start: "区間の開始記録がない",
      missing_end: "区間の終了記録がない", multiple_boundaries: "開始または終了の候補が複数",
      uncertain_interval: "順序または元記録を確認できない",
      conflicting: "同じIDに異なる内容", invalid: "不正な入力行",
    },
  };

  const displayLabel = (group, value) => Object.hasOwn(labels[group], value) ? labels[group][value] : value;

  function duration(seconds) {
    if (seconds == null) return "—";
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    const rest = seconds % 60;
    const secondsText = KakudoFormat.locale(rest, { maximumFractionDigits: 7 });
    return (hours ? hours + "時間" : "") + (minutes ? minutes + "分" : "") + (rest || !seconds ? secondsText + "秒" : "");
  }

  globalThis.KakudoMiningReport = { validate, displayLabel, duration };
})();
