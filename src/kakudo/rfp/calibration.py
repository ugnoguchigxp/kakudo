"""Freeze decisions with their forecasts and validate calendar-time corrections on later cases."""

from collections import Counter
from datetime import UTC, date, datetime, time
from math import ceil
from statistics import mean

from kakudo.project_store import canonical

from .contracts import RecordedAdoption
from .store import CaseError, stamp


def record_delivery(store, case_id, state, request, when):
    for adoption in request.adoptions:
        if adoption.proposal_id in state.adoptions:
            raise CaseError("decision_already_recorded", proposal_id=adoption.proposal_id)
        proposal = store.record(case_id, adoption.proposal_id, "rfp_proposal")
        recorded = datetime.fromisoformat(proposal.get("recorded_at", proposal["as_of"]))
        if not recorded <= adoption.decided_at <= when:
            raise CaseError("invalid_adoption_time", proposal_id=adoption.proposal_id)
        choice = next((row for row in proposal["options"] if row["id"] == adoption.option_id), None)
        if choice is None:
            raise CaseError("adoption_option_not_in_proposal", option_id=adoption.option_id)
        quote = choice["schedule_quote"]
        estimates = quote["estimates"] if quote else []
        if adoption.estimate_execution_id is not None:
            estimates = [row for row in estimates if row["execution_id"] == adoption.estimate_execution_id]
            if not estimates:
                raise CaseError("estimate_not_in_adopted_option", option_id=adoption.option_id)
        if len(estimates) > 1:
            raise CaseError("select_adopted_estimate", option_id=adoption.option_id)
        forecast = None
        if estimates:
            review_at = proposal.get("progress_review_at")
            forecast = {**estimates[0], "case_version_id": proposal["case_version_id"],
                        "engine_version": proposal["engine_version"], "as_of": proposal["as_of"],
                        "eligible": (quote["status"] == "evidence_backed" and proposal.get("promotion") == "current"
                                     and not _closed(proposal.get("next_change"), adoption.decided_at)
                                     and (review_at is None or adoption.decided_at < datetime.fromisoformat(review_at)))}
        state.adoptions[adoption.proposal_id] = RecordedAdoption(
            **adoption.model_dump(), recorded_at=when, forecast=forecast,
        )
    seen = set()
    for actual in request.actuals:
        if actual.proposal_id in seen:
            raise CaseError("duplicate_case_entry", proposal_id=actual.proposal_id)
        seen.add(actual.proposal_id)
        adoption = state.adoptions.get(actual.proposal_id)
        previous = state.actuals.get(actual.proposal_id)
        if adoption is None:
            raise CaseError("delivery_requires_adoption", proposal_id=actual.proposal_id)
        if (not adoption.decided_at <= actual.observed_at <= when
                or actual.accepted_at and actual.accepted_at < adoption.decided_at
                or previous and (actual.observed_at < previous.observed_at or actual.kind != previous.kind)):
            raise CaseError("invalid_delivery_observation_time", proposal_id=actual.proposal_id)
        state.actuals[actual.proposal_id] = actual


def _closed(boundary: dict | None, when: datetime) -> bool:
    if boundary is None:
        return False
    at = datetime.fromisoformat(boundary["at"])
    return when > at if boundary["inclusive"] else when >= at


def _wait_days(waits):
    intervals = sorted((wait.started_at, wait.ended_at) for wait in waits)
    seconds = 0
    if intervals:
        end = intervals[0][0]
        for first, last in intervals:
            seconds += max(0, (last - max(first, end)).total_seconds())
            end = max(end, last)
    return seconds / 86400


def _sample(state, spec, engine_version):
    eligible = [item for item in state.adoptions.values()
                if item.forecast and item.forecast.get("cohort") == spec.cohort
                and item.forecast["engine_version"] == engine_version]
    if not eligible:
        return None, "no_matching_forecast"
    decision = min(eligible, key=lambda item: (item.decided_at, item.proposal_id))
    return delivery_sample(decision, state.actuals.get(decision.proposal_id), spec.kind)


def delivery_sample(decision, actual, kind):
    """Pair a frozen forecast with a comparable, observed delivery."""
    forecast = decision.forecast
    if actual is None or actual.status != "accepted":
        return None, actual.status if actual else "outcome_missing"
    if actual.kind != kind:
        return None, "different_data_kind"
    if actual.scope_changed:
        return None, "scope_changed"
    if not forecast or not forecast["eligible"] or decision.recorded_at >= actual.accepted_at:
        return None, "forecast_not_fixed_before_outcome"
    baseline = forecast.get("baseline_calendar_days") or forecast["calendar_days"]
    if any(baseline[key] is None for key in ("p50", "p80")):
        return None, "forecast_range_missing"
    start = datetime.combine(date.fromisoformat(forecast["start_date"]), time(), UTC)
    if actual.accepted_at < start:
        return None, "acceptance_before_planned_start"
    elapsed = (actual.accepted_at - start).total_seconds() / 86400
    wait_by_cause = {cause: _wait_days(wait for wait in actual.waits if wait.cause == cause)
                     for cause in sorted({wait.cause for wait in actual.waits})}
    return {"proposal_id": decision.proposal_id, "decided_at": stamp(decision.decided_at),
            "observed_at": stamp(actual.observed_at), "actual_calendar_days": elapsed,
            "planned_start_date": forecast["start_date"], "started_at": stamp(actual.started_at),
            "accepted_at": stamp(actual.accepted_at),
            "execution_calendar_days": (actual.accepted_at - actual.started_at).total_seconds() / 86400,
            "baseline": baseline, "wait_days_by_cause": wait_by_cause,
            "recorded_wait_days": _wait_days(actual.waits) if actual.waits else None,
            "forecast_wait_cause": forecast.get("dependency_wait_cause"),
            "forecast_wait_days": forecast.get("dependency_wait_days")}, None


def _offset(samples, key, quantile):
    residuals = sorted(row["actual_calendar_days"] - row["baseline"][key] for row in samples)
    return residuals[ceil(len(residuals) * quantile) - 1]


def corrected(estimate, offsets):
    p50 = max(0, estimate["p50"] + offsets["p50"])
    return {"p50": p50, "p80": max(p50, estimate["p80"] + offsets["p80"])}


def _metrics(samples, offsets):
    misses = []
    spans = []
    for row in samples:
        guess = corrected(row["baseline"], offsets)
        misses.append({key: row["actual_calendar_days"] - guess[key] for key in ("p50", "p80")})
        spans.append(guess["p80"] - guess["p50"])
    return {
        "p50_mae_days": mean(abs(row["p50"]) for row in misses),
        "p80_coverage": mean(row["p80"] <= 0 for row in misses),
        "p80_pinball_days": mean(max(0.8 * row["p80"], -0.2 * row["p80"]) for row in misses),
        "p50_to_p80_days": mean(spans),
    }


def _wait_evaluation(samples):
    by_cause = {}
    unclassified = []
    missing = Counter()
    for row in samples:
        forecast = row["forecast_wait_days"]
        if forecast is None:
            continue
        cause = row["forecast_wait_cause"]
        measured = row["wait_days_by_cause"].get(cause) if cause else row["recorded_wait_days"]
        if measured is None:
            missing[cause or "total"] += 1
            continue
        errors = by_cause.setdefault(cause, []) if cause else unclassified
        errors.append(measured - forecast["base"])
    errors = [error for group in by_cause.values() for error in group] + unclassified
    return {"cases": len(errors), "mae_days": mean(abs(error) for error in errors) if errors else None,
            "by_cause": {cause: {"cases": len(values), "mae_days": mean(abs(error) for error in values),
                                  "bias_days": mean(values)}
                         for cause, values in sorted(by_cause.items())}, "missing": dict(missing)}


def validate_calibration(store, case_id, spec, when, engine_version):
    if spec.split_at >= when:
        raise CaseError("calibration_split_must_be_in_past")
    source_ids = {ref.case_id for ref in spec.sources}
    if case_id in source_ids or len(source_ids) != len(spec.sources):
        raise CaseError("calibration_requires_distinct_historical_cases")
    training, evaluation, excluded = [], [], Counter()
    for source in spec.sources:
        record, state = store.version(source.case_id, source.case_version_id)
        available_at = datetime.fromisoformat(record["available_at"])
        if available_at > when:
            raise CaseError("calibration_source_in_future", case_id=source.case_id)
        sample, reason = _sample(state, spec, engine_version)
        if reason:
            excluded[reason] += 1
            continue
        assert sample is not None  # _sample returns a sample whenever it returns no exclusion reason
        if datetime.fromisoformat(sample["decided_at"]) < spec.split_at:
            if available_at >= spec.split_at or datetime.fromisoformat(sample["observed_at"]) >= spec.split_at:
                excluded["outcome_unavailable_before_split"] += 1
                continue
            split = training
        else:
            split = evaluation
        split.append({**source.model_dump(mode="json"), **sample})

    report = {"cohort": spec.cohort, "kind": spec.kind, "engine_version": engine_version, "evaluated_at": stamp(when),
              "specification": spec.model_dump(mode="json"), "training": training, "evaluation": evaluation,
              "excluded": dict(excluded), "status": "insufficient_data"}
    report["wait_evaluation"] = _wait_evaluation(evaluation)
    if len(training) >= spec.minimum_training and len(evaluation) >= spec.minimum_evaluation:
        offsets = {"p50": _offset(training, "p50", 0.5), "p80": _offset(training, "p80", 0.8)}
        raw = _metrics(evaluation, {"p50": 0, "p80": 0})
        calibrated = _metrics(evaluation, offsets)
        gap = abs(calibrated["p80_coverage"] - 0.8)
        passed = ((gap <= spec.coverage_tolerance or gap < abs(raw["p80_coverage"] - 0.8))
                  and calibrated["p80_pinball_days"] < raw["p80_pinball_days"]
                  and calibrated["p50_mae_days"] <= spec.p50_max_error_days)
        report.update(status="validated" if passed else "not_validated", offsets=offsets, raw_metrics=raw,
                      calibrated_metrics=calibrated, metric_changes={key: calibrated[key] - raw[key] for key in raw})
    return {**report, "profile_sha256": canonical(report)[1]}
