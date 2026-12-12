#!/usr/bin/env python3
"""Small Codex process substitute for evaluation and browser tests."""

import json
import os
from pathlib import Path
import sys
import time


if "--version" in sys.argv:
    print("codex-cli 0.162.1")
    sys.exit()
if sys.argv[1:] == ["login", "status"]:
    print("Logged in")
    sys.exit()
if sys.argv[1:] == ["debug", "models"]:
    print(json.dumps({"models": [
        {"slug": "fixture-hidden", "visibility": "hide", "priority": 0},
        {"slug": "fixture-model", "visibility": "list", "priority": 1},
    ]}))
    sys.exit()

context = json.loads(sys.stdin.read().rsplit("\n", 1)[1])
schema = json.loads(Path(sys.argv[sys.argv.index("--output-schema") + 1]).read_text(encoding="utf-8"))
task = schema["title"]
notes_path = "docs/operations/receiving.md"
print(json.dumps({"type": "turn.started"}), flush=True)
mode = os.environ.get("KAKUDO_PROJECT_VALUE_FIXTURE")
if mode == "hang" and task == "Judgment":
    if filename := os.environ.get("KAKUDO_PROJECT_VALUE_FIXTURE_PID"):
        Path(filename).write_text(str(os.getpid()), encoding="ascii")
    time.sleep(30)
if mode == "fail":
    sys.exit(1)
if task == "FileSelection":
    assert notes_path not in context["documents"]
    result = {"files": [notes_path] if notes_path in context["file_list"] else []}
    if mode == "outside":
        result["files"].extend(["../notes.md", "AGENTS.md", ".env", "docs/operations/signing.pem"])
elif task == "IdeaReport":
    key = context["dimensions"][0]["key"]
    result = {"ideas": [{
        "title": "受付履歴を確認する",
        "target_dimensions": [key],
        "summary": "受付から確認までの記録を残す。",
        "agent_prompt": "受付時刻と確認時刻を記録し、試験の結果を共有してください。",
        "implementation_focus": ["受付の時刻を記録する"],
        "expected_outcome": "処理待ちを確認できる。",
        "evidence": ["README.md の受付フロー"],
        "acceptance_criteria": ["一件の試験で受付と確認の時刻が表示される。"],
    }]}
elif task == "Judgment":
    instructions = next(arg for arg in sys.argv if arg.startswith("developer_instructions="))
    assert json.loads(instructions.split("=", 1)[1]) == (
        "このプロジェクトを評価してください。なるべく多角的に、100点満点で評点してください。")
    assert "dimensions" not in context["profile"]
    assert not {"../notes.md", "AGENTS.md", ".env", "docs/operations/signing.pem"} & context["documents"].keys()
    if notes_path in context["file_list"]:
        assert "受付・照合" in context["documents"][notes_path]
    score = 76 if "Revision two" in context["documents"].get("README.md", "") else 70
    dimensions = [
        {
            "label": "受付の追跡可能性", "criterion": "受け付けた内容を後から確認できる。",
            "score": score - 2, "rationale": "受付の手順がある。",
            "evidence": [notes_path] if notes_path in context["documents"] else ["README.md"],
            "concerns": ["処理の実績がない。"],
            "metrics": [{"name": "受付の確認手順", "value": 2, "unit": "手順",
                         "basis": "資料の受付と照合を数えた。"}] if notes_path in context["documents"] else [],
        },
        {
            "label": "担当交代時の引き継ぎ", "criterion": "別の担当者が未処理案件を引き継げる。",
            "score": score + 2, "rationale": "担当交代時の手順がある。",
            "evidence": [notes_path] if notes_path in context["documents"] else ["README.md"],
            "concerns": ["引き継ぎ前後の実績が必要。"],
            "metrics": [{"name": "引き継ぎ所要時間", "value": None, "unit": "分",
                         "basis": "交代から処理を再開するまでの時間を測る。"}],
        },
    ]
    if mode == "empty":
        dimensions = []
    if mode == "unknown-evidence":
        dimensions[0]["evidence"] = ["missing.py"]
    if mode == "unsubstantiated":
        dimensions[0]["evidence"] = []
    if mode == "unscored":
        dimensions[1].update(score=None, evidence=[], rationale="根拠が足りません。")
    if mode == "changed-criterion":
        dimensions[1]["criterion"] = "他拠点の担当者が未処理案件を引き継げる。"
    result = {
        "overall_score": score, "summary": "受付フローを評価しました。",
        "dimensions": dimensions,
        "not_verified": ["受付件数の実績は未確認。"],
        "next_evidence": ["実際の受付一件の記録を確認する。"],
        "changes": ["受付履歴の説明を確認しました。"] if "previous" in context else [],
    }
else:
    raise ValueError(task)
Path(sys.argv[sys.argv.index("--output-last-message") + 1]).write_text(json.dumps(result, ensure_ascii=False),
                                                                      encoding="utf-8")
print(json.dumps({"type": "turn.completed"}), flush=True)
