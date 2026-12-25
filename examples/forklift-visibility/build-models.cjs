"use strict";

// 3Dモデル（GLB）を、index.html を直接開いても読める .js に直す。元のリポジトリは読むだけで、書き込まない。
// 使い方: node examples/forklift-visibility/build-models.cjs <eumenes_background_theme の場所> <コミット>
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const SOURCE = "https://github.com/ugnoguchigxp/eumenes_background_theme";
const MODELS = ["forklift", "pallet", "rack"];

function build(repository, commit) {
  // 作業中のファイルではなく、必ずコミットの中身を読む。
  const read = path => execFileSync("git", ["-C", repository, "show", commit + ":" + path], { maxBuffer: 16 * 1024 * 1024 });
  const license = read("LICENSE").toString("utf8").trim();
  for (const name of MODELS) {
    const path = "models/logistics/" + name + ".glb";
    const model = read(path);
    if (model.toString("latin1", 0, 4) !== "glTF") throw new Error(path + " はGLBではありません。");
    const sha256 = createHash("sha256").update(model).digest("hex");
    const header = [
      "Generated from " + path + " in " + SOURCE + ". Do not edit.",
      "Commit: " + commit,
      "SHA-256: " + sha256,
      "Rebuild: node examples/forklift-visibility/build-models.cjs <eumenes_background_theme> " + commit,
      "",
      license,
    ].join("\n");
    const data = JSON.stringify({ commit, sha256, base64: model.toString("base64") });
    writeFileSync(join(__dirname, name + "-model.js"), "/*!\n" + header + "\n*/\n(globalThis.ForkliftModels ??= {})." + name + " = " + data + ";\n");
    console.log(name + "-model.js  " + model.length + " バイト  " + sha256);
  }
}

const [repository, commit] = process.argv.slice(2);
if (!repository || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
  console.error("使い方: node examples/forklift-visibility/build-models.cjs <eumenes_background_theme の場所> <40桁のコミット>");
  process.exitCode = 1;
} else build(repository, commit);
