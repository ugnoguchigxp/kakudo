from argparse import ArgumentParser, Namespace
from html import escape
import json
from pathlib import Path

from .analysis import analyze


def configure(parser: ArgumentParser) -> None:
    parser.add_argument("path", type=Path, help="Analysis YAML with order and event CSV inputs")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format")


def _cell(value: str) -> str:
    return escape(" ".join(value.split())).replace("|", r"\|")


def _duration(value: float | None) -> str:
    if value is None:
        return "—"
    hours, remainder = divmod(int(value), 3600)
    minutes = remainder // 60
    # A median of two microsecond-resolution samples can end in half a microsecond.
    seconds = f"{value % 60:.7f}".rstrip("0").rstrip(".")
    return (
        (f"{hours}時間" if hours else "")
        + (f"{minutes}分" if minutes else "")
        + (f"{seconds}秒" if seconds != "0" else "")
    ) or "0秒"


def render_markdown(report: dict) -> str:
    summary = report["summary"]
    deadlines = summary["deadlines"]
    late = deadlines.get("late", 0)
    eligible = late + deadlines.get("on_time", 0)
    flow = report["flow"]
    labels = report["activities"]
    lines = [
        f"# {_cell(report['name'])}",
        "",
        f"注文 {summary['orders']:,} 件。入力イベント {summary['input_events']:,} 件。"
        f"分析に取り込んだイベント {summary['accepted_events']:,} 件。",
        f"出荷期限超過 {late:,} / {eligible:,} 注文。経路を確認できた注文 {flow['observed_orders']:,} 件。",
        f"受注から出荷までの中央値 {_duration(summary['lead_time']['p50_seconds'])}"
        f"（{summary['lead_time']['samples']:,} 件）。",
        "",
        "## 工程別の時間と出荷期限超過",
        "",
        "| 工程 | 期限超過 / 判定可能 | 計測した区間 | 中央値 | p90 |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for stage in sorted(report["stages"], key=lambda item: (-item["late_orders"], item["id"])):
        duration = stage["duration"]
        lines.append(
            f"| {_cell(stage['label'])} | {stage['late_orders']} / {stage['deadline_known']} | "
            f"{duration['samples']} | {_duration(duration['p50_seconds'])} | {_duration(duration['p90_seconds'])} |"
        )
    lines.extend(("", "## よく観測された経路", ""))
    for variant in flow["variants"][:10]:
        path = " → ".join(_cell(labels[activity]) for activity in variant["activities"])
        lines.append(f"- {path}（{len(variant['order_ids']):,} 件）")
    if not flow["variants"]:
        lines.append("順序と取得範囲を確認できた完了経路はありません。")

    approvals = summary["approvals"]
    lines.extend((
        "", "## 出荷前の承認", "",
        f"規定 {_cell(report['approval_rule']['version'])}。"
        f"適合 {approvals.get('compliant', 0)} 件、逸脱 {approvals.get('violation', 0)} 件、"
        f"判定保留 {approvals.get('unknown', 0)} 件。",
        "", "## 元ログを確認できる注文", "",
    ))
    cases = {case["id"]: case for case in report["cases"]}
    for stage in report["stages"]:
        example = next((
            cases[order_id] for order_id in stage["order_ids"]
            if cases[order_id]["deadline"] == "late"
            and any(interval["seconds"] is not None for interval in cases[order_id]["stages"][stage["id"]])
        ), None)
        if example is None:
            continue
        interval = next(item for item in example["stages"][stage["id"]] if item["seconds"] is not None)
        keys = set(interval["event_keys"])
        refs = ", ".join(
            f"{_cell(report['inputs'][event['row']['source']]['file'])} {event['row']['line']} 行"
            for event in example["events"] if event["key"] in keys
        )
        lines.append(f"- {_cell(stage['label'])} / {_cell(example['id'])} / {_duration(interval['seconds'])}（{refs}）")
    if not lines[-1]:
        lines.append("期限超過と区間時間の両方を確認できた注文はありません。")
    lines.extend(("", f"分析ID `{report['run_id']}`"))
    return "\n".join(lines) + "\n"


def run(args: Namespace) -> int:
    report = analyze(args.path)
    if args.format == "json":
        print(json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False))
    else:
        print(render_markdown(report), end="")
    return 0
