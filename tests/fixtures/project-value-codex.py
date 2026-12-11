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
print(json.dumps({"type": "turn.started"}), flush=True)
mode = os.environ.get("KAKUDO_PROJECT_VALUE_FIXTURE")
if mode == "hang":
    if filename := os.environ.get("KAKUDO_PROJECT_VALUE_FIXTURE_PID"):
        Path(filename).write_text(str(os.getpid()), encoding="ascii")
    time.sleep(30)
if mode == "fail":
    sys.exit(1)
if "dimensions" in context:
    key = context["dimensions"][0]["key"]
    result = {"ideas": [{
        "title": "受付履歴を確認する",
        "target_dimensions": [key],
        "summary": "受付から確認までの記録を残す。",
        "agent_prompt": "受付時刻と確認時刻を記録し、試験の結果を共有してください。",
        "implementation_focus": ["受付の時刻を記録する"],
        "expected_outcome": "処理待ちを確認できる。",
        "score_impacts": [],
        "evidence": ["README.md の受付フロー"],
        "acceptance_criteria": ["一件の試験で受付と確認の時刻が表示される。"],
    }]}
else:
    score = 76 if "Revision two" in context["documents"].get("README.md", "") else 70
    dimensions = context["profile"]["dimensions"]
    if mode == "missing-axis":
        dimensions = dimensions[:-1]
    result = {
        "overall_score": score, "confidence": 0.7, "summary": "受付フローを評価しました。",
        "dimensions": [{"key": key, "score": score - 2, "confidence": 0.6, "rationale": "受付の手順がある。",
                        "evidence": ["README.md の受付フロー"], "concerns": ["処理の実績がない。"]} for key in dimensions],
        "strengths": ["README.md に手順がある。"],
        "weaknesses": ["処理の実績がない。"],
        "not_verified": ["受付件数の実績は未確認。"],
        "next_evidence": ["実際の受付一件の記録を確認する。"],
    }
Path(sys.argv[sys.argv.index("--output-last-message") + 1]).write_text(json.dumps(result, ensure_ascii=False),
                                                                      encoding="utf-8")
print(json.dumps({"type": "turn.completed"}), flush=True)
