"""Check quality thresholds against estimates or versioned test evidence."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path, PurePosixPath
from xml.etree import ElementTree

from kakudo.mapping.jsonio import decode_json
from kakudo.test_optimization.evidence import MAX_REPORT, load_coverage, load_junit, python_path

from .models import Case, Lines, QualityEstimate, QualityPolicy, utc
from .observations import Approval, Deployment, Effect, Snapshot, TestEvidence, Unit


def _measurement(covered: int, total: int, minimum: int, ready: bool, **details) -> dict:
    if total and ready:
        status = "passed" if covered * 100 >= total * minimum else "below_threshold"
    else:
        status = "pending"
    percent = Decimal(covered) * 100 / total if total else None
    return {"covered": covered, "total": total, "minimum_percent": minimum,
            "percent": percent, "status": status, **details}


def assess(policy: QualityPolicy, estimate: QualityEstimate | None) -> dict:
    """Use the same denominators and thresholds in forecasting and verification."""
    estimate = estimate or QualityEstimate()
    unit_total = sum(policy.unit_files.values())
    covered = estimate.unit.covered if estimate.unit else 0
    unit_ready = estimate.unit is not None and estimate.unit.total == unit_total and estimate.unit_result == "passed"
    layers = {"unit": _measurement(covered, unit_total, 90, unit_ready, suite_result=estimate.unit_result)}
    if estimate.unit_result == "failed":
        layers["unit"]["status"] = "failed"
    missing_required = []
    for layer in ("internal", "external", "e2e"):
        applicability = policy.optional_layers.get(layer)
        if applicability is not None and not applicability.applies:
            layers[layer] = {"status": "inapplicable", "basis": applicability.basis}
            continue
        checks = {check.id: estimate.checks.get(check.id) for check in policy.checks if check.layer == layer}
        ready = layer == "internal" or applicability is not None
        layers[layer] = _measurement(sum(result == "passed" for result in checks.values()), len(checks), 80,
                                     ready and any(result is not None for result in checks.values()), checks=checks)
        missing_required.extend(check.id for check in policy.checks
                                if check.layer == layer and check.required and checks[check.id] != "passed")
    blocking_layers = [key for key, data in layers.items() if data["status"] not in {"passed", "inapplicable"}]
    return {"passed": not (blocking_layers or missing_required), "layers": layers,
            "blocking_layers": blocking_layers, "missing_required": missing_required}


def forecast_quality(policy: QualityPolicy, estimate: QualityEstimate | None, observed: dict | None,
                     retested: set[str], unit_retested: bool) -> dict:
    """Keep known results until the path performs the corresponding tests again."""
    if observed is None:
        return assess(policy, estimate)
    estimate = estimate or QualityEstimate()
    unit = estimate.unit
    unit_result = estimate.unit_result
    measurement = observed["layers"]["unit"]
    if measurement["observed"] and not unit_retested:
        unit = None if measurement["missing_or_mismatched_files"] else Lines(
            covered=measurement["covered"], total=measurement["total"]
        )
        unit_result = measurement["suite_result"]
    checks = dict(estimate.checks)
    for layer in ("internal", "external", "e2e"):
        for key, outcome in observed["layers"][layer].get("checks", {}).items():
            if key not in retested and key in observed["evidence"]["checks"]:
                if outcome is None:
                    checks.pop(key, None)
                else:
                    checks[key] = outcome
    return assess(policy, QualityEstimate(unit=unit, unit_result=unit_result, checks=checks))


class Reports:
    """Read named reports from the input directory or from explicitly supplied bytes."""

    def __init__(self, directory: Path, project_root: Path | PurePosixPath, *, uploaded_files: dict[str, bytes] | None = None):
        self.directory = directory.resolve()
        self.project_root = Path(project_root).resolve() if uploaded_files is None else PurePosixPath(project_root)
        self._uploaded_files = uploaded_files
        self.fingerprints: dict[str, str] = {}
        self._files: dict[str, bytes] = {}
        self._tests: dict[str, list[dict]] = {}

    def read(self, name: str) -> bytes:
        if name in self._files:
            return self._files[name]
        if self._uploaded_files is not None:
            if name not in self._uploaded_files:
                raise ValueError(f"参照ファイル「{name}」を添付してください。")
            content = self._uploaded_files[name]
        else:
            path = (self.directory / name).resolve(strict=True)
            if not path.is_relative_to(self.directory) or not path.is_file():
                raise ValueError(f"Evidence report must be a local file inside the log directory: {name}")
            with path.open("rb") as stream:
                content = stream.read(MAX_REPORT + 1)
        if len(content) > MAX_REPORT:
            raise ValueError(f"Evidence report exceeds the supported file size: {name}")
        self.fingerprints[name] = hashlib.sha256(content).hexdigest()
        self._files[name] = content
        return content

    def coverage_entries(self, name: str) -> dict:
        raw = self.read(name)
        payload = decode_json(raw.decode("utf-8-sig"), name)
        entries = payload.get("files") if isinstance(payload, dict) else None
        if not isinstance(entries, dict):
            raise ValueError(f"{name}: expected Coverage.py file entries.")
        return entries

    def coverage(self, name: str, scope: dict) -> tuple[dict[str, Lines], Lines | None]:
        branch_counts = {}
        selected = {}
        for original, info in self.coverage_entries(name).items():
            path = python_path(original, self.project_root)
            if path not in scope:
                continue
            if not isinstance(info, dict):
                raise ValueError(f"{name}: expected an object with coverage counts for {path}.")
            executed, missing = info.get("executed_lines"), info.get("missing_lines")
            if (path in selected or not _line_list(executed) or not _line_list(missing)
                    or set(executed).intersection(missing)):
                raise ValueError(f"{name}: invalid or duplicate line counts for {path}.")
            selected[path] = {"executed_lines": executed, "missing_lines": missing}
            summary = info.get("summary", {})
            if not isinstance(summary, dict):
                raise ValueError(f"{name}: invalid coverage summary for {path}.")
            if "num_branches" in summary and "covered_branches" in summary:
                branch_counts[path] = Lines(covered=summary["covered_branches"], total=summary["num_branches"])
        aggregate = load_coverage(json.dumps({"files": selected}).encode(), self.project_root)["aggregate"]
        files = {path: Lines(covered=row["executed"], total=row["executed"] + row["missing"])
                 for path, row in aggregate.items() if path in scope}
        branches = None
        if scope and scope.keys() == branch_counts.keys():
            branches = Lines(covered=sum(row.covered for row in branch_counts.values()),
                             total=sum(row.total for row in branch_counts.values()))
        return files, branches

    def _junit(self, name: str) -> list[dict]:
        if name not in self._tests:
            self._tests[name] = load_junit(self.read(name), self.project_root)
        return self._tests[name]

    def unit_result(self, name: str) -> str:
        # The shared importer validates the XML. Its rows may group several cases
        # by file, so the verdict for a whole suite uses the individual XML cases.
        self._junit(name)
        report = ElementTree.fromstring(self.read(name))
        if report.tag not in {"testsuites", "testsuite"}:
            return "skipped"
        suites = [node for node in report.iter() if node.tag in {"testsuites", "testsuite"}]
        if any(int(suite.get("failures", 0)) > 0 or int(suite.get("errors", 0)) > 0 for suite in suites):
            return "failed"
        cases = list(report.iter("testcase"))
        if any(case.find("failure") is not None or case.find("error") is not None for case in cases):
            return "failed"
        if any(int(suite.get("tests")) != sum(1 for _ in suite.iter("testcase"))
               for suite in suites if suite.get("tests") is not None):
            return "skipped"
        if any(case.find("skipped") is None for case in cases):
            return "passed"
        return "skipped"

    def test_result(self, selector) -> str | None:
        rows = self._junit(selector.file)
        if selector.nodeid:
            matches = [row for row in rows if row["nodeid"] == selector.nodeid]
        else:
            matches = [row for row in rows if (row.get("classname"), row.get("name"))
                       == (selector.classname, selector.name)]
        return matches[0]["outcome"] if len(matches) == 1 else None


def _line_list(values) -> bool:
    return (isinstance(values, list) and all(type(line) is int and line > 0 for line in values)
            and len(set(values)) == len(values))


def _matches(policy: QualityPolicy, event) -> bool:
    return event.commit == policy.target_commit and event.catalog_revision == policy.catalog_revision


def _evidence_context(check, event: TestEvidence) -> bool:
    if check.layer == "external" and event.runner == "playwright":
        return event.external_environment == check.environment
    return event.environment == check.environment and (check.layer != "e2e" or event.runner == "playwright")


def observed_quality(policy: QualityPolicy, events: tuple, reports: Reports) -> dict:
    unit_reports = [event for event in reversed(events) if isinstance(event, Unit) and _matches(policy, event)
                    and event.environment == policy.unit_environment]
    unit = unit_reports[0] if unit_reports else None
    mismatched = {}
    if unit is not None:
        exclude = {"id", "source", "at", "known_at"}
        for event in unit_reports[1:]:
            if (event.at, event.available_at) != (unit.at, unit.available_at):
                break
            if event.model_dump(exclude=exclude) != unit.model_dump(exclude=exclude):
                mismatched[unit.id] = "conflicting_unit_reports"
                unit = None
                break
    unit_counts = None
    suite_result = None
    branches = None
    missing_files = list(policy.unit_files)
    unit_evidence = None
    if unit is not None:
        files, branches = reports.coverage(unit.coverage_file, policy.unit_files) if unit.coverage_file else (
            unit.files, unit.branches
        )
        missing_files = sorted(path for path, count in policy.unit_files.items()
                               if path not in files or files[path].total != count)
        if not missing_files:
            unit_counts = Lines(covered=sum(files[path].covered for path in policy.unit_files),
                                total=sum(policy.unit_files.values()))
        suite_result = reports.unit_result(unit.junit_file) if unit.junit_file else unit.result
        unit_evidence = {"observation_id": unit.id, "source": unit.source, "at": unit.at}
    checks = {check.id: check for check in policy.checks}
    outcomes = {}
    ignored = []
    evidence = {}
    latest = {}
    conflicting = set()
    for event in reversed(events):
        if not isinstance(event, TestEvidence):
            continue
        check = checks.get(event.check)
        if check is None or not _matches(policy, event) or not _evidence_context(check, event):
            ignored.append(event.id)
            continue
        seen = latest.get(check.id)
        if seen and (seen.at, seen.available_at) != (event.at, event.available_at):
            continue
        latest.setdefault(check.id, event)
        evidence.setdefault(check.id, {"observation_id": event.id, "source": event.source, "at": event.at})
        result = reports.test_result(event.junit) if event.junit else event.result
        if result is None:
            mismatched[event.id] = "junit_case_missing_or_ambiguous"
        elif result == "passed" and not check.assertions <= event.assertions:
            mismatched[event.id] = "missing_assertions"
            result = None
        if seen and outcomes.get(check.id) != result:
            conflicting.add(check.id)
            mismatched.setdefault(seen.id, "conflicting_test_results")
            mismatched[event.id] = "conflicting_test_results"
        if check.id in conflicting:
            outcomes.pop(check.id, None)
        elif result is not None:
            outcomes[check.id] = result
    quality = assess(policy, QualityEstimate(unit=unit_counts, unit_result=suite_result, checks=outcomes))
    quality["layers"]["unit"].update(observed=bool(unit_reports), missing_or_mismatched_files=missing_files, branches=(
        branches.model_dump() if branches is not None else None
    ))
    return {**quality, "evidence": {"unit": unit_evidence, "checks": evidence},
            "ignored_test_observations": sorted(ignored), "unusable_results": mismatched}


def verify(case: Case, snapshot: Snapshot, reports: Reports) -> dict:
    policy = case.quality
    quality = observed_quality(policy, snapshot.events, reports)
    approvals = [event for event in reversed(snapshot.events) if isinstance(event, Approval)
                 and _matches(policy, event) and event.owner == policy.owner]
    approval = approvals[0] if approvals else None
    conflict = approval is not None and any(event.at == approval.at and event.decision != approval.decision
                                            for event in approvals[1:])
    reason = "quality_requirements_pending"
    accepted_at = None
    if quality["passed"]:
        if approval is None:
            reason = "approval_missing"
        elif conflict:
            reason = "approval_conflict"
        elif approval.decision != "approved":
            reason = "approval_rejected"
        else:
            before_approval = tuple(event for event in snapshot.events if event.available_at <= approval.at)
            if approval.at >= case.start_at and observed_quality(policy, before_approval, reports)["passed"]:
                accepted_at, reason = approval.at, None
            else:
                reason = "quality_evidence_missing_at_approval"
    return {"status": "accepted" if accepted_at else "pending", "accepted_at": accepted_at, "reason": reason,
            "recorded_cost_yen": snapshot.spent,
            "quality": quality, "approval": approval.model_dump() if approval and not conflict else None,
            "effect": effect_window(case, snapshot, accepted_at)}


def effect_window(case: Case, snapshot: Snapshot, accepted_at: datetime | None) -> dict | None:
    plan = case.effect
    if plan is None:
        return None
    deployment = next((event for event in reversed(snapshot.events) if isinstance(event, Deployment)
                       and event.commit == case.quality.target_commit), None)
    planned = max(filter(None, (plan.deployment_at, accepted_at)))
    start = deployment.at if deployment else planned
    until = utc(start) + timedelta(days=plan.observation_days or 0)
    dates = [until]
    if plan.samples:
        sample_period = utc(plan.expected_samples_at) - utc(plan.deployment_at) if plan.expected_samples_at else None
        dates.append(utc(start) + sample_period if sample_period is not None else None)
    judge_at = max(dates).astimezone(start.tzinfo) if None not in dates else None
    observation = next((event for event in reversed(snapshot.events) if isinstance(event, Effect)
                        and event.commit == case.quality.target_commit and event.at >= until), None)
    valid = deployment and observation and (not plan.samples or (observation.samples or 0) >= plan.samples)
    return {"deployment_at": start, "deployment_observed": deployment is not None,
            "judgment_estimate_at": judge_at, "required_samples": plan.samples,
            "metric": plan.metric, "comparison": plan.comparison, "decision_rule": plan.decision_rule,
            "observed_decision": observation.model_dump() if valid else None}
