"use strict";

const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { buildSync } = require("esbuild");

const license = readFileSync(join(__dirname, "node_modules", "three", "LICENSE"), "utf8").trim();
buildSync({
  absWorkingDir: __dirname,
  entryPoints: ["three-dependencies.mjs"],
  outfile: "three-bundle.js",
  format: "iife",
  globalName: "ShippingThree",
  bundle: true,
  minify: true,
  banner: { js: `/*! Three.js\n${license}\n*/` },
});
