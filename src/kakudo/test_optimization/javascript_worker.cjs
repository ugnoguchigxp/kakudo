"use strict";

const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");
const { ts, parseSource } = require("../project_typescript.cjs");

const testModules = new Set(["bun:test", "node:test"]);
const functions = new Set(["test", "it"]);
const modifiers = new Set(["skip", "todo", "only", "each", "concurrent", "if", "skipIf"]);

function names(node) {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) return [...names(node.expression), node.name.text];
  if (ts.isCallExpression(node)) return names(node.expression);
  return [];
}

function string(node) {
  return node && ts.isStringLiteralLike(node) ? node.text : null;
}

function fileStructure(text, suffix) {
  const source = parseSource(text, suffix);
  if (source.parseDiagnostics.length) throw new Error("syntax");
  const imports = new Set();
  const aliases = new Map();
  const namespaces = new Set();
  const sites = [];
  const assertions = [];
  const testDeclarations = [];
  const calls = new Set();
  const symbols = [];
  let dynamic = false;
  const line = (offset) => source.getLineAndCharacterOfPosition(offset).line + 1;

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && testModules.has(string(statement.moduleSpecifier))) {
      const clause = statement.importClause;
      if (clause?.name) aliases.set(clause.name.text, "test");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const specifier of bindings.elements) aliases.set(specifier.name.text, specifier.propertyName?.text ?? specifier.name.text);
      }
    }
  }

  function recordSymbol(name, kind, node, start = node.getStart(source)) {
    if (!name || symbols.length >= 2000) return;
    symbols.push({ name, kind, line: line(start), end: line(node.end),
      hash: createHash("sha256").update(text.slice(start, node.end)).digest("hex"), apis: [] });
  }

  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement)) {
      const parent = statement.name?.text ?? "default";
      recordSymbol(parent, "class", statement);
      for (const method of statement.members) if (ts.isMethodDeclaration(method)) {
        const key = method.name?.text;
        if (key) recordSymbol(parent + "::" + key, "method", method);
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      recordSymbol(statement.name?.text ?? "default", "function", statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) {
        if (ts.isIdentifier(variable.name)) {
          const initializer = variable.initializer;
          const kind = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? "function" : "variable";
          recordSymbol(variable.name.text, kind, variable);
        }
      }
    }
  }

  const queue = [source];
  let visited = 0;
  while (queue.length) {
    if (++visited > 160_000) throw new Error("AST limit");
    const node = queue.pop();
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const request = string(node.moduleSpecifier);
      if (request !== null) imports.add(request);
    } else if (ts.isExternalModuleReference(node)) {
      const request = string(node.expression);
      if (request !== null) imports.add(request);
      else dynamic = true;
    } else if (ts.isCallExpression(node)) {
      const chain = names(node.expression);
      const fn = chain.join(".");
      const main = namespaces.has(chain[0]) ? chain[1] : aliases.get(chain[0]) ?? chain[0];
      const request = string(node.arguments[0]);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || fn === "require" || fn === "require.resolve") {
        if (request !== null) imports.add(request);
        else dynamic = true;
      } else if (fn === "eval" || fn === "module.require" || fn === "Bun.plugin") {
        dynamic = true;
      }
      if (fn && calls.size < 512) calls.add(fn);
      if (functions.has(main) && chain.slice(namespaces.has(chain[0]) ? 2 : 1).every((item) => modifiers.has(item))) {
        // The inner .each(table) produces a decorator. The outer call registers a case.
        if (node.arguments.length >= 2 || request !== null && !chain.includes("each")) {
          testDeclarations.push({ name: request?.slice(0, 180) ?? null, line: line(node.getStart(source)), parameterized: chain.includes("each") });
        }
      }
      if (main === "expect" || fn === "assert" || fn.startsWith("assert.")) {
        if (assertions.length < 512) assertions.push({ kind: fn, line: line(node.getStart(source)) });
      }
    }
    ts.forEachChild(node, (child) => { queue.push(child); });
  }
  return {
    javascript_imports: [...imports].sort(), dynamic_import: dynamic, calls: [...calls].sort(),
    symbols, assertions: assertions.sort((a, b) => a.line - b.line),
    test_declarations: testDeclarations.sort((a, b) => a.line - b.line),
    candidates: [], lines: text ? text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text)) : 0,
  };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write(JSON.stringify({ parser: ts.version }) + "\n");
input.on("line", (line) => {
  try {
    const { text, suffix, config } = JSON.parse(line);
    if (config) {
      const result = ts.parseConfigFileTextToJson("tsconfig.json", text);
      if (result.error) throw new Error("config syntax");
      process.stdout.write(JSON.stringify({ config: result.config }) + "\n");
    } else {
      process.stdout.write(JSON.stringify(fileStructure(text, suffix)) + "\n");
    }
  } catch {
    process.stdout.write('{"error":"parse_or_analysis_limit"}\n');
  }
});
