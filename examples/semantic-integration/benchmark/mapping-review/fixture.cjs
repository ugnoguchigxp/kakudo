"use strict";
// Local SDK regression only. Approval text applies solely to this fixture.
const fs = require("node:fs");
const path = require("node:path");
const project = require("../../../../src/kakudo/js/integration/project.js");
const design = require("../../../../src/kakudo/js/integration/design.js");

(async () => {
  const files = ["receipts.json", "credits.yaml"].map(name => ({
    name, text: fs.readFileSync(path.join(__dirname, name), "utf8"),
  }));
  const {project: draft, errors} = await project.add(project.newProject(), files);
  if (errors.length) throw Error(errors.join("\n"));
  const base = project.results(draft)[0];
  const amount = base.rows.find(row => row.target.path === "$.amount").target.id;
  const sourceFields = base.ops.find(op => op.path === "/receipts").outputs;
  const variants = process.argv[3] ? JSON.parse(process.argv[3]) : [
    ["承認額", "authorizedCredit", true],
    ["署名済み承認額", "signedCredit", true],
    ["請求額", "invoiceGross", true],
    ["業務確認待ち", null, false],
  ];
  draft.plans = variants.map(([name, field]) => ({
    ...design.blankPlan(name),
    bindings: {[amount]: field
      ? {kind: "copy", sources: [sourceFields.find(item => item.path === "$." + field).id]}
      : {kind: "omit", sources: []}},
  }));
  for (const [index, [, , approved]] of variants.entries()) {
    if (!approved) continue;
    draft.current = index;
    const report = project.results(draft)[index];
    for (const issue of report.pending) {
      design.answer(report, issue, "合成試験", "ローカルの制約確認を試す");
    }
    await project.approve(draft, "合成試験", "返品の仮想実行を確認する");
  }
  const asYaml = process.argv[2].endsWith(".yaml");
  fs.writeFileSync(process.argv[2], await project.checkedSave(draft, asYaml));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
