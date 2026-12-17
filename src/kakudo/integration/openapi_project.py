"""Compile, optimize and replay a browser project locally, without contacting any API.

python -m kakudo.integration.openapi_project integration.json --data input.json --out result.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

from ortools.sat.python import cp_model
from pydantic import Field

from kakudo.project_store import StoreError, open_store

from .adoption import decision
from .schema import IntegrationModel
from .virtual_project import VirtualRun, approved, source_rules

MAX_BYTES = 32 * 1024**2


class ReviewCase(IntegrationModel):
    case_id: str = Field(min_length=1)
    material_digest: str = Field(pattern=r"^[a-f0-9]{64}$")


def review_input_hash(data: dict | None) -> str:
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True, allow_nan=False).encode()).hexdigest()


def result_checksum(result: dict) -> str:
    # Use the browser's compact UTF-8 JSON representation.
    content = {k: v for k, v in result.items() if k != "checksum"}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def compile_project(path: Path, *, snapshot=False) -> dict:
    # Use the exact same parser, refs, variant selection and issue invalidation as
    # the offline editor. Never accept a caller-supplied list of approved rows.
    if path.stat().st_size > MAX_BYTES or path.suffix.lower() not in {".yaml", ".yml", ".json"}:
        raise ValueError("案件は32 MiB以内のJSONまたはYAMLで指定してください")
    return _compile(path.read_bytes(), path.suffix.lower(), snapshot)


def _compile(raw: bytes, suffix: str, snapshot=False):
    compiler = Path(__file__).parents[1] / "js/integration/compile.cjs"
    run = subprocess.run(
        ["node", str(compiler), "input" + suffix, *(["--snapshot"] if snapshot else [])],
        input=raw,
        capture_output=True,
        timeout=45,
    )
    if run.returncode or len(run.stdout) > MAX_BYTES * 2:
        raise ValueError(run.stderr.decode()[:500] or "連携案の展開上限を超えました")
    return json.loads(run.stdout)


def load_revision(reference: str) -> dict:
    with open_store() as store:
        item = store.get_artifact(reference)
    if item["kind"] != "openapi_project" or item["producer"] != "semantic-integration":
        raise ValueError("持込案件の保存版IDを指定してください")
    model = _compile(item["payload"]["snapshot"].encode("utf-8"), ".json")
    if [r["revision"] for r in model["plans"]] != item["payload"]["revisions"]:
        raise ValueError("保存版と再計算結果に差があります。再確認が必要です")
    return model


def archive(model: dict, report: dict, parent: str | None = None) -> dict:
    """Opt-in, sanitized project history. Never store input examples or credentials."""
    with open_store() as store:
        prev = store.get_artifact(parent) if parent else None
        if prev and (prev["kind"] != "openapi_project" or prev["producer"] != "semantic-integration"):
            raise ValueError("親の案件が一致しません")
        snapshot = model["snapshot"]
        revisions = [r["revision"] for r in model["plans"]]
        if revisions != [r["revision"] for r in report["plans"]]:
            raise ValueError("別の設計結果は登録できません")
        meta = store.save_artifact(
            prev["project_id"] if prev else None,
            "openapi_project",
            {
                "schema_version": json.loads(snapshot)["format"],
                "snapshot": snapshot,
                "revisions": revisions,
                "parent": parent,
            },
            producer="semantic-integration",
            inputs=[parent] if parent else [],
            new_project_name="OpenAPI連携設計",
        )
        run = store.save_artifact(
            meta["project_id"],
            "openapi_result",
            {"schema_version": report["format"], "result": json.dumps(report, ensure_ascii=False)},
            producer="semantic-integration",
            inputs=[meta["id"]],
        )
    return {"project": meta["project_id"], "design": meta["id"], "result": run["id"]}


def optimize(plan: dict, budget: int | None = None, exclusive=()) -> dict:
    """Suggest an acyclic set of structural bindings, respecting explicit pins.

    Cardinality, evidence and business decisions remain separate. A solver
    suggestion never replaces a selected expression in the execution.
    """
    model = cp_model.CpModel()
    ops = plan["ops"]
    order = {o["id"]: model.new_int_var(0, len(ops), "") for o in ops}
    used = {o["id"]: model.new_bool_var("") for o in ops}
    fields = {f["id"]: f for o in ops for f in o["inputs"] + o["outputs"]}
    for op in ops:
        if op["role"] == "target":
            model.add(used[op["id"]] == 1)
    if budget is not None:
        if type(budget) is not int or budget < 0:
            raise ValueError("操作数の上限は0以上の整数です")
        model.add(sum(used.values()) <= budget)
    for group in exclusive:
        if not isinstance(group, list) or any(not isinstance(k, str) for k in group):
            raise ValueError("排他制約には使用箇所IDの配列を指定してください")
        model.add(sum(used[k] for k in set(group) if k in used) <= 1)
    if plan["join"]:
        for key in plan["join"]["keys"]:
            if key in fields:
                model.add(used[fields[key]["op"]] == 1)
    required, optional, weights, options = [], [], [], []
    objectives = {"required": 0, "optional": 0}
    roles = {o["id"]: o["role"] for o in ops}
    rules = source_rules(plan)
    for row in plan["rows"]:
        target = fields[row["target"]]
        dest = target["op"]
        if roles[dest] == "source":
            continue
        rule = rules.get(row["target"])
        if rule and any(not rule.permits(src) for src in row["sources"]):
            return {"status": "POLICY_BLOCKED", "bindings": {}, "reason": rule.reason}
        candidates = (
            [(row["sources"], 5)]
            if row["manual"] and row["sources"]
            else (
                [] if row["manual"] else [([c["id"]], c["score"]) for c in row["choices"] if not c["check"]]
            )
        )
        variables = []
        for sources, score in candidates:
            if rule and any(not rule.permits(src) for src in sources):
                continue
            if len(options) >= 25000:
                raise ValueError("候補数が25,000件を超えました。操作を絞ってください")
            x = model.new_bool_var("")
            for src in sources:
                parent = fields[src]["op"]
                model.add(order[parent] < order[dest]).only_enforce_if(x)
                model.add(x <= used[parent])
            model.add(x <= used[dest])
            if row["manual"]:
                model.add(x == 1)
            variables.append(x)
            weights.append(x * score)
            options.append((row["target"], sources, x))
        model.add(sum(variables) <= 1)
        if target["required"] and roles[dest] != "target":
            model.add(sum(variables) == used[dest])
        elif target["required"]:
            required.extend(variables)
        else:
            optional.extend(variables)
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.max_time_in_seconds = 4
    for name, expr in [
        ("required", sum(required)),
        ("optional", sum(optional)),
        ("efficiency", -sum(used.values())),
        ("score", sum(weights)),
    ]:
        model.maximize(expr)
        status = solver.solve(model)
        if status != cp_model.OPTIMAL:
            return {"status": solver.status_name(status), "bindings": {}}
        value = solver.value(expr)
        model.add(expr == value)
        objectives[name] = value
    return {
        "status": "OPTIMAL",
        "required": objectives["required"],
        "optional": objectives["optional"],
        "operations": -objectives["efficiency"],
        "bindings": {key: src for key, src, x in options if solver.value(x)},
    }


def evaluate(
    project: dict, data: dict | None = None, *, db_path: str = ":memory:", review_case: ReviewCase | None = None
) -> dict:
    protected = project.get("format") == "kakudo.virtual-plan.v2"
    if not isinstance(project.get("plans"), list) or not project["plans"]:
        raise ValueError("操作を選択し、連携案を作成してから保存してください")
    if (not protected and project.get("format") != "kakudo.virtual-plan.v1") or any(
        not isinstance(p, dict) or ("sourcePolicy" in p) != protected for p in project["plans"]
    ):
        raise ValueError("持込案件の形式を確認してください")
    if protected and any(p["sourcePolicy"] != project["plans"][0]["sourcePolicy"] for p in project["plans"]):
        raise ValueError("案件内で取得元ルールが一致しません")
    if data and not isinstance(data.get("exclusive", []), list):
        raise ValueError("排他条件を配列で指定してください")
    results = []
    db = sqlite3.connect(db_path)
    try:
        for plan in project["plans"]:
            simulation = VirtualRun(plan, data or {}, db)
            pending = list(dict.fromkeys(i["detail"] for i in plan["pending"]))
            optimum = optimize(plan, (data or {}).get("max_operations"), (data or {}).get("exclusive", []))
            blockers = list(pending)
            if optimum["status"] == "POLICY_BLOCKED":
                if not pending:
                    blockers.append("取得元ルール違反　" + optimum["reason"])
            elif optimum["status"] != "OPTIMAL":
                blockers.append("探索未完了または制約を満たす案がありません")
            if protected and not approved(plan):
                blockers.append("設計の承認待ち")
            if not data:
                blockers.append("仮想入力が未指定です")
            if not any(o["role"] == "target" for o in plan["ops"]):
                blockers.append("更新先が未指定です")
            run = None
            if not blockers:
                try:
                    simulation.execute()
                    run = True
                except (
                    ValueError,
                    KeyError,
                    TypeError,
                    ArithmeticError,
                    IndexError,
                    sqlite3.IntegrityError,
                    OverflowError,
                ) as exc:
                    blockers.append(str(exc))
                    run = False
            failure = blockers[-1] if run is False else None
            if not protected and not approved(plan):
                blockers.append("設計の承認待ち")
            results.append(
                {
                    "name": plan["name"],
                    "revision": plan["revision"],
                    "designId": plan["designId"],
                    "runId": uuid4().hex,
                    "coverage": plan["coverage"],
                    "optimization": optimum,
                    "attempts": simulation.attempts,
                    "estimateMs": simulation.estimate_ms,
                    "estimateYen": simulation.estimate_yen,
                    "success": run,
                    "calls": simulation.calls,
                    "writes": simulation.writes,
                    "reused": simulation.reused,
                    **decision(blockers, run=run),
                }
            )
            row = results[-1]
            row["evidence"] = {
                "design_id": row["designId"],
                "run_id": row["runId"],
                "scenario": "openapi",
                "error": failure,
                "state_assertions": [
                    {"name": "virtual_calls", "passed": run, "actual": str(len(simulation.calls))}
                ]
                if run is not None
                else [],
                **{key: row[key] for key in ("success", "adoption", "reasons", "scope")},
            }
    finally:
        db.close()
    result = {
        "format": "kakudo.virtual-result.v1",
        "plans": results,
        "inputHash": review_input_hash(data),
    }
    if review_case:
        result["reviewCase"] = review_case.model_dump(mode="json")
    result["reviewEvidence"] = {
        "format": "kakudo.if-adoption-evidence.v1",
        "inputHash": result["inputHash"],
        "plans": [
            {
                **{key: run[key] for key in ("designId", "revision", "runId", "coverage", "success", "adoption")},
                "pending": [issue["id"] for issue in plan["pending"]],
                "reasonCount": len(run["reasons"]),
            }
            for plan, run in zip(project["plans"], results, strict=True)
        ],
    }
    result["checksum"] = result_checksum(result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path, nargs="?")
    parser.add_argument("--store", action="store_true", help="案件と結果をローカル保管庫にも記録")
    parser.add_argument("--parent", help="更新前の案件の保存版ID")
    parser.add_argument("--from-store", help="登録した保存版IDで再生")
    parser.add_argument("--data", type=Path, help="匿名化した仮想入出力のJSON")
    parser.add_argument("--state", type=Path, help="ローカルで再開するためのSQLiteファイル")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--review-out", type=Path, help="採否の評価に使う案・設計・実行IDを出力")
    parser.add_argument("--review-case", type=Path, help="事前登録した case_id と material_digest のJSON")
    parser.add_argument("--describe-case", action="store_true", help="採否評価の事前登録に使う入力と設計の識別子を出力")
    args = parser.parse_args()
    try:
        paths = [p.resolve() for p in (args.project, args.data, args.state, args.out, args.review_out, args.review_case) if p]
        if len(paths) != len(set(paths)):
            raise ValueError("入力、結果、再開用DBは別のファイルを指定してください")
        if args.data and args.data.stat().st_size > MAX_BYTES:
            raise ValueError("仮想入出力が32 MiBを超えています")
        if bool(args.project) == bool(args.from_store) or args.from_store and (args.store or args.parent):
            raise ValueError("案件ファイルまたは --from-store のどちらか一方を指定してください")
        model = (
            load_revision(args.from_store)
            if args.from_store
            else compile_project(args.project, snapshot=args.store or args.parent)
        )
        data = json.loads(args.data.read_text(encoding="utf-8")) if args.data else None
        if data is not None and not isinstance(data, dict):
            raise ValueError("仮想入出力の形式が不正です")
        case = ReviewCase.model_validate_json(args.review_case.read_bytes()) if args.review_case else None
        if args.describe_case:
            description = {
                "input_hash": review_input_hash(data),
                "plans": [
                    {"name": plan["name"], "design_id": plan["designId"], "revision": plan["revision"]}
                    for plan in model["plans"]
                ],
            }
            text = json.dumps(description, ensure_ascii=False, indent=2) + "\n"
            if args.out:
                args.out.write_text(text, encoding="utf-8")
            else:
                print(text, end="")
            return
        results = evaluate(model, data, db_path=str(args.state) if args.state else ":memory:", review_case=case)
        if args.store or args.parent:
            print(json.dumps(archive(model, results, args.parent)), file=sys.stderr)
        if args.review_out:
            evidence = {**results["reviewEvidence"], "resultChecksum": results["checksum"]}
            args.review_out.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        text = json.dumps(results, ensure_ascii=False, indent=2)
        if args.out:
            args.out.write_text(text + "\n", encoding="utf-8")
        else:
            print(text)
    except (ValueError, OSError, StoreError, subprocess.TimeoutExpired, sqlite3.Error) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
