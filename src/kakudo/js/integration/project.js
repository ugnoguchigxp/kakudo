(() => {
  "use strict";

  const node = typeof module === "object";
  const reader = node ? require("./openapi.js") : Kakudo.integration.openapi;
  const design = node ? require("./design.js") : Kakudo.integration.design;
  const policy = node ? require("./source-policy.js") : Kakudo.integration.sourcePolicy;
  const { toCsv } = node ? require("../data/csv.js") : Kakudo.data.csv;
  const version = "kakudo.open-api-comparison.v1";
  // Older readers must reject a protected project instead of discarding its policy.
  const protectedVersion = "kakudo.open-api-comparison.v2";
  const cap = 32 * 1024 ** 2;
  const newProject = () => ({ name: "新しい案件", files: [], ops: [], config: {}, plans: [], current: 0, history: [] });

  const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify(value)))), b => b.toString(16).padStart(2,"0")).join("");

  function instances(files, repeats = []) {
    const ops = reader.catalog(files);
    for (const use of repeats) {
      const op=ops.find(o=>o.id===use.source && !o.instance);
      if (op) ops.push({...op,id:use.id,instance:use.source,name:op.name+" · "+use.label});
    }
    return ops;
  }
  async function repeat(project,op,label) {
    if (!label.trim() || (project.repeats?.length || 0)>=60) throw Error("使用名を指定してください。追加は60件までです。");
    const id="use-"+crypto.randomUUID();
    const repeats=[...(project.repeats || []),{source:op.instance || op.id,id,label:label.trim()}];
    const updated=await refresh({...project,repeats},project.files);
    updated.config[id]={...project.config[op.id],enabled:true};
    return updated;
  }
  async function refresh(project, files) {
    const ops = instances(files,project.repeats);
    const config = {};
    await Promise.all(ops.map(async op => {
      const file = files.find(f => f.id === op.file);
      op.system = file.system;
      op.filename = file.name;
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(op)));
      op.versionKey = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      config[op.id] = project.config[op.id] ?? design.defaults(op);
    }));
    const removed = project.ops.filter(o => project.config[o.id]?.enabled && !config[o.id]);
    const changes = [];
    for (const op of ops) {
      const old = project.ops.find(o => o.id === op.id);
      if (!old) changes.push(op.method + " " + op.path + " を追加");
      else if (old.versionKey !== op.versionKey) {
        const fields = a => [...a.parameters, ...[...a.requests, ...a.responses].flatMap(v => v.fields)];
        const before = fields(old), after = fields(op);
        const diff = [
          ...before.filter(f => !after.some(t => t.path === f.path)).map(f => f.path + " 削除"),
          ...after.flatMap(f => {
            const t = before.find(a => a.path === f.path);
            if (!t) return [f.path + " 追加"];
            if (t.type !== f.type) return [f.path + " " + t.type + " → " + f.type];
            if (JSON.stringify([t.constraints,t.arrays,t.when]) !== JSON.stringify([f.constraints,f.arrays,f.when])) return [f.path+" 制約変更"];
            if (t.required !== f.required) return [f.path + (f.required ? " 必須化" : " 任意化")];
            return [];
          }),
        ];
        changes.push(op.method + " " + op.path + "　" + (diff.join("、") || "定義変更"));
      }
    }
    for (const op of removed) changes.push(op.method + " " + op.path + " を削除");
    const history = [...project.history];
    if (project.files.length && changes.length) history.unshift(changes.join("\n"));
    return { ...project, files, ops, config, history, removed: [...(project.removed || []), ...removed.map(op => op.id)]
      .filter(id => !config[id]) };
  }

  // Stage the full batch first so a $ref can point to a later file. An invalid
  // replacement never destroys the previous version or its review state.
  async function add(project, sources, replace = null) {
    const files = [...project.files], errors = [];
    for (const source of sources) {
      try {
        const file = await reader.read(source.name, source.text, replace || "f" + crypto.randomUUID());
        const index = files.findIndex(f => f.id === replace);
        file.system = files[index]?.system || String(file.doc.info?.title || file.name.replace(/\.[^.]+$/, "")).slice(0,100);
        if (index === -1) files.push(file);
        else files[index] = file;
      } catch (e) { errors.push(source.name + "　" + e.message); }
    }
    return { project: await refresh(project, files), errors };
  }

  function setSourcePolicy(project, next) {
    // Resolve the entire replacement before altering the project or its approvals.
    if (next !== null) policy.bind(next, design.select(project.ops, project.config));
    const old = project.sourcePolicy ?? null;
    if (JSON.stringify(old) === JSON.stringify(next)) return false;
    for (const plan of project.plans) revokeApproval(plan);
    if (next === null) delete project.sourcePolicy;
    else project.sourcePolicy = structuredClone(next);
    project.history.unshift("取得元ルール　" + (old?.revision ?? "なし") + " → " + (next?.revision ?? "なし"));
    return true;
  }

  function results(project) {
    const selected = design.select(project.ops, project.config);
    const rules = Object.hasOwn(project,"sourcePolicy") ? policy.bind(project.sourcePolicy, selected) : undefined;
    if (!selected.some(op => op.role === "target")) throw Error("更新先の操作を1つ以上選んでください。");
    if (selected.length < 2) throw Error("データを渡す操作と受け取る操作を選んでください。");
    if (project.removed?.length) throw Error("選択した操作が削除されました。API一覧で変更を確認してください。");
    const lookups = selected.filter(o => o.role === "lookup").map(o => o.id);
    if (!project.plans.length) {
      project.plans.push({ ...design.blankPlan("直接連携"), direct: true });
    }
    // Offer the variant once, even if the first lookup is added later. A
    // deleted variant must stay deleted across navigation and reopening.
    if (lookups.length && !project.lookupOffered && project.plans.every(p => p.direct)) {
      project.plans.push(design.blankPlan("参照を追加"));
      project.current = 1;
    }
    if (lookups.length) project.lookupOffered = true;
    return project.plans.map(p => {
      if (p.direct) p.excluded = lookups;
      return design.calculate(selected, p, rules);
    });
  }

  // Keep the structure for later re-evaluation, but don't copy examples,
  // endpoints, tokens, defaults or author information to a design file.
  const omit = new Set(["example","examples","default","servers","securitySchemes","externalDocs","contact","license","links","callbacks"]);
  const maps = new Set(["properties","schemas","$defs","paths","headers","content","responses","parameters","requestBodies","security"]);
  const extensions=new Set(["x-unit","x-currency","x-code-system","x-precision","x-scale","x-timezone","x-key-role","x-required-permissions"]);
  // Only copy definitions actually reached via a local reference in an extension.
  // Never retain unrelated values merely because they share the same parent.
  function sanitized(files) {
    const targets=new WeakSet(), branches=new WeakSet(), seen=new WeakSet();
    function scan(value,file) {
      if(!value || typeof value!=="object" || seen.has(value)) return;
      seen.add(value);
      if(typeof value.$ref==="string"){
        const [name,ptr=""]=value.$ref.split("#");
        const matches=name ? files.filter(f=>f.name===decodeURIComponent(name).replace(/^\.\//,"")):[file];
        if(matches.length===1 && ptr.startsWith("/")){
          const dest=matches[0];
          let next=dest.doc;
          for(const part of decodeURIComponent(ptr).slice(1).split("/")){
            const key=part.replaceAll("~1","/").replaceAll("~0","~");
            if(!next || !Object.hasOwn(next,key)) {next=null;break;}
            next=next[key];
            if(next && typeof next==="object") branches.add(next);
          }
          if(next && typeof next==="object"){targets.add(next);scan(next,dest);}
        }
      }
      for(const [k,v] of Object.entries(value)) if(!omit.has(k) && !k.startsWith("x-")) scan(v,file);
    }
    for(const f of files) scan(f.doc,f);
    function clean(value,map=false,branch=false) {
      if(Array.isArray(value))return value.map(item=>clean(item,map,branch));
      if(!value || typeof value!=="object")return value;
      const pairs=[];
      for(const [k,v] of Object.entries(value)){
        const extension=!map && k.startsWith("x-") && !extensions.has(k);
        if(!map && omit.has(k))continue;
        if((branch || extension) && !branches.has(v))continue;
        pairs.push([k,clean(v,!map && maps.has(k),(branch || extension) && !targets.has(v))]);
      }
      return Object.fromEntries(pairs);
    }
    return files.map(({id,name,system,bytes,hash,doc})=>({id,name,system,bytes,hash,doc:clean(doc)}));
  }
  function serialize(project, asYaml) {
    const { ops, files, ...settings } = project;
    const snapshot = { format: project.sourcePolicy ? protectedVersion : version, ...settings, files:sanitized(files) };
    const text = asYaml ? reader.dump(snapshot) : JSON.stringify(snapshot,null,2);
    const parsed=reader.parse(asYaml ? "case.yaml":"case.json",text,cap);
    if (JSON.stringify(reader.catalog(files))!==JSON.stringify(reader.catalog(parsed.files))) {
      throw Error("定義や参照先を安全に保存できません。元の仕様を保持し、参照箇所を確認してください。");
    }
    return text;
  }
  async function checkedSave(project,asYaml) {
    const name=asYaml ? "case.yaml":"case.json";
    const snapshot=reader.parse(name,serialize(project,asYaml),cap);
    snapshot.snapshotDigest=await digest(snapshot);
    const text=asYaml ? reader.dump(snapshot) : JSON.stringify(snapshot,null,2);
    const loaded=await restore(name,text);
    const summary=project=>results(structuredClone(project)).map(r=>[r.coverage,r.basis,r.status,r.pending.map(i=>i.id)]);
    if(project.plans.length && !project.removed?.length && (JSON.stringify(summary(project))!==JSON.stringify(summary(loaded)) ||
        JSON.stringify(await compile(structuredClone(project)))!==JSON.stringify(await compile(loaded)))) {
      throw Error("再読込で判定が変わりました。保存を中止しました。");
    }
    return text;
  }

  const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
  const strings = x => Array.isArray(x) && x.every(s => typeof s === "string");
  async function restore(name, text) {
    const data = reader.parse(name, text, cap);
    const invalid = () => { throw Error("保存した連携案件の形式と版を確認してください。"); };
    const expected = Object.hasOwn(data,"sourcePolicy") ? protectedVersion : version;
    if (data.format !== expected || !Array.isArray(data.files) || !record(data.config) || !Array.isArray(data.plans)
      || !Number.isInteger(data.current) || data.current < 0 || data.current >= Math.max(1, data.plans.length)
      || !strings(data.history) || !strings(data.removed ?? []) || typeof data.name !== "string" || data.plans.length > 12) invalid();
    if (Object.hasOwn(data,"snapshotDigest")) {
      const {snapshotDigest,...saved}=data;
      if (snapshotDigest!==await digest(saved)) throw Error("案件の検査値が一致しません。元のファイルを確認してください。");
    }
    const repeats=data.repeats ?? [];
    if (!Array.isArray(repeats) || repeats.length>60 || new Set(repeats.map(r=>r?.id)).size!==repeats.length ||
        repeats.some(r=>!record(r)||!/^use-[a-f0-9-]{36}$/.test(r.id)||typeof r.source!=="string"||typeof r.label!=="string")) invalid();
    const ids = new Set();
    for (const f of data.files) {
      if (!record(f) || !/^f[a-f0-9-]{36}$/.test(f.id) || ids.has(f.id) || typeof f.name !== "string" ||
          typeof f.system !== "string" || !record(f.doc) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 ||
          !/^[a-f0-9]{64}$/.test(f.hash) || f.doc.openapi && !/^3\.[01]\.\d+$/.test(f.doc.openapi)) invalid();
      ids.add(f.id);
    }
    for (const item of Object.values(data.config)) {
      if (!record(item) || !Object.hasOwn(design.roles,item.role) || typeof item.enabled !== "boolean" ||
          typeof item.response !== "string" || typeof item.request !== "string") invalid();
    }
    for (const p of data.plans) {
      if (!record(p) || !record(p.bindings) || !record(p.notes) || !strings(p.excluded) || typeof p.name !== "string") invalid();
      if (p.join && (!strings(p.join.keys) || !Object.hasOwn(design.joins,p.join.mode))) invalid();
      if (p.direct != null && typeof p.direct !== "boolean") invalid();
      for (const b of Object.values(p.bindings)) {
        if (b?.kind==="codes" && (!record(b.codes) || !Object.keys(b.codes).length ||
            Object.values(b.codes).some(v=>!["number","string","boolean"].includes(typeof v)))) invalid();
        if (!record(b) || !Object.hasOwn(design.methods,b.kind) || !Object.hasOwn(design.quantities,b.cardinality ?? "") || !strings(b.sources) || b.sources.length > 10 ||
          new Set(b.sources).size !== b.sources.length ||
          (b.kind === "omit" ? b.sources.length !== 0 :
            ["convert","copy","codes"].includes(b.kind) ? b.sources.length !== 1 : b.sources.length < (b.cardinality==="aggregate"?1:2))) invalid();
      }
      if(!record(p.answers??{}) || !Array.isArray(p.audit??[])) invalid();
      if(p.approval && !data.snapshotDigest)invalid();
      if(p.approval && (!record(p.approval) || ![p.approval.owner,p.approval.at,p.approval.evidence,p.approval.designId]
          .every(s=>typeof s==="string" && s.trim()))) invalid();
      for (const n of Object.values(p.answers??{})) {
        if (!record(n) || ![n.evidence,n.owner,n.basis,n.op,n.field,n.detail,n.at].every(s=>typeof s==="string")) invalid();
      }
      for (const n of Object.values(p.notes)) {
        if (!record(n) || ![n.evidence,n.owner,n.basis].every(s => typeof s === "string")) invalid();
      }
    }
    const { config, plans, current, history, removed = [] } = data;
    const saved = { ...newProject(), name: data.name, config, plans, current, history, removed, repeats,
      lookupOffered: data.lookupOffered === true };
    if (Object.hasOwn(data,"sourcePolicy")) {
      if (!data.snapshotDigest) invalid();
      saved.sourcePolicy = policy.validate(data.sourcePolicy);
    }
    const loaded = await refresh(saved, data.files);
    if (Object.keys(config).some(id => !loaded.config[id])) invalid();
    return loaded;
  }

  function exportsFor(project, reports, sdk=null) {
    const csv = [["案","操作","項目","確認事項","担当","解除条件","状態"]];
    const escape = v => String(v).replace(/[\r\n]+/g, " ").replace(/[\\|<>`*_!&[\]]/g, "\\$&");
    const lines = ["# " + escape(project.name), "", "仕様上の候補を比較。実システムへの接続・検証は未実施。", ""];
    if (project.sourcePolicy) {
      lines.push("## 取得元ルール　"+escape(project.sourcePolicy.revision), "");
      for (const rule of project.sourcePolicy.rules) {
        const mode = rule.mode === "allow" ? "指定した取得元のみ許可" : "指定した取得元を禁止";
        lines.push("- "+escape([policy.describe(rule.target),mode,rule.sources.map(policy.describe).join("、"),rule.reason].join("　")));
      }
      lines.push("");
    }
    for (const r of reports) {
      const p = r.plan;
      const execution=sdk?.plans[reports.indexOf(r)];
      const status=execution ? (execution.adoption==="READY" ? "検証範囲で採用可" : "採用保留") : r.status;
      lines.push("## " + escape(p.name), "", status + "　必須項目の候補 " + r.coverage.replace(" / ", "/") +
        "　" + r.ops.length + "操作　未解決 " + r.pending.length + "件", "",
        "");
      if(execution) {
        csv.push([p.name,"SDK",execution.designId,execution.reasons.join("、"),p.approval?.owner || "",execution.runId,
          execution.adoption==="READY"?"検証範囲で採用可":"採用保留"]);
        lines.push("設計ID　"+escape(execution.designId),"","仮想実行　"+escape(execution.runId)+"　"+(execution.adoption==="READY"?"検証範囲で採用可":"採用保留"),
          "仮想呼出し "+execution.attempts+"件　新規更新 "+execution.writes+"件　受領済み "+execution.reused+"件",
          escape(execution.scope),...execution.reasons.map(s=>"- "+escape(s)),"");
      }
      lines.push("| 操作 | 入力 | 取得元 | 方法 |", "| --- | --- | --- | --- |");
      const title = id => {
        const op = r.byId.get(id);
        return op ? op.system + " " + op.method + " " + op.path : "結合";
      };
      for (const row of r.rows) {
        const source = row.sources.map(f => title(f.op) + " " + f.path).join(" + ");
        lines.push("| " + [title(row.target.op), row.target.path, source || "未接続", [design.methods[row.kind],row.codes && JSON.stringify(row.codes),row.cardinality && design.quantities[row.cardinality]].filter(Boolean).join("・")].map(escape).join(" | ") + " |");
      }
      lines.push("");
      if (r.join) lines.push("結合キー　" + r.keys.map(f => escape(title(f.op) + " " + f.path)).join(" / "), "");
      for (const issue of r.issues) {
        const note = p.answers?.[issue.id] || p.notes[issue.op], open = r.pending.includes(issue);
        csv.push([p.name,title(issue.op),r.rows.find(v => v.target.id === issue.field)?.target.path ?? "",issue.detail,
          note?.owner || "",issue.blocking ? "修正して再比較" : "条件と根拠を記録",open ? "要確認" : "確認済み"]);
        lines.push("- " + (open ? "要確認" : "確認済み") + "　" + escape(title(issue.op)) + "　" + escape(issue.detail));
      }
      lines.push("");
    }
    return { markdown: lines.join("\n"), csv: "\uFEFF" + toCsv(csv.map(row => row.map(v =>
      /^[\s]*[=+\-@]/.test(v) ? "'" + v : v))) };
  }
  // The local SDK compiles the saved project through this exact reader. The
  // browser never sends schemas, examples or credentials to a service.
  function planModel(r) {
      const ops=r.ops.map(({id,system,method,path,name,request,response,role,versionKey,inputs,outputs,security,permissions})=>
        ({id,system,method,path,name,request,response,role,versionKey,inputs,outputs,security,permissions}));
      const pending=r.pending.map(({id,op,field,detail,blocking})=>({id,op,field,detail,blocking}));
      const rows=r.rows.map(({target,sources,manual,kind,options,cardinality,codes})=>({
        target:target.id,sources:sources.map(f=>f.id),manual,kind,cardinality,codes,
        choices:options.map(o=>({id:o.source.id,score:o.score,check:o.check}))
      }));
      return {name:r.plan.name,ops,rows,join:r.join,pending,coverage:r.coverage,
        required:r.total,selected:r.covered,answers:r.plan.answers ?? {},notes:r.plan.notes,
        ...(r.sourcePolicy ? {sourcePolicy:r.sourcePolicy} : {})};
  }
  async function compile(project) {
    const reports=results(project);
    const plans=[];
    for (const r of reports) {
      const model=planModel(r);
      const designId=await digest(model);
      const approval=r.plan.approval?.designId===designId ? r.plan.approval : null;
      plans.push({...model,designId,approval,revision:await digest([designId,approval])});
    }
    return {format:project.sourcePolicy ? "kakudo.virtual-plan.v2" : "kakudo.virtual-plan.v1",plans};
  }
  async function approve(project,owner,evidence) {
    const model=(await compile(project)).plans[project.current];
    if(model.pending.length || !owner.trim() || !evidence.trim()) throw Error("未解決の指摘、担当者、根拠を確認してください。");
    const plan=project.plans[project.current];
    plan.approval={designId:model.designId,owner:owner.trim(),evidence:evidence.trim(),at:new Date().toISOString()};
    (plan.audit ??= []).push({...plan.approval,action:"approve"});
  }
  function revokeApproval(plan) {
    if(plan.approval)(plan.audit ??= []).push({...plan.approval,action:"withdraw",at:new Date().toISOString()});
    delete plan.approval;
  }
  async function readReport(project,text) {
    const data=reader.parse("result.json",text,cap);
    const {checksum,...content}=data;
    if(data.format!=="kakudo.virtual-result.v1" || !Array.isArray(data.plans) || !data.plans.length ||
       !checksum || await digest(content)!==checksum) throw Error("SDK結果の形式・検査値が一致しません。");
    const model=await compile(project);
    if(data.plans.length!==model.plans.length || data.plans.some((p,i)=>!p || p.revision!==model.plans[i].revision ||
       p.designId!==model.plans[i].designId || !Array.isArray(p.reasons) || !Array.isArray(p.calls) || !p.optimization ||
       !["HOLD","READY"].includes(p.adoption) || p.coverage!==model.plans[i].coverage ||
       (p.adoption==="READY" && (p.success!==true || !model.plans[i].approval || model.plans[i].pending.length ||
         p.reasons.length || p.optimization.status!=="OPTIMAL"))))
      throw Error("別の案件・設計版の結果です。再計算してください。");
    for (const [i,run] of data.plans.entries()) {
      const plan=model.plans[i];
      const stopped=plan.sourcePolicy && (!plan.approval || plan.pending.length);
      if (![run.attempts,run.writes,run.reused].every(n=>Number.isSafeInteger(n) && n>=0)
          || run.writes>run.attempts
          || (stopped && (run.attempts || run.calls.length || run.reused || run.success!==null))) {
        throw Error("設計の承認状態と仮想実行の件数を確認してください。");
      }
    }
    const evidence = data.reviewEvidence;
    if (evidence && (evidence.format !== "kakudo.if-adoption-evidence.v1" ||
      evidence.inputHash !== data.inputHash || !Array.isArray(evidence.plans) || evidence.plans.length !== data.plans.length ||
      evidence.plans.some((item,i) => {
        const run = data.plans[i], plan = model.plans[i];
        return !item || ["designId","revision","runId","coverage","success","adoption"].some(k => item[k] !== run[k])
          || item.reasonCount !== run.reasons.length
          || JSON.stringify(item.pending) !== JSON.stringify(plan.pending.map(issue => issue.id));
      }))) throw Error("採否の証拠が実行結果と一致しません。");
    return data;
  }
  function reviewEvidence(report) {
    if (!report?.reviewEvidence) throw Error("採否の証拠がある実行結果を読み込んでください。");
    const {format,inputHash,plans} = report.reviewEvidence;
    return {format,inputHash,resultChecksum:report.checksum,plans:plans.map(p => ({
      designId:p.designId,revision:p.revision,runId:p.runId,coverage:p.coverage,success:p.success,
      adoption:p.adoption,pending:p.pending,reasonCount:p.reasonCount,
    }))};
  }
  const api = { planModel, newProject, refresh, repeat, compile, approve, revokeApproval, readReport, reviewEvidence, add, results, serialize, checkedSave, digest, restore, exportsFor, setSourcePolicy, cap };
  if (node) module.exports = api;
  else Kakudo.integration.project = api;
})();
