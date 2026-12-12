from __future__ import annotations

from datetime import datetime, timedelta

from .models import Activity, Driver, Rule, Scenario
from .timeline import Issue


DAY = timedelta(days=1)
MICROSECOND = timedelta(microseconds=1)
MINUTE_US = 60_000_000


def period_start(scenario: Scenario, rule: Rule) -> datetime:
    if rule.period == "calendar_year":
        return scenario.start.replace(month=1, day=1)
    if rule.period == "calendar_month":
        return scenario.start.replace(day=1)
    return scenario.start - (rule.days - 1) * DAY


def clipped(activity: Activity, start: datetime, end: datetime) -> tuple[datetime, datetime] | None:
    lower, upper = max(activity.start, start), min(activity.end, end)
    return (lower, upper) if lower < upper else None


def duty_bounds(activities: tuple[Activity, ...], start: datetime, end: datetime) -> tuple[int, int] | None:
    bounds = [window for item in activities if item.kind not in {"break", "rest"}
              and (window := clipped(item, start, end)) is not None]
    if not bounds:
        return None
    return (min(window[0] for window in bounds) - start) // MICROSECOND, (max(window[1] for window in bounds) - start) // MICROSECOND


def consumption(activities: tuple[Activity, ...], start: datetime, end: datetime, metric: str) -> int:
    if metric == "duty":
        result = 0
        while start < end:
            following = min(start + DAY, end)
            bounds = duty_bounds(activities, start, following)
            if bounds:
                result += bounds[1] - bounds[0]
            start = following
        return result
    return sum((window[1] - window[0]) // MICROSECOND
               for item in activities if (item.kind == "drive" if metric == "drive" else item.kind not in {"break", "rest"})
               and (window := clipped(item, start, end)) is not None)


def rule_issues(scenario: Scenario, driver: Driver, activities: tuple[Activity, ...]) -> tuple[list[Issue], list[tuple[str, Issue]]]:
    operations = []
    legal = []
    for rule in scenario.rulebook.rules:
        if not rule.applies(scenario.day, driver.id):
            continue
        subjects = (driver.id, rule.id)
        if rule.implementation == "unsupported":
            item = Issue("RULE_UNSUPPORTED", subjects, f"{rule.label}の検証に未対応です。", True)
            if rule.category == "law":
                legal.append(("UNSUPPORTED", item))
            else:
                operations.append(item)
            continue
        start = period_start(scenario, rule)
        incomplete_history = start < scenario.start and (driver.history_since is None or driver.history_since > start)
        incomplete_citation = rule.category == "law" and (
            not rule.clause or not rule.authority or not rule.checked_on or rule.checked_on > scenario.day or not rule.in_force_from)
        if rule.implementation == "unconfirmed" or incomplete_history or incomplete_citation:
            item = Issue("RULE_EVIDENCE", subjects, f"{rule.label}の適用条件または集計期間の勤務実績が不足しています。", True)
            if rule.category == "law":
                legal.append(("UNKNOWN", item))
            else:
                operations.append(item)
        if rule.implementation != "implemented":
            continue
        assert rule.metric is not None and rule.maximum_minutes is not None  # Rule.check_limit guarantees both for implemented rules
        used = consumption(activities, start, scenario.end, rule.metric)
        if used > rule.maximum_minutes * MINUTE_US:
            value = used / MINUTE_US
            item = Issue("DUTY_LIMIT", subjects, f"{driver.id}の{rule.label}は {value:g}分で、上限 {rule.maximum_minutes}分を超えます。")
            operations.append(item)
            if rule.category == "law":
                legal.append(("NON_COMPLIANT", item))
    return operations, legal


def legal_result(scenario: Scenario, issues: list[tuple[str, Issue]], drivers: set[str], verified: bool) -> dict:
    statuses = {status for status, _ in issues}
    review = scenario.rulebook.scope_review
    applicable = [rule for rule in scenario.rulebook.rules if rule.category == "law"
                  and any(rule.applies(scenario.day, driver) for driver in drivers)]
    reasons = [item for _, item in issues]
    if scenario.data_kind == "synthetic":
        reasons.append(Issue("SYNTHETIC", (), "合成データでの試算です。法令適合は未判定です。", True))
        status = "UNKNOWN"
    else:
        has_coverage = bool(drivers) and all(any(rule.applies(scenario.day, driver) for rule in applicable) for driver in drivers)
        reviewed = verified and has_coverage and review is not None and review.confirmed(scenario.day)
        if not reviewed:
            statuses.add("UNKNOWN")
            reasons.append(Issue("RULE_SCOPE", (), "法令の適用範囲または確認済みの証拠が不足しています。", True))
        status = next((code for code in ("NON_COMPLIANT", "UNSUPPORTED", "UNKNOWN") if code in statuses), "COMPLIANT")
    return {"status": status, "rulebook_version": scenario.rulebook.version,
            "rule_ids": [rule.id for rule in scenario.rulebook.rules if any(rule.applies(scenario.day, driver) for driver in drivers)],
            "scope": review.reference if review else None,
            "issues": [item.record() for item in reasons]}
