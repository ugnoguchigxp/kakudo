(function (model, evidence, stagesData) {
  "use strict";

  const { requireValue, bounded, range, sum } = model;
  const { stages, coefficients, unitLabels, resourceStages } = stagesData;

  function measure(project) {
    const totals = {};
    const unknown = new Set();
    const estimated = new Set(Object.keys(project.metricEstimates ?? {}).filter(key => project.metricEstimates[key].certainty === "assumed"));
    for (const req of project.requirements) {
      for (const [key, value] of Object.entries(req.metrics ?? {})) {
        if (value === null) unknown.add(key);
        else totals[key] = (totals[key] ?? 0) + bounded(value, 0, 1e12, key);
        if (req.metricEstimates?.[key]?.certainty === "assumed") estimated.add(key);
      }
    }
    return {
      method: "要求・仕様からの件数集計",
      primary: { value: Object.values(totals).length ? totals.units ?? project.requirements.length : project.requirements.length,
        unit: "実装単位" },
      counts: { ...totals, requirements: project.requirements.length, components: project.requirements.length,
        externalSystems: project.external?.length ?? 0, ...project.counts },
      unknown: [...unknown],
      ...(estimated.size ? { estimated: [...estimated] } : {}),
      sources: project.requirements.map(({ id, source }) => ({ id, ...source })),
    };
  }

  function groupSource(requirements) {
    return requirements.map(({ id, label, source }) => ({ requirement: id, label, ...source }));
  }

  function buildWbs(project, { ledger, relations = [], history = [], baselineMode = "wbs", progress = {}, vendorDelay = 0, departure } = {}) {
    requireValue(Array.isArray(project.requirements) && project.requirements.length > 0 && project.requirements.length <= 28,
      "要求事項を1〜28件指定してください。");
    requireValue(new Set(project.requirements.map(req => req.id)).size === project.requirements.length
      && project.requirements.every(req => typeof req.id === "string" && typeof req.label === "string" && req.label.trim()
        && req.source && (!req.stages || Array.isArray(req.stages) && req.stages.every(key => Object.hasOwn(stages, key)))),
    "要求ID、要求内容、出典、対象工程を確認してください。");
    requireValue(["wbs", "analogy", "parametric", "bayes"].includes(baselineMode), "基準工数の見積方式を確認してください。");
    bounded(vendorDelay, 0, 120, "追加外部待ち日数");
    const size = measure(project);
    const stageBase = project.counts ?? {};
    const work = [];
    const references = new Map(relations.filter(row => row.level === "task").map(row => [row.queryId, row]));
    requireValue(ledger?.estimates, "単位工数を含む仮定台帳を指定してください。");
    const defaultWait = ledger.estimates["E-020"];
    const question = {
      fit: ["Q-002"], requirements: ["Q-004"], migration: ["Q-003"], system: ["Q-004"], performance: ["Q-004"],
      implementation: ["Q-005", "Q-006"], integration: ["Q-001"], coordination: ["Q-001"],
    };

    function add(stage, id, dependencies, reqs, count, tag, options = {}) {
      const [name, deliverable, acceptance, skill, unit, aiShare, suitability, resources, agent] = stages[stage];
      const estimate = ledger.estimates[coefficients[stage]];
      const { quantityEstimate, quantityDriver, complexityDetail, ...taskOptions } = options;
      const inferred = !quantityEstimate && (count === undefined
        || reqs.some(req => req.source.kind === "requirements-text") && !options.measured);
      bounded(count ?? 1, 0, unit === "rows" ? 1e12 : 400, name + "の規模");
      const quantity = count ?? 1;
      if (!quantity && !options.wait) return;
      if (quantityEstimate) {
        range(quantityEstimate, name + "の規模", 0, 400);
        requireValue(quantityEstimate.base === quantity, name + "の標準件数が一致しません。");
      }
      const complexity = complexityDetail ? ledger.estimates["E-021"] : null;
      const ratesPerUnit = { low: estimate.low * (complexity?.low ?? 1), base: estimate.base * (complexity?.base ?? 1),
        high: estimate.high * (complexity?.high ?? 1) };
      const low = ratesPerUnit.low * (quantityEstimate?.low ?? quantity) * (inferred ? 0.7 : 1);
      const base = ratesPerUnit.base * quantity;
      const high = ratesPerUnit.high * (quantityEstimate?.high ?? quantity) * (inferred ? 1.6 : 1);
      let effort = { low, base, high };
      const similar = references.get(id) ?? references.get(stage);
      let training = history;
      if (similar?.results?.length) {
        const shortlist = new Set(similar.results.filter(row => row.compatible).map(row => row.id));
        training = history.filter(row => shortlist.has(row.id));
      }
      const rates = base && history.length ? evidence.referenceRates(
        baselineMode === "parametric" ? history : training,
        { level: "task", unit, family: project.family, size: quantity, quality: project.quality, stage },
        project.start,
      ) : null;
      const alternative = baselineMode === "parametric" ? rates?.parametric : rates?.analogy;
      let source = estimate.source;
      if (baselineMode !== "wbs" && alternative) {
        const weight = baselineMode === "bayes" ? rates.ids.length / (8 + rates.ids.length) : 1;
        const updated = (1 - weight) * base + weight * alternative.p50;
        effort = { low: Math.min(low, alternative.p10, updated), base: updated,
          high: Math.max(high, alternative.p90, updated) };
        source = baselineMode === "analogy" ? "ANALOG" : "MODEL";
      }
      const perItem = quantityEstimate?.perItem;
      const effortFactors = quantityDriver && perItem && source === estimate.source ? {
        quantity: quantityDriver,
        perItem: { low: perItem.low * ratesPerUnit.low, base: perItem.base * ratesPerUnit.base, high: perItem.high * ratesPerUnit.high },
      } : undefined;
      const item = {
        id, name: tag ? name + " · " + tag : name, stage, skill, dependencies: [...new Set(dependencies)].filter(
          dependency => work.some(task => task.id === dependency)),
        deliverable, acceptance: stage === "system" ? project.acceptance : acceptance,
        requirements: reqs.map(req => req.id), sources: groupSource(reqs),
        estimateType: "inferred-wbs", size: { value: quantity, unit: unitLabels[unit], key: unit,
          certainty: quantityEstimate?.certainty ?? (inferred ? "assumed" : "counted"),
          ...(quantityEstimate ? { estimate: quantityEstimate } : {}) },
        effort, ...(effortFactors ? { effortFactors } : {}), aiShare, suitability,
        difficulty: options.difficulty ?? (project.complexity === "高" ? 1.25 : 1),
        resources: resources ?? [], agent: agent ?? false, qualityRisk: stage === "implementation" ? 0.21 : stage === "migration" ? 0.19 : 0.1,
        scopeSensitive: ["requirements", "detail", "implementation", "unit", "system"].includes(stage),
        technical: ["architecture", "implementation", "integration", "regression", "infrastructure", "migration"].includes(stage),
        ...taskOptions,
        remaining: typeof progress[id] === "object" ? progress[id].remaining : progress[id] ?? 1,
        basis: { kind: source, estimateId: coefficients[stage], revision: estimate.revision,
          text: `${quantity} ${unitLabels[unit]} × ${estimate.base} 人日/${unitLabels[unit]}`
            + (complexity ? ` × 複雑さ ${complexity.base} 倍` : ""),
          ...(complexity ? { complexity: { detail: complexityDetail, estimateId: "E-021", revision: complexity.revision,
            low: complexity.low, base: complexity.base, high: complexity.high } } : {}),
          alternatives: rates, weightedFrom: source === estimate.source ? null : baselineMode },
        assumptions: ["F-001", "F-002", "F-003", "H-001", "H-002", coefficients[stage], estimate.revision,
          ...(options.wait && !options.waitIncludesRisk ? ["E-020", defaultWait.revision] : []),
          ...(complexity ? ["E-021", complexity.revision] : []), ...(question[stage] ?? [])].filter((item, i, list) => list.indexOf(item) === i),
        risks: question[stage] ?? [],
      };
      work.push(item);
    }

    const requirements = project.requirements;
    const common = project.metricEstimates ?? {};
    const at = key => ({ quantityEstimate: common[key] });
    add("requirements", "REQ", [], requirements, requirements.length, "", { measured: true });
    add("fit", "GAP", ["REQ"], requirements, stageBase.gaps, "", at("gaps"));
    add("architecture", "ARCH", ["GAP"], requirements, requirements.length, "", { measured: true });
    add("environment", "ENV", ["REQ"], requirements, stageBase.environments, "", at("environments"));
    add("management", "PM-START", ["REQ"], requirements, 1, "計画");
    const external = project.external ?? [{ id: "approval", label: "受入条件の確認" }];
    const contacts = external.length ? external : [{ label: "受入条件の確認" }];
    const coordination = contacts.map((target, i) => {
      const id = "COORD-" + (i + 1);
      if (target.wait) range(target.wait, `${target.label}の外部待ち`, 0, 365);
      const waitDays = target.wait ?? {
        low: defaultWait.low + vendorDelay, base: defaultWait.base + vendorDelay, high: defaultWait.high + vendorDelay,
      };
      add("coordination", id, ["REQ", "PM-START"], requirements, (stageBase.workshops ?? 3) / contacts.length, target.label,
        { ...at("workshops"), ...(target.id ? { system: target.id, wait: waitDays,
          ...(target.wait ? { waitIncludesRisk: true } : {}) } : {}) });
      return id;
    });
    const defaultCoordination = coordination.filter((_, i) => !contacts[i].gates?.length);

    const terminal = [];
    for (let i = 0; i < requirements.length; i++) {
      const req = requirements[i];
      const prefix = "S" + (i + 1);
      const orders = new Set(req.stages ?? resourceStages);
      const systemIndex = external.findIndex(target => target.id === req.subject);
      const group = systemIndex >= 0 && !external[systemIndex].gates?.length ? [coordination[systemIndex]] : [];
      const system = systemIndex >= 0 ? external[systemIndex].id : undefined;
      const quantityDriver = req.countEstimate ? { ...req.countEstimate, id: req.id } : undefined;
      const draft = [
        ["detail", "DES", ["ARCH"], {}],
        ["infrastructure", "INFRA", ["ARCH", "ENV", ...group], {}],
        ["implementation", "DEV", ["DES", "INFRA", "ENV", "ARCH"], { difficulty: project.family === "agents" ? 0.8 : (project.complexity === "高" ? 1.25 : 1) }],
        ["review", "REV", ["DEV", "INFRA"], {}],
        ["unit", "UNIT", ["DEV", "INFRA", "ENV"], {}],
        ["migration", "MOVE", ["DES", "DEV", "ENV", ...group], { system }],
        ["integration", "INT", ["REV", "UNIT", "DEV", "MOVE", "INFRA", "ENV", ...group], { system }],
        ["regression", "REG", ["INT", "REV", "UNIT", "DEV"], {}],
      ];
      for (const [stage, suffix, after, options] of draft) {
        if (!orders.has(stage)) continue;
        const dependencies = after.map(id => ["ENV", "ARCH", ...coordination].includes(id) ? id : prefix + "-" + id);
        const id = prefix + "-" + suffix;
        const unit = stages[stage][4];
        add(stage, id, dependencies, [req], req.metrics?.[unit], req.label,
          { ...options, quantityEstimate: req.metricEstimates?.[unit], quantityDriver, complexityDetail: req.complexityDetail });
        if (work.at(-1).id === id) terminal.push(id);
      }
    }
    add("system", "SYS", [...terminal, ...defaultCoordination], requirements, stageBase.acceptanceCases, "", at("acceptanceCases"));
    add("performance", "PERF", [...terminal, "ENV"], requirements, stageBase.loadCases, "", at("loadCases"));
    add("security", "SEC", [...terminal, "ARCH"], requirements, stageBase.controls, "", at("controls"));
    const milestone = common.milestones;
    const remainingMilestones = milestone && { ...milestone,
      low: Math.max(1, milestone.low - 1), base: Math.max(1, milestone.base - 1), high: Math.max(1, milestone.high - 1) };
    add("management", "PM-GATE", [...terminal, "PM-START"], requirements, Math.max(1, (stageBase.milestones ?? 3) - 1), "進捗・判定",
      { quantityEstimate: remainingMilestones });
    add("release", "REL", ["SYS", "PERF", "SEC", "PM-GATE", ...defaultCoordination], requirements, stageBase.releases, "", at("releases"));
    add("handover", "OPS", ["REL"], requirements, stageBase.handoffs, "", at("handoffs"));
    for (const [index, { gates, label }] of contacts.entries()) {
      if (!gates) continue;
      requireValue(Array.isArray(gates), `${label}で止まる工程を確認してください。`);
      for (const gate of gates) {
        requireValue(gate && !["requirements", "management", "coordination"].includes(gate.stage), `${label}で止まる工程を確認してください。`);
        const matches = work.filter(task => task.stage === gate.stage && (!gate.requirement || task.requirements.includes(gate.requirement)));
        requireValue(matches.length === 1, `${label}で止まる工程を確認してください。`);
        const dependencies = matches[0].dependencies;
        const coordinationTask = coordination[index];
        if (!dependencies.includes(coordinationTask)) dependencies.push(coordinationTask);
      }
    }
    for (const id of Object.keys(progress)) requireValue(work.some(task => task.id === id), `進捗の作業ID ${id} がありません。`);

    const remaining = work.filter(task => task.remaining !== 0);
    const kept = new Set(remaining.map(task => task.id));
    const completed = work.filter(task => !kept.has(task.id));
    for (const task of completed) {
      requireValue(task.dependencies.every(id => !kept.has(id)), `${task.id} の完了より前に依存作業を完了してください。`);
    }
    const tasks = remaining.map(task => ({ ...task, dependencies: task.dependencies.filter(id => kept.has(id)) }));
    const unknown = Object.values(progress).some(value => typeof value === "object" ? value.remaining < 1 && value.actual == null : value < 1);
    const actual = unknown ? null : sum(Object.values(progress).map(value => typeof value === "object" ? bounded(value.actual ?? 0, 0, 1e6, "実績工数") : 0));
    const affected = {};
    for (const task of work) {
      for (const id of task.assumptions) {
        affected[id] ??= { tasks: [], outcomes: ["工数", "開発原価", "納期"] };
        affected[id].tasks.push(task.id);
      }
    }
    return { tasks, size, completed, actual, affected, departure };
  }

  function queries(project, ledger) {
    const generated = buildWbs(project, { ledger });
    function query(id, level, text, size, unit, stage) {
      return { id: project.id + "/" + id, queryId: id, level, text, size, unit, stage, family: project.family,
        stack: project.stack, quality: project.quality, complexity: project.complexity, novelty: project.novelty,
        nonfunctional: project.constraints.join(" "), team: "社内主体", experience: "混成", ai: "off", reuse: project.reuse,
        dependencies: project.external.map(item => item.id), asOf: project.start };
    }
    return [
      query("project", "project", [project.title, project.description, ...project.requirements.map(row => row.label)].join(" / "),
        generated.size.primary.value, "units"),
      ...generated.tasks.map(task => query(task.id, "task", task.name + " / " + task.deliverable, task.size.value, task.size.key, task.stage)),
    ];
  }

  const api = { measure, buildWbs, queries };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).wbs = api;
})(
  typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./evidence.js") : globalThis.Kakudo.effort.evidence,
  typeof module === "object" && module.exports ? require("./stages.js") : globalThis.Kakudo.effort.stages,
);
