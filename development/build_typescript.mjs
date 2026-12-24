// Builds src/kakudo/js/<domain>/*.js from src/kakudo/ts/<domain>/*.ts. Both are committed.
//
//   bun development/build_typescript.mjs           rebuild the JavaScript
//   bun development/build_typescript.mjs --check   fail if the committed JavaScript is out of date
//
// Each module stays a separate file that works with require(), a script tag and importScripts():
// - Imports of other public modules stay references, so shared code is loaded once.
// - Files whose names start with "_" are private helpers and are copied into the modules that use them.
// - types.ts holds only types and has no JavaScript.

import { existsSync, globSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

const BUN_VERSION = "1.5.0";
const DOMAINS = ["visibility", "warehouse"];

const root = resolve(import.meta.dirname, "..");
const tsRoot = join(root, "src/kakudo/ts");
const jsRoot = join(root, "src/kakudo/js");
const PREFIX = "kakudo:";

const camelCase = (name) => name.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());
const publicName = (id) => id.split("/").map(camelCase).join(".");

/** The id of a public module, such as "warehouse/engine". */
function moduleId(importer, path) {
  const id = relative(tsRoot, resolve(dirname(importer), path))
    .split(sep)
    .join("/")
    .replace(/\.ts$/, "");
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(id)) throw new Error(`${relative(root, importer)}: cannot import ${path}`);
  if (!existsSync(join(tsRoot, `${id}.ts`)) && !existsSync(join(jsRoot, `${id}.js`))) {
    throw new Error(`${relative(root, importer)}: ${path} has neither a TypeScript nor a JavaScript file`);
  }
  return id;
}

async function compile(id) {
  const built = await Bun.build({
    entrypoints: [join(tsRoot, `${id}.ts`)],
    root,
    format: "cjs",
    target: "browser",
    plugins: [
      {
        name: "kakudo-modules",
        setup(build) {
          build.onResolve({ filter: /^\.\.?\// }, ({ importer, path }) => {
            if (!importer || path.split("/").at(-1).startsWith("_")) return undefined;
            return { path: PREFIX + moduleId(importer, path), external: true };
          });
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, `${id}: build failed`);
  return (await built.outputs[0].text()).trimEnd();
}

function wrap(id, code) {
  const [domain, name] = id.split("/");
  const used = new Set(Array.from(code.matchAll(/require\("kakudo:([^"]+)"\)/g), ([, source]) => source));
  const sources = [...used].sort().map((source) => {
    const [sourceDomain, sourceName] = source.split("/");
    const file = sourceDomain === domain ? `./${sourceName}.js` : `../${source}.js`;
    return `    "${PREFIX}${source}": () => local ? require("${file}") : globalThis.Kakudo.${publicName(source)},\n`;
  });
  return `// Generated from src/kakudo/ts/${id}.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
${sources.join("")}  };
  ((module, exports, require) => {
${code}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).${camelCase(domain)} ??= {}).${camelCase(name)} = own.exports;
})();
`;
}

if (Bun.version !== BUN_VERSION) {
  console.error(
    `Bun ${BUN_VERSION} is required because the output depends on the version. This is Bun ${Bun.version}.`,
  );
  process.exit(1);
}
// Bun writes paths relative to the working directory into comments.
process.chdir(root);

const check = process.argv.includes("--check");
const stale = [];
for (const domain of DOMAINS) {
  const ids = globSync("*.ts", { cwd: join(tsRoot, domain) })
    .map((file) => file.slice(0, -".ts".length))
    .filter((name) => !name.startsWith("_") && !name.endsWith(".d") && name !== "types")
    .sort()
    .map((name) => `${domain}/${name}`);
  for (const id of ids) {
    const target = join(jsRoot, `${id}.js`);
    const text = wrap(id, await compile(id));
    const current = existsSync(target) ? await readFile(target, "utf8") : null;
    if (current === text) continue;
    stale.push(relative(root, target));
    if (!check) await writeFile(target, text);
  }
  // A module that was moved or renamed must not leave its old JavaScript behind.
  for (const file of globSync("*.js", { cwd: join(jsRoot, domain) })) {
    if (!ids.includes(`${domain}/${file.slice(0, -".js".length)}`)) {
      throw new Error(`src/kakudo/js/${domain}/${file} has no TypeScript source`);
    }
  }
}
if (check && stale.length) {
  console.error(`Out of date. Run: bun development/build_typescript.mjs\n${stale.join("\n")}`);
  process.exit(1);
}
console.log(stale.length ? `Wrote ${stale.join(", ")}` : "The JavaScript matches the TypeScript sources.");
