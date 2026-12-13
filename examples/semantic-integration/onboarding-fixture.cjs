"use strict";
// Synthetic replay only. No caller-supplied specification can be approved here.
const fs = require("node:fs");
const path = require("node:path");
const p = require("../../src/kakudo/js/integration/project.js");
const d = require("../../src/kakudo/js/integration/design.js");
const io = require("../../src/kakudo/js/integration/openapi.js");
require("./openapi-example.js");

async function fixture(merged=false) {
  const sources=IfExample.files;
  const paths=Object.assign({},...sources.map(f=>io.parse(f.name,f.text).paths));
  const {project,errors}=await p.add(p.newProject(),merged ? [{name:"onboarding.json",
    text:JSON.stringify({openapi:"3.1.0",info:{title:"入社手続き（合成）",version:"1"},paths,components:io.parse(sources[0].name,sources[0].text).components})}] : sources);
  if(errors.length) throw Error(errors.join("\n"));
  project.name="入社手続きの動作確認（合成データ）";
  project.config[project.ops.find(o=>o.path==="/jobs").id].enabled=false;
  const report=p.results(project)[1];
  for(const row of report.rows.filter(r=>r.collection)) {
    const f=row.sources[0];
    report.plan.bindings[row.target.id]={sources:[f.id],kind:row.kind,
      cardinality:report.byId.get(f.op).role==="lookup"?"unique":"each"};
  }
  const resolved=p.results(project)[1];
  for(const issue of resolved.pending) {
    d.answer(resolved,issue,"合成試験","同梱の2件を社員IDで照合し、各部署コードに対して部署が1件の条件で試験");
  }
  await p.approve(project,"合成試験","同梱データの動作確認専用。実案件の承認には使えません。");
  return project;
}

module.exports=fixture;
if (require.main===module) (async()=>{
  const dir=process.argv[2];
  fs.mkdirSync(dir,{recursive:true});
  for(const merged of [false,true]){
    const project=await fixture(merged);
    for(const yaml of [false,true]){
      const file=(merged?"combined":"integration")+(yaml?".yaml":".json");
      fs.writeFileSync(path.join(dir,file),await p.checkedSave(project,yaml),{flag:"wx"});
    }
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
