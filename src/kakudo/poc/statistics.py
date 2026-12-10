"""Produce statistics from comparable cases, independently of search rank."""

from collections import Counter, defaultdict
from datetime import datetime
from math import ceil

from kakudo.project_store import canonical
from kakudo.rfp.calibration import delivery_sample
from kakudo.rfp.contracts import DeliveryActual, PocCriterion, RecordedAdoption

from .history import condition_map, filter_verifications, has_production_measurement, source_current, verifications


def _within_period(value, request):
    at = datetime.fromisoformat(value)
    return (request.from_at is None or request.from_at <= at) and (request.until_at is None or at < request.until_at)


def _distribution(values):
    ordered = sorted(values)
    def percentile(q):
        return ordered[ceil(len(ordered) * q) - 1] if ordered else None
    return {"n": len(ordered), "p50": percentile(.5), "p80": percentile(.8),
            "min": ordered[0] if ordered else None, "max": ordered[-1] if ordered else None}


def _scope(row):
    conditions = []
    for item in row.conditions:
        value = item["value"]
        conditions.append({**item, "value": int(value)} if isinstance(value, float) and value.is_integer() else item)
    return {"method": row.method, "conditions": sorted(conditions, key=lambda item: item["name"]),
            "environment": row.environment, "evidence_kind": row.evidence_kind, "data_kind": row.data_kind,
            "criterion": row.criterion, "measurement_period_seconds": row.period_seconds, "purpose": row.check["purpose"]}


def _group(rows):
    groups = {}
    for row in rows:
        scope = _scope(row)
        key = canonical(scope)[1]
        _, cases = groups.setdefault(key, (scope, defaultdict(list)))
        cases[row.case.id].append(row)
    return [groups[key] for key in sorted(groups)]


def _timings(rows):
    results = []
    for scope, cases in _group(rows):
        work, waits, references = [], [], []
        for records in cases.values():
            first = min(records, key=lambda item: item.available_at)
            timing = first.case.current.data["timings"].get(first.execution_id)
            timing = timing if timing and source_current(first.case, timing["citation"]) else None
            if timing and timing["work_seconds"] is not None:
                work.append(timing["work_seconds"])
            if timing and timing["wait_seconds"] is not None:
                waits.append(timing["wait_seconds"])
            decisions = {note["id"]: note for row in records for note in row.decisions}
            references.append({
                **first.reference(), "record_version_id": first.case.current.id,
                "timing": timing, "decisions": list(decisions.values()),
            })
        results.append({
            "scope": scope, "case_count": len(cases), "work_seconds": _distribution(work),
            "wait_seconds": _distribution(waits), "missing_work_count": len(cases) - len(work),
            "missing_wait_count": len(cases) - len(waits),
            "decision_use_count": sum(bool(item["decisions"]) for item in references), "references": references,
        })
    return results


def _choose_production_run(records):
    adopted = [(adoption, row) for row in records for adoption in row.matching_adoptions()]
    if adopted:
        return min(adopted, key=lambda pair: (datetime.fromisoformat(pair[0]["decided_at"]), pair[1].available_at))
    return None, min(records, key=lambda row: row.available_at)


def _production_outcome(row, adoption):
    if adoption is None:
        return "not_adopted", None
    observations = [item for item in row.production if item["proposal_id"] == adoption["proposal_id"]
                    and item["kind"] == row.data_kind]
    measured = [item for item in observations if has_production_measurement(item)]
    comparable = [item for item in measured if item["criterion"] == row.criterion
                  and condition_map(item["conditions"]) == condition_map(row.conditions)
                  and (datetime.fromisoformat(item["period_end"]) - datetime.fromisoformat(
                      item["period_start"])).total_seconds() == row.period_seconds]
    if comparable:
        chosen = max(comparable, key=lambda item: (datetime.fromisoformat(item["observed_at"]), item["id"]))
        passed = PocCriterion.model_validate(row.criterion).accepts(chosen["value"])
        return "passed" if passed else "failed", chosen
    if measured:
        return "conditions_differ", max(measured, key=lambda item: datetime.fromisoformat(item["observed_at"]))
    latest = max(observations, key=lambda item: datetime.fromisoformat(item["observed_at"]), default=None)
    if latest and latest["status"] == "observed":
        return "source_mismatch", latest
    return "untracked", latest


def _production(rows, production_observed):
    results = []
    for scope, cases in _group(rows):
        outcomes = Counter()
        references = []
        for records in cases.values():
            adoption, row = _choose_production_run(records)
            outcome, observation = _production_outcome(row, adoption)
            observed = observation is not None and has_production_measurement(observation)
            if production_observed is not None and production_observed != observed:
                continue
            outcomes[outcome] += 1
            references.append({
                **row.reference(), "record_version_id": row.case.current.id,
                "proposal_id": adoption["proposal_id"] if adoption else None,
                "outcome": outcome, "observation": observation,
            })
        if not references:
            continue
        observed = outcomes["passed"] + outcomes["failed"]
        results.append({
            "scope": scope, "poc_passed": len(references),
            "production_passed": outcomes["passed"], "production_observed": observed,
            "pass_rate": outcomes["passed"] / observed if observed else None,
            "follow_up_rate": observed / len(references),
            "outcomes": dict(outcomes), "references": references,
        })
    return results


def _delivery(cases, request, kind):
    # A condition on a verification limits the adopted proposals that can enter this cohort.
    filters = request.filters
    verification_filters = filters.model_copy(update={"data_kind": None, "production_observed": None})
    eligible = None
    if verification_filters.model_dump(exclude={"case_ids"}, exclude_defaults=True):
        eligible = {adoption["proposal_id"] for row in filter_verifications(cases, verification_filters)
                    for adoption in row.matching_adoptions()}

    groups = defaultdict(list)
    excluded = Counter()
    for case in cases:
        if not case.current.data["adoptions"]:
            continue
        actuals = case.current.data["actuals"]
        evidence_kinds = defaultdict(set)
        for verification in verifications(case):
            if verification.execution is not None and verification.data_kind is not None:
                for adoption in verification.matching_adoptions():
                    evidence_kinds[adoption["proposal_id"]].add(verification.data_kind)
        observed_proposals = set()
        if filters.production_observed is not None:
            observed_proposals = {item["proposal_id"] for item in case.current.data["production"].values()
                                  if item["kind"] == kind and has_production_measurement(item)
                                  and source_current(case, item["citation"])}
        seen = set()
        adoptions = sorted(case.current.data["adoptions"].values(),
                           key=lambda item: (datetime.fromisoformat(item["decided_at"]), item["proposal_id"]))
        for row in adoptions:
            proposal_id = row["proposal_id"]
            if not _within_period(row["decided_at"], request) or eligible is not None and proposal_id not in eligible:
                continue
            if not source_current(case, row["citation"]):
                continue
            actual = actuals.get(proposal_id)
            kinds = {actual["kind"]} if actual else evidence_kinds[proposal_id]
            if kinds != {kind}:
                if not kinds or len(kinds) > 1:
                    excluded["data_kind_unconfirmed"] += 1
                continue
            forecast = row.get("forecast")
            if not forecast or not forecast.get("cohort"):
                excluded["forecast_cohort_missing"] += 1
                continue
            group = forecast["cohort"], forecast["engine_version"]
            if group in seen:
                continue
            seen.add(group)
            if filters.production_observed is not None and (proposal_id in observed_proposals) != filters.production_observed:
                continue
            adopted = RecordedAdoption.model_validate(row)
            if actual and not source_current(case, actual["citation"]):
                sample, reason = None, "source_replaced"
            else:
                observed = DeliveryActual.model_validate(actual) if actual else None
                sample, reason = delivery_sample(adopted, observed, kind)
            if sample is not None:
                sample["adopted_forecast"] = forecast["calendar_days"]
            groups[group].append({"case_id": case.id, "case_version_id": case.current.id,
                                  "proposal_id": proposal_id, "sample": sample, "reason": reason})

    results = []
    for (cohort, revision), references in sorted(groups.items()):
        samples = [row["sample"] for row in references if row["sample"] is not None]
        causes = sorted({cause for sample in samples for cause in sample["wait_days_by_cause"]})
        results.append({
            "scope": {"cohort": cohort, "engine_version": revision, "data_kind": kind},
            "case_count": len(references), "calendar_days": _distribution([s["actual_calendar_days"] for s in samples]),
            "p50_error_days": _distribution([s["actual_calendar_days"] - s["adopted_forecast"]["p50"] for s in samples]),
            "p80_error_days": _distribution([s["actual_calendar_days"] - s["adopted_forecast"]["p80"] for s in samples]),
            "p80_met_count": sum(s["actual_calendar_days"] <= s["adopted_forecast"]["p80"] for s in samples),
            "wait_days_by_cause": {cause: _distribution([s["wait_days_by_cause"][cause] for s in samples
                                                         if cause in s["wait_days_by_cause"]]) for cause in causes},
            "excluded": dict(Counter(row["reason"] for row in references if row["reason"])),
            "references": references,
        })
    return results, dict(excluded)


def compute_statistics(cases, request):
    kind = request.filters.data_kind or "actual"
    if request.metric == "delivery_time":
        return _delivery(cases, request, kind)
    production = request.metric == "production_pass"
    filters = request.filters.model_copy(update={"data_kind": kind})
    if production:
        # Determine which run the case adopted before selecting it by its production outcome.
        filters = filters.model_copy(update={"production_observed": None})
    rows = [row for row in filter_verifications(cases, filters)
            if row.execution and row.verdict != "needs_input" and _within_period(row.available_at, request)]
    excluded = Counter()
    relevant = []
    for row in rows:
        if not row.sources_current:
            excluded["source_replaced"] += 1
        elif production and (row.verdict != "verified" or row.check["purpose"] != "verify"):
            continue
        elif production and row.criterion is None:
            excluded["criterion_missing"] += 1
        elif production and row.environment is None:
            excluded["measurement_environment_missing"] += 1
        elif production and row.period_seconds is None:
            excluded["measurement_period_missing"] += 1
        elif production and (row.measured_value is None
                or not PocCriterion.model_validate(row.criterion).accepts(row.measured_value)):
            excluded["criterion_not_verified"] += 1
        else:
            relevant.append(row)
    result = _production(relevant, request.filters.production_observed) if production else _timings(relevant)
    return result, dict(excluded)
