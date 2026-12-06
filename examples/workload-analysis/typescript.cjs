"use strict";

// Parse text received from the read-only scanner. No project module is loaded.
const { isBuiltin } = require("node:module");
const { createInterface } = require("node:readline");
const { ts, parseSource } = require("../../src/kakudo/project_typescript.cjs");

const methods = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
const honoChainMethods = new Set([...methods, "use", "route", "basePath", "on", "all", "onError", "notFound"]);
const timerMethods = new Set(["setInterval", "setTimeout", "setTimer", "serveForever"]);
const MAX_PROCESS_EVENTS = 2000;
class ProcessLimit extends Error {}
const callable = (node) => ts.isFunctionLike(node) && node.body;
const member = (node) => ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : "";
const parts = (node) => ts.isPropertyAccessExpression(node) ? [...parts(node.expression), node.name.text]
  : ts.isIdentifier(node) ? [node.text] : [];
const string = (node) => node && (ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ?
  [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(" ") : null);
const place = (source, node) => {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { line: line + 1, column: character };
};
const booleanValue = node => node.kind === ts.SyntaxKind.TrueKeyword ? true : node.kind === ts.SyntaxKind.FalseKeyword ? false : undefined;

function leavesBlock(node) {
  if (!node) return false;
  if (ts.isBlock(node)) return node.statements.some(leavesBlock);
  if (ts.isIfStatement(node)) {
    const decision = booleanValue(node.expression);
    if (decision !== undefined) return leavesBlock(decision ? node.thenStatement : node.elseStatement);
    return leavesBlock(node.thenStatement) && leavesBlock(node.elseStatement);
  }
  return ts.isReturnStatement(node) || ts.isBreakStatement(node) || ts.isContinueStatement(node) || ts.isThrowStatement(node);
}

function sqlSignal(node, queryNodes) {
  let call = node;
  const method = member(node.expression);
  if (["get", "all", "run", "iterate", "values"].includes(method) && ts.isPropertyAccessExpression(node.expression)) {
    const receiver = node.expression.expression;
    if (ts.isCallExpression(receiver) && ["query", "prepare"].includes(member(receiver.expression))) {
      call = receiver;
      queryNodes.add(receiver);
    }
  }
  const direct = ["execute", "exec", "executemany"].includes(method);
  if (call === node && !direct && !queryNodes.has(node)) return null;
  if (call === node && queryNodes.has(node)) return null;
  const sql = string(call.arguments[0]);
  if (sql == null) return ["従属SQLの種別不明"];
  const code = sql.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  const verb = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|BEGIN|COMMIT|ROLLBACK|CREATE)\b/i.exec(code)?.[1].toUpperCase();
  if (!verb && direct) return null;
  const tags = verb ? [verb] : ["SQL種別不明"];
  for (const [pattern, tag] of [[/\bJOIN\b/i,"JOIN"], [/\bGROUP\s+BY\b/i,"GROUP BY"], [/\bORDER\s+BY\b/i,"ORDER BY"],
    [/\b(?:COUNT|AVG|SUM|MIN|MAX)\s*\(/i,"集約"], [/\b(?:LIMIT|OFFSET)\b/i,"ページネーション"]]) if (pattern.test(code)) tags.push(tag);
  if (method === "executemany") tags.push("一括候補");
  return tags;
}

function cliInput(node, chain, method) {
  return chain.join(".").startsWith("process.stdin") || method === "createInterface" && node.arguments[0] &&
    ts.isObjectLiteralExpression(node.arguments[0]) && node.arguments[0].properties.some(prop =>
      ts.isPropertyAssignment(prop) && prop.name && member(prop.name) === "input" && parts(prop.initializer).join(".") === "process.stdin");
}

function inspect(source, body, role) {
  const events = [];
  const axes = new Map();
  const queryNodes = new Set();
  const notes = new Set();
  let unknown = false;
  let timeTerm = [];
  function branchScope(node, scope, choice) {
    const { line, column } = place(source, node);
    return { ...scope, path: [...scope.path, [`${line}:${column}`, choice]] };
  }
  function add(node, kind, tags, scope) {
    if (events.length >= MAX_PROCESS_EVENTS) throw new ProcessLimit();
    events.push({ ...place(source, node), kind, tags, factors: scope.factors,
      multiplier: scope.count, path: scope.path, conditional: !!scope.path.length, parallel: scope.parallel });
  }
  function visit(node, scope) {
    if (node !== body && callable(node)) return;
    if (ts.isIfStatement(node)) {
      visit(node.expression, scope);
      const decision = booleanValue(node.expression);
      if (decision !== false) visit(node.thenStatement, decision === true ? scope : branchScope(node, scope, true));
      if (node.elseStatement && decision !== true) visit(node.elseStatement, decision === false ? scope : branchScope(node, scope, false));
      return;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      const iterable = (ts.isForOfStatement(node) || ts.isForInStatement(node)) && ts.isIdentifier(node.expression) ? node.expression.text : null;
      if (iterable && !axes.has(iterable)) axes.set(iterable, ["n", "m", "k"][axes.size] ?? `n${axes.size + 1}`);
      const factor = iterable ? axes.get(iterable) : null;
      const exits = ts.isBlock(node.statement) && node.statement.statements.some(item => ts.isBreakStatement(item) || ts.isReturnStatement(item));
      const factors = !factor || scope.factors === null ? null : [...scope.factors, exits ? `first ${factor}` : factor];
      const work = factors?.filter(item => !item.startsWith("first ")) ?? [];
      if (work.length > timeTerm.length) timeTerm = work;
      unknown ||= factors === null;
      add(node, "signal", [scope.factors?.length ? "ネストしたループ" : "ループ"], scope);
      visit(node.statement, { ...scope, factors });
      return;
    }
    if (ts.isCallExpression(node)) {
      const chain = parts(node.expression);
      const method = member(node.expression);
      if (chain[0] === "Promise" && ["all", "allSettled"].includes(method) && node.arguments[0] && ts.isArrayLiteralExpression(node.arguments[0])) {
        const { line, column } = place(source, node);
        node.arguments[0].elements.forEach((item, lane) => visit(item, { ...scope, parallel: [...scope.parallel, [`${line}:${column}`, lane]] }));
        add(node, "signal", ["並列処理候補"], scope);
        return;
      }
      const sql = sqlSignal(node, queryNodes);
      if (sql) {
        const verb = sql[0];
        const kind = verb === "SELECT" ? "read" : ["INSERT", "UPDATE", "DELETE", "REPLACE"].includes(verb) ? "write"
          : ["BEGIN", "COMMIT", "ROLLBACK"].includes(verb) ? "transaction" : "other";
        add(node, kind, [...sql, ...(scope.factors?.length ? ["ループ内SQL"] : [])], scope);
      } else if (method === "fetch" || method === "callModel" || method === "complete" && chain.some(p => /^(llm|model|judge)$/i.test(p))) {
        add(node, "external", [method === "fetch" ? "HTTP" : "LLM候補"], scope);
      } else if (timerMethods.has(method)) {
        add(node, "signal", ["常駐処理", "タイマー"], scope);
        role.worker = true;
      } else if (cliInput(node, chain, method)) {
        add(node, "signal", ["CLI入力"], scope);
        role.cli = true;
      } else if (method === "sort" || method === "reduce") {
        add(node, "signal", [method === "sort" ? "ソート" : "集計"], scope);
        unknown = true;
      } else if (!queryNodes.has(node) && !["get", "map", "slice", "trim", "set", "push", "includes", "query", "prepare"].includes(method)) {
        add(node, "unknown", ["呼び出し先未解析"], scope);
        unknown = true;
      }
    }
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let active = scope;
      for (const statement of node.statements) {
        visit(statement, active);
        if (leavesBlock(statement)) break;
        if (ts.isIfStatement(statement) && booleanValue(statement.expression) === undefined) {
          if (leavesBlock(statement.thenStatement)) active = branchScope(statement, active, false);
          else if (leavesBlock(statement.elseStatement)) active = branchScope(statement, active, true);
        }
      }
    } else ts.forEachChild(node, child => visit(child, scope));
  }
  visit(body, { factors: [], count: 1, path: [], parallel: [] });
  if (unknown) notes.add("間接呼び出しと型に依存する処理は未確認");
  const order = timeTerm.length ? `O(${timeTerm.join("×")})` : "O(1)";
  return { events, notes: [...notes], inputs: Object.fromEntries([...axes].map(([name, axis]) => [axis, name])),
    time: { visible: order, expression: unknown ? "UNKNOWN" : order, category: unknown ? "UNKNOWN" : order, terms: [timeTerm] },
    space: { visible: "O(1)", expression: "UNKNOWN", category: "UNKNOWN", terms: [[]] },
    cpu_trend: unknown ? "unknown" : timeTerm.length ? "grows" : "bounded", memory_trend: "unknown" };
}

function limitedProcess(line) {
  const unknown = { visible: "O(1)", expression: "UNKNOWN", category: "UNKNOWN", terms: [[]] };
  return { events: [{ line, column: 0, kind: "unknown", tags: ["解析上限"], factors: null, multiplier: 0,
    conditional: false, path: [], parallel: [] }], inputs: {}, notes: ["処理内の解析上限に達したため、需要は要確認"],
    time: unknown, space: unknown, cpu_trend: "unknown", memory_trend: "unknown", detail_limited: true };
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node))) {
    node = node.expression;
  }
  return node;
}

function documentElement(expression) {
  const node = unwrap(expression);
  return node && ts.isCallExpression(node) && !ts.isCallChain(node) &&
    ["document.getElementById", "document.querySelector"].includes(parts(node.expression).join("."));
}

function browserMount(expression, roots, containers) {
  const node = unwrap(expression);
  if (!node || !ts.isCallExpression(node) || ts.isCallChain(node)) return false;
  const callee = node.expression;
  if (roots.has(parts(callee).join("."))) {
    const container = unwrap(node.arguments[0]);
    return documentElement(container) || (container && ts.isIdentifier(container) && containers.has(container.text));
  }
  return ts.isPropertyAccessExpression(callee) && browserMount(callee.expression, roots, containers);
}

function returnsFromBody(node) {
  if (ts.isReturnStatement(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  return ts.forEachChild(node, child => returnsFromBody(child) || undefined) === true;
}

function mountsBrowser(statements, roots) {
  const containers = new Set();
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (browserMount(declaration.initializer, roots, containers)) return true;
        if (statement.declarationList.flags & ts.NodeFlags.Const && ts.isIdentifier(declaration.name) && documentElement(declaration.initializer)) {
          containers.add(declaration.name.text);
        }
      }
    } else if ((ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) && browserMount(statement.expression, roots, containers)) {
      return true;
    }
    if (returnsFromBody(statement)) return false;
  }
  return false;
}

function runtimeExport(statement) {
  if (ts.isExportAssignment(statement)) return true;
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    return !statement.isTypeOnly && (!clause || !ts.isNamedExports(clause) || clause.elements.some(item => !item.isTypeOnly));
  }
  return !ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement) &&
    statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function browserModule(source) {
  const roots = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const name = string(statement.moduleSpecifier);
    if (!name) continue;
    if (isBuiltin(name) || name.startsWith("bun:") || name.startsWith("react-dom/server") || ["jsdom", "happy-dom"].includes(name)) return false;
    if (name !== "react-dom/client") continue;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    const namespace = bindings && ts.isNamespaceImport(bindings) ? bindings.name : undefined;
    for (const binding of [clause?.name, namespace]) {
      if (!binding) continue;
      roots.add(`${binding.text}.createRoot`);
      roots.add(`${binding.text}.hydrateRoot`);
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (!binding.isTypeOnly && ["createRoot", "hydrateRoot"].includes((binding.propertyName ?? binding.name).text)) {
          roots.add(binding.name.text);
        }
      }
    }
  }
  if (!roots.size) return false;
  const exports = source.statements.filter(runtimeExport);
  if (!exports.length) return mountsBrowser(source.statements, roots);
  const declarationsOnly = source.statements.every(statement => ts.isImportDeclaration(statement) || ts.isFunctionDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
    ts.isExportDeclaration(statement) && !runtimeExport(statement));
  return declarationsOnly && exports.every(statement => ts.isFunctionDeclaration(statement) && statement.body && mountsBrowser(statement.body.statements, roots));
}

function honoConstructors(source) {
  const constructors = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly || string(statement.moduleSpecifier) !== "hono") continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      constructors.add(`${bindings.name.text}.Hono`);
    } else {
      for (const binding of bindings.elements) {
        if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === "Hono") constructors.add(binding.name.text);
      }
    }
  }
  return constructors;
}

function honoReceiver(callee, constructors) {
  if (!constructors.size || !ts.isPropertyAccessExpression(callee)) return false;
  let receiver = unwrap(callee.expression);
  while (ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression) &&
         honoChainMethods.has(receiver.expression.name.text)) {
    receiver = unwrap(receiver.expression.expression);
  }
  return ts.isNewExpression(receiver) && constructors.has(parts(unwrap(receiver.expression)).join("."));
}

function analyze(text, suffix, focused, excludeBrowser) {
  const source = parseSource(text, suffix);
  if (source.parseDiagnostics.length) return { reason: "parse_or_analysis_limit" };
  const constructors = honoConstructors(source);
  const routes = new Map();
  const runtimeCalls = new Map();
  const signals = [];
  const functions = [];
  let nodes = 0;
  let serverCall = false;
  function collect(node, owner) {
    if (++nodes > 25000) throw new Error("file limit");
    if (callable(node)) {
      functions.push(node);
      owner = node;
    }
    if (ts.isImportDeclaration(node) && string(node.moduleSpecifier) === "bun:sqlite") signals.push([place(source, node).line, "組み込みSQLite"]);
    if (ts.isCallExpression(node)) {
      const chain = parts(node.expression);
      const method = chain.at(-1);
      const invocation = chain.join(".");
      serverCall ||= invocation === "Bun.serve" || invocation === "Deno.serve";
      const worker = timerMethods.has(method);
      const cli = cliInput(node, chain, method);
      if (worker || cli) {
        const role = runtimeCalls.get(owner) ?? {};
        if (worker) role.worker = true;
        if (cli) role.cli = true;
        runtimeCalls.set(owner, role);
      }
      if (methods.has(method) && string(node.arguments[0])?.startsWith("/") &&
          (chain.length > 1 && /app|router|server/i.test(chain[0]) || honoReceiver(node.expression, constructors))) {
        serverCall = true;
        const handler = node.arguments.at(-1);
        if (callable(handler)) routes.set(handler, [{ method: method.toUpperCase(), line: place(source, node).line }]);
      }
      if (invocation === "Bun.serve" && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const fetch = node.arguments[0].properties.find(prop => prop.name && member(prop.name) === "fetch");
        const handler = fetch && ts.isPropertyAssignment(fetch) ? fetch.initializer : fetch;
        if (handler && callable(handler)) routes.set(handler, [{ method: "HTTP", line: place(source, node).line }]);
      }
    }
    ts.forEachChild(node, child => collect(child, owner));
  }
  collect(source, source);
  if (excludeBrowser && !serverCall && ![...runtimeCalls.values()].some(role => role.cli) && browserModule(source)) {
    return { excluded_browser: "react-dom/client のDOMマウント" };
  }
  const processes = [];
  let omitted = 0;
  for (const node of [source, ...functions]) {
    const endpoints = routes.get(node) ?? [];
    const isModule = node === source;
    if (focused && !isModule && !endpoints.length && !runtimeCalls.has(node)) {
      omitted++;
      continue;
    }
    const line = isModule ? 1 : place(source, node).line;
    const role = {};
    let found;
    try {
      found = inspect(source, isModule ? node : node.body, role);
    } catch (error) {
      if (!(error instanceof ProcessLimit)) throw error;
      found = limitedProcess(line);
      Object.assign(role, runtimeCalls.get(node));
    }
    if (isModule && !found.detail_limited && !found.events.some(event => event.kind !== "unknown")) continue;
    const name = isModule ? "モジュール直下" : node.name && ts.isIdentifier(node.name) ? node.name.text
      : node.parent.name && ts.isIdentifier(node.parent.name) ? node.parent.name.text : "無名関数";
    processes.push({ ...found, name, line, routes: endpoints,
      kind: endpoints.length ? "api" : role.cli ? "cli" : role.worker ? "worker" : isModule ? "module" : "function" });
  }
  return { processes, signals, omitted };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write(JSON.stringify({ parser: ts.version }) + "\n");
input.on("line", (line) => {
  try {
    const { text, suffix, focused, exclude_browser } = JSON.parse(line);
    process.stdout.write(JSON.stringify(analyze(text, suffix, focused, exclude_browser)) + "\n");
  } catch {
    process.stdout.write('{"reason":"parse_or_analysis_limit"}\n');
  }
});
