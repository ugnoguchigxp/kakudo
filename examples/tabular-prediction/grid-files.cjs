"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

const screens = new Set(["/tabular-prediction/", "/tabular-prediction/index.html"]);
const assets = /^\/tabular-prediction\/assets\/([a-zA-Z0-9_-]+)\.(css|js)$/;
const types = { html: "text/html", css: "text/css", js: "text/javascript" };
const policy = "default-src 'self'; font-src 'self' data:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

async function gridFile(url, method) {
  if (method !== "GET" && method !== "HEAD") return null;
  const isScreen = screens.has(url.pathname);
  const asset = assets.exec(url.pathname);
  if (!isScreen && !asset) return null;
  let content;
  const file = isScreen ? "index.html" : `assets/${asset[1]}.${asset[2]}`;
  try {
    content = await readFile(join(__dirname, "dist", file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!isScreen) return new Response(null, { status: 404 });
    content = await readFile(join(__dirname, "index.html"));
  }
  const headers = { "Content-Type": types[isScreen ? "html" : asset[2]] + "; charset=utf-8", "X-Content-Type-Options": "nosniff" };
  if (isScreen) headers["Content-Security-Policy"] = policy;
  return new Response(method === "HEAD" ? null : content, { headers });
}

module.exports = { gridFile };
