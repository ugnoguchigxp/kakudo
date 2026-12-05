"use strict";

const { isAbsolute, join } = require("node:path");

// The compiler comes from Kakudo's dependencies. Never resolve it relative to the analyzed project.
const compiler = process.env.KAKUDO_TYPESCRIPT_MODULE ||
  join(__dirname, "../../examples/fermi-estimation/node_modules/typescript/lib/typescript.js");
if (!isAbsolute(compiler)) throw new Error("Use an absolute path for the TypeScript compiler");
const ts = require(compiler);

function parseSource(text, suffix) {
  return ts.createSourceFile("source" + suffix, text, ts.ScriptTarget.Latest, true);
}

module.exports = { ts, parseSource };
