"use strict";
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { chromium } = require("playwright");
const { createDemoFiles } = require("../../examples/shared/serve-demo.cjs");

const source = resolve(__dirname, "../../examples/semantic-integration");
const fixtures = resolve(__dirname, "../../spec/assets/semantic-integration-openapi");
const fixture = name => resolve(fixtures,name);
const sample = ["hr.yaml","org.json","iam.yaml"].map(fixture);
const origin = "http://127.0.0.1:4178";
async function download(page,button) {
  const [item] = await Promise.all([page.waitForEvent("download"),button.click()]);
  return {name:item.suggestedFilename(),mimeType:"application/octet-stream",buffer:await readFile(await item.path())};
}

test("Chromium compares imported operations, edits and reopens a local design",async t=>{
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[], external=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>{if(/^https?:/.test(r.url())) external.push(r.url());});
  page.setDefaultTimeout(6000);
  const click=name=>page.getByRole("button",{name,exact:true}).click();
  await page.goto(pathToFileURL(resolve(source,"index.html")).href);
  await page.locator('a[href="openapi.html"]').click();
  await page.locator("#specs").setInputFiles(sample);
  await page.getByRole("checkbox",{name:"GET /jobs"}).uncheck();
  await page.getByRole("button",{name:"連携図を作る →"}).press("Enter");
  assert.equal(await page.locator(".node").count(),6);
  assert.equal(await page.locator("svg > path").count(),6);
  await click("接続表");
  assert.equal(await page.locator(".scroll-table tbody tr").count(),4);
  await click("部署検索 から 所属登録　1項目");
  await click("$.departmentId の取得元を編集");
  await page.getByLabel("変換方法").selectOption("omit");
  await click("取得元を固定");
  assert.match(await page.locator(".heading").innerText(),/4 \/ 5/);
  await click("$.departmentId の取得元を編集");
  await click("自動候補に戻す");
  assert.match(await page.locator(".heading").innerText(),/5 \/ 5/);
  await click("確認を記録");
  await page.getByLabel("担当者").fill("開発担当");
  await page.getByLabel("確認内容と根拠").fill("仕様の項目定義を確認");
  await page.locator("dialog").getByText("確認を記録",{exact:true}).click();
  await click("＋ 案を複製");
  await page.getByLabel("案の名前").fill("参照なし");
  await page.locator("dialog").getByRole("checkbox",{name:/departments/}).uncheck();
  await click("この内容で複製");
  await click("案を比較 →");
  assert.deepEqual(await page.locator(".score").allTextContents(),["4 / 5","5 / 5","4 / 5"]);
  await page.getByRole("checkbox",{name:"差分のみ"}).check();
  assert.match(await page.locator("main").innerText(),/取得元が不足/);
  const md=await download(page,page.getByText("比較表を出力"));
  assert.match(md.buffer.toString(),/5\/5/);
  await click("検証・出力 →");
  const csv=await download(page,page.getByText("質問票 CSV"));
  assert.match(csv.buffer.toString(),/参照結果/);
  await click("案件を保存");
  const yaml=await download(page,page.getByText("YAMLで保存"));
  await page.reload();
  await page.locator("#project").setInputFiles(yaml);
  await page.locator(".score").first().waitFor();
  assert.deepEqual(await page.locator(".score").allTextContents(),["4 / 5","5 / 5","4 / 5"]);
  await click("API一覧");
  await click("org.json の名前変更・差し替え・削除");
  const org=JSON.parse(await readFile(fixture("org.json"),"utf8"));
  org.paths["/departments"].get.responses["200"].content["application/json"].schema.items.properties.departmentId.type="integer";
  const [chooser]=await Promise.all([page.waitForEvent("filechooser"),click("差し替え")]);
  await chooser.setFiles({name:"org.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(org))});
  await page.getByText(/仕様を差し替えました/).waitFor();
  await click("案を比較");
  assert.match(await page.locator("main").innerText(),/以前の確認/);
  assert.deepEqual(errors,[]);
  assert.deepEqual(external,[]);
});

test("Chromium opens the bundled inputs via the common app at 390 px",async t=>{
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const serve=createDemoFiles();
  await page.route("**/*",async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin!==origin || req.method()!=="GET") errors.push(req.url());
    const res=await serve(url.pathname,req.method());
    await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});
  });
  await page.goto(origin+"/semantic-integration/openapi.html");
  await page.getByText("3つの仕様を読み込む →").click();
  await page.getByText("連携図を作る →").click();
  assert.equal(await page.locator(".step").count(),6);
  await page.getByText("案を比較 →").click();
  assert.deepEqual(await page.locator(".score").allTextContents(),["4 / 5","5 / 5"]);
  for (const tab of ["list","flow","compare","export"]) {
    await page.locator('[data-tab="'+tab+'"]').click();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  }
  await page.locator('[data-tab="flow"]').click();
  await page.getByRole("button",{name:"案の設定",exact:true}).click();
  await page.getByRole("button",{name:"案を削除"}).click();
  await page.getByRole("button",{name:"続ける"}).click();
  await page.getByText("案を比較 →").click();
  assert.deepEqual(await page.locator(".score").allTextContents(),["4 / 5"]);
  assert.deepEqual(errors,[]);
});

test("Chromium imports only the matching SDK result, shows the run and clears it on withdrawal",async t=>{
  const {execFileSync}=require("node:child_process");
  const {mkdtemp,rm}=require("node:fs/promises");
  const dir=await mkdtemp(resolve(require("node:os").tmpdir(),"if-sdk-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=resolve(source,"../..");
  execFileSync(process.execPath,[resolve(source,"onboarding-fixture.cjs"),dir]);
  for (const project of ["integration","combined"]) {
    execFileSync(process.env.PYTHON || resolve(root,".venv/bin/python"),["-m","kakudo.integration.openapi_project",
      resolve(dir,project+".yaml"),"--data",resolve(source,"onboarding-input.json"),"--out",resolve(dir,project+"-result.json"),
      "--review-out",resolve(dir,project+"-evidence.json")],{cwd:root});
  }
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:950}});
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>{if(/^https?:/.test(r.url()))errors.push(r.url());});
  page.setDefaultTimeout(5000);
  await page.goto(pathToFileURL(resolve(source,"openapi.html")).href);
  await page.locator("#project").setInputFiles(resolve(dir,"integration.json"));
  await page.locator(".score").first().waitFor();
  await page.locator("#sdk-result").setInputFiles(resolve(dir,"combined-result.json"));
  await page.locator("#notice").getByText(/別の案件/).waitFor();
  await page.locator("#sdk-result").setInputFiles(resolve(dir,"integration-result.json"));
  await page.locator(".sdk-summary").getByText(/新規更新 4件/).waitFor();
  assert.match(await page.locator(".sdk-summary").innerText(),/検証範囲で採用可/);
  const downloading=page.waitForEvent("download");
  await page.getByRole("button",{name:"採否の証拠 JSON",exact:true}).click();
  const download=await downloading;
  const evidence=JSON.parse(await readFile(await download.path(),"utf8"));
  assert.deepEqual(evidence,JSON.parse(await readFile(resolve(dir,"integration-evidence.json"),"utf8")));
  assert.deepEqual(evidence.plans.map(p=>[p.coverage,p.adoption]),[["4 / 5","HOLD"],["5 / 5","READY"]]);
  assert.ok(!JSON.stringify(evidence).includes("example.test"));
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:950});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    if(process.env.IF_UI_CAPTURE)await page.screenshot({path:resolve(process.env.IF_UI_CAPTURE,"sdk-"+width+".png"),fullPage:true});
  }
  await page.getByRole("button",{name:"承認を取り消す",exact:true}).click();
  assert.match(await page.locator(".sdk-summary").innerText(),/仮想実行前/);
  assert.equal(await page.getByRole("button",{name:"採否の証拠 JSON",exact:true}).count(),0);
  assert.deepEqual(errors,[]);
});
