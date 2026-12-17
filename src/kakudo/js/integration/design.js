(() => {
  "use strict";

  const policy = typeof module === "object" ? require("./source-policy.js") : Kakudo.integration.sourcePolicy;
  const roles = { source: "取得", lookup: "参照", target: "更新" };
  const methods = { copy: "転記", convert: "型変換", codes:"コード変換", concat: "文字列結合", sum: "合計", omit: "接続しない" };
  const quantities = { "":"未設定", each:"行ごとに処理", unique:"1件だけ許可", aggregate:"集合を集計" };
  const joins = {one:"1対1", many:"1対多", reverse:"多対1", both:"多対多（組を指定）"};
  const blankPlan = name => ({ name, excluded: [], bindings: {}, join: null, notes: {}, answers:{}, audit:[] });

  function defaults(op) {
    const read = ["GET","HEAD","OPTIONS"].includes(op.method);
    return {
      enabled: op.method !== "?", role: read ? (op.parameters.some(f => f.required) ? "lookup" : "source") : "target",
      request: op.requests.length === 1 ? op.requests[0].key : "",
      response: op.responses.length === 1 ? op.responses[0].key : "",
    };
  }

  function select(ops, config) {
    return ops.filter(op => config[op.id]?.enabled).map(op => {
      const spec = config[op.id], errors = [...op.errors];
      const fields = (variants, key, label) => {
        if (!variants.length) return [];
        const side = variants.find(v => v.key === key);
        if (!side) errors.push(label + "を選択してください");
        if (side?.error) errors.push(side.error);
        return side?.fields ?? [];
      };
      const input = [...op.parameters, ...fields(op.requests, spec.request, "要求形式")];
      const output = fields(op.responses, spec.response, "応答");
      const identify = (items, side, variant) => items.map(f => ({
        ...f, op: op.id, id: JSON.stringify([op.id,side,f.path.startsWith("$") ? variant : "parameter",f.path]),
      }));
      return { ...op, ...spec, errors, inputs: identify(input,"in",spec.request), outputs: identify(output,"out",spec.response) };
    });
  }

  // These are structural suggestions, not calibrated probabilities. Only the
  // leading definition is compared so that prose listing exceptions is not a match.
  const normalize = text => text.normalize("NFKC").toLowerCase().replace(/[\s_.\-/]/g, "");
  const definition = f => normalize(f.description.split(/[。.;；\n]/)[0]);
  const numeric = f => ["integer","number"].includes(f.type);
  function affinity(source, target) {
    const a = source.normalName, b = target.normalName;
    if (a === b && a !== "value") {
      if (source.path === target.path) return [5, "項目パスが一致"];
      return [4, "項目名が一致"];
    }
    const x = source.meaning, y = target.meaning;
    if (x && x === y) return [3, "説明が一致"];
    if (Math.min(x.length, y.length) >= 3 && (x.endsWith(y) || y.endsWith(x))) return [2, "説明の末尾が一致"];
    return [0, ""];
  }
  function decorate(f) {
    return { ...f, normalName: normalize(f.name), meaning: definition(f) };
  }

  function condition(s, t) {
    if (s.type !== t.type && !(s.type === "integer" && t.type === "number")) return "型変換が必要";
    if (s.nullable && !t.nullable) return "null の扱いを確認";
    if (t.required && !s.required) return "取得元は任意項目";
    if (Object.keys(t.constraints).some(k => JSON.stringify(t.constraints[k]) !== JSON.stringify(s.constraints[k]))) {
      return "書式・範囲・単位などの制約を確認";
    }
    if (["x-unit","x-currency","x-code-system"].some(k => s.constraints[k] !== t.constraints[k])) return "単位やコード体系を確認";
    return "";
  }

  function assigned(fields, target, binding, rule) {
    const options = [];
    for (const s of fields) {
      if (s.op === target.op || !policy.permits(rule, s.id)) continue;
      const [score, reason] = affinity(s, target);
      if (score) options.push({ source: s, score, reason, check: condition(s, target) });
    }
    options.sort((a,b) => Number(!!a.check) - Number(!!b.check) || b.score - a.score);
    const row = { target, options, sources: [], kind: "copy", manual: !!binding, reason: "", problem: "", check: "" };
    if (!binding) {
      if (!options.length) return row;
      const best = options[0];
      row.sources = [best.source];
      row.reason = best.reason;
      row.check = best.check;
      if (options[1]?.score === best.score && !!options[1].check === !!best.check) row.check = "同順位の取得元を選択してください";
      if (row.check === "型変換が必要") row.kind = "convert";
      return row;
    }
    row.kind = binding.kind;
    row.reason = "個別に指定";
    if (row.kind === "omit") return row;
    row.sources = binding.sources.map(id => fields.find(f => f.id === id && f.op !== target.op)).filter(Boolean);
    if (!row.sources.length || row.sources.length !== binding.sources.length) row.problem = "指定した取得元がありません";
    else if (row.sources.some(f => !policy.permits(rule, f.id))) {
      const rejected = row.sources.filter(f => !policy.permits(rule, f.id)).map(f => f.path);
      row.problem = "取得元ルール違反（" + rejected.join("、") + "） " + rule.reason;
    }
    else if (row.kind === "codes") {
      row.codes=binding.codes;
      if (row.sources[0].type!=="string" || !row.codes || !Object.keys(row.codes).length)
        row.problem="文字列コードの対応表が必要です";
      else if (row.sources[0].constraints.enum?.some(k=>!Object.hasOwn(row.codes,k)))
        row.problem="取得元の列挙値に未登録のコードがあります";
      else if (target.constraints.enum && Object.values(row.codes).some(v=>!target.constraints.enum.includes(v)))
        row.problem="変換先の列挙値にないコードがあります";
      else row.check="コードの対応表を確認";
    }
    else if (row.kind === "concat" && target.type !== "string") row.problem = "結合先は文字列を指定してください";
    else if (row.kind === "sum" && (!numeric(target) || row.sources.some(f => !numeric(f)))) row.problem = "合計には数値項目を指定してください";
    else if (row.kind === "copy") {
      row.check = condition(row.sources[0], target);
      if (row.check === "型変換が必要") row.problem = row.check;
    } else row.check = "変換規則を確認";
    return row;
  }

  function proposeJoin(ops) {
    const sources = ops.filter(o => o.role === "source" && o.outputs.some(f => f.path.includes("[*]")));
    if (sources.length < 2) return null;
    const options = sources[0].outputs.filter(f => f.path.includes("[*]") && f.required);
    for (const f of options.sort((a,b) => Number(/id$|key$/i.test(b.name)) - Number(/id$|key$/i.test(a.name)))) {
      const keys = sources.map(o => o.outputs.filter(s => s.path.includes("[*]") && s.name === f.name && s.type === f.type && s.required));
      if (keys.every(k => k.length === 1)) return { keys: keys.map(k => k[0].id), mode: "one" };
    }
    return { keys: [], mode: "one" };
  }

  // Kahn layers drive the drawing and cycle checks, including dependencies on
  // previous writes. A join consumes several source rows before the fan-out.
  function layout(nodes, edges) {
    const remaining = new Set(nodes.map(n => n.id)), layers = [];
    while (remaining.size) {
      const dependent = new Set(edges.filter(e => remaining.has(e.from)).map(e => e.to));
      const group = [...remaining].filter(id => !dependent.has(id));
      if (!group.length) break;
      layers.push(group);
      for (const id of group) remaining.delete(id);
    }
    return { layers: remaining.size ? [...layers, [...remaining]] : layers, blocked: [...remaining] };
  }

  function calculate(selected, plan, sourcePolicy) {
    if (selected.length > 60) throw Error("1回に比較する操作は60件以内に絞ってください。");
    const ops = selected.filter(op => !plan.excluded.includes(op.id));
    const byId = new Map(selected.map(o => [o.id,o]));
    const fields = ops.flatMap(op => op.outputs.map(decorate));
    const inputs = ops.flatMap(op => op.inputs.map(decorate));
    if (fields.length * inputs.length > 1200000 || fields.length + inputs.length > 5000) {
      throw Error("項目の組み合わせが多すぎます。選択する操作を減らしてください。");
    }
    const rules = new Map(sourcePolicy?.rules.map(rule => [rule.target,rule]));
    let alternatives=0;
    const rows = inputs.map(t => {
      const b = plan.bindings[t.id], rule = rules.get(t.id);
      const row = assigned(byId.get(t.op).role==="source" ? [] : fields, t, b, rule);
      if (rule) row.rule = rule;
      alternatives+=row.options.length;
      if(alternatives>25000)throw Error("候補が25,000件を超えました。選択した操作を絞ってください。");
      row.cardinality = b?.cardinality || "";
      row.collection = row.sources.some(f => f.arrays?.length) && !t.arrays?.length;
      return row;
    });
    const issues = [], links = new Map();
    function issue(op, detail, blocking = true, field = "") {
      issues.push({ op, detail, blocking, field, id:JSON.stringify([op,field,detail]) });
    }
    // Keep the project target set independent of the plan's excluded operations.
    const targets = selected.filter(o => o.role === "target").map(o => ({
      op: o, total: o.inputs.filter(f => f.required).length, covered: 0,
    }));
    for (const op of selected) {
      if (plan.excluded.includes(op.id)) {
        if (op.role === "target") issue(op.id, "業務上の更新先が案から外れています");
        continue;
      }
      for (const error of op.errors) issue(op.id, error);
      if (op.role === "lookup" && op.outputs.some(f => f.path.includes("[*]"))) {
        issue(op.id, "参照結果が1件に決まるか確認。0件・複数件では更新を保留", false);
      }
    }
    for (const row of rows) {
      const { target: t, sources } = row;
      if (byId.get(t.op).role==="source" && !row.problem) {
        if(t.required)issue(t.op,t.path+"　取得条件を仮想入力で指定してください",false,t.id);
        continue;
      }
      if (row.problem || (t.required && !sources.length)) issue(t.op, t.path + "　" + (row.problem || "取得元が不足"), true, t.id);
      if (row.collection && !row.cardinality) {
        issue(t.op, t.path+"　一覧から単一項目に渡す件数規則を選択してください", true, t.id);
      }
      if (row.cardinality && (!row.collection || sources.some(f=>f.arrays?.length && byId.get(f.op).role!=="source" && row.cardinality!=="unique"))) {
        issue(t.op,t.path+"　参照・更新の応答は1件だけ許可してください",true,t.id);
      }
      if (row.cardinality === "aggregate" && !["sum","concat"].includes(row.kind)) {
        issue(t.op, t.path+"　集計方法に合計または文字列結合を選択してください", true, t.id);
      }
      if (row.check && !row.problem) issue(t.op, t.path + "　" + row.check, row.check.startsWith("同順位"), t.id);
      if (t.required && sources.length && !row.problem) {
        const item = targets.find(x => x.op.id === t.op);
        if (item) item.covered++;
      }
      for (const from of new Set(sources.map(s => s.op))) {
        const key = JSON.stringify([from,t.op]);
        if (!links.has(key)) links.set(key, { from, to: t.op, rows: [] });
        links.get(key).rows.push(row);
      }
    }
    const connections = [...links.values()];
    const join = plan.join === false ? null : plan.join ?? proposeJoin(ops);
    const keys = (join?.keys ?? []).map(id => fields.find(f => f.id === id)).filter(Boolean);
    const members = new Set(keys.map(k => k.op));
    const nodes = [...ops];
    let edges = connections;
    if (join) {
      if (members.size < 2 || keys.length !== join.keys.length || new Set(keys.map(k => k.type)).size !== 1) {
        issue("join", "複数の一覧を結合するキーを指定してください");
      } else {
        issue("join", joins[join.mode] + "の結合条件と、重複・欠落時の処理を確認", false);
      }
      nodes.push({ id: "join", name: "結合", keys });
      edges = [
        ...connections.filter(l => !members.has(l.from)),
        ...[...members].map(from => ({ from, to: "join" })),
        ...[...new Set(connections.filter(l => members.has(l.from)).map(l => l.to))].map(to => ({ from: "join", to })),
      ];
    }
    const graph = layout(nodes, edges);
    for (const id of graph.blocked) issue(id, "循環または循環に依存する接続があります");
    for (const op of ops) {
      if (op.role !== "target" && !connections.some(l => l.from === op.id) && !members.has(op.id)) {
        issue(op.id, "この操作の出力は未接続です", false);
      }
    }

    const active = new Set(ops.map(o => o.id));
    // Review notes follow the exact upstream contract and selected expressions.
    // A changed version must never silently inherit a prior confirmation.
    const basis = {}, ancestors = new Map();
    const contracts = new Map(ops.map(o=>[o.id,[o.id,o.request,o.response,o.role,o.versionKey]]));
    function lineage(id) {
      if (!ancestors.has(id)) {
        const parents = new Set([id]);
        for (const parent of parents) for (const e of edges) if (e.to === parent) parents.add(e.from);
        ancestors.set(id,parents);
      }
      return ancestors.get(id);
    }
    const signature = r => [r.target.id,r.kind,r.cardinality,r.codes,r.sources.map(s=>s.id),
      r.options.map(o=>[o.source.id, byId.get(o.source.op).versionKey, o.score,o.check]),
      ...(r.rule ? [sourcePolicy.revision, r.rule] : [])];
    const grouped = new Map();
    for (const row of rows) {
      if (!grouped.has(row.target.op)) grouped.set(row.target.op,[]);
      grouped.get(row.target.op).push(signature(row));
    }
    for (const node of nodes) {
      const parents=lineage(node.id);
      basis[node.id] = JSON.stringify([...parents].map(id =>
        id==="join" ? [id,join] : [contracts.get(id),grouped.get(id)]));
    }
    // Operation notes are context only. An answer can resolve only the exact
    // non-blocking issue it was recorded for, never another item on the same API.
    const stale = Object.keys(plan.notes).filter(id => plan.notes[id].basis !== basis[id]);
    const pending = [];
    for (const item of issues) {
      const r=item.field && rows.find(r=>r.target.id===item.field);
      item.basis = r ? JSON.stringify([signature(r),r.target,byId.get(item.op).security,
        byId.get(item.op).permissions,r.sources.map(f=>basis[f.op]),join?.keys?.some(k=>r.sources.some(f=>f.op===fields.find(x=>x.id===k)?.op)) ? join : null])
        : basis[item.op];
      const answer=plan.answers?.[item.id];
      if (answer && answer.basis!==item.basis && !stale.includes(item.op)) stale.push(item.op);
      if (item.blocking || !answer?.evidence?.trim() || !answer?.owner?.trim() || answer.basis!==item.basis) pending.push(item);
    }
    for (const [key,answer] of Object.entries(plan.answers || {})) {
      if (!issues.some(i=>i.id===key) && basis[answer.op] && !stale.includes(answer.op)) stale.push(answer.op);
    }
    for (const id of stale) if (basis[id]) {
      issue(id,"条件が変わりました。以前の確認を見直してください");
      pending.push(issues.at(-1));
    }
    const unknown = targets.some(t => t.op.errors.length);
    const total = targets.reduce((sum,t) => sum + t.total,0);
    const covered = targets.reduce((sum,t) => sum + t.covered,0);
    return {
      plan, ops, byId, active, rows, fields, connections, join, keys, nodes, edges, ...graph, issues, pending, basis, stale, targets, sourcePolicy,
      total, covered, coverage: unknown ? "判定不能" : total ? covered + " / " + total : "必須なし",
      status: pending.length ? "採用保留" : "比較のみ",
    };
  }

  function matrix(result, source, target, all) {
    const rows = result.rows.filter(row => row.target.op === target.id);
    const mapped = rows.filter(row => row.sources.some(f => f.op === source.id));
    const marked = result.pending.some(i => i.op === source.id || i.op === target.id && (!i.field || mapped.some(r => r.target.id === i.field)));
    if (!all) return { label: mapped.length ? mapped.length + "項目" : "—", marked, rows: mapped };
    const options = rows.filter(row => row.options.some(o => o.source.op === source.id));
    const matches = [...new Set([...options, ...mapped])];
    let label = "直接渡せる";
    if (mapped.some(r => r.sources.some(f => f.op === source.id && !policy.permits(r.rule, f.id)))) label = "取得元ルール違反";
    else if (source.errors.length || target.errors.length || source.id === target.id) label = "判定不能";
    else if (!matches.length) label = "候補なし";
    else if (matches.some(r => r.sources.length > 1) || rows.some(r => r.target.required && !matches.includes(r))) label = "組み合わせ";
    else if (matches.some(r => r.options.find(o => o.source.op === source.id)?.check || r.kind !== "copy")) label = "変換・確認";
    return { label, marked, rows: matches };
  }

  function answer(report,item,owner,evidence) {
    const plan=report.plan;
    if (!report.issues.includes(item) || item.blocking || !owner.trim() || !evidence.trim()) throw Error("担当者と確認根拠が必要です");
    const entry={op:item.op,field:item.field,detail:item.detail,owner:owner.trim(),evidence:evidence.trim(),basis:item.basis,at:new Date().toISOString()};
    (plan.answers ??= {})[item.id]=entry;
    (plan.audit ??= []).push({...entry,action:"answer"});
  }
  function revoke(plan,id) {
    if (!plan.answers?.[id]) return;
    (plan.audit ??= []).push({...plan.answers[id],at:new Date().toISOString(),action:"revoke"});
    delete plan.answers[id];
  }
  const api = { roles, methods, quantities, joins, answer, revoke, blankPlan, defaults, select, calculate, matrix };
  if (typeof module === "object") module.exports = api;
  else ((globalThis.Kakudo ??= {}).integration ??= {}).design = api;
})();
