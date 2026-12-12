"""Render a constraint repair report for the people who decide on the change."""

from __future__ import annotations

from collections.abc import Mapping
from html import escape
from typing import Any

CLASSES = {"hard": "変更禁止", "soft": "削除可", "relaxable": "緩和可", "unconfirmed": "未確認"}
OPERATORS = {"<=": "≤", ">=": "≥", "==": "="}
STOPPED = {"time_limit": "時間上限に達したため", "max_conflicts": "矛盾集合の件数上限に達したため"}


def _cell(value: object) -> str:
    return escape(" ".join(str(value).split()), quote=False).replace("|", r"\|")


def _number(value: int, unit: str) -> str:
    return f"{value:,}{unit}"


class _Text:
    def __init__(self, report: Mapping[str, Any]):
        self.report = report
        self.requirements = {row["id"]: row for row in report["requirements"]}

    def money(self, value: int) -> str:
        return _number(value, self.report["cost_unit"])

    def value(self, id_: str, value: int) -> str:
        return _number(value, self.requirements[id_]["variable"]["unit"])

    def condition(self, id_: str) -> str:
        row = self.requirements[id_]
        if "bound" in row:
            bound = row["bound"]
            return f"{row['variable']['label']} {OPERATORS[bound['operator']]} {self.value(id_, bound['value'])}"
        relation = row["relation"]

        def side(terms):
            parts = []
            for term in terms:
                factors = [f"`{name}`" for name in term.get("vars", [])]
                if term["coef"] != 1 or not factors:
                    factors.insert(0, f"{term['coef']:,}")
                parts.append(" × ".join(factors))
            return " + ".join(parts)

        return f"{side(relation['left'])} {OPERATORS[relation['operator']]} {side(relation['right'])}"

    def source(self, id_: str) -> str:
        row = self.requirements[id_]
        source = row.get("source")
        text = "" if source is None else source["document"] + (f" {source['location']}" if source.get("location") else "")
        if row.get("ledger_id"):
            text = f"{text}（台帳 `{row['ledger_id']}`）" if text else f"台帳 `{row['ledger_id']}`"
        return text or "—"

    def change(self, change: dict) -> str:
        id_ = change["requirement_id"]
        if change["action"] == "remove":
            return f"`{id_}` を外す"
        return f"`{id_}` を {self.value(id_, change['from'])} → {self.value(id_, change['to'])}"

    def plan(self, plan: dict) -> str:
        return f"{'、'.join(self.change(change) for change in plan['changes'])}（{self.money(plan['cost'])}、{plan['change_count']}件）"


def _verdict(report: Mapping[str, Any]) -> list[str]:
    status, stopped = report["status"], report["limits"]["stopped"]
    if status == "consistent":
        return ["**判定** すべての要件を同時に満たす値があります（Z3で確認済み）。"]
    if status == "escalation_required":
        target = "下の変更禁止の要件" if report["conflicts"] else "変更禁止の要件"
        lines = ["**判定** 変更禁止（hard）の要件だけで矛盾しています（Z3で証明済み）。修正案は作りません。",
                 "",
                 f"**決めてほしいこと** {target}のうち、どれを見直せるか、変更権限を持つ関係者に確認してください。"]
        if not report["conflicts"]:
            lines += ["", "時間上限までに、矛盾する要件の組み合わせは特定できませんでした。時間上限を延ばして再実行してください。"]
        return lines
    if status == "unknown":
        reason = STOPPED.get(stopped, "Z3で結論を証明できなかったため") if stopped or report["proof"] == "UNKNOWN" else "結論が出なかったため"
        return [f"**判定** 未判定です。{reason}、矛盾の有無を判定できませんでした。矛盾がないとは判断していません。"]
    lines = ["**判定** 要件が矛盾しています。すべてを同時に満たす値はありません（Z3で証明済み）。", ""]
    repair = report["repair"]
    text = _Text(report)
    if repair is None:
        lines.append("**決めてほしいこと** 修正案を求める前に時間上限に達しました。時間上限を延ばして再実行してください。")
    elif repair["status"] == "none":
        lines.append("**決めてほしいこと** 許可された変更の範囲では解消できません。緩和の上限か、変更禁止の要件を見直せるか確認してください。")
    else:
        others = f"、または代替案 {len(report['alternatives'])} 件のどれ" if report["alternatives"] else ""
        lines.append(f"**決めてほしいこと** 推奨案「{text.plan(repair)}」{others}を採用するか決めてください。")
    for item in report["confirmations"]:
        lines += ["", f"**確認先** 矛盾に未確認の要件 `{item['requirement_id']}`「{_cell(item['statement'])}」"
                      f"（台帳 `{item['ledger_id']}`）が含まれます。要件を変える前に、この前提が正しいか確認してください。"]
    return lines


def render_markdown(report: Mapping[str, Any]) -> str:
    text = _Text(report)
    title = f"：{report['title']}" if report["title"] else ""
    lines = [f"# 要件の矛盾診断{title}", ""]
    if report["hard_overrides"]:
        lines += [f"今回の試算では {'、'.join(f'`{id_}`' for id_ in report['hard_overrides'])} を変更禁止として扱います。", ""]
    lines += _verdict(report)

    if report["conflicts"]:
        lines += ["", "## 矛盾している要件"]
        for number, conflict in enumerate(report["conflicts"], start=1):
            proof = "Z3で極小性を確認済み" if conflict["proof"] == "UNSAT" else "探索結果のみ・未証明"
            lines += ["", f"### 矛盾 {number}（{proof}）", "",
                      "| 要件 | 分類 | 内容 | 条件 | 出典 |", "| --- | --- | --- | --- | --- |"]
            for id_ in [*conflict["requirement_ids"], *conflict["hard_ids"]]:
                row = text.requirements[id_]
                lines.append(f"| `{id_}` | {CLASSES[row['class']]} | {_cell(row['statement'])} | {_cell(text.condition(id_))} | "
                             f"{_cell(text.source(id_))} |")
        lines.append("")
        if report["status"] == "escalation_required":
            lines.append("変更禁止の要件だけで成り立たない組み合わせを1組示しています。")
        elif report["conflicts_complete"]:
            lines.append("それぞれの矛盾から1件以上を変えると、全体が成立します。矛盾集合の全列挙ではありません。")
        else:
            lines.append(f"{STOPPED.get(report['limits']['stopped'], '途中で止まったため')}、ほかにも矛盾集合が残っている可能性があります。")

    repair = report["repair"]
    if repair is not None and repair["status"] != "none":
        lines += ["", "## 推奨する修正案", "", "| 要件 | 内容 | 変更 | 費用 |", "| --- | --- | --- | --- |"]
        for change in repair["changes"]:
            id_ = change["requirement_id"]
            action = "外す" if change["action"] == "remove" else f"{text.value(id_, change['from'])} → {text.value(id_, change['to'])}"
            lines.append(f"| `{id_}` | {_cell(text.requirements[id_]['statement'])} | {action} | {text.money(change['cost'])} |")
        lines += ["", f"合計 {text.money(repair['cost'])}、変更 {repair['change_count']} 件。"
                      + ("費用がこれより小さい修正案はありません（Z3で証明済み）。" if repair["status"] == "optimal"
                         else "全要件が成立することは確認済みですが、費用が最小であることは証明できていません。")]
        if report["alternatives"]:
            lines += ["", "## 代替案", ""]
            lines += [f"{number}. {text.plan(plan)}" for number, plan in enumerate(report["alternatives"], start=1)]
            lines += ["", ("推奨案のうち、変数でつながる要件のまとまり1つについて変更の組み合わせを入れ替えた案を、費用の小さい順に示しています。"
                      "入れ替えた案は、推奨案の変更をすべて含むことはありません。")]

    if report["single_changes"]:
        lines += ["", "## 1件だけ変える場合に必要な値", "", "| 要件 | 内容 | 現在 | 必要な値 | 費用 |", "| --- | --- | --- | --- | --- |"]
        for row in report["single_changes"]:
            id_ = row["requirement_id"]
            needed = "単独では解消しない" if row["to"] is None else text.value(id_, row["to"])
            cost = "—" if row["cost"] is None else text.money(row["cost"])
            lines.append(f"| `{id_}` | {_cell(text.requirements[id_]['statement'])} | {text.value(id_, row['from'])} | {needed} | {cost} |")
        lines += ["", ("ほかの要件はそのままにして、この要件の値だけを動かす場合に、この要件と変数でつながる要件がすべて成立する最小の変更です。"
                      "緩和の上限まで動かしても成立しない場合は「単独では解消しない」としています。")]

    lines += ["", "## 検証の状態", ""]
    lines.append(f"- 全体の判定: {report['proof'] or '未判定'}")
    unproven = [str(number) for number, item in enumerate(report["conflicts"], start=1) if item["proof"] != "UNSAT"]
    if report["conflicts"]:
        lines.append("- 矛盾集合: " + ("すべて Z3 で極小性を確認しました。" if not unproven else f"矛盾 {'、'.join(unproven)} は未証明です。"))
    unproven_single = [f"`{row['requirement_id']}`" for row in report["single_changes"]
                       if row["to"] is not None and row["minimal_proof"] != "UNSAT"]
    if report["single_changes"]:
        lines.append("- 1件だけ変える場合: " + ("必要な値より1単位でも小さい変更では成立しないことを Z3 で確認しました。" if not unproven_single
                                       else f"{'、'.join(unproven_single)} の必要値が最小であることは未証明です。"))
    if report["limits"]["stopped"] == "max_conflicts":
        lines.append("- 打ち切り: 矛盾集合の件数上限に達したため、矛盾集合の一覧は途中までです。修正案は全要件を対象に求めています。")
    elif report["limits"]["stopped"]:
        lines.append(f"- 打ち切り: {STOPPED.get(report['limits']['stopped'], report['limits']['stopped'])}、結果は途中までです。")
    lines.append("- 証明の対象はファイルに書いた条件だけです。モデルに含めていない条件（通信遅延や処理時間など）での成立は保証しません。")
    return "\n".join(lines) + "\n"
