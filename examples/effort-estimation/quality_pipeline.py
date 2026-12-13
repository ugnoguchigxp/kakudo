"""Kakudoのルートから .venv/bin/python -B で実行。外部接続不要。"""

import csv
import io
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml


def command(*args):
    return subprocess.run(
        args,
        check=True,
        text=True,
        stdout=subprocess.PIPE,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
    ).stdout


def cli(*args):
    return command("node", "examples/effort-estimation/run.cjs", *args)


def python(*args):
    return command(sys.executable, "-B", "-m", "kakudo.effort", *args)


def check_pipeline(folder: Path):
    def keep(file, data):
        path = folder / file
        path.write_text(data)
        return path

    statements = keep(
        "requirements.yaml",
        "requirements:\n- label: 在庫一覧をCSVに出力する\n  metrics: {units: 1}\n",
    )
    simple = keep("single.json", python("prepare", "--requirements", statements))

    def project_summary(path):
        r = json.loads(
            cli("estimate", "--bundle", path, "--format", "json", "--trials", "100")
        )
        s = r["scope"]
        return {
            "title": s["title"],
            "id": s["id"],
            "requirements": [a["label"] for a in s["requirements"]],
            "external": s["external"],
            "coordination": [t.get("wait") for t in r["result"]["wbs"] if "wait" in t],
            "wbs": len(r["result"]["wbs"]),
            "p50": r["result"]["summary"]["acceptedEffort"]["p50"],
            "p80Days": r["result"]["summary"]["completion"]["p80"],
            "counts": s["counts"],
        }

    data = json.loads(simple.read_text())
    full = keep(
        "full.json",
        python(
            "prepare",
            "--openapi",
            "examples/order-shipping/orders.openapi.yaml",
            "--design",
            "examples/order-shipping/design.json",
            "--case",
            "address-present",
            "--source",
            keep(
                "existing.py",
                "def address(order):\n    if order:\n        return order['address']\n",
            ),
        ),
    )
    history = keep("history.json", cli("history"))
    queries = keep("queries.json", cli("queries", "--bundle", full))
    search = keep(
        "search.json", python("search", queries, history, "--mode", "lexical")
    )
    prepared = json.loads(full.read_text())
    combined = json.loads(
        cli(
            "estimate",
            "--bundle",
            full,
            "--lookup",
            search,
            "--history",
            history,
            "--format",
            "json",
            "--trials",
            "100",
        )
    )
    old = {
        "single": {"input": data, "result": project_summary(simple)},
        "combined": {
            "sources": [r["source"]["kind"] for r in prepared["requirements"]],
            "queries": len(json.loads(queries.read_text())),
            "searchMode": json.loads(search.read_text())["status"]["mode"],
            "historyRows": len(json.loads(history.read_text())),
            "linkedResults": len(combined["result"]["similar"]["rows"]),
            "wbs": len(combined["result"]["wbs"]),
            "p50": combined["result"]["summary"]["acceptedEffort"]["p50"],
            "confidence": combined["result"]["confidence"],
        },
    }
    single = old["single"]["result"]
    assert single["requirements"] == ["在庫一覧をCSVに出力する"]
    assert (
        not single["external"] and not single["coordination"] and not single["counts"]
    )
    assert old["combined"]["linkedResults"] == old["combined"]["queries"] == 41
    assert old["combined"]["confidence"]["actualTasks"] == 0
    exports = {}
    for key in ["approval", "knowledge"]:
        saved = keep(
            key + ".json",
            cli("estimate", "--sample", key, "--format", "json", "--audit"),
        )
        src = json.loads(saved.read_text())

        def again(fmt, source=saved):
            return cli("estimate", "--bundle", source, "--format", fmt)

        assert json.loads(again("json")) == src
        result = yaml.safe_load(again("yaml"))
        assert result == src
        md = again("md")
        point = src["result"]["scenarios"][0]["point"]
        assert f"{point['cost']:,.0f}円" in md
        rows = list(csv.DictReader(io.StringIO(again("csv").lstrip("\ufeff"))))
        for name, keyname in [
            ("開発原価", "cost"),
            ("人時", "hours"),
            ("入力トークン", "inputTokens"),
            ("出力トークン", "outputTokens"),
        ]:
            assert math.isclose(
                sum(float(r[name]) for r in rows), point[keyname], abs_tol=0.00001
            )
        bundle = src["config"]["bundle"]
        model = bundle["pricing"]["models"][0]
        scale = next(r for r in bundle["inputs"] if r["id"] == model["tokenMultiplier"])
        assert (scale["low"], scale["base"], scale["high"]) == (2, 2.5, 3)
        assert model["rateVersion"] == "astra-standard-2026-12-11"
        assert point["outputTokens"] == 400000
        exports[key] = {
            "rateVersion": model["rateVersion"],
            "tokenMultiplier": [scale[k] for k in ("low", "base", "high")],
            "inputTokens": point["inputTokens"],
            "outputTokens": point["outputTokens"],
            "aiCost": round(point["aiCost"], 2),
            "scenarios": len(src["result"]["scenarios"]),
            "csvRows": len(rows),
            "cost": point["cost"],
            "hours": point["hours"],
            "checks": ["frozenJSON", "YAML=JSON", "CSV totals", "Markdown total"],
        }
        if key == "approval":
            assert (point["hours"], point["cost"]) == (47, 291975.5)
            assert (point["inputTokens"], point["aiCost"]) == (2625000, 5975.5)
            answers = keep("answer.json", json.dumps({"execution": "direct"}))
            child = json.loads(
                cli(
                    "estimate",
                    "--previous",
                    saved,
                    "--answers",
                    answers,
                    "--reason",
                    "試験方式を確定",
                    "--format",
                    "json",
                )
            )
            assert child["parent"] == src["id"]
            exports[key]["afterAnswer"] = child["result"]["scenarios"][0]["point"][
                "cost"
            ]
            assert exports[key]["afterAnswer"] == 243975.5
        if key == "knowledge":
            check = json.loads(
                cli(
                    "cover",
                    "--bundle",
                    saved,
                    "--test",
                    "search_accept",
                    "--format",
                    "json",
                )
            )
            verified = check["result"]["scenarios"][0]
            test = verified["tests"][0]
            proof = test["coverage"]["verification"]
            exports[key]["verification"] = {
                n: proof[n] for n in ["status", "covered", "required"]
            }
            exports[key]["cases"] = [
                src["result"]["scenarios"][0]["tests"][0]["cases"],
                test["cases"],
            ]
            exports[key]["revisedCost"] = verified["point"]["cost"]
            assert (
                point["cost"] == 547170.6
                and point["inputTokens"] == 3550000
                and math.isclose(point["aiCost"], 7170.6)
                and verified["point"]["cost"] == 529073.7
                and verified["point"]["inputTokens"] == 3475000
                and math.isclose(verified["point"]["aiCost"], 7073.7)
                and exports[key]["cases"] == [8, 5]
                and proof["covered"] == proof["required"] == 12
            )
    return {"legacy": old, "system": exports}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as dt:
        print(json.dumps(check_pipeline(Path(dt)), ensure_ascii=False, indent=2))
