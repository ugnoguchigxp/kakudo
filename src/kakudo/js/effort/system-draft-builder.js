(function (input, record) {
  "use strict";

  const TASK_ORDER = ["business", "design", "build", "environment", "test", "delivery"];
  const ROLE_BY_STAGE = Object.freeze({
    business: "analyst",
    design: "engineer",
    build: "engineer",
    environment: "engineer",
    test: "tester",
    delivery: "engineer",
  });
  const DEFAULT_YEN_PER_DOLLAR = 161.50;
  const perMillion = dollars => Number((dollars * DEFAULT_YEN_PER_DOLLAR).toFixed(2));

  class DraftBuildError extends Error {
    constructor(message, fields = []) {
      super(message);
      this.name = "DraftBuildError";
      this.fields = fields;
    }
  }

  function fail(message, path, code, extra = {}) {
    throw new DraftBuildError(message, [{ path, code, message, ...extra }]);
  }

  function defaultPricing(date, overrides = {}) {
    const roleOverrides = overrides?.roles ?? {};
    const makeRole = (id, label) => {
      const patch = roleOverrides[id] ?? {};
      return {
        id,
        label,
        rate: patch.rate ?? 6000,
        dailyHours: patch.dailyHours ?? 6,
        slots: patch.slots ?? 1,
      };
    };
    return {
      currency: "JPY",
      date,
      rounding: "集計後に円単位へ四捨五入",
      source: "人時単価は仮置き（または指定上書き）。AIはGPT-6.3 Astra Standard（1回の入力が27.2万トークン以下）を基準に、"
        + "1ドル" + DEFAULT_YEN_PER_DOLLAR.toFixed(2) + "円（日銀2026年12月11日中心相場）で換算。",
      roles: [
        makeRole("analyst", "業務・要件"),
        makeRole("engineer", "設計・開発"),
        makeRole("tester", "試験・受入"),
      ],
      models: [{
        id: "ai",
        label: "GPT-6.3 Astra Standard",
        dailyHours: 8,
        slots: 1,
        inputRate: perMillion(8),
        cachedRate: perMillion(0.40),
        outputRate: perMillion(40),
        rateVersion: "astra-standard-2026-12-11",
        yenPerDollar: DEFAULT_YEN_PER_DOLLAR,
        threshold: 272000,
        writeRate: perMillion(10),
        writeLongRate: perMillion(20),
        longContext: {
          inputRate: perMillion(16),
          cachedRate: perMillion(0.80),
          outputRate: perMillion(60),
          writeRate: perMillion(20),
          writeLongRate: perMillion(40),
        },
        rateSource: "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
        exchangeSource: "https://www.boj.or.jp/statistics/market/forex/fxdaily/fxlist/fx261211.pdf",
      }],
      environments: [],
    };
  }

  function normalizeRange(spec, basis = "provisional", source = "暫定の仮定") {
    const { low, base, high } = spec;
    return {
      low,
      base,
      high,
      kind: low === high ? "fixed" : "bounds",
      basis,
      source,
    };
  }

  function makeItem(id, label, kind, owner, quantity, count, source) {
    return { id, label, kind, owner, quantity, count, source, included: [] };
  }

  function buildBundleFromDraft(draft) {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
      fail("draft オブジェクトを指定してください。", "draft", "invalid_type");
    }

    const startDate = draft.startDate;
    const asOf = draft.asOf || (startDate + "T00:00:00.000Z");
    const sourceName = draft.sourceName || "agent-draft";
    const sourceText = draft.sourceText || (draft.title + "\n" + draft.scope);
    const projectId = draft.projectId || ("draft_" + record.checksum(draft));

    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(projectId)) {
      fail("projectId の形式が不正です。", "draft.projectId", "invalid_id", {
        hint: "小文字英字で始まり、小文字英数字・_・- のみ 48 文字以内にしてください。",
      });
    }

    const requirements = [];
    const reqList = Array.isArray(draft.requirements) ? draft.requirements : [];
    if (!reqList.length) {
      fail("requirements は 1 件以上指定してください。", "draft.requirements", "missing_required");
    }
    for (let i = 0; i < reqList.length; i++) {
      const req = reqList[i];
      const quote = req.quote || "";
      if (quote && !sourceText.includes(quote)) {
        fail(
          `要求「${req.label}」の引用が sourceText に含まれていません。`,
          `draft.requirements.${i}.quote`,
          "quote_not_found",
          {
            actual: quote,
            hint: "quote を空文字にするか、sourceText（未指定時は title + '\\n' + scope）に含まれる連続文字列を指定してください。",
          },
        );
      }
      requirements.push({
        id: "requirement_" + (i + 1),
        label: req.label,
        acceptance: req.acceptance,
        quote,
        basis: quote ? "stated" : "provisional",
      });
    }
    const allReqIds = requirements.map(r => r.id);

    const resolveReqNumbers = (numbers, path, allowed = allReqIds) => {
      if (!numbers || !numbers.length) return [...allowed];
      const ids = [];
      for (const n of numbers) {
        if (!Number.isInteger(n) || n < 1 || n > requirements.length) {
          fail(
            `要求番号 ${n} は範囲外です（1〜${requirements.length}）。`,
            path,
            "invalid_reference",
            {
              expected: `1..${requirements.length}`,
              actual: n,
              hint: "requirements の 1 始まり番号を指定してください。",
            },
          );
        }
        const id = requirements[n - 1].id;
        if (!allowed.includes(id)) {
          fail(
            `要求番号 ${n} は対象試験群の要求に含まれていません。`,
            path,
            "invalid_reference",
            { actual: n, hint: "親の requirementNumbers に含まれる番号を指定してください。" },
          );
        }
        if (!ids.includes(id)) ids.push(id);
      }
      return ids;
    };

    const inputs = [];
    const tasks = [];
    const tests = [];
    const questions = [];
    const adjustments = [];

    const addInput = (id, label, unit, rangeSpec, source, integer = false) => {
      const entry = {
        id,
        label,
        unit,
        ...normalizeRange(rangeSpec, "provisional", source),
        ...(integer ? { integer: true } : {}),
      };
      inputs.push(entry);
      return id;
    };

    const addTask = (id, label, stage, acceptance, items, options = {}) => {
      tasks.push({
        id,
        label,
        stage,
        acceptance,
        items,
        requirements: options.requirements ?? allReqIds,
        when: {},
        environment: options.environment ?? null,
        wait: options.wait ?? null,
        dependencies: [],
        localDependencies: options.localDependencies ?? [],
        explicitOrder: Boolean(options.explicitOrder),
        ...(options.aiActivation ? { aiActivation: options.aiActivation } : {}),
      });
    };

    const pricing = defaultPricing(startDate, draft.pricing);
    const envOverrides = new Map();
    for (const env of (draft.pricing?.environments ?? [])) {
      envOverrides.set(env.label, env);
    }
    const environmentIds = new Map();
    const ensureEnvironment = label => {
      if (!environmentIds.has(label)) {
        const id = "test_environment_" + (environmentIds.size + 1);
        const override = envOverrides.get(label) ?? {};
        environmentIds.set(label, id);
        pricing.environments.push({
          id,
          label,
          rate: override.rate ?? 0,
          dailyHours: override.dailyHours ?? 6,
          slots: override.slots ?? 1,
        });
      }
      return environmentIds.get(label);
    };

    const workList = Array.isArray(draft.work) ? draft.work : [];
    if (!workList.length) {
      fail("work は 1 件以上指定してください。", "draft.work", "missing_required");
    }

    for (let i = 0; i < workList.length; i++) {
      const row = workList[i];
      const n = i + 1;
      const id = "work_" + n;
      const basis = row.basis || "暫定の仮定";
      const deps = row.dependsOn ?? [];
      for (const dep of deps) {
        if (!Number.isInteger(dep) || dep < 1 || dep > workList.length) {
          fail(
            `work[${i}].dependsOn の番号 ${dep} は範囲外です（1〜${workList.length}）。`,
            `draft.work.${i}.dependsOn`,
            "invalid_reference",
            { expected: `1..${workList.length}`, actual: dep },
          );
        }
        if (dep === n) {
          fail(
            `work[${i}].dependsOn が自分自身（${n}）を参照しています。`,
            `draft.work.${i}.dependsOn`,
            "self_reference",
            { actual: dep },
          );
        }
      }
      const reqIds = resolveReqNumbers(row.requirementNumbers, `draft.work.${i}.requirementNumbers`);
      const countId = addInput(id + "_count", row.label + "の件数", "1", row.count, basis, true);
      const hourId = addInput(id + "_hour", row.label + "の単位工数", "人時", row.hoursPerItem, basis, false);
      const role = ROLE_BY_STAGE[row.stage];
      if (!role) {
        fail(`work[${i}].stage「${row.stage}」が不正です。`, `draft.work.${i}.stage`, "invalid_enum", {
          expected: Object.keys(ROLE_BY_STAGE).join(", "),
          actual: row.stage,
        });
      }
      const items = [makeItem("labor", "作業人時", "human", role, hourId, countId, basis)];
      const inputTokens = row.inputTokensPerItem ?? 0;
      const outputTokens = row.outputTokensPerItem ?? 0;
      const agentHours = row.agentHours ?? 0;
      if (inputTokens > 0) {
        const part = makeItem("input", "開発AIの入力", "input", "ai", inputTokens, countId, basis);
        part.alreadyAdjusted = false;
        items.push(part);
      }
      if (outputTokens > 0) {
        const part = makeItem("output", "開発AIの出力", "output", "ai", outputTokens, countId, basis);
        part.alreadyAdjusted = false;
        items.push(part);
      }
      if (agentHours > 0) {
        items.push(makeItem("agent", "AIの無人実行", "agent", "ai", agentHours, countId, basis));
      }
      addTask(id, row.label, row.stage, row.acceptance || basis, items, {
        requirements: reqIds,
        explicitOrder: deps.length > 0,
        localDependencies: deps.map(d => "work_" + d),
      });
    }

    // Detect cyclic dependencies among work items (3-color DFS)
    const color = new Array(workList.length).fill(0); // 0=unvisited, 1=visiting, 2=done
    const stack = [];
    const visitWork = idx => {
      color[idx] = 1;
      stack.push(idx + 1);
      for (const dep of (workList[idx].dependsOn ?? [])) {
        const nextIdx = dep - 1;
        if (color[nextIdx] === 1) {
          const cycleStart = stack.indexOf(dep);
          const cycle = [...stack.slice(cycleStart), dep].join(" -> ");
          fail(
            `work の dependsOn に循環依存があります（${cycle}）。`,
            "draft.work",
            "cyclic_dependency",
            {
              actual: cycle,
              hint: "循環を構成するいずれかの dependsOn を削除してください。",
            },
          );
        }
        if (color[nextIdx] === 0) visitWork(nextIdx);
      }
      stack.pop();
      color[idx] = 2;
    };
    for (let i = 0; i < workList.length; i++) {
      if (color[i] === 0) visitWork(i);
    }

    const testList = Array.isArray(draft.tests) ? draft.tests : [];
    for (let i = 0; i < testList.length; i++) {
      const row = testList[i];
      const n = i + 1;
      const id = "test_" + n;
      const envLabel = row.environment || "結合試験環境";
      const env = ensureEnvironment(envLabel);
      const basis = row.basis || row.method || "暫定の仮定";
      const reqIds = resolveReqNumbers(row.requirementNumbers, `draft.tests.${i}.requirementNumbers`);
      const seenMandatory = new Set();
      const mandatory = (row.mandatory ?? []).map((m, j) => {
        if (seenMandatory.has(m.label)) {
          fail(
            `tests[${i}].mandatory のラベル「${m.label}」が重複しています。`,
            `draft.tests.${i}.mandatory.${j}.label`,
            "duplicate_mandatory",
            {
              actual: m.label,
              hint: "同じ試験群内の mandatory[].label は一意にしてください。",
            },
          );
        }
        seenMandatory.add(m.label);
        return {
          label: m.label,
          expected: m.expected,
          requirements: resolveReqNumbers(m.requirementNumbers, `draft.tests.${i}.mandatory.${j}.requirementNumbers`, reqIds),
          assignment: {},
        };
      });
      const casesRange = { ...row.cases };
      if (casesRange.low < mandatory.length && casesRange.low >= 0 && casesRange.low <= casesRange.base && casesRange.base <= casesRange.high) {
        const adjusted = {
          low: Math.max(mandatory.length, casesRange.low),
          base: Math.max(mandatory.length, casesRange.base),
          high: Math.max(mandatory.length, casesRange.high),
        };
        adjustments.push({ field: id + "_cases", before: casesRange, after: adjusted, reason: "必須ケース数を下限に設定" });
        Object.assign(casesRange, adjusted);
      }
      const casesId = addInput(id + "_cases", row.label + "の固有ケース数", "1", casesRange, basis, true);
      const prepId = addInput(id + "_prep_hour", row.label + "の初回準備", "人時", row.preparationHours, basis, false);
      const runId = addInput(id + "_run_hour", row.label + "の1ケース実働", "人時", row.executionHoursPerCase, basis, false);
      const setupTask = id + "_setup";
      const runTask = id + "_run";
      const restoreTask = id + "_restore";
      const repeatTask = id + "_repeat";
      const context = { requirements: reqIds, environment: env };
      const executionTasks = [runTask];
      const recoveryTasks = [];

      addTask(setupTask, row.label + "の準備", "test", row.method,
        [makeItem("labor", "環境・データの準備", "human", "tester", prepId, 1, basis)], context);

      const makeExecution = (taskId, label, countRef, antecedent) => {
        const items = [makeItem("labor", "実行と判定", "human", "tester", runId, countRef, basis)];
        const eqHours = row.hoursOfEquipmentPerCase ?? 0;
        if (eqHours > 0) {
          items.push(makeItem("equipment", "実行時の占有", "equipment", env, eqHours, countRef, basis));
          for (const part of items) part.activity = "run";
        }
        const inTok = row.inputTokensPerCase ?? 0;
        const outTok = row.outputTokensPerCase ?? 0;
        const agHours = row.agentHoursPerCase ?? 0;
        if (inTok > 0) {
          const part = makeItem("input", "試験時のAI入力", "input", "ai", inTok, countRef, basis);
          part.alreadyAdjusted = false;
          items.push(part);
        }
        if (outTok > 0) {
          const part = makeItem("output", "試験時のAI出力", "output", "ai", outTok, countRef, basis);
          part.alreadyAdjusted = false;
          items.push(part);
        }
        if (agHours > 0) {
          items.push(makeItem("agent", "試験時の無人実行", "agent", "ai", agHours, countRef, basis));
        }
        addTask(taskId, label, "test", row.method, items, { ...context, localDependencies: [antecedent] });
      };

      makeExecution(runTask, row.label + "の実行・判定", casesId, setupTask);
      const rerunCases = row.rerunCases ?? 0;
      const recoveryHours = row.recoveryHours ?? 0;
      if (rerunCases > 0 || recoveryHours > 0) {
        addTask(restoreTask, row.label + "の復旧", "test", "再実行できる状態に戻す。",
          [makeItem("labor", "復旧人時", "human", "tester", recoveryHours, 1, basis)],
          { ...context, localDependencies: [runTask] });
        recoveryTasks.push(restoreTask);
      }
      if (rerunCases > 0) {
        makeExecution(repeatTask, row.label + "の再実行・判定", rerunCases, restoreTask);
        executionTasks.push(repeatTask);
      }

      tests.push({
        id,
        label: row.label,
        method: row.method,
        environment: env,
        requirements: reqIds,
        when: {},
        cases: casesId,
        reruns: rerunCases,
        setup: [setupTask],
        execution: executionTasks,
        recovery: recoveryTasks,
        mandatory,
        coverageModel: null,
      });
    }

    const questionList = Array.isArray(draft.questions) ? draft.questions : [];
    for (let i = 0; i < questionList.length; i++) {
      const row = questionList[i];
      const n = i + 1;
      const id = "question_" + n;
      const workId = id + "_work";
      const basis = row.basis || row.impact || "未回答の確認事項";
      const stage = row.stage;
      const extraHours = row.extraHours ?? 0;
      const extraInputTokens = row.extraInputTokens ?? 0;
      const extraOutputTokens = row.extraOutputTokens ?? 0;
      const waitDays = row.waitDays ?? 0;
      const cannotProceed = Boolean(row.cannotProceed);
      const changed = extraHours > 0 || extraInputTokens > 0 || extraOutputTokens > 0 || waitDays > 0;
      const waiting = waitDays > 0 || cannotProceed;
      const testNumber = row.affectedTestNumber ?? 0;

      if (testNumber < 0 || testNumber > tests.length || (testNumber > 0 && stage === "delivery" && waiting)) {
        fail(
          `questions[${i}].affectedTestNumber は 0 または 1〜${tests.length} の試験群番号です（導入工程の待ちは 0）。`,
          `draft.questions.${i}.affectedTestNumber`,
          "invalid_reference",
          { expected: `0..${tests.length}`, actual: testNumber },
        );
      }
      const affectedWorkNumbers = row.affectedWorkNumbers ?? [];
      for (const wn of affectedWorkNumbers) {
        if (!Number.isInteger(wn) || wn < 1 || wn > workList.length) {
          fail(
            `questions[${i}].affectedWorkNumbers の番号 ${wn} は範囲外です（1〜${workList.length}）。`,
            `draft.questions.${i}.affectedWorkNumbers`,
            "invalid_reference",
            { expected: `1..${workList.length}`, actual: wn },
          );
        }
      }
      const testObj = stage === "test" && testNumber > 0 ? tests[testNumber - 1] : null;
      const targets = affectedWorkNumbers.length
        ? affectedWorkNumbers.map(wn => "work_" + wn)
        : testObj
          ? testObj.setup
          : tasks.filter(t => t.stage === stage && !t.id.startsWith("question_")).map(t => t.id);

      for (const key of targets) {
        const targetTask = tasks.find(t => t.id === key);
        if (!targetTask || (waiting && TASK_ORDER.indexOf(targetTask.stage) < TASK_ORDER.indexOf(stage))) {
          fail(
            `questions[${i}] の承認対象「${key}」が工程「${stage}」と一致しません。`,
            `draft.questions.${i}.affectedWorkNumbers`,
            "stage_mismatch",
            { actual: key, hint: "待ちが発生する質問は、stage と同工程以降の作業を対象にしてください。" },
          );
        }
      }

      const altValues = {};
      if (changed || cannotProceed) {
        const qtyId = addInput(id + "_active", row.label + "の追加作業の有無", "1", { low: 0, base: 0, high: 0 }, basis, true);
        const items = [];
        if (extraHours > 0) {
          items.push(makeItem("labor", "追加作業", "human", ROLE_BY_STAGE[stage], extraHours, qtyId, basis));
        }
        if (extraInputTokens > 0) {
          const part = makeItem("input", "追加のAI入力", "input", "ai", extraInputTokens, qtyId, basis);
          part.alreadyAdjusted = false;
          items.push(part);
        }
        if (extraOutputTokens > 0) {
          const part = makeItem("output", "追加のAI出力", "output", "ai", extraOutputTokens, qtyId, basis);
          part.alreadyAdjusted = false;
          items.push(part);
        }
        const waitId = waiting
          ? addInput(id + "_wait", row.label + "の追加待ち", "暦日", { low: 0, base: 0, high: 0 }, basis, false)
          : null;
        const affected = tasks.filter(t => targets.includes(t.id));
        const reqs = [...new Set(affected.flatMap(t => t.requirements))];
        addTask(workId, row.alternative + "の場合の追加作業", stage, basis, items, {
          wait: waitId,
          aiActivation: qtyId,
          requirements: reqs.length ? reqs : allReqIds,
          environment: testObj?.environment ?? null,
          explicitOrder: waiting && affected.some(t => t.explicitOrder),
          localDependencies: testObj && !waiting
            ? [...testObj.execution]
            : waiting && affected.length
              ? affected[0].localDependencies.filter(k => !k.startsWith("question_") && affected.every(t => t.localDependencies.includes(k)))
              : [],
        });
        if (waiting) {
          for (const targetTask of affected) targetTask.localDependencies.push(workId);
        }
        if (testObj && items.length) {
          (testObj.additional ??= []).push(workId);
        }
        altValues[qtyId] = { low: 1, base: 1, high: 1, source: basis, basis: "provisional", kind: "fixed" };
        if (waitId) {
          altValues[waitId] = { low: waitDays, base: waitDays, high: waitDays, source: basis, basis: "provisional", kind: "fixed" };
        }
      }

      questions.push({
        id,
        label: row.label,
        owner: row.owner || "未定",
        impact: row.impact,
        quote: row.quote || "",
        affectedTestNumber: testNumber,
        gate: cannotProceed ? "blocked" : waiting ? "wait" : "extra",
        targets,
        checkHours: row.checkHours ?? null,
        unpriced: !changed && !cannotProceed,
        defaultOption: "baseline",
        options: [
          { id: "baseline", label: row.baseline, values: {}, blocks: [] },
          { id: "alternative", label: row.alternative, values: altValues, blocks: cannotProceed ? [workId] : [] },
        ],
      });
    }

    // Default token multiplier matching examples/effort-estimation/system-pricing.js
    const usedIds = new Set(inputs.map(row => row.id));
    let multiplierId = "dev_token_multiplier";
    for (let i = 2; usedIds.has(multiplierId); i++) multiplierId = "dev_token_multiplier_" + i;
    const multiplierRange = draft.pricing?.tokenMultiplier ?? { low: 2, base: 2.5, high: 3 };
    inputs.push({
      id: multiplierId,
      label: "開発AIのトークン使用量の倍率",
      unit: "倍",
      low: multiplierRange.low,
      base: multiplierRange.base,
      high: multiplierRange.high,
      kind: multiplierRange.low === multiplierRange.high ? "fixed" : "bounds",
      basis: draft.pricing?.tokenMultiplier ? "confirmed" : "provisional",
      source: draft.pricing?.tokenMultiplier
        ? "draft.pricing.tokenMultiplier で指定。"
        : "資料やコードの再読、検証、修正に使う入出力を見込んだ仮定。開発時の利用明細で見直します。",
    });
    pricing.models[0].tokenMultiplier = multiplierId;

    // Ensure at least one environment exists if pricing override provided one
    if (!pricing.environments.length) {
      ensureEnvironment("結合試験環境");
    }

    // Stage dependency ordering matching examples/effort-estimation/system-draft.cjs
    let earlier = [];
    for (const stage of TASK_ORDER) {
      const current = tasks.filter(t => t.stage === stage);
      for (const t of current) {
        const prerequisites = t.explicitOrder && stage !== "delivery" ? [] : earlier;
        const readyForTest = stage === "test"
          ? tasks.filter(other => !["test", "delivery"].includes(other.stage)).map(other => other.id)
          : [];
        t.dependencies = [...new Set([...prerequisites, ...readyForTest, ...t.localDependencies])];
        delete t.explicitOrder;
        delete t.localDependencies;
      }
      if (current.length) earlier = current.map(t => t.id);
    }

    const answers = {};
    if (draft.answers && typeof draft.answers === "object") {
      for (const [qId, optId] of Object.entries(draft.answers)) {
        const question = questions.find(q => q.id === qId);
        if (!question) {
          fail(`answers の質問ID「${qId}」が見つかりません。`, `draft.answers.${qId}`, "invalid_reference", {
            expected: questions.map(q => q.id).join(", "),
            actual: qId,
          });
        }
        if (!question.options.some(o => o.id === optId)) {
          fail(`answers.${qId} の選択肢「${optId}」が不正です。`, `draft.answers.${qId}`, "invalid_enum", {
            expected: question.options.map(o => o.id).join(", "),
            actual: optId,
          });
        }
        answers[qId] = optId;
      }
    }

    const bundle = {
      schemaVersion: 2,
      project: {
        id: projectId,
        asOf,
        title: draft.title,
        scope: draft.scope,
        ...(draft.outside ? { outside: draft.outside } : {}),
        source: { name: sourceName, text: sourceText },
      },
      settings: {
        start: startDate,
        timezone: "Asia/Tokyo",
        ...(draft.deadline ? { deadline: draft.deadline } : {}),
        ...(draft.budget != null ? { budget: draft.budget } : {}),
        ...(draft.cap != null ? { cap: draft.cap } : {}),
        holidays: draft.holidays ?? [],
        seed: draft.seed ?? 2026,
        trials: draft.trials ?? 400,
      },
      intake: { version: "mcp-draft-v1", adjustments },
      pricing,
      requirements,
      inputs,
      derived: [],
      questions,
      exclusions: [],
      answers,
      conditions: [],
      factors: [],
      tasks,
      tests,
    };

    input.prepare(bundle);
    return bundle;
  }

  const api = { buildBundleFromDraft, DraftBuildError };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemDraftBuilder = api;
})(
  typeof module === "object" && module.exports ? require("./system-input.js") : globalThis.Kakudo.effort.systemInput,
  typeof module === "object" && module.exports ? require("./system-record.js") : globalThis.Kakudo.effort.systemRecord,
);
