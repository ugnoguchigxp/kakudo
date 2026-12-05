"use strict";

// Parse text received from the read-only scanner. No project module is loaded.
const { createInterface } = require("node:readline");
const { ts, parseSource } = require("../../src/kakudo/project_typescript.cjs");

const methods = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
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
      } else if (["setInterval", "setTimeout", "setTimer", "serveForever"].includes(method)) {
        add(node, "signal", ["常駐処理", "タイマー"], scope);
        role.worker = true;
      } else if (chain.join(".").startsWith("process.stdin") || method === "createInterface" && node.arguments[0] &&
                 ts.isObjectLiteralExpression(node.arguments[0]) && node.arguments[0].properties.some(prop =>
                   ts.isPropertyAssignment(prop) && prop.name && member(prop.name) === "input" && parts(prop.initializer).join(".") === "process.stdin")) {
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
  if (events.length > 500) throw new Error("process limit");
  if (unknown) notes.add("間接呼び出しと型に依存する処理は未確認");
  const order = timeTerm.length ? `O(${timeTerm.join("×")})` : "O(1)";
  return { events, notes: [...notes], inputs: Object.fromEntries([...axes].map(([name, axis]) => [axis, name])),
    time: { visible: order, expression: unknown ? "UNKNOWN" : order, category: unknown ? "UNKNOWN" : order, terms: [timeTerm] },
    space: { visible: "O(1)", expression: "UNKNOWN", category: "UNKNOWN", terms: [[]] },
    cpu_trend: unknown ? "unknown" : timeTerm.length ? "grows" : "bounded", memory_trend: "unknown" };
}

function analyze(text, suffix) {
  const source = parseSource(text, suffix);
  if (source.parseDiagnostics.length) return { reason: "parse_or_analysis_limit" };
  const routes = new Map();
  const signals = [];
  const functions = [];
  let nodes = 0;
  function collect(node) {
    if (++nodes > 25000) throw new Error("file limit");
    if (callable(node)) functions.push(node);
    if (ts.isImportDeclaration(node) && string(node.moduleSpecifier) === "bun:sqlite") signals.push([place(source, node).line, "組み込みSQLite"]);
    if (ts.isCallExpression(node)) {
      const chain = parts(node.expression);
      const method = chain.at(-1);
      if (chain.length > 1 && methods.has(method) && /app|router|server/i.test(chain[0]) && string(node.arguments[0])?.startsWith("/")) {
        const handler = node.arguments.at(-1);
        if (callable(handler)) routes.set(handler, [{ method: method.toUpperCase(), line: place(source, node).line }]);
      }
      if (chain.join(".") === "Bun.serve" && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const fetch = node.arguments[0].properties.find(prop => prop.name && member(prop.name) === "fetch");
        const handler = fetch && ts.isPropertyAssignment(fetch) ? fetch.initializer : fetch;
        if (handler && callable(handler)) routes.set(handler, [{ method: "HTTP", line: place(source, node).line }]);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  const processes = [];
  for (const node of [source, ...functions]) {
    const role = {};
    const found = inspect(source, node === source ? node : node.body, role);
    const endpoints = routes.get(node) ?? [];
    if (node === source && !found.events.some(event => event.kind !== "unknown")) continue;
    const name = node === source ? "モジュール直下" : node.name && ts.isIdentifier(node.name) ? node.name.text
      : node.parent.name && ts.isIdentifier(node.parent.name) ? node.parent.name.text : "無名関数";
    processes.push({ ...found, name, line: node === source ? 1 : place(source, node).line, routes: endpoints,
      kind: endpoints.length ? "api" : role.cli ? "cli" : role.worker ? "worker" : node === source ? "module" : "function" });
    if (processes.length > 250) throw new Error("file limit");
  }
  return { processes, signals };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write(JSON.stringify({ parser: ts.version }) + "\n");
input.on("line", (line) => {
  try {
    const { text, suffix } = JSON.parse(line);
    process.stdout.write(JSON.stringify(analyze(text, suffix)) + "\n");
  } catch {
    process.stdout.write('{"reason":"parse_or_analysis_limit"}\n');
  }
});
