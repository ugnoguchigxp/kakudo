"""Deterministic, local-only execution of normalized OpenAPI operations."""

from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Literal

from pydantic import Field, model_validator

from .contracts import fingerprint
from .schema import IntegrationModel

MISSING = object()
LIMIT = 10000


class SourceRule(IntegrationModel):
    """Operation-specific field IDs resolved by the shared OpenAPI reader."""

    target: str = Field(min_length=1)
    mode: Literal["allow", "deny"]
    sources: frozenset[str] = Field(min_length=1)
    reason: str = Field(min_length=1)

    def permits(self, source: str) -> bool:
        return (source in self.sources) == (self.mode == "allow")


class SourcePolicy(IntegrationModel):
    revision: str = Field(min_length=1)
    rules: list[SourceRule] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_targets(self):
        if len({rule.target for rule in self.rules}) != len(self.rules):
            raise ValueError("取得元ルールの対象が重複しています")
        return self


def source_rules(plan: dict) -> dict[str, SourceRule]:
    if "sourcePolicy" not in plan:
        return {}
    policy = SourcePolicy.model_validate(plan["sourcePolicy"])
    return {rule.target: rule for rule in policy.rules}


def approved(plan: dict) -> bool:
    approval = plan.get("approval")
    if not (
        isinstance(approval, dict) and approval.get("designId") == plan["designId"]
        and all(isinstance(approval.get(k), str) and approval[k].strip() for k in ("at", "owner", "evidence"))
    ):
        return False
    if "sourcePolicy" not in plan:
        return True
    # Resolve design IDs in the shared compiler. Also check its approval revision
    # before a caller can reuse a receipt with altered sign-off details.
    record = json.dumps([plan["designId"], approval], ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return plan.get("revision") == hashlib.sha256(record.encode()).hexdigest()


def _get(obj, path):
    if not path.startswith("$") or "[" in path:
        raise ValueError(f"{path} の階層は仮想実行の対象外です")
    for k in path.split(".")[1:]:
        if not isinstance(obj, dict) or k not in obj:
            return MISSING
        obj = obj[k]
    return obj


def _validate(f, value):
    path, constraints = f["path"], f["constraints"]
    if value is None and f["nullable"]:
        return
    types = {"integer": (int,), "number": (int, float), "string": (str,), "boolean": (bool,)}
    if type(value) not in types[f["type"]]:
        raise ValueError(f"{path} 型が不正です")
    if "enum" in constraints and not any(type(v) is type(value) and v == value for v in constraints["enum"]):
        raise ValueError(f"{path} 列挙値の範囲外です")
    if "const" in constraints and (
        value != constraints["const"] or type(value) is not type(constraints["const"])
    ):
        raise ValueError(f"{path} 規定値と異なります")
    if type(value) in (int, float):
        n = Decimal(str(value))
        if not n.is_finite() or any(
            k in constraints and test(Decimal(str(constraints[k])))
            for k, test in (
                ("minimum", lambda x: n < x),
                ("maximum", lambda x: n > x),
                ("exclusiveMinimum", lambda x: n <= x),
                ("exclusiveMaximum", lambda x: n >= x),
                ("multipleOf", lambda x: x <= 0 or n % x != 0),
                ("x-scale", lambda x: n.scaleb(int(x)) % 1 != 0),
                (
                    "x-precision",
                    lambda x: abs(n) >= Decimal(10) ** (int(x) - int(constraints.get("x-scale", 0))),
                ),
            )
        ):
            raise ValueError(f"{path} 数値の範囲・精度違反です")
    elif isinstance(value, str):
        if not constraints.get("minLength", 0) <= len(value) <= constraints.get("maxLength", len(value)):
            raise ValueError(f"{path} 文字数違反です")
    if "pattern" in constraints:
        raise ValueError(f"{path} pattern は仮想検査の対象外です")
    fmt = constraints.get("format")
    if fmt in ("date-time", "date", "email") and not isinstance(value, str):
        raise ValueError(f"{path} 文字列が必要です")
    if fmt == "date-time":
        from zoneinfo import ZoneInfo

        ts = datetime.fromisoformat(str(value))
        zone = constraints.get("x-timezone")
        if not ts.tzinfo or (zone and ts.astimezone(ZoneInfo(zone)).utcoffset() != ts.utcoffset()):
            raise ValueError(f"{path} 時差違反です")
    elif fmt == "date":
        date.fromisoformat(str(value))
    elif fmt == "email":
        if not re.fullmatch(r"[^@\s]+@[^@\s]+", str(value)):
            raise ValueError(f"{path} メールアドレスを確認してください")
    elif fmt and fmt not in {"int32", "int64", "double", "float"}:
        raise ValueError(f"{path} {fmt} は未検証です")


def _unpack(op, body):
    """Keep each array row intact. Never combine independent arrays implicitly."""
    fields = op["outputs"]
    if fields and not isinstance(body, (list, dict)) and all(f["path"] != "$" for f in fields):
        raise ValueError(f"{op['path']} 応答本文の型が不正です")
    if not fields:
        if body is not None:
            raise ValueError("本文なしの応答に値があります")
        return [{}]
    roots = {a["path"] for f in fields for a in f["arrays"]}
    if len(roots) > 1:
        raise ValueError("複数階層の配列には個別の結合条件が必要です")
    root = next(iter(roots), None)
    rows = _get(body, root) if root else [body]
    if not isinstance(rows, list) or not rows or len(rows) > LIMIT:
        raise ValueError(f"{op['path']} 応答件数を確認してください")
    if root:
        rule = next(f["arrays"][0] for f in fields if f["arrays"])
        if len(rows) < rule["min"] or (rule["max"] is not None and len(rows) > rule["max"]):
            raise ValueError(f"{root} 配列件数違反です")
        if rule["unique"] and len({fingerprint(v) for v in rows}) != len(rows):
            raise ValueError(f"{root} 配列が重複しています")
    result = []
    for idx, row in enumerate(rows, 1):
        out = {}
        for f in fields:
            item = f["path"].partition("[*]")
            source = row if item[1] else body
            value = _get(source, "$" + item[2] if item[1] else item[0])
            if value is MISSING:
                if f["required"] or any(
                    _get(source, "$" + key.partition("[*]")[2] if "[*]" in key else key) is not MISSING
                    for key in f["when"]
                ):
                    raise ValueError(f"{op['path']} {idx}行目 {f['path']} 必須項目がありません")
                continue
            _validate(f, value)
            out[f["id"]] = value
        result.append(out)
    return result


def _join(collections, join, pairs):
    if not collections:
        return [{}]
    if len(collections) == 1 and not join:
        return next(iter(collections.values()))
    if not join:
        raise ValueError("独立した一覧の結合規則がありません")
    indexes = []
    for key in join["keys"]:
        op = json.loads(key)[0]
        index = defaultdict(list)
        for i, r in enumerate(collections[op]):
            if key not in r or r[key] in (None, ""):
                raise ValueError("結合キーがありません")
            index[r[key]].append((i, r))
        indexes.append((op, index))
    if len(indexes) != len(collections) or {o for o, _ in indexes} != set(collections):
        raise ValueError("一覧と結合キーが一致しません")
    mode = join["mode"]
    keys = set(indexes[0][1])
    if any(set(index) != keys for _, index in indexes):
        raise ValueError("結合相手がない行があります")
    result = []
    if mode == "both":
        # Each pair explicitly references 0-based row positions in join-key order.
        # A repeated business key never implies a Cartesian product.
        if not pairs or len(pairs) > LIMIT:
            raise ValueError("多対多は結合する行の組を明示してください")
        visited, used = set(), [set() for _ in indexes]
        for pos in pairs:
            if len(pos) != len(indexes) or tuple(pos) in visited:
                raise ValueError("結合する行の組が不正です")
            visited.add(tuple(pos))
            merged = {}
            for n, (op, _) in enumerate(indexes):
                if type(pos[n]) is not int or not 0 <= pos[n] < len(collections[op]):
                    raise ValueError("結合する行が範囲外です")
                used[n].add(pos[n])
                merged.update(collections[op][pos[n]])
            if len({merged[k] for k in join["keys"]}) != 1:
                raise ValueError("結合キーが異なります")
            result.append(merged)
        if any(len(v) != len(collections[op]) for v, (op, _) in zip(used, indexes, strict=True)):
            raise ValueError("未接続の行があります")
        return result
    many = {"one": -1, "many": len(indexes) - 1, "reverse": 0}[mode]
    for value in indexes[0][1]:
        rows = [index[value] for _, index in indexes]
        if any(len(group) != 1 for n, group in enumerate(rows) if n != many):
            raise ValueError("結合キーが重複しています")
        for i in range(len(rows[many])):
            result.append(
                {k: v for n, group in enumerate(rows) for k, v in group[i if n == many else 0][1].items()}
            )
    return result


class VirtualRun:
    def __init__(self, plan: dict, data: dict, db):
        self.plan, self.data, self.db = plan, data, db
        self.calls: list[dict[str, Any]] = []
        self.writes = self.reused = 0
        self.estimate_ms = None
        self.estimate_yen = None
        self.attempts = 0
        self.ops = {o["id"]: o for o in plan["ops"]}
        self.fields = {f["id"]: f for o in self.ops.values() for f in o["inputs"] + o["outputs"]}
        self.bindings = {r["target"]: r for r in plan["rows"]}
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS virtual_receipts (identity TEXT PRIMARY KEY,digest TEXT NOT NULL, reply TEXT)"
        )

    def _option(self, group, op, default=None):
        values = self.data.get(group, {})
        alias = op["method"] + " " + op["path"]
        unique = sum(o["method"] + " " + o["path"] == alias for o in self.ops.values()) == 1
        return values.get(op["id"], values.get(alias, default) if unique else default)

    def _steps(self):
        remaining = list(self.ops)
        done = set()
        while remaining:
            available = [
                key
                for key in remaining
                if all(
                    self.fields[src]["op"] in done
                    for f in self.ops[key]["inputs"]
                    for src in self.bindings[f["id"]]["sources"]
                )
            ]
            if not available:
                raise ValueError("循環または未解決の依存があります")
            key = min(available, key=lambda k: {"source": 0, "lookup": 1, "target": 2}[self.ops[k]["role"]])
            yield self.ops[key]
            remaining.remove(key)
            done.add(key)

    def _request(self, op, context):
        request = {}
        for f in op["inputs"]:
            row = self.bindings[f["id"]]
            if not row["sources"]:
                if f["required"]:
                    raise ValueError(f"{f['path']} 取得元がありません")
                continue
            if f["arrays"]:
                raise ValueError(f"{f['path']} 一覧の一括送信は未対応です")
            vals = []
            for src in row["sources"]:
                source = self.fields[src]
                if src not in context:
                    raise ValueError(f"{source['path']} 値がありません")
                for k in ("x-unit", "x-currency", "x-code-system"):
                    if k == "x-code-system" and row["kind"] == "codes":
                        continue
                    if source["constraints"].get(k) != f["constraints"].get(k):
                        raise ValueError(f"{f['path']} {k} の変換規則が必要です")
                value = context[src]
                if isinstance(value, list):
                    if row["cardinality"] != "aggregate":
                        raise ValueError(f"{f['path']} 集計規則が必要です")
                    vals.extend(value)
                else:
                    vals.append(value)
            kind = row["kind"]
            if kind == "copy" and len(vals) == 1:
                value = vals[0]
            elif kind == "codes" and len(vals) == 1:
                if not isinstance(vals[0], str) or vals[0] not in row["codes"]:
                    raise ValueError(f"{f['path']} 未登録のコードです")
                value = row["codes"][vals[0]]
            elif kind == "convert" and len(vals) == 1:
                src_value = vals[0]
                if type(src_value) in (bool, type(None)):
                    raise ValueError("変換できない値です")
                if f["type"] == "integer" and Decimal(str(src_value)) % 1:
                    raise ValueError("整数への切り捨てはできません")
                value = {"string": str, "integer": int, "number": float}[f["type"]](src_value)
            elif kind == "sum":
                total = sum((Decimal(str(x)) for x in vals), Decimal(0))
                value = int(total) if total % 1 == 0 else float(total)
            elif kind == "concat" and all(isinstance(x, str) for x in vals):
                value = "".join(vals)
            else:
                raise ValueError(f"{f['path']} 変換方法を確認してください")
            _validate(f, value)
            request[f["path"]] = value
        for f in op["inputs"]:
            if f["path"] not in request and any(
                any(k.startswith(parent + ".") for k in request) for parent in f["when"]
            ):
                raise ValueError(f"{f['path']} 親項目の指定時は必須です")
        return request

    def _sample(self, op, request):
        alias = op["method"] + " " + op["path"]
        cases = self._option("samples", op)
        if not cases or not isinstance(cases, list):
            raise ValueError(f"{alias} の仮想応答がありません")
        matches = [r for r in cases if fingerprint(r["request"]) == fingerprint(request)]
        if len(matches) != 1:
            raise ValueError(f"{alias} 要求に一致する仮想応答が{len(matches)}件です")
        return matches[0]

    def _identity(self, op, request):
        names = self._option("keys", op)
        if names is not None and (
            not isinstance(names, list)
            or not names
            or any(not isinstance(k, str) or request.get(k) in ("", None) for k in names)
            or len(set(names)) != len(names)
        ):
            raise ValueError(f"{op['path']} 更新の重複防止キーが不正です")
        key = {k: request[k] for k in names} if names else request
        return fingerprint([self.plan["designId"], self.data.get("batch", "default"), op["id"], key])

    def _call(self, op, request):
        if len(self.calls) >= LIMIT:
            raise ValueError("仮想呼出しの上限を超えました")
        write = op["role"] == "target"
        digest = fingerprint(request)
        call = {
            "operation": op["id"],
            "path": op["path"],
            "method": op["method"],
            "requestHash": digest,
            "status": "保留",
            "fields": [
                {"target": f["path"], "sources": self.bindings[f["id"]]["sources"]}
                for f in op["inputs"]
                if f["path"] in request
            ],
        }
        self.calls.append(call)
        identity = self._identity(op, request) if write else ""
        if write:
            call["idempotencyKey"] = identity
            receipt = self.db.execute(
                "SELECT digest,reply FROM virtual_receipts WHERE identity=?", (identity,)
            ).fetchone()
            if receipt:
                if receipt[0] != digest:
                    raise ValueError(f"{op['path']} 同じキーで要求内容が異なります")
                if receipt[1] is None:
                    proof = self.data.get("receipts", {}).get(identity, {})
                    if (
                        proof.get("requestHash") != digest
                        or str(proof.get("status")) != op["response"].split(" ")[0]
                        or not all(
                            isinstance(proof.get(k), str) and proof[k].strip() for k in ("owner", "evidence")
                        )
                    ):
                        raise ValueError(f"{op['path']} 前回の結果が不明です。照合してください")
                    out = _unpack(op, proof.get("body"))
                    with self.db:
                        self.db.execute(
                            "UPDATE virtual_receipts SET reply=? WHERE identity=? AND reply IS NULL",
                            (json.dumps(proof.get("body"), ensure_ascii=False), identity),
                        )
                        self.db.execute(
                            "CREATE TABLE IF NOT EXISTS receipt_audit (identity TEXT,proof TEXT,at TEXT DEFAULT CURRENT_TIMESTAMP)"
                        )
                        self.db.execute(
                            "INSERT INTO receipt_audit(identity,proof) VALUES (?,?)",
                            (identity, json.dumps(proof, ensure_ascii=False)),
                        )
                    self.reused += 1
                    call["status"] = "照合済み"
                    return out
                call["status"] = "受領済み"
                self.reused += 1
                return _unpack(op, json.loads(receipt[1]))
        profile = self._option("profiles", op, {})
        if self.attempts >= self.data.get("max_calls", LIMIT):
            raise ValueError("仮想呼出し回数の予算を超えます")
        for prop, name in (("estimate_ms", "latency_ms"), ("estimate_yen", "fee_yen")):
            metric = profile.get(name)
            total = getattr(self, prop) if self.attempts else 0
            setattr(self, prop, total + metric if metric is not None and total is not None else None)
        self.attempts += 1
        case = self._sample(op, request)
        if op["role"] != "target" and "max_age_ms" in profile:
            age = case.get("age_ms")
            if type(age) is not int or not 0 <= age <= profile["max_age_ms"]:
                raise ValueError(f"{op['path']} 鮮度の上限超過または記録不足です")
        status = str(case.get("status", ""))
        if status != op["response"].split(" ")[0] or not status.isdigit():
            raise ValueError(f"{op['path']} 応答コード {status} を確認してください")
        body = case.get("body")
        if write:
            # An unknown receipt cannot be treated as a failed registration.
            with self.db:
                self.db.execute("INSERT INTO virtual_receipts VALUES (?,?,NULL)", (identity, digest))
            self.writes += 1
            if case.get("ack_lost"):
                raise ValueError(f"{op['path']} 応答不明。再作成を保留します")
        out = _unpack(op, body)
        if write:
            with self.db:
                self.db.execute(
                    "UPDATE virtual_receipts SET reply=? WHERE identity=?",
                    (json.dumps(body, ensure_ascii=False), identity),
                )
        call["status"] = status
        return out

    def execute(self):
        # Check the entire graph before reading a receipt or running the first step.
        # In particular a later invalid target must not leave earlier writes behind.
        rules = source_rules(self.plan)
        if rules:
            for row in self.plan["rows"]:
                rule = rules.get(row["target"])
                if rule and any(not rule.permits(s) for s in row["sources"]):
                    raise ValueError(f"取得元ルール違反　{rule.reason}")
            if not approved(self.plan):
                raise ValueError("設計の承認待ち")
        for field in ("samples", "inputs", "receipts", "keys", "profiles"):
            if not isinstance(self.data.get(field, {}), dict):
                raise ValueError(f"{field} の形式が不正です")
        for limit in ("max_calls", "max_operations"):
            if limit in self.data and (type(self.data[limit]) is not int or self.data[limit] < 0):
                raise ValueError(f"{limit} は0以上の整数を指定してください")
        for group in self.data.get("exclusive", []):
            if not isinstance(group, list) or len(set(group).intersection(self.ops)) > 1:
                raise ValueError("同時に選択できない操作があります")
        if not isinstance(self.data.get("samples"), dict):
            raise ValueError("samples に仮想入出力が必要です")
        if len(self.ops) > self.data.get("max_operations", 60):
            raise ValueError("選択した案が操作数の上限を超えています")
        permissions = self.data.get("permissions", [])
        if not isinstance(permissions, list) or not all(isinstance(p, str) for p in permissions):
            raise ValueError("権限名を配列で指定してください")
        granted = set(permissions)
        for op in self.ops.values():
            profile = self._option("profiles", op, {})
            if not isinstance(profile, dict) or any(
                type(v) is not int or not 0 <= v <= 10**10 for v in profile.values()
            ):
                raise ValueError("費用、時間、鮮度の上限には非負の整数を指定してください")
            if op["role"] != "target" and op["method"] not in {"GET", "HEAD", "OPTIONS"}:
                raise ValueError(f"{op['path']} 更新の可能性のある操作を取得として実行できません")
            if not set(op["permissions"]) <= granted or (
                op["security"]
                and not any(
                    set(auth) <= granted and all(set(scopes) <= granted for scopes in auth.values())
                    for auth in op["security"]
                )
            ):
                raise ValueError(f"{op['path']} 権限未確認")
        collections, constants = {}, {}
        steps = list(self._steps())
        for op in steps:
            if op["role"] != "source":
                continue
            if any(self.bindings[f["id"]]["sources"] for f in op["inputs"]):
                raise ValueError("依存する取得操作は参照として指定してください")
            request = self._option("inputs", op, {})
            if not isinstance(request, dict) or set(request) - {f["path"] for f in op["inputs"]}:
                raise ValueError("取得引数の名前または場所を確認してください")
            for f in op["inputs"]:
                if f["required"] and f["path"] not in request:
                    raise ValueError(f"{f['path']} 必須の取得条件がありません")
                if f["path"] in request:
                    _validate(f, request.get(f["path"]))
            rows = self._call(op, request)
            modes = {
                r["cardinality"]
                for r in self.bindings.values()
                if any(
                    self.fields[src]["op"] == op["id"] and self.fields[src]["arrays"] for src in r["sources"]
                )
            }
            if "" in modes or ("aggregate" in modes and len(modes) > 1):
                raise ValueError(f"{op['path']} 件数規則が未確定です")
            if "unique" in modes and len(rows) != 1:
                raise ValueError(f"{op['path']} 1件に特定できません")
            if modes == {"aggregate"}:
                used = {src for r in self.bindings.values() for src in r["sources"]}
                constants.update(
                    {f["id"]: [r[f["id"]] for r in rows] for f in op["outputs"] if f["id"] in used}
                )
            elif any(f["arrays"] for f in op["outputs"]):
                collections[op["id"]] = rows
            else:
                constants.update(rows[0])
        contexts = [
            {**constants, **row} for row in _join(collections, self.plan.get("join"), self.data.get("pairs"))
        ]
        pending = [op for op in steps if op["role"] != "source"]
        first_write = next((i for i, op in enumerate(pending) if op["role"] == "target"), len(pending))
        if any(op["role"] == "lookup" for op in pending[first_write:]):
            raise ValueError("更新に依存する参照は事前確認できません")
        if self.attempts + len(contexts) * len(pending) > min(self.data.get("max_calls", LIMIT), LIMIT):
            raise ValueError("受領済みを含めた計画の呼出し回数が予算を超えます")
        for op in pending:
            requests = [self._request(op, context) for context in contexts]
            if op["role"] == "target":
                hashes = {}
                for request in requests:
                    identity = self._identity(op, request)
                    if hashes.setdefault(identity, fingerprint(request)) != fingerprint(request):
                        raise ValueError(f"{op['path']} 同じキーで要求内容が異なります")
                    saved = self.db.execute(
                        "SELECT digest FROM virtual_receipts WHERE identity=?", (identity,)
                    ).fetchone()
                    if saved and saved[0] != hashes[identity]:
                        raise ValueError(f"{op['path']} 同じキーで要求内容が異なります")
            for context, request in zip(contexts, requests, strict=True):
                output = self._call(op, request)
                if len(output) != 1:
                    raise ValueError(f"{op['path']} 応答が1件に特定できません")
                context.update(output[0])
