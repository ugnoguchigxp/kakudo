"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

const screens = new Set(["/project-value/", "/project-value/index.html", "/project-value/settings"]);
const assets = /^\/project-value\/assets\/([a-zA-Z0-9_-]+)\.(css|js)$/;
const contentTypes = { html: "text/html", css: "text/css", js: "text/javascript" };
const policy = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

async function projectValueFile(path, method) {
  if (method !== "GET" && method !== "HEAD") return null;
  const screen = screens.has(path);
  const asset = assets.exec(path);
  if (!screen && !asset) return null;
  let content;
  try {
    content = await readFile(join(__dirname, "dist", screen ? "index.html" : "assets/" + asset[1] + "." + asset[2]));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!screen) return new Response(null, { status: 404 });
    content = await readFile(join(__dirname, "index.html"));
  }
  const headers = { "Content-Type": contentTypes[screen ? "html" : asset[2]] + "; charset=utf-8",
    "X-Content-Type-Options": "nosniff" };
  if (screen) headers["Content-Security-Policy"] = policy;
  return new Response(method === "HEAD" ? null : content, { headers });
}

module.exports = { projectValueFile };
