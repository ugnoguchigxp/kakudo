"""JSON values and the human-readable plan and acceptance reports."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from fractions import Fraction


def _decimal(value) -> Decimal:
    if isinstance(value, Fraction):
        return Decimal(value.numerator) / Decimal(value.denominator)
    return Decimal(value)


def json_value(value) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (Decimal, Fraction)):
        text = format(_decimal(value), "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    raise TypeError(f"Unsupported report value {type(value).__name__}")


def _cell(value) -> str:
    return str(value).replace("|", r"\|").replace("\r", " ").replace("\n", " ")


def _yen(value) -> str:
    return "—" if value is None else f"{_decimal(value):,.0f} 円"


def _percent(value, *, ratio: bool = True) -> str:
    return "—" if value is None else f"{_decimal(value) * (100 if ratio else 1):.1f}%"


def _time(value, basis) -> str:
    if value is None:
        return "—"
    local = value.astimezone(basis.tzinfo)
    return local.isoformat(timespec="auto" if local.second or local.microsecond else "minutes")


REASONS = {
    "quality_requirements_pending": "品質条件の証拠が不足",
    "approval_missing": "受入責任者の承認が未確認",
    "approval_rejected": "受入責任者が承認を見送り",
    "approval_conflict": "同時刻の承認記録と却下記録が矛盾",
    "quality_evidence_missing_at_approval": "承認時点の品質証拠が不足",
    "approval_evidence_required": "レビュー済み工程の受入証拠が不足",
    "reservation_to_confirm": "予約の確保が必要",
    "reservation_cutoff": "予約締切を経過",
    "reservation_unavailable": "予約枠を確保できない",
    "reservation_window_elapsed": "予約した利用時間を経過",
    "conflicting_reservation": "予約済みの資源が競合",
    "active_work_outside_plan": "候補外の作業が進行中",
    "active_work_incompatible_with_plan": "進行中の作業が候補の先行条件と一致しない",
    "active_work_past_horizon": "進行中の作業が評価期間を超える",
    "stale_running_observation": "進行中の作業に新しい観測が必要",
    "active_work_resource_conflict": "進行中の作業が資源枠と競合",
    "prerequisite_failed": "先行条件が未成立",
    "observed_prerequisites_missing": "実績の着手時に必要な先行結果が未確認",
    "task_failed": "工程が不合格",
    "no_available_slot": "時間または容量を満たす枠が不足",
    "study_result_conflicts_with_scenarios": "調査結果を説明できるシナリオがない",
    "reservation_result_conflicts_with_scenarios": "予約結果を説明できるシナリオがない",
    "scenario_probability_missing": "シナリオ確率が未確定",
    "no_plan_meets_required_probability": "必要な達成確率に届く案がない",
    "acceptance_deadline_missed": "受入が期限を超過",
    "budget_exceeded": "原価上限を超過",
}


def _start_limits(result: dict, labels: dict, basis) -> list[str]:
    lines = ["", "## 着手限界", ""]
    if result["reason"] == "deadline_passed":
        return [*lines, "基準時刻で受入期限を経過しています。"]
    precision = result["resolution_seconds"] // 60
    lines.append(f"探索間隔 {precision} 分。確認範囲は {_time(result['checked_through'], basis)} まで。")
    if result["status"] == "partial":
        lines.append("探索上限に達しました。以降の着手可否は未確定です。")

    def intervals(rows):
        return "、".join(f"{_time(row['from'], basis)} から {_time(row['through'], basis)}" for row in rows)

    for plan in result["plans"]:
        lines.append(f"- {_cell(labels[plan['plan_id']])}")
        if plan["requires_new_action"] is False:
            lines.append("  - 基準を満たす経路は新たな着手が不要です。")
        if plan["latest_eligible_at"] is not None:
            lines.append(f"  - 最終着手 {_time(plan['latest_eligible_at'], basis)}")
        if plan["eligible_intervals"]:
            lines.append(f"  - 成立を確認した着手時刻 {intervals(plan['eligible_intervals'])}")
        if plan["eligible_now"] is None or not plan["eligible_intervals"]:
            for scenario in plan["scenarios"]:
                name = " · ".join(filter(None, (scenario["scenario"], scenario["study_result"])))
                conditions = ", ".join(REASONS[item["code"]] for item in scenario["conditions"])
                status = intervals(scenario["eligible_intervals"]) or conditions or "成立時刻の確認待ち"
                lines.append(f"  - {_cell(name)} · {status}")
        for change in plan["changes"]:
            lines.append(f"  - {_time(change['before'], basis)} → {_time(change['after'], basis)} · "
                         f"{_percent(change['probability_before'])} → {_percent(change['probability_after'])}")
            for scenario in change["scenarios"]:
                conditions = [REASONS[row["code"]] + (f" ({_cell(row['task'])})" if row.get("task") else "")
                              for row in scenario["conditions"]]
                lines.append(f"    - {_cell(scenario['scenario'])} · {', '.join(conditions) or '成立'}")
    for change in result["recommendation_changes"]:
        before = "、".join(_cell(labels[plan]) for plan in change["recommendation_before"]) or "推奨案なし"
        after = "、".join(_cell(labels[plan]) for plan in change["recommendation_after"]) or "推奨案なし"
        lines.append(f"- 推奨の変化 {_time(change['before'], basis)} {before} → {_time(change['after'], basis)} {after}")
    return lines


def _scenario_sensitivity(result: dict, labels: dict, basis) -> list[str]:
    lines = ["", "## 二つの所要時間の比較", "", f"基準シナリオ {_cell(result['scenario'])}"]
    if result["status"] == "needs_confirmation":
        return [*lines, "基準シナリオが現在の観測条件から外れています。"]
    if result["status"] == "partial":
        lines.append("探索上限に達したため、確認済みの組み合わせを表示します。")
    for axis in result["axes"]:
        if axis["attempt"] is None:
            lines.append(f"- {_cell(axis['label'])}は観測 {_cell(axis['observation_id'])} の値を使用")
        else:
            values = "、".join(f"{value['minutes']}分 {_cell(value['source'])}" for value in axis["values"])
            lines.append(f"- {_cell(axis['label'])} · {values}")
    first, second = (_cell(axis["label"]) for axis in result["axes"])
    lines.extend(["", f"| {first} | {second} | 案 | 調査結果 | 受入時刻 | 原価 | 判定 |",
                  "| ---: | ---: | --- | --- | --- | ---: | --- |"])
    for point in result["points"]:
        x, y = point["minutes"]
        for plan in point["plans"]:
            for scenario in plan["scenarios"]:
                reasons = "、".join(REASONS[row["code"]] for row in scenario["conditions"])
                status = "成立" if scenario["within_limits"] else reasons or "成立条件を満たせない"
                lines.append(f"| {x}分 | {y}分 | {_cell(labels[plan['plan_id']])} | "
                             f"{_cell(scenario['study_result'] or '—')} | {_time(scenario['accepted_at'], basis)} | "
                             f"{_yen(scenario['total_yen'])} | {status} |")
    return lines


def _verification(verification: dict, basis) -> list[str]:
    status = "受入成立" if verification["accepted_at"] else "受入保留"
    lines = [f"**{status}**", ""]
    if verification["accepted_at"]:
        lines.extend([f"受入日時 {_time(verification['accepted_at'], basis)}", ""])
    elif verification["reason"]:
        lines.extend([REASONS[verification["reason"]], ""])
    lines.extend([f"記録済み原価 {_yen(verification['recorded_cost_yen'])}", ""])
    layers = verification["quality"]["layers"]
    layer_names = {"unit": "ユニット", "internal": "内部結合", "external": "外部結合", "e2e": "Playwright E2E"}
    states = {"passed": "合格", "failed": "不合格", "below_threshold": "基準未達",
              "pending": "確認待ち", "inapplicable": "適用外"}
    lines.extend(["| 試験層 | 計測 | 最低基準 | 判定 |", "| --- | --- | --- | --- |"])
    for key, layer in layers.items():
        counts = f"{layer['covered']}/{layer['total']} ({_percent(layer['percent'], ratio=False)})" if "total" in layer else "—"
        lines.append(f"| {layer_names[key]} | {counts} | {layer.get('minimum_percent', '—')}{'%' if 'total' in layer else ''}"
                     f" | {states[layer['status']]} |")
    missing = verification["quality"]["missing_required"]
    if missing:
        lines.extend(["", "未合格の必須シナリオ " + ", ".join(missing)])
    proofs = verification["quality"]["evidence"]
    evidence = dict(proofs["checks"])
    if proofs["unit"]:
        evidence = {"ユニット": proofs["unit"], **evidence}
    if evidence:
        lines.extend(["", "### 試験証拠", ""])
        for key, event in evidence.items():
            lines.append(f"- {_cell(key)} · {event['observation_id']} · {_cell(event['source'])}")
    effect = verification["effect"]
    if effect:
        deployment_label = "導入" if effect["deployment_observed"] else "導入予定"
        lines.extend(["", "### 業務効果の判定", "", f"- {deployment_label} {_time(effect['deployment_at'], basis)}",
                      f"- 判定見込み {_time(effect['judgment_estimate_at'], basis)}"])
        if effect["required_samples"]:
            lines.append(f"- 必要サンプル数 {effect['required_samples']}")
        if effect["observed_decision"]:
            event = effect["observed_decision"]
            lines.append(f"- 記録済みの判断 {event['decision']} · {_cell(event['source'])}")
    return lines


def render_markdown(data: dict, basis) -> str:
    if data["operation"] == "verify":
        return "\n".join(["# 開発成果の受入判定", "", *_verification(data, basis), ""])
    lines = ["# 開発計画見積", "", f"基準時刻 {_time(data['as_of'], basis)}",
             f"受入期限 {_time(data['deadline'], basis)} · 原価上限 {_yen(data['budget_yen'])}"
             f" · 必要な達成確率 {_percent(data['required_probability'])}", ""]
    if data["status"] == "accepted":
        return "\n".join([*lines, *_verification(data["observed_acceptance"], basis), ""])
    labels = {row["id"]: row["label"] for row in data["plans"]}
    if data["recommendation"]:
        lines.extend(["推奨案 " + "／".join(_cell(labels[key]) for key in data["recommendation"]), ""])
    if data["reason"]:
        lines.extend([REASONS[data["reason"]], ""])
    lines.extend(["| 案 | 受入P50 | 受入P80 | 納期・予算内の受入 | 期待原価 | 原価の幅 |",
                  "| --- | --- | --- | ---: | ---: | ---: |"])
    for row in data["plans"]:
        low, high = row["cost_range_yen"]
        lines.append(f"| {_cell(row['label'])} | {row['p50'] or '—'} | {row['p80'] or '—'}"
                     f" | {_percent(row['within_limits_probability'])} | {_yen(row['expected_cost_yen'])}"
                     f" | {_yen(low)} ～ {_yen(high)} |")
    if data["actions"]:
        lines.extend(["", "## 次の行動", ""])
        for action in data["actions"]:
            if action["action"] == "reserve":
                text = f"{_time(action['by'], basis)}までに {action['reservation']} を予約"
            elif action["action"] == "start":
                text = f"{_time(action['at'], basis)}に {action['task']} に着手"
            elif action["action"] == "observe":
                text = f"進行中の {action['task']} の結果を確認"
            else:
                text = "次工程に必要な前提を確認"
            lines.append(f"- {action['plan']} · {text}")
    if data["test_plan_sources"]:
        lines.extend(["", "## 試験時間の根拠", ""])
        for task, source in data["test_plan_sources"].items():
            lines.append(f"- {task} · {_cell(source['file'])} · 直列換算 {source['estimated_minutes']} 分"
                         f" · 必須テスト {len(source['mandatory_tests'])} 件"
                         f" · 前提テスト {len(source['prerequisites'])} 件")
            if source["required_uncovered"]:
                lines.append("  - 選定計画で検証条件が不足 " + ", ".join(map(_cell, source["required_uncovered"])))
    if data["decision_deadlines"]:
        lines.extend(["", "## 推奨案が変わる時刻", ""])
        for boundary in data["decision_deadlines"]:
            after = ", ".join(boundary["one_minute_later"]) or "達成確率を満たす案なし"
            lines.append(f"- {_time(boundary['at'], basis)}時点では {', '.join(boundary['at_cutoff']) or '—'}。"
                         f"1分後は {after}。")
    if data.get("start_limits") is not None:
        lines.extend(_start_limits(data["start_limits"], labels, basis))
    if data.get("scenario_sensitivity") is not None:
        lines.extend(_scenario_sensitivity(data["scenario_sensitivity"], labels, basis))
    for row in data["plans"]:
        lines.extend(["", f"## {_cell(row['label'])}", ""])
        if row["expected_usage_minutes"] is not None:
            for resource, minutes in row["expected_usage_minutes"].items():
                spec = data["resources"][resource]
                unit = "人分" if spec["kind"] == "human" else "枠分"
                lines.append(f"- {_cell(spec['label'])} {_decimal(minutes):.1f} {unit}")
            lines.append(f"- 枠・着手待ち {_decimal(row['expected_waiting_minutes']):.1f} 分"
                         f" · 外部待ち {_decimal(row['expected_external_wait_minutes']):.1f} 分")
        lines.extend(["", "| シナリオ | 調査結果 | 受入見込み | 消化済み | 残り原価 | 条件と不足 |",
                      "| --- | --- | --- | ---: | ---: | --- |"])
        for path in row["paths"]:
            messages = [REASONS[issue["code"]] + (f" ({issue['task']})" if "task" in issue else "")
                        for issue in path["issues"]]
            if path["reservation_assumptions"]:
                messages.append("予約条件 " + ", ".join(path["reservation_assumptions"]))
            effect = path["effect"]
            if effect:
                messages.append("効果判定 " + _time(effect["judgment_estimate_at"], basis))
            lines.append(f"| {_cell(path['label'])} ({_percent(path['probability'])}) | {path['study_result'] or '—'}"
                         f" | {_time(path['accepted_at'], basis)} | {_yen(path['spent_yen'])}"
                         f" | {_yen(path['remaining_yen'])} | {_cell('、'.join(messages)) or '—'} |")
    return "\n".join([*lines, ""])
