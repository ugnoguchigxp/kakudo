(() => {
  "use strict";

  const node = typeof module === "object";
  const { identifier, requireThat, unique } = node ? require("./topology.js") : globalThis.Kakudo.incident.topology;
  const { trusted, utc } = node ? require("./observations.js") : globalThis.Kakudo.incident.observations;

  const states = ["NOT_STARTED", "RUNNING", "COMMITTED", "FAILED_NO_EFFECT", "FAILED_PARTIAL", "UNKNOWN_OUTCOME",
    "COMPENSATED", "RECONCILED", "RETRY_PENDING", "MANUAL_REVIEW"];
  const types = ["JOB", "TRANSACTION", "DATA"];

  function originalQuiesced(item) {
    return item.fencingVerified === true || (item.originalStopped === true && item.lateRequestsDrained === true);
  }

  function replayGuards(item) {
    const missing = [];
    if (!originalQuiesced(item)) missing.push("元処理と遅延リクエストの停止、またはフェンシングを確認");
    if (!(item.idempotencyVerified === true && identifier(item.idempotencyKey)) && item.exclusiveReplayVerified !== true) {
      missing.push("検証済みの冪等キー、または一度だけ実行できる排他条件を確認");
    }
    if (item.invariantsVerified !== true) missing.push("業務上の不変条件を確認");
    if (item.replayInputsVerified !== true) missing.push("正本・チェックポイント・再処理入力を確認");
    return missing;
  }

  function checkEvidence(item, observations, asOf, maxAgeMinutes) {
    const checks = (item.statusChecks ?? []).map((check) => ({
      ...check, reference: check.id, observed: false,
    }));
    for (const event of observations) {
      if (event.eventType !== "transaction_status" || event.transactionId !== item.id || !trusted(event) ||
        (item.componentId && event.componentId !== item.componentId)) continue;
      checks.push({ ...event.value, transactionId: event.transactionId, checkedAt: event.occurredAt,
        reference: event.id, reliability: event.reliability, observed: trusted(event) });
    }
    const valid = new Map();
    for (const check of checks) {
      if (!check || !identifier(check.reference) || !identifier(check.transactionId) ||
        check.authoritative !== true || check.side !== "target" || !["COMMITTED", "NOT_STARTED", "FAILED_NO_EFFECT"].includes(check.state) ||
        check.transactionId !== item.id || !Number.isFinite(check.reliability) || check.reliability < 0.8 || check.reliability > 1) continue;
      if (check.idempotencyKey != null && check.idempotencyKey !== item.idempotencyKey) continue;
      if (!check.observed) {
        if (!check.checkedAt) continue;
        const at = utc(check.checkedAt);
        if (at > asOf || asOf - at > maxAgeMinutes * 60000) continue;
      }
      valid.set(check.reference, check);
    }
    const statuses = unique([...valid.values()].map(({ state }) => state === "FAILED_NO_EFFECT" ? "NOT_STARTED" : state));
    const conflict = statuses.length > 1 || (item.state === "COMMITTED" && item.stateVerified === true && statuses.includes("NOT_STARTED"));
    return { state: conflict ? null : statuses[0] ?? null, conflict, references: [...valid.keys()] };
  }

  function remainingScope(item) {
    const expected = item.expectedUnits, done = item.committedUnits, missing = item.missingUnits;
    if (item.segmentReplayVerified !== true || !Array.isArray(expected) || !Array.isArray(done) ||
      !Array.isArray(missing) || !missing.length || !done.length) return null;
    const total = new Set(expected);
    const distinct = new Set([...done, ...missing]);
    return [...distinct].every(identifier) && total.size === expected.length && distinct.size === expected.length &&
      done.length + missing.length === expected.length && [...distinct].every((id) => total.has(id)) ? missing.slice() : null;
  }

  function classify(item, checks) {
    const state = item.state;
    if (checks.conflict) return { decision: "hold", reason: "コミット証拠が矛盾しています。連携先の正本を突合してください。" };
    const committed = checks.state === "COMMITTED" || (state === "COMMITTED" && item.stateVerified === true) ||
      (state === "RECONCILED" && item.stateVerified === true && item.reconciledState === "COMMITTED");
    if (committed && item.invariantsVerified === true) return { decision: "skip", reason: "コミットと業務上の不変条件を確認済み" };
    if (committed) return { decision: "hold", reason: "コミット済みの処理は業務上の不変条件を確認します。" };
    if (state === "MANUAL_REVIEW") return { decision: "hold", reason: "担当者による確認が必要です。" };
    if (state === "COMPENSATED" && item.stateVerified === true && item.goalAllowsCompensation === true && item.invariantsVerified === true) {
      return { decision: "skip", reason: "補償後の業務状態が目標を満たすことを確認済み" };
    }
    const partial = state === "FAILED_PARTIAL";
    const scope = partial && item.stateVerified === true ? remainingScope(item) : null;
    if (partial && (!scope || checks.state === "NOT_STARTED")) {
      return { decision: "hold", reason: "部分コミットの範囲を突合し、残りの処理または補償を検討します。" };
    }
    const notStarted = checks.state === "NOT_STARTED" || (item.stateVerified === true &&
      (["NOT_STARTED", "FAILED_NO_EFFECT"].includes(state) || (state === "RECONCILED" && item.reconciledState === "NOT_STARTED")));
    if (!notStarted && !scope) return { decision: "hold", reason: "連携先のコミット結果と元処理の状態を確認します。" };
    const missing = replayGuards(item);
    if (missing.length) return { decision: "hold", reason: missing.join("。") + "。" };
    return { decision: "replay", scope, reason: scope ? "検証済みの不足部分だけを再処理" : "未処理または副作用なしを確認済み" };
  }

  function resolveDependencies(decisions) {
    const done = new Set([...decisions.values()].filter((row) => row.decision === "skip").map(({ id }) => id));
    const ready = [];
    const children = new Map();
    const pending = new Map();
    const queue = [];
    for (const row of decisions.values()) {
      if (row.decision !== "replay") continue;
      const waits = row.dependsOn.filter((id) => !done.has(id));
      pending.set(row.id, waits.length);
      if (!waits.length) queue.push(row.id);
      for (const id of waits) {
        if (!children.has(id)) children.set(id, []);
        children.get(id).push(row.id);
      }
    }
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index];
      ready.push(decisions.get(id));
      for (const child of children.get(id) ?? []) {
        const remaining = pending.get(child) - 1;
        pending.set(child, remaining);
        if (remaining === 0) queue.push(child);
      }
    }
    for (const [id, count] of pending) {
      if (!count) continue;
      const row = decisions.get(id);
      row.decision = "hold";
      row.reason = "前提処理の確認待ち、または処理依存関係に循環があります。";
    }
    return ready;
  }

  function assess(items, observations, graph, asOf, options = {}) {
    requireThat(items == null || Array.isArray(items), "transactions を配列で指定してください。");
    const decisions = new Map();
    const checks = new Set();
    const checkpoints = new Map();
    const jobRecords = new Map();
    const eventsByRecord = new Map();
    for (const event of observations) {
      if (event.eventType !== "transaction_status") continue;
      if (!eventsByRecord.has(event.transactionId)) eventsByRecord.set(event.transactionId, []);
      eventsByRecord.get(event.transactionId).push(event);
    }
    for (const item of items ?? []) {
      const type = item?.type ?? "TRANSACTION";
      requireThat(item && identifier(item.id) && !decisions.has(item.id) && states.includes(item.state) && types.includes(type),
        "処理IDの重複、または処理状態・種別の指定を確認してください。");
      requireThat(item.statusChecks == null || Array.isArray(item.statusChecks), "statusChecks を配列で指定してください。");
      requireThat(item.dependsOn == null || Array.isArray(item.dependsOn) && item.dependsOn.every(identifier),
        "処理の dependsOn は処理IDの配列で指定してください。");
      requireThat(item.componentId == null || graph.nodes.has(item.componentId), "処理の componentId が構成にありません。");
      requireThat(item.jobId == null || graph.nodes.get(item.jobId)?.kind === "Batch Job", "処理の jobId が構成にありません。");
      const evidence = checkEvidence(item, eventsByRecord.get(item.id) ?? [], asOf, options.maxAgeMinutes ?? 60);
      evidence.references.forEach((id) => checks.add(item.id + "/" + id));
      const decision = classify(item, evidence);
      const trace = Object.fromEntries(["idempotencyKey", "correlationId", "sourceState", "targetState", "outbox", "inbox",
        "checkpoint", "offset", "watermark", "acknowledged", "processedIds"].filter((key) => item[key] != null).map((key) => [key, item[key]]));
      const jobId = item.jobId ?? (type === "JOB" && graph.nodes.get(item.componentId)?.kind === "Batch Job" ? item.componentId : null);
      decisions.set(item.id, { id: item.id, type, componentId: item.componentId ?? null, jobId, state: item.state,
        siteId: graph.siteOf(jobId ?? item.componentId) ?? null, resolvedState: evidence.state, references: evidence.references,
        trace, dependsOn: unique(item.dependsOn ?? []), ...decision });
      if (jobId) {
        if (!jobRecords.has(jobId)) jobRecords.set(jobId, []);
        jobRecords.get(jobId).push(item.id);
      }
      const executionKey = item.idempotencyKey;
      if (identifier(executionKey)) {
        // Keys are scoped to the receiver. A reused key can mask missing data as a successful retry.
        const receiver = item.componentId ?? "";
        const key = JSON.stringify([receiver, executionKey]);
        if (!checkpoints.has(key)) checkpoints.set(key, []);
        checkpoints.get(key).push(item.id);
      }
    }
    for (const collisions of checkpoints.values()) {
      if (collisions.length < 2) continue;
      for (const id of collisions) {
        const row = decisions.get(id);
        if (row.decision !== "replay") continue;
        row.decision = "hold";
        row.reason = "同じ連携先への複数処理で冪等キーが重複しています。";
      }
    }
    for (const edge of graph.edges) {
      if (!["precedes", "triggers"].includes(edge.kind) || !edge.required) continue;
      for (const next of jobRecords.get(edge.to) ?? []) {
        const row = decisions.get(next);
        if (row.decision !== "replay") continue;
        const predecessor = jobRecords.get(edge.from);
        if (!edge.confirmed || !predecessor?.length) {
          row.decision = "hold";
          row.reason = "前提ジョブの対象実行または依存関係が確認できません。";
        } else {
          row.dependsOn = unique([...row.dependsOn, ...predecessor]);
        }
      }
    }
    const replay = resolveDependencies(decisions);
    const skip = [...decisions.values()].filter(({ decision }) => decision === "skip");
    const held = [...decisions.values()].filter(({ decision }) => decision === "hold");
    const confirmedCommitted = skip.filter(({ state, resolvedState }) => resolvedState === "COMMITTED" || state !== "COMPENSATED").length;
    const total = decisions.size;
    const groups = new Map();
    for (const row of decisions.values()) {
      const key = JSON.stringify([row.decision, row.type, row.componentId, row.jobId, row.reason, Boolean(row.scope)]);
      if (!groups.has(key)) groups.set(key, { decision: row.decision, type: row.type, componentId: row.componentId, jobId: row.jobId,
        reason: row.reason, partial: Boolean(row.scope), count: 0, ids: [] });
      const group = groups.get(key);
      group.count++;
      group.ids.push(row.id);
    }
    const lookupMinutesEach = options.lookupMinutesEach ?? 1;
    const lookupCostEach = options.lookupCostEach ?? 0;
    const workers = options.lookupConcurrency ?? 1;
    requireThat(Number.isFinite(lookupMinutesEach) && lookupMinutesEach >= 0 && Number.isFinite(lookupCostEach) && lookupCostEach >= 0 &&
      Number.isSafeInteger(workers) && workers > 0, "照会時間・費用・並行数を確認してください。");
    return {
      inventoryProvided: items != null, total, confirmedCommitted, completed: skip.length, replayCount: replay.length,
      heldCount: held.length, unknownCount: held.filter(({ state, resolvedState }) => state === "UNKNOWN_OUTCOME" && !resolvedState).length,
      allReplayBaseline: total, reduction: total && !held.length ? 1 - replay.length / total : null,
      replay, skip, held, groups: [...groups.values()],
      lookup: { checks: checks.size, personMinutes: checks.size * lookupMinutesEach,
        elapsedMinutes: Math.ceil(checks.size / workers) * lookupMinutesEach, cost: checks.size * lookupCostEach, parallelism: workers },
    };
  }

  const api = { assess, states, types };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).processing = api;
})();
