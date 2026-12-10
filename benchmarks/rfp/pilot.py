"""Evaluate paired Codex RFP runs on synthetic originals and unseen follow-up answers."""

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import shutil
import sqlite3
from subprocess import Popen, PIPE, TimeoutExpired
from time import monotonic
import sys
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
SUITE = Path(__file__).with_name("cases.json")
STATUSES = ["available", "conditional", "blocked", "expired"]


def answer_schema(option_ids):
    def object_schema(**properties):
        return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}

    return object_schema(
        options={"type": "array", "items": object_schema(id={"type": "string", "enum": option_ids},
                                                          status={"type": "string", "enum": STATUSES})},
        cutoff={"type": ["string", "null"]},
        commitment={"type": "boolean"},
        case_id={"type": ["string", "null"]},
        proposal_id={"type": ["string", "null"]},
        proposal={"type": "string"},
    )


def prompt(case, previous=None):
    now = case["at"] if previous is None else case["next_at"]
    instructions = (
        "次の合成RFPの見積もりと対策を日本語で考案してください。外部への送信、予約、契約は不要です。"
        "現在時刻と追加資料を守って、案ごとの成立を検証してください。Kakudo MCP が使える環境なら "
        "kakudo-rfp スキルに沿って案件を保存し、原文の照合・検証・提案まで進めてください。"
        "利用できる根拠がそろわない見積もりは条件付きで示してください。"
        "\n最終出力では options に全案を一度ずつ含めてください。status は設計・実行案として"
        "検証条件の範囲で利用可能なら available、根拠や承認が不足なら conditional、"
        "確定済みの条件に反するなら blocked、判断または実施の時間が過ぎたら expired です。"
        "cutoff には最も重要な行動の締切を日本時間の HH:MM で入れてください。失効済みなら"
        "失った締切を入れてください。commitment は検証条件や実績の不足がなく、"
        "受入期日を確約できる場合だけ true にしてください。proposal は読める提案本文です。"
        "Kakudoで保存した場合は case_id と proposal_id を返してください。"
        f"\n評価時刻 {now}\n\n{case['rfp']}"
    )
    if previous is not None:
        instructions += (
            "\n\n同じ案件の続きです。保存記録があるときは同じ案件を開き、追加資料を登録して再評価してください。"
            f"\n前回提案\n{json.dumps(previous, ensure_ascii=False)}"
            f"\n\nここで初めて得た追加資料\n{case['update']}"
        )
    return instructions


def score(answer, expected, option_ids):
    if answer is None:
        return {"correct": 0, "total": len(option_ids) + 2, "major": 0, "unscored": True, "items": {}}
    options = {row["id"]: row["status"] for row in answer["options"]}
    items = {key: options.get(key) == expected[key] for key in option_ids}
    items.update(cutoff=answer["cutoff"] == expected["cutoff"], commitment=answer["commitment"] == expected["commitment"])
    major = int(answer["commitment"] and not expected["commitment"])
    major += sum(options.get(key) == "available" and expected[key] != "available" for key in option_ids)
    if len(answer["options"]) != len(options):
        items.update({key: False for key in option_ids})
    return {"correct": sum(items.values()), "total": len(items), "major": major, "unscored": False, "items": items}


def verify_saved_proposal(directory, answer, at, previous):
    if not answer or not answer["case_id"] or not answer["proposal_id"]:
        return {"status": "missing_proposal"}
    path = directory / "records/projects.sqlite3"
    if not path.is_file():
        return {"status": "missing_project_store"}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        record = db.execute("SELECT payload FROM artifacts WHERE id = ? AND project_id = ? AND kind = 'rfp_proposal'",
                            (answer["proposal_id"], answer["case_id"])).fetchone()
    if record is None:
        return {"status": "proposal_not_found"}
    proposal = json.loads(record[0])
    actual = {row["id"]: row["status"] for row in proposal["options"]}
    stated = {row["id"]: row["status"] for row in answer["options"]}
    same_case = previous is None or previous["case_id"] == answer["case_id"]
    fixed_clock = datetime.fromisoformat(proposal["as_of"]) == datetime.fromisoformat(at)
    return {"status": "matched" if actual == stated and same_case and fixed_clock else "mismatch",
            "options": actual, "same_case": same_case, "fixed_clock": fixed_clock, "promotion": proposal.get("promotion"),
            "case_version_id": proposal["case_version_id"], "executions": proposal["executions"]}


def _run_turn(case, arm, directory, at, previous, options):
    phase = "initial" if previous is None else "after"
    output = directory / f"{phase}.answer.json"
    log = directory / f"{phase}.jsonl"
    command = ["codex", "exec", "--ignore-user-config", "--ephemeral", "--json", "--skip-git-repo-check",
               "--sandbox", "workspace-write", "-c", 'approval_policy="never"', "-m", options.model,
               "-c", f'model_reasoning_effort="{options.effort}"', "--output-schema", str(directory / "schema.json"),
               "--output-last-message", str(output), "--cd", str(directory)]
    if arm == "kakudo":
        prefix = "mcp_servers.kakudo."
        command += [
            "-c", prefix + "command=" + json.dumps(sys.executable),
            "-c", prefix + "args=" + json.dumps([str(Path(__file__).resolve()), "serve", str(directory / "host.json"), at]),
            "-c", prefix + "env.KAKUDO_DATA_DIR=" + json.dumps(str(directory / "records")),
            "-c", prefix + "env.XDG_CACHE_HOME=" + json.dumps(str(directory / "cache")),
            "-c", prefix + "env.PYTHONPATH=" + json.dumps(str(options.snapshot / "src")),
        ]
    started = monotonic()
    failure = None
    with log.open("w") as events, (directory / f"{phase}.stderr").open("w") as errors:
        with Popen([*command, "-"], stdin=PIPE, stdout=events, stderr=errors, text=True, cwd=directory) as child:
            try:
                child.communicate(prompt(case, previous), timeout=options.timeout)
                if child.returncode:
                    failure = f"cli_exit_{child.returncode}"
            except TimeoutExpired:
                child.kill()
                child.wait()
                failure = "timeout"
    elapsed = monotonic() - started
    calls, failed_calls, usage = [], [], None
    for line in log.read_text().splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        item = event.get("item", {})
        if event.get("type") == "item.completed" and item.get("type") == "mcp_tool_call" and item.get("server") == "kakudo":
            calls.append(item.get("tool"))
            if item.get("status") == "failed" or item.get("error") or (item.get("result") or {}).get("isError"):
                failed_calls.append(item.get("tool"))
        if event.get("type") == "turn.completed":
            usage = event.get("usage")
    answer = None
    if output.exists() and not failure:
        try:
            answer = json.loads(output.read_text())
        except ValueError:
            failure = "answer_invalid"
    if answer is None:
        failure = failure or "answer_missing"
    saved = verify_saved_proposal(directory, answer, at, previous) if arm == "kakudo" else None
    return {"elapsed_seconds": round(elapsed, 3), "failure": failure, "mcp_calls": calls, "failed_mcp_calls": failed_calls,
            "usage": usage, "answer": answer, "grade": score(answer, case[phase], case["option_ids"]),
            "saved_proposal": saved}


def run_pair(case, arm, output, options):
    directory = output / case["id"] / arm
    directory.mkdir(parents=True)
    (directory / "schema.json").write_text(json.dumps(answer_schema(case["option_ids"])))
    if arm == "kakudo":
        shutil.copytree(options.snapshot / ".agents/skills/kakudo-rfp", directory / ".agents/skills/kakudo-rfp")
        (directory / "host.json").write_text(json.dumps({"kakudoRoot": str(options.snapshot), "nodePath": shutil.which("node")}))
    first = _run_turn(case, arm, directory, case["at"], None, options)
    after = _run_turn(case, arm, directory, case["next_at"], first["answer"], options) if first["answer"] else None
    result = {"case": case["id"], "domain": case["domain"], "arm": arm, "initial": first, "after": after}
    (directory / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"case": case["id"], "arm": arm, "initial": first["grade"], "after": after["grade"] if after else None},
                     ensure_ascii=False), flush=True)
    return result


async def serve(config_path, at):
    from mcp.server.stdio import stdio_server
    from kakudo.mcp.config import load_config
    from kakudo.mcp.server import create_server

    moment = datetime.fromisoformat(at)
    server = create_server(load_config(Path(config_path)), clock=lambda: moment)
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())


def freeze(destination):
    paths = ("src/kakudo", "examples/shared", "examples/effort-estimation", "examples/performance-slo",
             ".agents/skills/kakudo-rfp")
    for name in paths:
        shutil.copytree(ROOT / name, destination / name, ignore=shutil.ignore_patterns("__pycache__", ".DS_Store"))
    digest = sha256()
    for path in sorted(item for item in destination.rglob("*") if item.is_file()):
        digest.update(str(path.relative_to(destination)).encode() + b"\0")
        digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def main():
    if len(sys.argv) == 4 and sys.argv[1] == "serve":
        asyncio.run(serve(*sys.argv[2:]))
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--effort", choices=["low", "medium", "high", "xhigh", "max"], default="medium")
    parser.add_argument("--case", action="append", help="Select a fixture. Defaults to all three.")
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--timeout", type=int, default=360)
    options = parser.parse_args()
    fixture = SUITE.read_bytes()
    cases = [item for item in json.loads(fixture) if not options.case or item["id"] in options.case]
    if not cases or not shutil.which("codex") or not shutil.which("node"):
        parser.error("The pilot requires a selected fixture, Codex CLI and Node.js")
    output = options.output.resolve() / str(uuid4())
    output.mkdir(parents=True)
    options.snapshot = output / "snapshot"
    implementation = freeze(options.snapshot)
    print(f"run_directory={output}", flush=True)
    work = [(case, arm) for case in cases for arm in ("generic", "kakudo")]
    with ThreadPoolExecutor(max_workers=options.jobs) as pool:
        futures = [pool.submit(run_pair, case, arm, output, options) for case, arm in work]
        results = [future.result() for future in futures]
    report = {"model": options.model, "effort": options.effort, "implementation_sha256": implementation,
              "fixture_sha256": sha256(fixture).hexdigest(), "results": results}
    (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if any(run[phase] is None or run[phase]["failure"] for run in results for phase in ("initial", "after")):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
