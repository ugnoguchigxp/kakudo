"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { allDemos } = require("./demo-navigation.js");
const { demoCatalog } = require("./demo-catalog.cjs");

const types = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  png: "image/png",
  webp: "image/webp",
  yaml: "application/yaml; charset=utf-8",
  md: "text/plain; charset=utf-8",
};
const asset = /^\/([a-z0-9-]+)\/([a-z0-9-]+|README)\.(html|css|js|png|webp|yaml|md)$/;
const csp = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const catalogPath = "/index.html";
const policies = {
  "fermi-estimation": csp,
  "answer-detective": csp,
  "workload-analysis": csp + "; form-action 'none'",
  "performance-slo": csp + "; form-action 'none'",
  "test-optimization": csp + "; form-action 'none'",
  "project-value": csp + "; form-action 'none'",
  "workflow-periodicity": csp + "; form-action 'none'",
  "tabular-prediction": csp + "; form-action 'none'",
  "transaction-reconciliation": csp + "; form-action 'none'",
  "inquiry-classification": csp + "; form-action 'none'",
  "manufacturing-logistics-optimization": csp + "; form-action 'none'",
  "data-architecture": csp + "; form-action 'none'",
  "disaster-response": csp + "; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:",
  "quality-decomposition": csp + "; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:",
};
const demoDocuments = new Set(allDemos.flatMap(({ id, documents = [] }) =>
  documents.map((file) => "/" + id + "/" + file)));

function createDemoFiles(home = catalogPath, additionalDirectories = []) {
  const directories = new Set(["shared", "demo-previews", ...allDemos.map(({ id }) => id), ...additionalDirectories]);
  return async function staticFile(path, method) {
    const notFound = () => new Response(null, { status: 404 });
    if (method !== "GET" && method !== "HEAD") return notFound();
    if (path === "/" && home !== catalogPath) return new Response(null, { status: 302, headers: { Location: home } });
    if (path === "/" || path === catalogPath) {
      return new Response(method === "HEAD" ? null : demoCatalog, { headers: {
        "Content-Type": types.html,
        "Content-Security-Policy": csp + "; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
      } });
    }
    const match = asset.exec(path);
    if (!match) return notFound();
    const [, directory, filename, extension] = match;
    if (!directories.has(directory)) return notFound();
    if ((extension === "yaml" || extension === "md" || filename === "README") && !demoDocuments.has(path)) return notFound();
    const headers = { "Content-Type": types[extension], "X-Content-Type-Options": "nosniff" };
    if (extension === "html" && policies[directory]) headers["Content-Security-Policy"] = policies[directory];
    try {
      const content = await readFile(join(__dirname, "..", directory, filename + "." + extension));
      return new Response(method === "HEAD" ? null : content, { headers });
    } catch (error) {
      if (error.code === "ENOENT") return notFound();
      throw error;
    }
  };
}

module.exports = { createDemoFiles };
