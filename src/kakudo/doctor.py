"""Inspect the local dependencies used by Kakudo's CLI and demos."""

from argparse import ArgumentParser, Namespace
from importlib.util import find_spec
import json
import os
from shutil import which
from typing import Literal, TypedDict

from .demo_server import _demo_script, _installed_node_commands, _node_target, NODE_CHECKSUMS

State = Literal["ready", "needs_setup", "unknown"]


class Check(TypedDict):
    state: State
    label: str
    detail: str


def _check(ready: bool, label: str, setup: str, detail: str = "") -> Check:
    return {"state": "ready" if ready else "needs_setup", "label": label, "detail": detail if ready else setup}


def _packages(*modules: str) -> bool:
    return all(find_spec(module) is not None for module in modules)


def _ruri_model() -> Check:
    label = "Ruri モデル"
    from .integration.retrieval import DEFAULT_EMBEDDING_MODEL, _find_cached_snapshot, ruri_encoder_files_ready

    try:
        _, snapshot = _find_cached_snapshot(DEFAULT_EMBEDDING_MODEL)
        prepared = snapshot is not None and ruri_encoder_files_ready(snapshot)
    except (OSError, UnicodeError):
        return {"state": "unknown", "label": label, "detail": "ローカルキャッシュを確認できませんでした。"}
    return _check(prepared, label, "問い合わせ分類の使い方に沿ってモデルを取得してください。", DEFAULT_EMBEDDING_MODEL)


def diagnose() -> dict[str, Check]:
    """Inspect existing files and executables without installing or starting anything."""
    try:
        script = _demo_script()
    except FileNotFoundError:
        script = None
    state = script.parents[2] / "local" / "demo-server" if script else None
    examples = script.parents[1] if script else None
    prediction = _packages("fastapi", "httpx", "openpyxl", "pandas", "python_multipart", "sklearn")
    ranking = _packages("torch", "sentence_transformers")
    codex = which(os.environ.get("KAKUDO_PROJECT_VALUE_CODEX") or "codex")
    ruri_model = _ruri_model()
    ruri_ready = ranking and ruri_model["state"] == "ready"
    node_setup = ("デモの起動時に Node.js と npm を準備します。" if _node_target() in NODE_CHECKSUMS
                  else "Node.js 22.12 以上と npm を PATH に用意してください。")
    return {
        "core": _check(_packages("numpy", "ortools", "pydantic", "yaml", "z3"),
                       "基本の比較と再評価", "uv sync --locked"),
        "demo_files": _check(script is not None, "デモのファイル", "Kakudo リポジトリのルートで実行してください。"),
        "project_value_ui": _check(bool(examples and (examples / "project-value/dist/index.html").is_file()),
                                   "プロジェクト価値評価の画面", "ローカルデモの起動時に画面を準備します。"),
        "tabulens_ui": _check(bool(examples and (examples / "tabular-prediction/dist/index.html").is_file()),
                              "TabuLens の画面", "ローカルデモの起動時に画面を準備します。"),
        "node": _check(_installed_node_commands(state) is not None, "Node.js と npm", node_setup),
        "prediction": _check(prediction, "表データ分析", "uv sync --locked --extra prediction"),
        "mcp": _check(_packages("mcp"), "Kakudo MCP", "uv sync --locked --extra mcp"),
        "ranking": _check(ranking, "Ruri のライブラリ", "uv sync --locked --extra ranking-eval"),
        "ruri_model": ruri_model,
        "ruri": _check(ruri_ready, "問い合わせの Ruri 分類", "問い合わせ分類の使い方からライブラリとモデルを準備してください。"),
        "hybrid": _check(ruri_ready and _packages("sklearn"), "Ruri と教師あり学習の併用",
                         "Ruri の実行環境と prediction の追加依存を準備してください。"),
        "codex": ({"state": "unknown", "label": "Codex 認証", "detail": "CLI を検出しました。認証は codex login status で確認できます。"}
                  if codex else _check(False, "Codex CLI", "プロジェクト価値評価の使い方に沿って Codex CLI を準備してください。")),
        "codex_sdk": _check(bool(script and (script.parent / "node_modules/@openai/codex-sdk/package.json").is_file()),
                            "デモの AI 連携", "ローカルデモの起動時に Codex SDK を準備します。"),
    }


def configure(parser: ArgumentParser) -> None:
    parser.add_argument("--format", choices=("text", "json"), default="text")


def run(args: Namespace) -> int:
    checks = diagnose()
    if args.format == "json":
        print(json.dumps(checks, ensure_ascii=False))
    else:
        labels = {"ready": "利用可", "needs_setup": "準備が必要", "unknown": "未確認"}
        for check in checks.values():
            detail = f"　{check['detail']}" if check["detail"] else ""
            print(f"{check['label']}　{labels[check['state']]}{detail}")
    return 0
