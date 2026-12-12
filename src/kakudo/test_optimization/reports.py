"""Text exports for coding agents and test runner operators."""

import csv
import io
import json
import keyword
from typing import Any


def csv_text(rows):
    out = io.StringIO(newline="")
    csv.writer(out).writerows(rows)
    return out.getvalue()


def safe_cell(value):
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    return value


def plan_csv(plan):
    selected = plan["selection"]["ordered_tests"]
    mandatory = set(plan["selection"]["mandatory_tests"])
    prerequisites = set(plan["selection"]["prerequisites"])
    rows: list[list[Any]] = [["status", "order", "test_or_target", "seconds", "required", "reason", "runner"]]
    for order, id in enumerate(selected, 1):
        test = plan["tests"][id]
        why = test["mandatory_reasons"] or (["prerequisite"] if id in prerequisites else [])
        rows.append(["selected", order, safe_cell(id), test["expected_seconds"], id in mandatory, ", ".join(why), test.get("runner", "")])
    for id, reason in plan["omitted"].items():
        test = plan["tests"][id]
        rows.append(["omitted", "", safe_cell(id), test["expected_seconds"], False, reason, test.get("runner", "")])
    rows.extend(["uncovered_check", "", safe_cell(check), "", False, "", ""] for check in plan["selection"]["uncovered_checks"])
    rows.extend(["unverified_file", "", safe_cell(file), "", False, "", ""] for file in plan["unverified_files"])
    return csv_text(rows)


def markdown_value(value):
    # Escape markup in file names, labels and pytest IDs.
    return str(value).replace("\\", "\\\\").replace("<", "&lt;").replace(">", "&gt;").replace("|", "\\|").replace("`", "\\`")


def plan_markdown(plan):
    summary = plan["selection"]
    runtime = plan["prediction"]
    git = plan.get("git", {})
    execution = plan.get("execution", {})
    runners = execution.get("runners", [])
    ci_scope = execution.get("ci_scope", {})
    ci_steps = ci_scope.get("steps", [])
    lines = [
        "# テスト実行計画", "",
        f"- データ種別 `{plan['data_kind']}`、モード `{plan['mode']}`",
        f"- 選択 {summary['selected_count']:,} / {summary['all_count']:,}件。必須 {len(summary['mandatory_tests']):,}件。",
        f"- 直列時間の計画値 {summary['serial_seconds']:.2f} / {summary['all_serial_seconds']:.2f} 秒。",
        f"- P50 / P80 / P90 は {runtime['serial']['p50']:.2f} / {runtime['serial']['p80']:.2f} / {runtime['serial']['p90']:.2f} 秒。",
        f"- 選定前の解析と選定に {plan['analysis_seconds'] + plan['selection_seconds']:.3f} 秒。",
        f"- 追加検証価値 {summary['covered_weight']:.2f} / {summary['available_weight']:.2f}。",
    ]
    if runners:
        lines.insert(3, "- 計画の対象ランナー " + "、".join(runner["label"] for runner in runners) + "。")
    pending_ci = sum(step.get("needs_confirmation", not step["collection_in_plan"]) for step in ci_steps)
    if pending_ci or ci_scope.get("status") == "incomplete":
        lines.insert(4 if runners else 3, f"- 計画との照合が必要なCIのテスト手順 {pending_ci}件。" +
                     (" CI定義に未確認箇所があります。" if ci_scope.get("status") == "incomplete" else ""))
    if git:
        lines.append(f"- Git 比較基準 `{git['baseline'] or 'UNKNOWN'}`、HEAD `{git['head'] or 'UNKNOWN'}`。")
    if summary["over_budget"]:
        lines.append("- 指定時間を超過します。必須項目または選択モードの対象を保持しています。")
    if summary["required_uncovered"]:
        lines.append("- 未網羅の必須検証条件があります。")
    if count := plan["impact"].get("omitted_with_indirect_uncertainty"):
        lines.append(f"- 間接的な依存が不明なテスト {count:,} 件を実験案で省略しました。")
    if count := plan["impact"].get("omitted_with_runtime_baseline"):
        lines.append(f"- 基準の全件実行に基づき、変更ファイルを通過しなかったテストを {count:,} 件省略しました。")
    combination = plan.get("combinations")
    if combination:
        check = combination["verification"]
        lines.append(f"- 組合せ設計 {len(combination['cases'])} ケース。独立検証 {check['status']}。")
    if plan.get("full_runner_scope"):
        lines.append("- ランナーの収集範囲全体を実行対象にします。上記件数は静的に把握した範囲です。")
    for runner in runners:
        unit = "ファイル" if runner["unit"] == "test_file" else "テスト"
        lines.append(f"- {runner['label']} の収集候補 {runner['count']:,} {unit}。")
    if execution.get("additional_javascript_flags"):
        lines.append("- package.json のテストコマンドで指定された追加オプションを確認してください。")
    if execution.get("commands"):
        lines.extend(["", "## 実行コマンド", ""])
        lines.extend("    " + command.get("shell_command", command["command"]) for command in execution["commands"])
    if execution.get("targets"):
        reasons = {"package_change": "パッケージ内に変更あり", "package_dependency": "変更パッケージに依存",
                   "selected_tests": "関連するテストを選定", "outside_mode_scope": "今回の選定範囲外"}
        lines.extend(["", "## パッケージごとの実行範囲", ""])
        for target in execution["targets"]:
            unit = "ファイル" if target["unit"] == "test_file" else "テスト"
            scope = "収集範囲全体" if target["scope"] == "full" else f"選択 {target['selected_count']:,} {unit}"
            lines.append(f"- `{markdown_value(target['cwd'])}` / {target['runner']} / {scope}。{reasons[target['reason']]}。")
    if ci_steps:
        ci_labels = {"full": "計画に収集範囲を含む", "selected": "計画で一部を選定",
                     "omitted": "今回の選定範囲外", "needs_review": "実行範囲の照合が必要"}
        lines.extend(["", "## CIのテスト手順との照合", ""])
        lines.extend(f"- {markdown_value(step['workflow'])} / {markdown_value(step['job'])} / 手順 {step['step']} / "
                     f"`{markdown_value(step['command'])}` / 作業ディレクトリ `{markdown_value(step.get('cwd') or 'UNKNOWN')}` · " +
                     ci_labels.get(step.get("scope"), "実行範囲の照合が必要") for step in ci_steps)
    for title, values in (
        ("実行順序", (id for id in summary["ordered_tests"])),
        ("省略候補", (f"{id} — {reason}" for id, reason in plan["omitted"].items())),
        ("未網羅の検証条件", summary["uncovered_checks"]),
        ("選択テストとの対応が確認できないファイル", plan["unverified_files"]),
        ("選択テストからの呼び出しを特定できない変更シンボル",
         (f"{change['file']}::{name}" for change in plan["changes"] for name in change.get("symbols_without_selected_call", ()))),
    ):
        lines.extend(["", "## " + title, ""])
        lines.extend("- " + markdown_value(value) for value in values)
    return "\n".join(lines) + "\n"


def covering_csv(report):
    names = list(report["parameters"])
    return csv_text([list(map(safe_cell, names)), *([safe_cell(case[name]) for name in names] for case in report["cases"])])


def covering_pytest(report):
    names = tuple(report["parameters"])
    identifiers = all(name.isidentifier() and not keyword.iskeyword(name) for name in names)
    arguments = names if identifiers else ("case",)
    lines = ["# Use with @pytest.mark.parametrize(PARAMETER_NAMES, CASES)", "import pytest", "",
             f"PARAMETER_NAMES = {arguments!r}", "CASES = ["]
    for i, case in enumerate(report["cases"], 1):
        values = [case[name] for name in names] if identifiers else [case]
        lines.append("    pytest.param(" + ", ".join(map(repr, values)) + f", id='case-{i:04}'),")
    return "\n".join([*lines, "]", ""])


def covering_markdown(report):
    stats = report["verification"]
    ratio = "UNKNOWN" if stats["fraction"] is None else f"{stats['fraction']:.2%}"
    lines = ["# 組合せテスト設計", "",
             f"- 全組合せ {report['full_combinations']}通り。生成 {len(report['cases'])}ケース。",
             f"- {report['strength']}-way。独立検証 `{stats['status']}`、被覆率 {ratio}。",
             f"- 有効組合せ総数 {report['valid_combinations']['count']}（{report['valid_combinations']['kind']}）。",
             f"- 未網羅 {stats['uncovered_count'] if stats['uncovered_count'] is not None else 'UNKNOWN'} 件。",
             "", "## 生成された入力条件", ""]
    lines.extend("- " + markdown_value(json.dumps(case, ensure_ascii=False)) for case in report["cases"])
    lines.extend(["", "## 未網羅の相互作用", ""])
    lines.extend("- " + markdown_value(json.dumps(case, ensure_ascii=False)) for case in stats["uncovered"])
    return "\n".join(lines) + "\n"
