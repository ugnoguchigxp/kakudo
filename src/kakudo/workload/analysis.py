"""Extract workload signals without importing or retaining the project code."""

import ast
from collections import Counter
from itertools import pairwise, product
import re
from typing import cast


SQL_TOKEN = re.compile(
    r"--[^\n]*|/\*[\s\S]*?\*/|'(?:''|\\.|[^'])*'|\"(?:\"\"|[^\"])*\"|`[^`]*`"
    r"|(?P<quote>\$[\w]*\$)[\s\S]*?(?P=quote)|(?P<token>[a-zA-Z_][\w$]*|[();,])"
)
SQL_VERBS: dict[str, str] = {
    "SELECT": "read", "INSERT": "write", "UPDATE": "write", "DELETE": "write", "MERGE": "write",
}
HTTP_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "TRACE", "CONNECT"}
DB_HANDLES = {"db", "conn", "connection", "cur", "cursor", "session", "db_session", "engine", "pool"}
TRANSACTIONS = {"begin", "transaction", "atomic", "commit", "rollback", "begin_nested"}
MAX_PROCESS_EVENTS = 2000


class ProcessLimit(Exception):
    pass


def worker_call(method, canonical):
    return method in {"serve_forever", "run_forever", "run_worker"} or canonical[:2] in {("uvicorn", "run"), ("app", "run")}


def sql_statements(text):
    """Yield line offsets, operation classifications and tags. Discard all literals."""
    tokens = [match for match in SQL_TOKEN.finditer(text) if match.group("token")]
    start = 0
    line = 1
    previous = 0
    for end, match in enumerate([*tokens, None]):
        if match is not None and match.group() != ";":
            continue
        statement = tokens[start:end]
        start = end + 1
        if not statement:
            continue
        offset = statement[0].start()
        line += text.count("\n", previous, offset)
        previous = offset
        words = [token.group().upper() for token in statement]
        command = words[0]
        if command == "WITH":
            depth = 0
            for word in words[1:]:
                depth += (word == "(") - (word == ")")
                if depth == 0 and word in SQL_VERBS:
                    command = word
                    break
        tags = {command}
        pairs = set(pairwise(words))
        tags.update(tag for pair, tag in [(('GROUP', 'BY'), 'GROUP BY'), (('ORDER', 'BY'), 'ORDER BY')]
                    if pair in pairs)
        if "JOIN" in words:
            tags.add("JOIN")
        if any((word, "(") in pairs for word in ("COUNT", "SUM", "AVG", "MIN", "MAX")):
            tags.add("集約")
        if set(words) & {"LIMIT", "OFFSET", "FETCH"}:
            tags.add("ページネーション")
        if command == "INSERT" and "VALUES" in words and (")", ",") in pairs:
            tags.add("一括候補")
        if command in SQL_VERBS:
            yield line, SQL_VERBS[command], sorted(tags)
        elif command in {"BEGIN", "START", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"}:
            yield line, "transaction", ["トランザクション"]
        elif command in {"CREATE", "ALTER", "DROP"}:
            yield line, "schema", ["スキーマ"]
        else:
            yield line, "other", ["SQL種別不明"]


def name_parts(node):
    if isinstance(node, ast.Name):
        return (node.id,)
    if isinstance(node, ast.Attribute):
        return (*name_parts(node.value), node.attr)
    if isinstance(node, ast.Call):
        return name_parts(node.func)
    if isinstance(node, ast.Subscript):
        return name_parts(node.value)
    return ()


def literal(node):
    return node.value if isinstance(node, ast.Constant) else None


def factor_order(factor):
    log = factor.startswith("log ")
    symbol = factor.removeprefix("log ").removeprefix("first ")
    index = {"n": 1, "m": 2, "k": 3}.get(symbol)
    return log, index or int(symbol[1:])


def complexity(terms, unknown):
    # A term can be removed only if another term dominates it for all inputs >= 1.
    counts = {term: Counter(term) for term in terms}
    dominant = [term for term, count in sorted(counts.items())
                if not any(term != other and count <= other_count for other, other_count in counts.items())]
    powers = {2: "²", 3: "³"}
    expression = " + ".join("×".join(
        factor if count == 1 else f"{factor}{powers.get(count, f'^{count}')}"
        for factor, count in sorted(counts[term].items(), key=lambda pair: factor_order(pair[0]))
    ) or "1" for term in dominant)
    visible = f"O({expression})"
    standard = {"O(1)", "O(log n)", "O(n)", "O(n×log n)", "O(n²)"}
    label = "O(n log n)" if visible == "O(n×log n)" else visible
    category = "UNKNOWN" if unknown else label if visible in standard else "その他"
    return {"category": category, "expression": "UNKNOWN" if unknown else label,
            "visible": label, "terms": dominant}


def formula(events, kind):
    kinds = {"read", "write", "other"} if kind == "sql" else {"external"}
    relevant = [event for event in events if event["kind"] in kinds or event["kind"] == "unknown"]
    branches = sorted({branch for event in relevant for branch, _ in event.get("path", [])})
    if len(branches) > 6:
        return "UNKNOWN"
    alternatives = set()
    for choices in product((False, True), repeat=len(branches)):
        selected = dict(zip(branches, choices, strict=True))
        counts = Counter()
        uncertain = False
        for event in relevant:
            path = event.get("path", [])
            if any(selected[branch] != choice for branch, choice in path):
                continue
            factors = event["factors"]
            uncertain |= (event["kind"] == "unknown" or factors is None or event["conditional"] and not path
                          or "発行数不明" in event["tags"])
            if event["kind"] in kinds and factors is not None and event["multiplier"]:
                counts[tuple(factors)] += event["multiplier"]
        terms = []
        for factors, count in sorted(counts.items(), key=lambda value: (len(value[0]), value[0])):
            labels = [f"min(1, {factor[6:]})" if factor.startswith("first ") else factor for factor in factors]
            terms.append("×".join(([str(count)] if count != 1 or not factors else []) + labels))
        if uncertain:
            terms.append("UNKNOWN")
        alternatives.add(" + ".join(terms) or "0")
    return " または ".join(sorted(alternatives))


def lazy_orm(parts):
    eager = {"get", "first", "last", "count", "exists", "aggregate", "one", "one_or_none",
             "create", "update", "delete", "bulk_create", "bulk_update", "iterator"}
    if not parts or parts[-1] in eager:
        return False
    return "objects" in parts or ("query" in parts and set(parts) & DB_HANDLES and parts[-1] != "all")


def query_tags(parts):
    tags = {"ORM"}
    for methods, tag in [({"join", "outerjoin", "select_related"}, "JOIN"), ({"group_by"}, "GROUP BY"),
                         ({"order_by"}, "ORDER BY"), ({"aggregate", "annotate", "count"}, "集約"),
                         ({"limit", "offset", "slice"}, "ページネーション"),
                         ({"bulk_create", "bulk_update", "bulk_save_objects", "prefetch_related"}, "一括候補")]:
        if methods.intersection(parts):
            tags.add(tag)
    return tags


def exits_block(statements):
    return any(isinstance(statement, (ast.Return, ast.Break, ast.Continue, ast.Raise)) for statement in statements)


class ProcessAnalysis(ast.NodeVisitor):
    def __init__(self, aliases, helpers=None):
        self.aliases = aliases
        self.helpers = helpers or {}
        self.inputs = {}
        self.bindings = {}
        self.querysets = {}
        self.path = ()
        self.parallel = ()
        self.uncertain_iterations = False
        self.loop_locals = set()
        self.materializations = set()
        self.materialized_names = set()
        self.loop_depth = 0
        self.factors = ()
        self.multiplier = 1
        self.conditional = False
        self.time_terms: set[tuple[str, ...]] = {()}
        self.space_terms: set[tuple[str, ...]] = {()}
        self.unknown_time = False
        self.unknown_space = False
        self.notes = set()
        self.events = []

    def add_event(self, node, kind, *tags):
        if self.loop_depth and kind in {"read", "write", "other"}:
            tags = (*tags, "ループ内SQL")
        bounded_only = self.uncertain_iterations and kind in {"read", "write", "other", "external"}
        self.record_event({"line": node.lineno, "column": node.col_offset, "kind": kind, "tags": sorted(set(tags)),
                            "factors": None if bounded_only else self.factors, "multiplier": self.multiplier,
                            "conditional": self.conditional, "path": self.path, "parallel": self.parallel})

    def record_event(self, event):
        if len(self.events) >= MAX_PROCESS_EVENTS:
            raise ProcessLimit
        self.events.append(event)

    def parts(self, node):
        parts = name_parts(node)
        return (*self.querysets.get(parts[0], parts[:1]), *parts[1:]) if parts else ()

    def dimension(self, node):
        if isinstance(node, ast.Name) and node.id not in self.loop_locals:
            source = self.bindings.get(node.id, node.id)
            if source is None:
                return None
            if source not in self.inputs:
                index = len(self.inputs)
                self.inputs[source] = ("n", "m", "k")[index] if index < 3 else f"n{index + 1}"
            return self.inputs[source]
        if isinstance(node, ast.Call) and name_parts(node.func) in {("len",), ("enumerate",), ("reversed",)} and node.args:
            return self.dimension(node.args[0])
        return None

    def growth(self, terms, factors, unknown):
        if self.factors is None or factors is None:
            setattr(self, unknown, True)
        elif self.multiplier:
            terms.add(tuple(sorted((factor for factor in (*self.factors, *factors) if not factor.startswith("first ")), key=factor_order)))

    def loop_size(self, node):
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return (), len(node.elts)
        if isinstance(node, ast.Call) and name_parts(node.func) == ("range",):
            values = [literal(arg) for arg in node.args]
            if values and all(type(value) is int and abs(value) <= 10**9 for value in values):
                try:
                    count = len(range(*cast(list[int], values)))
                    return ((), count) if count <= 10**6 else (None, 1)
                except (TypeError, ValueError):
                    return None, 1
            if len(node.args) == 1:
                node = node.args[0]
        dimension = self.dimension(node)
        return ((dimension,) if dimension else None), 1

    def loop(self, node, factors, count, targets, body):
        previous = self.factors, self.multiplier, self.conditional
        locals_before = self.loop_locals.copy()
        self.loop_locals.update(child.id for target in targets for child in ast.walk(target)
                                if isinstance(child, ast.Name))
        self.growth(self.time_terms, factors, "unknown_time")
        self.add_event(node, "signal", "ネストしたループ" if self.loop_depth else "ループ")
        self.factors = None if self.factors is None or factors is None else tuple(sorted((*self.factors, *factors), key=factor_order))
        self.multiplier *= count
        if self.multiplier > 10**9:
            self.factors, self.multiplier = None, 1
        if factors is None:
            self.notes.add("反復回数が不明")
        self.loop_depth += 1
        body()
        self.loop_depth -= 1
        self.loop_locals = locals_before | self.loop_locals
        self.factors, self.multiplier, self.conditional = previous

    def visit_statements(self, statements):
        early_exit = self.conditional
        original_path = self.path
        for statement in statements:
            saved = self.conditional
            self.conditional |= early_exit
            self.visit(statement)
            self.conditional = saved
            if isinstance(statement, (ast.Return, ast.Break, ast.Continue, ast.Raise)):
                break
            if isinstance(statement, ast.If) and (exits_block(statement.body) or exits_block(statement.orelse)):
                yes, no = exits_block(statement.body), exits_block(statement.orelse)
                condition = literal(statement.test)
                if type(condition) is bool:
                    chosen_exits = yes if condition else no
                    if chosen_exits:
                        break
                elif yes and no:
                    break
                else:
                    self.path = (*self.path, (f"{statement.lineno}:{statement.col_offset}", no))
                    early_exit = True
            elif isinstance(statement, (ast.If, ast.Match, ast.Try, ast.TryStar)):
                early_exit |= any(isinstance(child, (ast.Return, ast.Break, ast.Continue, ast.Raise))
                                  for child in ast.walk(statement))
        self.path = original_path

    def visit_For(self, node: ast.For | ast.AsyncFor):
        self.visit(node.iter)
        parts = self.parts(node.iter)
        if lazy_orm(parts):
            self.add_event(node, "read", *query_tags(parts), "反復で評価")
        factors, count = self.loop_size(node.iter)
        if any(isinstance(statement, (ast.Break, ast.Return, ast.Raise)) for statement in node.body):
            factors = tuple(f"first {factor}" for factor in factors) if factors is not None else None
            count = min(1, count)
        previous = self.uncertain_iterations
        self.uncertain_iterations |= any(isinstance(child, (ast.Break, ast.Return, ast.Raise))
            for statement in node.body if isinstance(statement, (ast.If, ast.Try, ast.TryStar, ast.Match))
            for child in ast.walk(statement))
        if self.uncertain_iterations and not previous:
            self.notes.add("分岐による反復の打ち切り回数が未確認")
        self.loop(node, factors, count, [node.target], lambda: self.visit_statements(node.body))
        self.uncertain_iterations = previous
        self.visit_statements(node.orelse)

    visit_AsyncFor = visit_For

    def visit_While(self, node):
        self.visit(node.test)
        factors = None
        test = node.test
        if (isinstance(test, ast.Compare) and isinstance(target := test.left, ast.Name)
                and len(test.ops) == 1 and isinstance(test.ops[0], ast.Gt)
                and literal(test.comparators[0]) == 1 and node.body):
            last = node.body[-1]
            stores = [child.id for statement in node.body for child in ast.walk(statement)
                      if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Store)]
            if (isinstance(last, ast.AugAssign) and isinstance(last.op, ast.FloorDiv)
                    and isinstance(last.target, ast.Name) and last.target.id == target.id
                    and type(divisor := literal(last.value)) is int and divisor > 1 and stores.count(target.id) == 1
                    and (dimension := self.dimension(target))):
                factors = (f"log {dimension}",)
        self.loop(node, factors, 1, [], lambda: self.visit_statements(node.body))
        saved = self.conditional
        self.conditional = True
        self.visit_statements(node.orelse)
        self.conditional = saved

    def comprehension(self, node, materialized, index=0):
        if index == len(node.generators):
            if materialized:
                self.growth(self.space_terms, (), "unknown_space")
                self.add_event(node, "signal", "データの展開")
            for item in [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]:
                self.visit(item)
            return
        generator = node.generators[index]
        self.visit(generator.iter)
        parts = self.parts(generator.iter)
        if lazy_orm(parts):
            self.add_event(node, "read", *query_tags(parts))
        factors, count = self.loop_size(generator.iter)

        def body():
            for condition in generator.ifs:
                self.visit(condition)
                self.conditional = True
            self.comprehension(node, materialized, index + 1)

        saved = self.loop_locals.copy()
        self.loop(node, factors, count, [generator.target], body)
        self.loop_locals = saved  # Comprehension targets do not escape their scope.

    def visit_ListComp(self, node: ast.ListComp | ast.SetComp | ast.DictComp):
        self.comprehension(node, True)

    visit_SetComp = visit_DictComp = visit_ListComp

    def visit_GeneratorExp(self, node):
        self.comprehension(node, False)

    def visit_Assign(self, node):
        self.visit(node.value)
        self.bind_targets(node.targets, node.value)

    def visit_AnnAssign(self, node):
        if node.value:
            self.visit(node.value)
            self.bind_targets([node.target], node.value)

    def bind_targets(self, targets, value):
        # Preserve aliases and lengths from materialized inputs. Row-local values
        # are deliberately unresolved when used as another loop's bound.
        for target in targets:
            if isinstance(target, ast.Name):
                query = self.parts(value)
                if not self.conditional and lazy_orm(query):
                    self.querysets[target.id] = query
                else:
                    self.querysets.pop(target.id, None)
                if self.loop_depth:
                    self.loop_locals.add(target.id)
                if id(value) in self.materializations and not self.loop_depth:
                    self.materialized_names.add(target.id)
                if isinstance(value, ast.Name):
                    self.bindings[target.id] = self.bindings.get(value.id, value.id)
                elif isinstance(value, ast.Call) and name_parts(value.func) == ("len",) and value.args and isinstance(value.args[0], ast.Name):
                    source = value.args[0].id
                    self.bindings[target.id] = self.bindings.get(source, source)
                else:
                    self.bindings.pop(target.id, None)

    def branch(self, node):
        saved = self.conditional
        self.conditional = True
        self.generic_visit(node)
        self.conditional = saved

    def visit_If(self, node):
        self.visit(node.test)
        condition = literal(node.test)
        if type(condition) is bool:
            self.visit_statements(node.body if condition else node.orelse)
            return
        saved, path = self.conditional, self.path
        self.conditional = True
        key = f"{node.lineno}:{node.col_offset}"
        self.path = (*path, (key, True))
        self.visit_statements(node.body)
        self.path = (*path, (key, False))
        self.visit_statements(node.orelse)
        self.conditional = saved
        self.path = path

    visit_Try = visit_TryStar = visit_Match = visit_IfExp = visit_BoolOp = branch

    def visit_Compare(self, node):
        self.generic_visit(node)
        for operation, container in zip(node.ops, node.comparators, strict=True):
            if isinstance(operation, (ast.In, ast.NotIn)):
                self.add_event(node, "signal", "包含検索")
                if not isinstance(container, (ast.List, ast.Tuple, ast.Set, ast.Dict)):
                    self.unknown_time = True
                    self.notes.add("検索対象のデータ構造が不明")

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef | ast.Lambda):
        pass  # Nested definitions are visited as their own processes.

    visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = visit_FunctionDef

    def visit_Call(self, node):
        raw = name_parts(node.func)
        if raw and (*self.aliases.get(raw[0], raw[:1]), *raw[1:]) == ("asyncio", "gather"):
            group = f"{node.lineno}:{node.col_offset}"
            saved = self.parallel
            for lane, argument in enumerate(node.args):
                self.parallel = (*saved, (group, lane))
                self.visit(argument)
                if isinstance(argument, ast.Starred):
                    self.opaque(argument)
            self.parallel = saved
            for keyword in node.keywords:
                self.visit(keyword.value)
            self.add_event(node, "signal", "並列処理候補")
            return
        self.generic_visit(node)
        parts = self.parts(node.func)
        if not parts:
            self.opaque(node)
            return
        method = parts[-1]
        canonical = (*self.aliases.get(parts[0], (parts[0],)), *parts[1:])
        receiver = node.func.value if isinstance(node.func, ast.Attribute) else None
        argument = node.args[0] if node.args else None
        query = self.parts(receiver)
        orm_receiver = bool("objects" in query or "query" in query and set(query) & DB_HANDLES)
        db = bool(set(parts[:-1]) & DB_HANDLES or "objects" in parts or orm_receiver
                  or canonical[0] in {"psycopg", "sqlite3", "asyncpg", "sqlalchemy", "django"})
        if method in {"execute", "executemany", "executescript", "scalars", "scalar", "fetch", "fetchrow", "fetchval"} and db:
            self.database_call(node, method, argument)
        elif method in TRANSACTIONS and (db or "transaction" in canonical):
            self.add_event(node, "transaction", "トランザクション")
        elif orm_receiver and method in {"get", "count", "first", "last", "exists", "one", "one_or_none",
                                               "all", "aggregate", "iterator", "create", "update", "delete",
                                               "bulk_create", "bulk_update", "get_or_create", "update_or_create"}:
            if "objects" in parts and method == "all":  # Django QuerySets are lazy.
                return
            writes = {"create", "update", "delete", "bulk_create", "bulk_update", "get_or_create", "update_or_create"}
            kind = "other" if method.endswith("or_create") else "write" if method in writes else "read"
            self.add_event(node, kind, *query_tags(parts), method.upper())
            if kind == "other":
                self.events[-1]["tags"].append("発行数不明")
            if method == "all":
                self.materialization(node)
        elif method in {"get", "post", "put", "patch", "delete", "head", "options", "request", "urlopen"} and canonical[0] in {
            "requests", "httpx", "aiohttp", "urllib", "urllib3",
        }:
            self.add_event(node, "external", "HTTP")
        elif method in {"sorted", "sort", "sum", "min", "max", "any", "all", "list", "set", "dict", "tuple"}:
            self.collection_call(node, method, receiver if method == "sort" else argument)
        elif canonical[0] == "bisect" and not method.startswith("insort"):
            dimension = self.dimension(argument)
            self.growth(self.time_terms, (f"log {dimension}",) if dimension else None, "unknown_time")
            self.add_event(node, "signal", "二分探索")
        elif method in {"fetchall", "fetchmany"} and db:
            self.materialization(node)
        elif method == "fetchone" and db:
            return  # The query was issued by execute; this is result retrieval.
        elif method in {"add", "add_all", "flush", "save"} and db:
            self.add_event(node, "other", "ORM", "発行数不明")
        elif method in {"append", "extend"}:
            self.growth(self.space_terms, () if method == "append" else self.loop_size(argument)[0], "unknown_space")
            if self.factors or self.factors is None:
                self.add_event(node, "signal", "データの蓄積")
        elif method in {"ThreadPoolExecutor", "ProcessPoolExecutor", "Thread", "Process", "gather", "create_task"}:
            self.add_event(node, "signal", "並列処理候補")
            self.opaque(node)
        elif worker_call(method, canonical):
            self.add_event(node, "signal", "常駐処理")
        elif isinstance(node.func, ast.Name) and method in self.helpers:
            self.inline_helper(node, self.helpers[method])
        elif ("cuda" in canonical and canonical[0] != "torch" or canonical[0] == "torch" and
              (method in {"cuda", "device"} and literal(argument) in {None, "cuda"} or "cuda" in canonical and method != "is_available")):
            self.add_event(node, "signal", "GPU候補")
            self.opaque(node)
        elif (db and method in {"query", "filter", "filter_by", "cursor", "execute_options", "options", "join",
                                "select_related", "prefetch_related", "select_for_update", "values", "values_list",
                                "where", "order_by", "group_by", "limit", "offset", "annotate"}
              or canonical[0] in {"select", "insert", "update", "delete", "text", "APIRouter", "FastAPI", "Flask", "Blueprint"}
              or len(parts) == 1 and method in {"range", "len", "enumerate", "reversed", "int", "float", "bool", "abs"}):
            return
        else:
            self.opaque(node)

    def inline_helper(self, call, function):
        """Resolve one direct file-local call; analyse deeper calls as unknown."""
        if function.decorator_list or function.args.vararg or function.args.kwarg:
            self.opaque(call)
            return
        visitor = ProcessAnalysis(self.aliases)
        visitor.visit_statements(function.body)
        parameters = [*function.args.posonlyargs, *function.args.args]
        # A call may pass fewer positional arguments than the function declares.
        arguments = {parameter.arg: arg for parameter, arg in zip(parameters, call.args, strict=False)}
        arguments.update((kw.arg, kw.value) for kw in call.keywords if kw.arg is not None)
        dimensions = {symbol: self.dimension(arguments.get(name)) for name, symbol in visitor.inputs.items()}

        def remap(terms):
            if terms is None:
                return None
            mapped = []
            for term in terms:
                prefix, _, _ = term.rpartition(" ")
                symbol = dimensions.get(term.rsplit(" ", 1)[-1])
                if not symbol:
                    return None
                mapped.append(f"{prefix} {symbol}" if prefix else symbol)
            return tuple(mapped)

        key = f"{call.lineno}:{call.col_offset}/"
        for event in visitor.events:
            factors = remap(event["factors"])
            self.record_event({**event, "via_line": call.lineno,
                "factors": None if factors is None or self.factors is None else (*self.factors, *factors),
                "multiplier": self.multiplier * event["multiplier"], "conditional": self.conditional or event["conditional"],
                "path": (*self.path, *((key + branch, choice) for branch, choice in event["path"])),
                "parallel": (*self.parallel, *((key + group, lane) for group, lane in event["parallel"]))})
        for terms, name in [(visitor.time_terms, "unknown_time"), (visitor.space_terms, "unknown_space")]:
            target = self.time_terms if name == "unknown_time" else self.space_terms
            for term in terms:
                self.growth(target, remap(term), name)
            if getattr(visitor, name):
                setattr(self, name, True)
        self.notes.add(f"同じファイルの呼び出し先を直接1段解析（{call.lineno}行から{function.lineno}行）")
        self.notes.update(visitor.notes)
        self.unknown_space |= bool(visitor.materializations)

    def materialization(self, node):
        self.materializations.add(id(node))
        self.add_event(node, "signal", "データの展開")
        self.notes.add("取得行数に依存するメモリ")

    def opaque(self, node):
        self.unknown_time = self.unknown_space = True
        self.notes.add("呼び出し先の内部処理が不明")
        self.add_event(node, "unknown", "呼び出し先未解析")

    def database_call(self, node, method, argument):
        parts = self.parts(argument)
        if parts and parts[-1] == "text" and isinstance(argument, ast.Call) and argument.args:
            argument = argument.args[0]
        value = literal(argument)
        if isinstance(value, str):
            statements = list(sql_statements(value))
        elif parts and parts[0].upper() in SQL_VERBS:
            verb = parts[0].upper()
            statements = [(1, SQL_VERBS[verb], [verb, *query_tags(parts)])]
        else:
            statements = []
        if len(statements) > 1 and method != "executescript" or not statements:
            statements = [(1, "other", ["SQL種別不明"])]
        for _, kind, tags in statements:
            self.add_event(node, kind, *tags, *(["一括候補"] if method == "executemany" else []))
        if method == "executemany":
            self.notes.add("一括処理の実SQL発行回数はドライバー依存")
        if method in {"scalars", "fetch"} or any(tag == "SELECT" for _, _, tags in statements for tag in tags) and method == "execute":
            self.notes.add("DB側の処理と結果件数は未確認")

    def collection_call(self, node, method, argument):
        parts = self.parts(argument)
        if lazy_orm(parts):
            self.add_event(node, "read", *query_tags(parts), *(["ページネーション"] if isinstance(argument, ast.Subscript) else []))
        if argument is None:
            return
        if method in {"min", "max"} and len(node.args) > 1:
            return
        if isinstance(argument, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)) and method in {
            "sum", "min", "max", "any", "all",
        }:
            self.add_event(node, "signal", "集計")
            return  # The comprehension already supplied the iteration cost.
        factors, _ = self.loop_size(argument)
        if method in {"sorted", "sort"}:
            self.growth(self.time_terms, (*factors, f"log {factors[0]}") if factors else factors, "unknown_time")
            self.growth(self.space_terms, factors, "unknown_space")
            self.add_event(node, "signal", "ソート")
            if any(keyword.arg == "key" and not (isinstance(keyword.value, ast.Constant) and keyword.value.value is None)
                   for keyword in node.keywords):
                self.opaque(node)
        else:
            self.growth(self.time_terms, factors, "unknown_time")
            if method in {"list", "set", "dict", "tuple"}:
                self.growth(self.space_terms, factors, "unknown_space")
                self.add_event(node, "signal", "データの展開")
            else:
                self.add_event(node, "signal", "集計")


def http_methods(call, default):
    methods = next((kw.value for kw in call.keywords if kw.arg == "methods"), None) if isinstance(call, ast.Call) else None
    if isinstance(methods, (ast.List, ast.Tuple, ast.Set)):
        values = (str(literal(value)).upper() for value in methods.elts)
        return sorted({method if method in HTTP_METHODS else "UNKNOWN" for method in values}) or ["UNKNOWN"]
    return [default if methods is None else "UNKNOWN"]


def entry_points(node):
    routes = []
    batch = getattr(node, "name", "").startswith(("batch_", "run_batch", "scheduled_"))
    for decorator in getattr(node, "decorator_list", []):
        parts = name_parts(decorator)
        if not parts:
            continue
        method = parts[-1].upper()
        if len(parts) > 1 and (method in {*HTTP_METHODS, "ROUTE", "API_ROUTE"}) and (
            parts[0] in {"app", "router", "api", "bp", "blueprint"} or parts[0].endswith(("router", "_app", "_bp"))
        ):
            default = method if method in HTTP_METHODS else "GET" if method == "ROUTE" else "UNKNOWN"
            methods = http_methods(decorator, default)
            routes.extend({"method": item, "line": decorator.lineno} for item in methods)
        batch |= method in {"TASK", "SHARED_TASK", "JOB", "SCHEDULE", "SCHEDULED_JOB"}
    return routes, batch


def has_worker_call(node, aliases):
    for item in ast.walk(node):
        if isinstance(item, ast.Call) and (parts := name_parts(item.func)):
            if worker_call(parts[-1], (*aliases.get(parts[0], parts[:1]), *parts[1:])):
                return True
    return False


def process_kind(node, routes, batch, worker):
    if routes:
        return "api"
    if batch:
        return "batch"
    if worker:
        return "worker"
    return "module" if isinstance(node, ast.Module) else "function"


def unknown_process(node, kind, routes, *, tag, note, **flags):
    name, line = getattr(node, "name", "モジュール直下"), getattr(node, "lineno", 1)
    unknown = complexity({()}, True)
    return {"name": name, "line": line, "kind": kind, "routes": routes, "inputs": {},
            "events": [{"line": line, "column": 0, "kind": "unknown", "tags": [tag], "factors": None,
                        "multiplier": 0, "conditional": False, "path": [], "parallel": []}],
            "time": unknown, "space": unknown, "cpu_trend": "unknown", "memory_trend": "unknown",
            "sql_formula": "UNKNOWN", "external_formula": "UNKNOWN", "notes": [note], **flags}


def registered_api_routes(tree, nodes, handlers):
    direct_calls = {stmt.value for stmt in tree.body if isinstance(stmt, ast.Expr)}
    registrations = {}
    unresolved = []
    for call in nodes:
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute) or call.func.attr != "add_api_route":
            continue
        endpoint = next((kw.value for kw in call.keywords if kw.arg == "endpoint"), call.args[1] if len(call.args) > 1 else None)
        routes = [{"method": method, "line": call.lineno} for method in http_methods(call, "GET")]
        handler = handlers.get(endpoint.id) if call in direct_calls and isinstance(endpoint, ast.Name) else None
        if handler is None:
            unresolved.append(unknown_process(call, "api", routes, tag="API登録先未確認",
                                              note="API登録先の処理を解決できないため需要は要確認",
                                              unresolved_registration=True))
        else:
            registrations.setdefault(handler, []).extend(routes)
    return registrations, unresolved


def inspect_python(text, *, focused=False):
    tree = ast.parse(text)
    nodes = list(ast.walk(tree))
    if len(nodes) > 25_000:
        raise OverflowError
    aliases = {}
    for node in nodes:
        if isinstance(node, ast.Import):
            aliases.update((item.asname or item.name.split(".")[0], tuple(item.name.split(".")) if item.asname else (item.name.split(".")[0],))
                           for item in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            aliases.update((item.asname or item.name, (*node.module.split("."), item.name)) for item in node.names)
    names = Counter(getattr(item, "name", None) for item in tree.body)
    helpers = {item.name: item for item in tree.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))
               and names[item.name] == 1}
    module_bindings = {item.id for node in tree.body if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                       for item in ast.walk(node) if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Store)}
    registrations, processes = registered_api_routes(tree, nodes, {name: item for name, item in helpers.items()
                                                                  if name not in module_bindings and name not in aliases})
    omitted = 0
    for node in [tree, *(child for child in nodes if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)))]:
        routes, batch = entry_points(node)
        routes.extend(registrations.get(node, ()))
        if focused and node is not tree and not routes and not batch and not has_worker_call(node, aliases):
            omitted += 1
            continue
        bound = {item.id for item in ast.walk(node) if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Store)}
        bound.update(item.arg for item in ast.walk(node) if isinstance(item, ast.arg))
        visitor = ProcessAnalysis(aliases, {name: helper for name, helper in helpers.items()
                                            if helper is not node and name not in bound | module_bindings} if node is not tree else {})
        try:
            visitor.visit_statements(node.body)
        except ProcessLimit:
            kind = process_kind(node, routes, batch, has_worker_call(node, aliases))
            processes.append(unknown_process(node, kind, routes, tag="解析上限",
                                             note="処理内の解析上限に達したため、需要は要確認", detail_limited=True))
            continue
        if not visitor.events and visitor.time_terms == {()} and node is tree:
            continue
        events = sorted(visitor.events, key=lambda event: event["line"])
        materialized = any("データの展開" in item["tags"] for item in events)
        if visitor.materializations:
            linked = [visitor.inputs[name] for name in visitor.materialized_names if name in visitor.inputs]
            visitor.space_terms.update((symbol,) for symbol in linked)
            visitor.unknown_space |= len(linked) < len(visitor.materializations)
        first_read = min((item["line"] for item in events if item["kind"] == "read" and item["factors"] == ()), default=float("inf"))
        n_plus_one = next((item for item in events if item["kind"] == "read" and "ループ内SQL" in item["tags"]
                           and item["line"] >= first_read), None)
        if n_plus_one:
            n_plus_one["tags"].append("N+1候補")
        if any(item["kind"] in {"read", "write", "other"} for item in events):
            visitor.notes.add("インデックス・データ分布・キャッシュ・実行計画は未確認")
        if any(item["conditional"] for item in events):
            visitor.notes.add("分岐の実行率は未確認")
        kind = process_kind(node, routes, batch, any("常駐処理" in item["tags"] for item in events))
        time = complexity(visitor.time_terms, visitor.unknown_time)
        space = complexity(visitor.space_terms, visitor.unknown_space)
        if kind == "module" and not any(item["kind"] != "unknown" for item in events) and time["visible"] == "O(1)":
            continue
        processes.append({"name": getattr(node, "name", "モジュール直下"), "line": getattr(node, "lineno", 1),
                          "kind": kind, "routes": routes, "time": time, "space": space,
                          "inputs": {symbol: source for source, symbol in visitor.inputs.items()}, "events": events,
                          "sql_formula": formula(events, "sql"), "external_formula": formula(events, "external"),
                          "notes": sorted(visitor.notes),
                          "cpu_trend": "unknown" if visitor.unknown_time else "bounded" if time["visible"] == "O(1)" else "grows",
                          "memory_trend": "unknown" if visitor.unknown_space else "grows" if materialized or space["visible"] != "O(1)" else "bounded"})
    return processes, omitted


def analyze_python(text):
    return inspect_python(text)[0]
