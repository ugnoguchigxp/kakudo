(() => {
  "use strict";

  const node = typeof module === "object";
  const { requireThat, own, unique, identifier } = node ? require("./topology.js") : globalThis.Kakudo.incident.topology;
  const { union } = node ? require("../batch/calendar.js") : globalThis.Kakudo.batch.calendar;

  const catalog = {
    QUERY_STATE: ["状態照会", "application:read", false, "investigate"],
    PAUSE_JOBS: ["ジョブ実行停止", "job:write", true, "restore", ["quiescenceVerified"]],
    LIMIT_REQUESTS: ["新規リクエストの一時制限", "application:write", true, "restore", ["capacityVerified"]],
    ISOLATE_QUEUE: ["キューの隔離", "job:write", true, "restore", ["queuePreserved"]],
    REPLAY_JOBS: ["失敗したジョブの選択的再実行", "data:replay", true, "data"],
    RESTART_WORKER: ["Worker再起動", "job:write", false, "restore", ["quiescenceVerified"]],
    RESTART_APPLICATION: ["アプリケーション再起動", "application:write", false, "restore", ["quiescenceVerified"]],
    RESTART_BATCH_SERVICE: ["Batchサービス再起動", "job:write", true, "restore", ["quiescenceVerified"]],
    RESTART_VM: ["VM再起動", "infra:write", true, "restore", ["quiescenceVerified", "restartImpactVerified"]],
    SWITCH_ROUTE: ["ネットワーク経路の切替", "network:write", true, "restore", ["pathValidated"]],
    ROLLBACK_CONFIG: ["設定のロールバック", "config:write", true, "restore", ["rollbackCompatible"]],
    ROLLBACK_APPLICATION: ["アプリケーションのロールバック", "application:write", true, "restore", ["rollbackCompatible", "quiescenceVerified"]],
    FAILOVER: ["待機系へのフェイルオーバー", "infra:write", true, "restore", ["pathValidated", "quiescenceVerified"]],
    RECONCILE: ["データ突合", "target:read", false, "investigate"],
    RELINK_MISSING: ["不足データのみ再連携", "data:replay", true, "data"],
    COMPENSATE: ["補償トランザクション", "data:write", true, "data", ["compensationVerified", "quiescenceVerified"]],
    RESTORE_DB: ["DB復元", "database:write", true, "restore", ["backupVerified", "quiescenceVerified", "restoreProcedureVerified"]],
    DRAIN_BACKLOG: ["バックログ解消", "job:write", true, "data", ["backlogRateVerified"]],
  };
  const conditionLabels = {
    quiescenceVerified: "元処理の停止またはフェンシング",
    capacityVerified: "制限後の業務処理能力",
    queuePreserved: "隔離中のメッセージ保全",
    restartImpactVerified: "再起動による追加影響",
    pathValidated: "代替経路の到達性",
    rollbackCompatible: "ロールバックとデータ形式の互換性",
    compensationVerified: "補償の対象と期待する業務状態",
    backupVerified: "復元対象のバックアップ",
    restoreProcedureVerified: "復元・検証手順",
    backlogRateVerified: "到着率と復旧後の処理能力",
  };
  const readOnly = new Set(["QUERY_STATE", "RECONCILE"]);
  const replayTypes = new Set(["REPLAY_JOBS", "RELINK_MISSING"]);
  const restartKinds = {
    RESTART_WORKER: ["Worker"], RESTART_VM: ["VM"],
    RESTART_APPLICATION: ["API Service", "Process", "Container"],
    RESTART_BATCH_SERVICE: ["Batch Job", "Worker", "Process", "Container"],
  };

  function finite(value, message, max = Infinity) {
    requireThat(Number.isFinite(value) && value >= 0 && value <= max, message);
    return value;
  }

  function distribution(input) {
    if (Number.isFinite(input) && input >= 0) return { low: input, base: input, high: input };
    if (Array.isArray(input?.history) && input.history.length && input.history.every((value) => Number.isFinite(value) && value >= 0)) {
      const sorted = input.history.slice().sort((a, b) => a - b);
      return { history: sorted, low: sorted[0], base: sorted.reduce((sum, value) => sum + value, 0) / sorted.length, high: sorted.at(-1) };
    }
    requireThat(input && [input.low, input.base, input.high].every((value) => Number.isFinite(value) && value >= 0) &&
      input.low <= input.base && input.base <= input.high, "時間分布に 0 ≤ low ≤ base ≤ high または実測 history が必要です。");
    return { low: input.low, base: input.base, high: input.high };
  }

  function list(value, message) {
    requireThat(value == null || Array.isArray(value) && value.every(identifier), message);
    return unique(value ?? []);
  }

  function prepare(graph, health, processing, input) {
    const data = input.recovery ?? {};
    const permissions = new Set(list(input.permissions, "permissions は権限IDの配列で指定してください。"));
    const approvals = new Set(list(data.approvals, "approvals は操作IDの配列で指定してください。"));
    const goals = list(data.goals, "goals は対象ノードIDの配列で指定してください。");
    requireThat(goals.every((id) => graph.nodes.has(id)), "復旧目標のノードが構成にありません。");
    requireThat(data.actions == null || Array.isArray(data.actions), "actions を配列で指定してください。");
    requireThat(data.routes == null || Array.isArray(data.routes), "routes を配列で指定してください。");
    const planned = [...(data.actions ?? [])];
    if (processing.replay.length && data.selectiveReplay && !planned.some(({ type }) => replayTypes.has(type))) {
      const { target, minutesPerRecord, costPerRecord, failureProbability } = data.selectiveReplay;
      const perRecord = distribution(minutesPerRecord);
      const count = processing.replayCount;
      const minutes = perRecord.history
        ? { history: perRecord.history.map((value) => value * count) }
        : { low: perRecord.low * count, base: perRecord.base * count, high: perRecord.high * count };
      planned.push({ id: "selective-replay", type: processing.replay.every(({ type }) => type === "JOB") ? "REPLAY_JOBS" : "RELINK_MISSING",
        target, minutes, cost: finite(costPerRecord ?? 0, "再処理単価を確認してください。") * count, failureProbability,
        restores: [], recordIds: processing.replay.map(({ id }) => id), rpoMinutes: 0,
        safety: { dataLoss: false, duplicates: false, invariantsPreserved: true },
        verify: "対象IDごとにコミット結果と業務上の不変条件を突合" });
    }
    const actions = new Map();
    for (const row of planned) {
      requireThat(row && own(catalog, row.type) && identifier(row.id) && !actions.has(row.id), "復旧操作IDの重複、または操作種別を確認してください。");
      const [label, permission, approvalRequired, phase, guards = []] = catalog[row.type];
      const restores = list(row.restores, "restores はノードIDの配列で指定してください。");
      const interrupts = unique([...list(row.interrupts, "interrupts はノードIDの配列で指定してください。"),
        ...(own(restartKinds, row.type) ? [row.target] : [])]);
      const recordIds = list(row.recordIds, "recordIds は処理IDの配列で指定してください。");
      requireThat([row.target, ...restores, ...interrupts].every((id) => graph.nodes.has(id)), "復旧操作の対象が構成にありません。");
      requireThat(row.failoverTo == null || graph.nodes.has(row.failoverTo), "切替先のノードが構成にありません。");
      const minutes = distribution(row.minutes);
      const operationPermissions = unique([permission, ...list(row.permissions, "操作権限の指定を確認してください。")]);
      actions.set(row.id, {
        id: row.id, type: row.type, label: row.label ?? label, phase: phase === "restore" && row.permanent === true ? "permanent" : phase,
        target: row.target, failoverTo: row.failoverTo ?? null, restores, interrupts, recordIds, minutes,
        conditions: unique([...guards, ...list(row.conditions, "前提条件の指定を確認してください。")]),
        dependsOn: list(row.dependsOn, "操作の dependsOn は操作IDの配列で指定してください。"),
        cost: finite(row.cost ?? 0, "操作費用を確認してください。"),
        confirmationMinutes: finite(row.confirmationMinutes ?? 0, "人手による確認時間を確認してください。"),
        downtimeMinutes: finite(row.downtimeMinutes ?? (interrupts.length ? minutes.base : 0), "操作の停止時間を確認してください。"),
        failureProbability: finite(row.failureProbability ?? 0.02, "操作の失敗率を確認してください。", 1),
        rpoMinutes: row.rpoMinutes == null ? null : finite(row.rpoMinutes, "操作のRPOを確認してください。"),
        sharedDelayGroup: row.sharedDelayGroup ?? null, safety: row.safety ?? {},
        permissions: operationPermissions, approvalRequired: approvalRequired || row.approvalRequired === true,
        sideEffects: row.sideEffects ?? (interrupts.length ? "対象と依存先が操作中に停止する可能性" : "入力で定義した影響範囲"),
        rollback: row.rollback === true, success: row.success ?? "対象の正常性と復旧目標を確認",
        failure: row.failure ?? "処理を保留し、切戻しと状態の再確認を依頼",
        expected: row.expected ?? (restores.length ? "指定ノードのサービスが復帰" : "操作の成功条件を確認"),
        verify: typeof row.verify === "string" && row.verify.trim() ? row.verify : null,
      });
    }
    const replay = new Map(processing.replay.map((item) => [item.id, item]));
    const conditions = data.conditions ?? {};
    const maxRpoMinutes = input.rpoMinutes == null ? null : finite(input.rpoMinutes, "許容RPOを確認してください。");
    return { graph, health, processing, replay, goals, actions, permissions, approvals, maxRpoMinutes, conditions,
      routes: data.routes ?? [], inventoryVerified: conditions.inventoryVerified === true && processing.inventoryProvided,
      backlogCanDrain: input.backlog == null || input.backlog.recoveryPerMinute > input.backlog.arrivalPerMinute,
      backlogInput: input.backlog };
  }

  function actionSafety(action, context, blocked, excluded) {
    const { safety, type, id } = action;
    const flag = (message) => blocked.push({ action: id, message });
    const reject = (message) => excluded.push({ action: id, message });
    for (const permission of action.permissions) {
      if (!context.permissions.has(permission)) flag("権限が必要です " + permission);
    }
    if (action.approvalRequired && !context.approvals.has(id)) flag("担当者の承認が必要です");
    for (const key of action.conditions) {
      if (context.conditions[key] !== true || !own(context.conditions, key)) flag((conditionLabels[key] ?? key) + "を確認してください");
    }
    if (readOnly.has(type)) {
      if (action.restores.length || action.recordIds.length || action.interrupts.length || action.failoverTo) reject("読み取り操作に書き込みの効果があります");
      return;
    }
    if (!action.verify) flag("操作後の検証方法を確認してください");
    if (safety.dataLoss === true || safety.duplicates === true || safety.invariantsPreserved === false) {
      reject("データ欠落・重複・業務上の不変条件の制約に違反します");
    } else if (safety.dataLoss !== false || safety.duplicates !== false || safety.invariantsPreserved !== true) {
      flag("データ保全、重複防止、業務上の不変条件の確認が必要です");
    }
    if (context.maxRpoMinutes === null || action.rpoMinutes === null) flag("RPOの確認が必要です");
    else if (action.rpoMinutes > context.maxRpoMinutes) reject("許容RPOを超えています");
    if (!replayTypes.has(type) && action.recordIds.length) reject("選択的再処理以外の操作に再処理対象が指定されています");
    if (replayTypes.has(type) && (action.restores.length || !action.recordIds.length)) reject("再処理操作の対象または効果が不正です");
    if (type === "DRAIN_BACKLOG" && !context.backlogCanDrain) reject("新規到着を上回る処理能力がありません");
    if (type === "DRAIN_BACKLOG" && !context.backlogInput) flag("バックログの件数・到着率・解消能力を確認してください");
    if (["COMPENSATE", "DRAIN_BACKLOG"].includes(type) && action.restores.length) reject("データ操作にインフラの復帰が指定されています");
    if (action.failoverTo && !["SWITCH_ROUTE", "FAILOVER"].includes(type)) reject("切替以外の操作に切替先が指定されています");
    if (["SWITCH_ROUTE", "FAILOVER"].includes(type) && !action.failoverTo) flag("代替先を確認してください");
  }

  function stepOrder(steps, actions, excluded) {
    if (!Array.isArray(steps)) {
      excluded.push({ action: null, message: "操作の列がありません" });
      return [];
    }
    const entries = new Map();
    for (const step of steps) {
      if (!step || !actions.has(step.id) || entries.has(step.id) || !Array.isArray(step.after)) {
        excluded.push({ action: step?.id ?? null, message: "不明または重複した操作が含まれています" });
        continue;
      }
      entries.set(step.id, { id: step.id, after: unique(step.after) });
    }
    const needed = new Set(entries.keys());
    for (const step of entries.values()) {
      const { id, after } = step;
      for (const predecessor of actions.get(id).dependsOn) {
        if (!after.includes(predecessor)) excluded.push({ action: id, message: "必須の先行操作が計画にありません " + predecessor });
      }
      if (after.some((predecessor) => !needed.has(predecessor))) excluded.push({ action: id, message: "先行操作が計画にありません" });
    }
    const ordered = [], done = new Set();
    while (done.size < entries.size) {
      const ready = [...entries.values()].filter(({ id, after }) => !done.has(id) && after.every((key) => done.has(key)));
      if (!ready.length) {
        excluded.push({ action: null, message: "操作順に循環または未指定の依存があります" });
        return ordered;
      }
      for (const step of ready) {
        ordered.push(step);
        done.add(step.id);
      }
    }
    return ordered;
  }

  // Verify against model inputs and canonical actions, without using search scores or predicted durations.
  function verifyPlan(plan, context) {
    const blocked = [], excluded = [];
    const steps = stepOrder(plan.steps, context.actions, excluded);
    const claimed = new Map((Array.isArray(plan.steps) ? plan.steps : []).filter(Boolean).map((step) => [step.id, step]));
    const initiallyFailed = new Map(context.health.failed.map((item) => [item.id, item]));
    const failed = new Map(initiallyFailed);
    const healthy = new Set(context.health.healthy);
    const switches = new Map();
    const ancestry = new Map();
    const affected = new Set(), affectedSites = new Set();
    const baseline = context.graph.impact([...initiallyFailed.values()], context.health);
    const baselineNodes = new Set(baseline.nodes);
    const relevantSides = new Map();
    const replayedBy = new Map();
    const restorationIds = steps.filter(({ id }) => ["restore", "permanent"].includes(context.actions.get(id).phase)).map(({ id }) => id);
    let cumulativeRpo = 0;
    for (const { id, after } of steps) {
      const action = context.actions.get(id);
      const prerequisites = new Set(after.flatMap((key) => [key, ...(ancestry.get(key) ?? [])]));
      ancestry.set(id, prerequisites);
      actionSafety(action, context, blocked, excluded);
      const canonical = claimed.get(id);
      const verifiedFields = ["target", "type", "restores", "interrupts", "recordIds", "failoverTo", "rpoMinutes"];
      if (verifiedFields.some((key) => own(canonical, key) && JSON.stringify(canonical[key]) !== JSON.stringify(action[key])) ||
        (own(canonical, "recordScopes") && JSON.stringify(canonical.recordScopes) !== JSON.stringify(replayScopes(action, context)))) {
        excluded.push({ action: id, message: "操作の対象・効果・再処理範囲が検証用の定義と一致しません" });
      }
      if (action.restores.some((component) => !context.graph.dependencies(component).has(action.target))) {
        excluded.push({ action: id, message: "復帰するノードは操作対象とその依存先の影響範囲内に指定してください" });
      }
      if (!readOnly.has(action.type)) cumulativeRpo += action.rpoMinutes ?? 0;
      const touches = new Set([action.target, ...action.interrupts, ...action.restores, action.failoverTo].filter(Boolean));
      const interruption = context.graph.impact(action.interrupts, { healthy, switches });
      if (own(restartKinds, action.type) && !restartKinds[action.type].includes(context.graph.nodes.get(action.target).kind)) {
        excluded.push({ action: id, message: "再起動の種類と対象の種別が一致しません" });
      }
      for (const [other, prior] of relevantSides) {
        if (!readOnly.has(action.type) && !readOnly.has(prior.action.type) && !prerequisites.has(other) &&
          ([...touches].some((target) => prior.touches.has(target) || prior.interruption.has(target)) ||
            interruption.nodes.some((target) => prior.touches.has(target)))) {
          excluded.push({ action: id, message: "同じ対象に対する並行書き込みの排他順がありません" });
        }
      }
      relevantSides.set(id, { action, touches, interruption: new Set(interruption.nodes) });
      if (action.failoverTo) {
        const upstream = new Set([...context.graph.dependencies(action.failoverTo)]);
        const alternateFault = [...initiallyFailed.keys()].some((component) => upstream.has(component) && (failed.has(component) ||
          ![...prerequisites].some((parent) => context.actions.get(parent).restores.includes(component))));
        const gateRpo = context.graph.failoverRpo(action.target, action.failoverTo, healthy, context.maxRpoMinutes);
        if (alternateFault || gateRpo === null) {
          blocked.push({ action: id, message: "切替先の稼働・経路・容量・データ同期・RPOを確認してください" });
        } else {
          switches.set(action.target, action.failoverTo);
          cumulativeRpo += Math.max(0, gateRpo - (action.rpoMinutes ?? 0));
        }
      }
      if (action.phase === "data" && restorationIds.some((key) => !prerequisites.has(key))) {
        excluded.push({ action: id, message: "データ処理より先に復旧と正常性確認が必要です" });
      }
      if (replayTypes.has(action.type) && (!healthy.has(action.target) ||
        context.graph.impact([...failed.values()], { healthy, switches }).nodes.includes(action.target))) {
        blocked.push({ action: id, message: "再処理の連携先が正常に書き込めることを確認してください" });
      }
      const orderedRecords = new Set();
      for (const record of action.recordIds) {
        const item = context.replay.get(record);
        if (!item || replayedBy.has(record)) {
          excluded.push({ action: id, message: "再処理の前提を満たさない処理または処理の重複 " + record });
          continue;
        }
        if (item.componentId && !context.graph.dependencies(item.componentId).has(action.target) &&
          !context.graph.dependencies(action.target).has(item.componentId)) {
          excluded.push({ action: id, message: "処理と復旧対象の関係を確認できません " + record });
        }
        if (item.dependsOn.some((need) => context.replay.has(need) && !orderedRecords.has(need) && !prerequisites.has(replayedBy.get(need)))) {
          excluded.push({ action: id, message: "再処理に必要な先行処理を満たしていません " + record });
        }
        orderedRecords.add(record);
        replayedBy.set(record, id);
      }
      for (const component of interruption.nodes) {
        if (baselineNodes.has(component)) continue;
        affected.add(component);
        const site = context.graph.siteOf(component);
        if (site) affectedSites.add(site);
      }
      action.restores.forEach((component) => {
        failed.delete(component);
        healthy.add(component);
      });
      if (action.phase === "permanent" && plan.temporaryThenPermanent === true &&
        !restorationIds.some((parent) => context.actions.get(parent).phase === "restore" && prerequisites.has(parent))) {
        excluded.push({ action: id, message: "恒久対策の前に暫定復旧の確認が必要です" });
      }
    }
    if (context.maxRpoMinutes !== null && cumulativeRpo > context.maxRpoMinutes) {
      excluded.push({ action: null, message: "計画全体で許容RPOを超えています" });
    }
    if (!context.inventoryVerified) blocked.push({ action: null, message: "障害範囲内の処理一覧と件数が未確認です" });
    if (context.processing.heldCount) blocked.push({ action: null, message: context.processing.heldCount + "件の処理結果・排他条件・前提処理が未確認です" });
    if (context.replay.size !== replayedBy.size) blocked.push({ action: null, message: "確認済みの再処理範囲が計画に含まれていません" });
    if (!context.goals.length && !context.processing.total) blocked.push({ action: null, message: "正常化を確認する復旧目標が未指定です" });
    if (!context.graph.complete && context.conditions.topologyValidated !== true && steps.some(({ id }) => !readOnly.has(context.actions.get(id).type))) {
      blocked.push({ action: null, message: "操作範囲の依存関係と追加影響を確認してください" });
    }
    const stillAffected = new Set(context.graph.impact([...failed.values()], { healthy, switches }).nodes);
    const remaining = context.goals.filter((goal) => !healthy.has(goal) || stillAffected.has(goal));
    if (remaining.length) blocked.push({ action: null, message: "復旧目標の達成が未確認です " + remaining.join("、") });
    if (context.backlogInput?.initial > 0 && !steps.some(({ id }) => context.actions.get(id).type === "DRAIN_BACKLOG")) {
      blocked.push({ action: null, message: "滞留分の解消と業務再開の検証が必要です" });
    }
    const status = excluded.length ? "REJECTED" : blocked.length ? "CONDITIONAL" : "FEASIBLE";
    return { status, blocked, excluded, affectedNodes: [...affected].sort(), affectedSites: [...affectedSites].sort(),
      remaining, steps, replayCount: replayedBy.size, cumulativeRpoMinutes: cumulativeRpo };
  }

  function stepsFor(actionIds, context, explicit = false) {
    const selected = new Set(actionIds);
    const visit = (id) => {
      for (const predecessor of context.actions.get(id)?.dependsOn ?? []) {
        if (selected.has(predecessor)) continue;
        selected.add(predecessor);
        visit(predecessor);
      }
    };
    if (!explicit) {
      for (const id of actionIds) visit(id);
    }
    const items = [...selected];
    const restore = items.filter((key) => ["restore", "permanent"].includes(context.actions.get(key)?.phase));
    return items.map((id) => {
      const action = context.actions.get(id);
      return { id, after: unique([...(action?.dependsOn ?? []), ...(action?.phase === "data" ? restore : [])]) };
    });
  }

  function replayScopes(action, context) {
    return action.recordIds.map((id) => context.replay.get(id)).filter(Boolean).map(({ id, scope }) => ({ id, units: scope ?? null }));
  }

  function schedule(steps, context) {
    const end = new Map();
    return steps.map(({ id, after }) => {
      const action = context.actions.get(id);
      const startMinute = Math.max(0, ...after.map((key) => end.get(key)));
      const endMinute = startMinute + action.confirmationMinutes + action.minutes.base;
      end.set(id, endMinute);
      return { ...action, recordScopes: replayScopes(action, context),
        preconditions: action.conditions.map((key) => conditionLabels[key] ?? key), after, startMinute, endMinute };
    });
  }

  function siteDowntime(operations, context) {
    const intervals = new Map();
    for (const action of operations) {
      for (const site of context.graph.impact(action.interrupts, context.health).sites) {
        if (!intervals.has(site)) intervals.set(site, []);
        const start = action.startMinute + action.confirmationMinutes;
        intervals.get(site).push([start, start + action.downtimeMinutes]);
      }
    }
    return [...intervals.values()].flatMap(union).reduce((sum, [start, end]) => sum + end - start, 0);
  }

  function plan(context) {
    const routes = [...context.routes];
    const work = [...context.actions.values()];
    const data = work.filter(({ type }) => replayTypes.has(type) || type === "DRAIN_BACKLOG").map(({ id }) => id);
    const alternatives = work.filter(({ phase }) => phase === "restore").map(({ id }) => id);
    // Explore bounded sets of alternative repair actions, including repair of two independent faults.
    const bound = 96, maxRestores = 3;
    const initialRouteCount = routes.length;
    let capped = false;
    function visit(ids, start) {
      if (routes.length - initialRouteCount >= bound) {
        capped = true;
        return;
      }
      routes.push({ id: "search-" + (routes.length - initialRouteCount + 1), actionIds: [...ids, ...data], generated: true });
      if (ids.length >= maxRestores) return;
      for (let index = start; index < alternatives.length && !capped; index++) visit([...ids, alternatives[index]], index + 1);
    }
    visit([], 0);
    const uniquePlans = new Set();
    const routeIds = new Set();
    const compared = [];
    for (const route of routes) {
      requireThat(route && identifier(route.id) && !routeIds.has(route.id) && Array.isArray(route.actionIds) && route.actionIds.every(identifier) &&
        new Set(route.actionIds).size === route.actionIds.length,
        "復旧計画のID・操作一覧を確認してください。");
      routeIds.add(route.id);
      const steps = stepsFor(route.actionIds, context, route.generated !== true);
      const key = JSON.stringify([steps.map(({ id, after }) => [id, after.slice().sort()]).sort(),
        route.temporaryThenPermanent === true]);
      if (route.generated === true && uniquePlans.has(key)) continue;
      uniquePlans.add(key);
      const verification = verifyPlan({ ...route, steps }, context);
      const operationList = schedule(verification.steps, context);
      const loss = operationList.reduce((survival, action) => survival * (1 - action.failureProbability), 1);
      compared.push({ id: route.id, label: route.label ?? (operationList.map(({ label }) => label).join(" → ") || "追加の操作なし"),
        steps: operationList, verification, temporaryThenPermanent: route.temporaryThenPermanent === true,
        temporary: route.temporary === true,
        minutes: Math.max(0, ...operationList.map(({ endMinute }) => endMinute)),
        operationCount: operationList.length, replayCount: verification.replayCount,
        impact: verification.affectedNodes.length, affectedSites: verification.affectedSites,
        downtimeSiteMinutes: siteDowntime(operationList, context),
        cost: context.processing.lookup.cost + operationList.reduce((sum, { cost }) => sum + cost, 0),
        residualRisk: 1 - loss, manualConfirmationMinutes: context.processing.lookup.personMinutes +
          operationList.reduce((sum, action) => sum + action.confirmationMinutes, 0),
        lookupMinutes: context.processing.lookup.elapsedMinutes,
        lookupCost: context.processing.lookup.cost, affectedProcessingCount: context.processing.total + (context.backlogInput?.initial ?? 0) });
    }
    const feasible = compared.filter(({ verification }) => verification.status === "FEASIBLE");
    const choices = choosePlans(feasible);
    const safeChecks = work.filter((action) => {
      if (!readOnly.has(action.type)) return false;
      const blocked = [], excluded = [];
      actionSafety(action, context, blocked, excluded);
      return !blocked.length && !excluded.length;
    });
    return { status: feasible.length ? "FEASIBLE" : "MANUAL_REVIEW", choices, options: compared,
      search: { evaluated: compared.length, statedRoutes: initialRouteCount, maxGenerated: bound, maxRestores, capped,
        scope: "指定された計画と有限数の操作組み合わせのうち、必須条件を満たす案を比較" },
      safeChecks, goals: context.goals, rpoMinutes: context.maxRpoMinutes,
      limitations: ["操作効果と停止時間は設定した成功条件のもとでの見込み",
        ...(context.graph.complete ? [] : ["依存関係には未確認の経路がある"]),
        ...(context.backlogCanDrain ? [] : ["復旧後の処理能力が新規到着率以下"])] };
  }

  function choosePlans(feasible) {
    const objectives = {
      fastest: ["minutes", "operationCount", "impact", "cost"],
      leastImpact: ["impact", "downtimeSiteMinutes", "minutes", "cost"],
      leastReplay: ["replayCount", "minutes", "operationCount"],
      lowestCost: ["cost", "minutes", "impact"],
      conservative: ["temporary", "residualRisk", "impact", "manualConfirmationMinutes", "operationCount", "minutes"],
      temporaryThenPermanent: ["minutes", "impact", "cost"],
    };
    return Object.fromEntries(Object.entries(objectives).map(([objective, weights]) => {
      const options = objective === "temporaryThenPermanent" ? feasible.filter((route) => route.temporaryThenPermanent) : feasible;
      const choice = options.slice().sort((a, b) => weights.map((key) => a[key] - b[key]).find((delta) => delta !== 0) ?? a.id.localeCompare(b.id))[0];
      return [objective, choice?.id ?? null];
    }));
  }

  const api = { prepare, plan, choosePlans, verifyPlan, distribution, catalog };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).recovery = api;
})();
