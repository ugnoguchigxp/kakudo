"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const base = "../../src/kakudo/js/integration/";
const io = require(base + "openapi.js");
const d = require(base + "design.js");
const p = require(base + "project.js");
const fixtures = ["hr.yaml","org.json","iam.yaml"].map(name =>
  ({name, text:readFileSync(join(__dirname, "../../spec/assets/semantic-integration-openapi", name), "utf8")}));

async function onboarding() {
  const result = await p.add(p.newProject(), fixtures);
  assert.deepEqual(result.errors, []);
  const data = result.project;
  assert.equal(data.ops.length, 6);
  data.config[data.ops.find(o => o.path === "/jobs").id].enabled = false;
  return data;
}

test("JSON and YAML have the same contract, reject duplicates and isolate failed files", async () => {
  const f = await io.read("x.yaml", fixtures[0].text, "doc");
  const g = await io.read("x.yaml", JSON.stringify(f.doc), "doc");
  assert.deepEqual(io.catalog([f]),io.catalog([g]));
  assert.throws(() => io.parse("d.json", '{"a":1,"a":2}'),/重複/);
  assert.throws(() => io.parse("d.yml", "a: &loop [*loop]"), /上限/);
  const result = await p.add(p.newProject(), [{name:"bad.yaml",text:"a: : :"},fixtures[2]]);
  assert.equal(result.errors.length,1);
  assert.equal(result.project.ops.length,2);
  const before = result.project.files[0];
  const change = await p.add(result.project,[{name:"bad.yaml",text:"{}"}],before.id);
  assert.equal(change.project.files[0].hash,before.hash);
});

test("3 systems, 5 operations, 2 targets, 1 lookup, 1 join, response feeds the next write", async () => {
  const project = await onboarding();
  const [a,b] = p.results(project);
  assert.deepEqual([a.covered,b.covered,a.total,b.total],[4,5,5,5]);
  assert.deepEqual([a.ops.length,b.ops.length],[4,5]);
  assert.deepEqual(b.layers.map(l => l.length),[2,1,2,1]);
  assert.equal(b.edges.length,6);
  assert.equal(b.connections.length,4);
  assert.equal(b.rows.find(r=>r.target.name==="accountId").sources[0].name,"accountId");
  assert.equal(b.pending.some(i => i.detail.includes("1件")),true);
  assert.equal(b.status,"採用保留");
  const membership=b.ops.at(-1);
  b.plan.excluded.push(membership.id);
  const changed=p.results(project)[1];
  assert.deepEqual([changed.covered, changed.total],[3,5]);
  assert.ok(changed.pending.some(i=>i.blocking && i.op===membership.id));
  assert.equal(p.results(project)[0].covered,4);
});

test("saved plans recalculate, changed upstream contracts invalidate only affected reviews", async () => {
  const w=await onboarding();
  const [,b]=p.results(w);
  const [account,member]=b.targets.map(t=>t.op.id);
  for (const id of [account, member]) b.plan.notes[id]={owner:"reviewer",evidence:"ok",basis:b.basis[id]};
  for (const yaml of [true,false]) {
    const read=await p.restore(yaml ? "sample.yml" : "sample.json",p.serialize(w,yaml));
    assert.deepEqual(p.results(read)[1].stale,[]);
    const org=w.files[1];
    const edited=structuredClone(org.doc);
    edited.paths["/departments"].get.responses[200].content["application/json"].schema.items.properties.departmentId.type="integer";
    const fresh=await p.add(read,[{name:org.name,text:JSON.stringify(edited)}],org.id);
    assert.deepEqual(p.results(fresh.project)[1].stale,[member]);
    assert.match(fresh.project.history[0],/型|integer/);
  }
  const out=p.exportsFor(w,p.results(w));
  assert.match(out.markdown,/4\/5/);
  assert.match(out.csv,/参照結果/);
  await assert.rejects(p.restore("case.json",'{"format":"fake"}'));
});

test("separate file references are local, same names and operationId stay distinct",async () => {
  const spec = {openapi:"3.0.3",info:{title:"A",version:"1"},paths:{
    "/test":{get:{operationId:"lookup",responses:{200:{content:{
      "application/json":{schema:{$ref:"item.yml#/components/schemas/Item"}}}},204:{description:"missing"}}}}}};
  const api = await io.read("read.json",JSON.stringify(spec),"doc1");
  const ref = await io.read("item.yml","components: {schemas: {Item: {type: string, nullable: true}}}","doc2");
  const ops = io.catalog([api,ref,{...api,id:"doc3"}]);
  assert.notEqual(ops[0].id,ops[1].id);
  assert.equal(ops[0].responses[0].fields[0].nullable,true);
  assert.equal(d.defaults(ops[0]).response,"");
  assert.match(io.catalog([api])[0].responses[0].error,/未選択/);
  const remote = await io.read("read.json",JSON.stringify(spec).replace("item.yml","https://example.invalid/schema"),"doc");
  assert.match(io.catalog([remote])[0].responses[0].error,/外部URL/);
});

test("the offline example uses the same files as a real import", () => {
  require("./openapi-example.js");
  assert.deepEqual(globalThis.IfExample.files,fixtures);
});

test("one OpenAPI can branch, merge and compare multiple operations without reinstating deleted plans", async () => {
  const [hr,org,iam] = fixtures.map(f=>io.parse(f.name,f.text));
  delete hr.paths["/jobs"];
  Object.assign(hr.paths,org.paths,iam.paths);
  const result = await p.add(p.newProject(),[{name:"combined.json",text:JSON.stringify(hr)}]);
  assert.deepEqual(result.errors,[]);
  const data = result.project;
  const [direct,withLookup] = p.results(data);
  assert.equal(direct.coverage,"4 / 5");
  assert.equal(withLookup.coverage,"5 / 5");
  const byPath = path=>data.ops.find(o=>o.path===path).id;
  const assignments=byPath("/assignments"), staff=byPath("/employees"), account=byPath("/accounts");
  const fields = withLookup.fields.filter(f=>[staff,assignments].includes(f.op) && f.name==="employeeId");
  const name = withLookup.rows.find(row=>row.target.name==="displayName").target;
  withLookup.plan.bindings[name.id] = {kind:"concat",sources:fields.map(f=>f.id)};
  withLookup.plan.join = false;
  const revised = p.results(data)[1];
  assert.equal(revised.join,null);
  assert.equal(revised.rows.find(r=>r.target.id===name.id).sources.length,2);
  assert.equal(revised.connections.filter(c=>c.to===account).length,2);
  assert.equal(revised.connections.filter(c=>c.from===assignments).length,2);
  data.plans.splice(1);
  data.current=0;
  assert.equal(p.results(data).length,1);
  const fresh = await p.restore("case.json",p.serialize(data));
  assert.equal(p.results(fresh).length,1);
});

test("cyclic dependencies stay blocked and unsupported schemas are not counted as zero requirements", async () => {
  const project = await onboarding();
  const b = p.results(project)[1];
  const search = b.rows.find(r=>r.target.path==="query.deptCode");
  const accountId = b.fields.find(f=>f.name==="accountId");
  const departmentId = b.fields.find(f=>f.name==="departmentId");
  const email = b.rows.find(r=>r.target.name==="email");
  b.plan.bindings[search.target.id] = {kind:"copy",sources:[accountId.id]};
  b.plan.bindings[email.target.id] = {kind:"copy",sources:[departmentId.id]};
  const cyclic = p.results(project)[1];
  assert.equal(cyclic.blocked.length,3);
  assert.ok(cyclic.pending.some(i=>i.blocking && i.detail.includes("循環")));
  const invalid = structuredClone(project.files[2].doc);
  invalid.paths["/accounts"].post.requestBody.content["application/json"].schema = {oneOf:[{type:"string"}]};
  const {project:changed} = await p.add(project,[{name:"iam.json",text:JSON.stringify(invalid)}],project.files[2].id);
  const bad = p.results(changed)[1];
  assert.ok(bad.pending.some(i=>i.blocking && i.detail.includes("oneOf")));
  assert.equal(bad.coverage,"判定不能");
});

test("a project strips examples and servers while retaining schema field names and selected variants", async () => {
  const spec = io.parse(fixtures[0].name,fixtures[0].text);
  spec.servers = [{url:"https://private.example.test"}];
  const properties = spec.components.schemas.Employee.properties;
  properties.example = {type:"string",example:"DO_NOT_SAVE"};
  properties.default = {type:"string",default:"DO_NOT_SAVE"};
  const op = spec.paths["/employees"].get;
  op.responses[201] = structuredClone(op.responses[200]);
  const {project} = await p.add(p.newProject(),[{name:"hr.json",text:JSON.stringify(spec)},fixtures[2]]);
  const id = project.ops[0].id;
  const config = project.config[id];
  const getFields = () => d.select(project.ops,project.config)[0].outputs;
  config.response = "200 application/json";
  const first = getFields()[0].id;
  config.response = "201 application/json";
  assert.notEqual(first,getFields()[0].id);
  const raw = p.serialize(project);
  assert.doesNotMatch(raw,/DO_NOT_SAVE|private\.example\.test/);
  const read = await p.restore("review.json",raw);
  assert.deepEqual(d.select(read.ops,read.config)[0].outputs,getFields());
  assert.ok(getFields().some(f=>f.name==="example"));
});

function payroll(extra={},second=false) {
  const body=fields=>({content:{"application/json":{schema:{type:"object",required:["amount"],properties:fields}}}});
  const input={get:{responses:{200:body({amount:{type:"number",multipleOf:0.01}})}}};
  const output={post:{requestBody:{required:true,...body({amount:{type:"number",multipleOf:0.01,...extra}})},responses:{204:{description:"ok"}}}};
  return {name:"amount.json",text:JSON.stringify({openapi:"3.1.0",info:{title:"payments",version:"1"},
    paths:{"/current":input,"/write":output,...(second?{"/archive":input}:{})}})};
}

test("an operation memo cannot clear a tie or a change in monetary precision",async()=>{
  const {project}=await p.add(p.newProject(),[payroll()]);
  const [before]=p.results(project),id=before.ops[1].id;
  before.plan.notes[id]={owner:"QA",basis:before.basis[id],evidence:"memo"};
  for(const file of [payroll({},true),payroll({multipleOf:0.05}),payroll({maximum:999})]) {
    const changed=(await p.add(structuredClone(project),[file],project.files[0].id)).project;
    const [after]=p.results(changed);
    assert.ok(after.stale.includes(id));
    assert.match(p.exportsFor(changed,[after]).csv,/要確認/);
    const issue=after.pending.find(i=>i.field);
    assert.ok(issue);
    if(issue.detail.includes("同順位"))assert.throws(()=>d.answer(after,issue,"QA","ok"));
  }
});

test("JSON and YAML keep reachable references and omit unrelated extension data",async()=>{
  const doc=JSON.parse(payroll().text);
  const response=doc.paths["/current"].get.responses[200].content["application/json"];
  doc["x-shared"]={Person:response.schema,secret:"sensitive"};
  response.schema={$ref:"#/x-shared/Person"};
  const {project}=await p.add(p.newProject(),[{name:"demo.json",text:JSON.stringify(doc)}]);
  p.results(project);
  for(const yaml of [false,true]) {
    const text=await p.checkedSave(project,yaml);
    assert.ok(!text.includes("sensitive"));
    const loaded=await p.restore(yaml?"case.yml":"case.json",text);
    assert.equal(p.results(loaded)[0].coverage,"1 / 1");
  }
});

test("individual answers, approvals, and repeated uses have independent identities",async()=>{
  const fixture=require("./onboarding-fixture.cjs");
  const project=await fixture();
  const plan=project.plans[1];
  const valid=async w=>(await p.compile(w)).plans[1].approval;
  assert.ok(await valid(project));
  const id=Object.keys(plan.answers)[0];
  const responses=Object.keys(plan.answers).length;
  d.revoke(plan,id);
  assert.equal(Object.keys(plan.answers).length,responses-1);
  assert.equal((await p.compile(project)).plans[1].pending.length,1);
  assert.equal(await valid(project),null);
  assert.equal(plan.audit.at(-1).action,"revoke");
  p.revokeApproval(plan);
  const op=project.ops.find(o=>o.path==="/accounts");
  const next=await p.repeat(project,op,"再利用");
  const last=next.ops.at(-1);
  assert.notEqual(last.id,op.id);
  assert.notEqual(next.config[last.id],next.config[op.id]);
  const restored=await p.restore("saved.json",await p.checkedSave(next,false));
  assert.equal(restored.ops.at(-1).id,last.id);
  assert.equal(restored.plans[1].audit.at(-1).action,"withdraw");
});

test("scope or availability changes require a new signoff",async()=>{
  const project=await require("./onboarding-fixture.cjs")();
  const iam=project.files.find(f=>f.doc.paths["/memberships"]);
  const doc=structuredClone(iam.doc);
  doc.paths["/memberships"].post.security=[{oauth:["join"]}];
  const edited=(await p.add(project,[{name:iam.name,text:JSON.stringify(doc)}],iam.id)).project;
  assert.equal((await p.compile(edited)).plans[1].approval,null);
  assert.equal((await p.compile(await p.restore("case.yaml",await p.checkedSave(edited,true)))).plans[1].approval,null);
});

test("fixed code rules survive reload and editing a value invalidates the answer",async()=>{
  const doc=JSON.parse(payroll().text);
  doc.paths["/current"].get.responses[200].content["application/json"].schema.properties.amount=
    {type:"string",enum:["low","high"],"x-code-system":"ORD"};
  const {project}=await p.add(p.newProject(),[{name:"codes.json",text:JSON.stringify(doc)}]);
  const [r]=p.results(project),field=r.rows[0].target.id;
  r.plan.bindings[field]={kind:"codes",sources:[r.fields[0].id],codes:{low:10,high:20}};
  const [resolved]=p.results(project);
  for(const issue of resolved.pending)d.answer(resolved,issue,"QA","test");
  await p.approve(project,"QA","test");
  const restored=await p.restore("codes.yaml",await p.checkedSave(project,true));
  assert.ok((await p.compile(restored)).plans[0].approval);
  restored.plans[0].bindings[field].codes.high=5;
  const [changed]=(await p.compile(restored)).plans;
  assert.ok(changed.pending.length);
  assert.equal(changed.approval,null);
});

test("single-column sum requires explicit aggregation",async()=>{
  const doc=JSON.parse(payroll().text);
  const response=doc.paths["/current"].get.responses[200].content["application/json"];
  response.schema={type:"array",items:response.schema,minItems:1};
  const {project}=await p.add(p.newProject(),[{name:"totals.json",text:JSON.stringify(doc)}]);
  const [first]=p.results(project);
  assert.ok(first.pending.some(i=>i.blocking && i.detail.includes("件数規則")));
  first.plan.bindings[first.rows[0].target.id]={kind:"sum",sources:[first.fields[0].id],cardinality:"aggregate"};
  const restored=await p.restore("sum.json",await p.checkedSave(project,false));
  assert.ok(p.results(restored)[0].pending.every(i=>!i.blocking));
});

const validation = join(__dirname,"../../spec/semantic-integration-validation");
const protectedFile = file=>readFileSync(join(validation,"2026-12-13-source-policy",file),"utf8");
const policy = () => io.parse("policy.yaml",protectedFile("source-policy.yaml"));

test("source rules apply to all plans, cannot be answered away and invalidate prior approvals",async ()=>{
  const old=join(validation,"2026-12-13-fictional-materials");
  const project=await p.restore("project.json",readFileSync(join(old,"projects/deposit/project.json"),"utf8"));
  assert.equal((await p.compile(project)).plans[2].approval.owner.length>0,true);
  const rules=policy();
  assert.equal(p.setSourcePolicy(project,rules),true);
  assert.ok(project.plans.every(plan=>!plan.approval));
  const reports=p.results(project);
  assert.deepEqual(reports.map(r=>r.coverage),["2 / 2","2 / 2","1 / 2","1 / 2"]);
  project.current=2;
  const issue=reports[2].pending.find(i=>i.detail.includes("取得元ルール違反"));
  assert.ok(issue.blocking);
  assert.throws(()=>d.answer(reports[2],issue,"担当","同額のため承認"));
  await assert.rejects(p.approve(project,"担当","同額のため承認"),/未解決/);
  const exports=p.exportsFor(project,reports);
  assert.match(exports.markdown,/KT-REFUND-02/);
  assert.match(exports.csv,/取得元ルール違反/);
  await assert.rejects(p.readReport(project,readFileSync(join(old,"results/sdk/deposit.json"),"utf8")),/別の案件/);
});

test("protected project round-trips, fails closed on bad rules, and revokes approvals on revision or removal",async ()=>{
  const project=await p.restore("case.json",protectedFile("project.json"));
  const frozen=await p.compile(project);
  assert.equal(frozen.format,"kakudo.virtual-plan.v2");
  assert.ok(frozen.plans[0].approval);
  for (const yaml of [false,true]) {
    const restored=await p.restore(yaml?"p.yaml":"p.json",await p.checkedSave(project,yaml));
    assert.deepEqual(await p.compile(restored),frozen);
    await p.readReport(restored,protectedFile("result.json"));
  }
  for (const damage of [
    r=>{r.rules[0].target.field="$.unknown";}, r=>{r.rules[0].mode="admit";},
    r=>{r.rules[0].sources=[];}, r=>{r.rules.push(r.rules[0]);},
    r=>{r.rules[0].sources[0].system="unknown";}, r=>{r.rules[0].allow=[];},
  ]){
    const replacement=policy();
    damage(replacement);
    assert.throws(()=>p.setSourcePolicy(project,replacement));
    assert.deepEqual(await p.compile(project),frozen);
  }
  assert.equal(p.setSourcePolicy(project,policy()),false);
  p.setSourcePolicy(project,{...policy(),revision:"new"});
  assert.ok(!project.plans[0].approval);
  assert.ok(p.results(project)[0].stale.length);
  await assert.rejects(p.readReport(project,protectedFile("result.json")),/別の案件/);
  p.setSourcePolicy(project,null);
  assert.equal((await p.compile(project)).format,"kakudo.virtual-plan.v1");
  assert.equal(project.plans[0].approval,undefined);
  const saved=JSON.parse(protectedFile("project.json"));
  delete saved.sourcePolicy;
  delete saved.snapshotDigest;
  await assert.rejects(p.restore("invalid.json",JSON.stringify(saved)),/形式と版/);
});

test("deny removes automatic alternatives and every repeated use, including the second sum operand",async ()=>{
  const project=await p.restore("case.json",protectedFile("project.json"));
  const origin=project.ops.find(o=>o.path==="/collections");
  const edit=structuredClone(project.files);
  const props=edit[0].doc.paths["/collections"].get.responses["200"].content["application/json"].schema;
  props.properties.refund={type:"integer"};
  props.required.push("refund");
  const next=await p.repeat(await p.refresh(project,edit),origin,"別伝票");
  const rule=policy();
  const entry=rule.rules[0];
  entry.mode="deny";
  entry.sources=[{...entry.sources[0],field:"$.refund"}];
  const find=r=>r.rows.find(row=>row.target.path==="$.refund");
  const field=find(p.results(next)[0]).target.id;
  const plan=next.plans[0];
  delete plan.bindings[field];
  p.setSourcePolicy(next,null);
  assert.equal(find(p.results(next)[0]).options.length,2);
  p.setSourcePolicy(next,rule);
  const r=p.results(next)[0];
  assert.equal(find(r).options.length,0);
  assert.equal(find(r).sources.length,0);
  const ids=r.fields.filter(f=>f.path==="$.refund").map(f=>f.id);
  const good=r.fields.find(f=>f.path==="$.authorized").id;
  for (const bad of ids) {
    plan.bindings[field]={kind:"sum",sources:[good,bad]};
    assert.match(find(p.results(next)[0]).problem,/取得元ルール違反/);
  }
  const again=await p.add(next,[{name:"duplicate.json",text:JSON.stringify(edit[0].doc)}]);
  assert.throws(()=>p.results(again.project),/特定できません/);
  next.config[origin.id].enabled=false;
  next.config[next.repeats[0].id].enabled=false;
  assert.throws(()=>p.results(next),/特定できません/);
});

test("comparison reports reject an execution that contradicts a protected stop",async ()=>{
  const project=await p.restore("case.json",protectedFile("project.json"));
  const result=await p.readReport(project,protectedFile("result.json"));
  const report=p.exportsFor(project,p.results(project),result).markdown;
  assert.match(report,/仮想呼出し 2件　新規更新 1件/);
  assert.match(report,/仮想呼出し 0件　新規更新 0件/);
  for (const invalid of [{attempts:1,writes:1},{reused:1},{calls:[{}]},{success:false},{writes:-1}]) {
    const {checksum,...fake}=structuredClone(result);
    Object.assign(fake.plans[2],invalid);
    const text=JSON.stringify({...fake,checksum:await p.digest(fake)});
    await assert.rejects(p.readReport(project,text),/承認状態/);
  }
});
