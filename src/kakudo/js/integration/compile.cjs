"use strict";
// Only project data enters on stdin. All code and the YAML reader are bundled.
const fs = require("node:fs");
const project = require("./project.js");
async function run() {
  const text = fs.readFileSync(0,"utf8");
  const data = await project.restore(process.argv[2],text);
  const model=await project.compile(data);
  if(process.argv.includes("--snapshot")) model.snapshot=await project.checkedSave(data,false);
  process.stdout.write(JSON.stringify(model));
}
// Loading the file must not wait for stdin; only running it does.
if (require.main === module) run().catch(e => {process.stderr.write(e.message);process.exitCode=1;});
