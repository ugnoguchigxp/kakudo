"use strict";

const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { demos } = require("./demo-navigation.js");

const types = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  png: "image/png",
};
const asset = /^\/([a-z0-9-]+)\/([a-z0-9-]+)\.(html|css|js|png)$/;
const csp = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const policies = {
  "fermi-estimation": csp,
  "answer-detective": csp,
};

function createDemoFiles(home) {
  const directories = new Set(["shared", ...demos.map(({ id }) => id)]);
  return async function staticFile(path, method) {
    const notFound = () => new Response(null, { status: 404 });
    if (method !== "GET" && method !== "HEAD") return notFound();
    if (path === "/") return new Response(null, { status: 302, headers: { Location: home } });
    const match = asset.exec(path);
    if (!match) return notFound();
    const [, directory, filename, extension] = match;
    if (!directories.has(directory)) return notFound();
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
