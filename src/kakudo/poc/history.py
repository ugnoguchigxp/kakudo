"""Resolve the relationships between cases, executions, decisions, and outcomes."""

from dataclasses import dataclass
from datetime import datetime

from kakudo.rfp.evidence import measurement_number

from .index import CaseHistory, Record


def condition_value(condition):
    value = condition["value"]
    return (type(value) is bool, value, condition["unit"], condition.get("operator"))


def condition_map(conditions):
    return {condition["name"]: condition_value(condition) for condition in conditions}


def source_current(case, citation):
    id_ = citation["document_version_id"]
    return id_ in case.documents and id_ in case.current.data["active_documents"]


def has_production_measurement(observation):
    return observation["status"] == "observed" and observation["source_verified"]


@dataclass
class Verification:
    case: CaseHistory
    version: Record
    check: dict
    execution: Record | None

    @property
    def context(self):
        return self.check["context"]

    @property
    def conditions(self):
        conditions = {item["name"]: item for item in self.context.get("conditions", [])}
        if self.execution:
            conditions.update({item["name"]: item for item in self.execution.data["conditions"]})
        return list(conditions.values())

    @property
    def environment(self):
        if self.check["operation"] == "virtual_if":
            return "simulation"
        return self.context.get("environment")

    @property
    def data_kind(self):
        return self.context.get("data_kind") or ("synthetic" if self.check["operation"] == "virtual_if" else None)

    @property
    def method(self):
        return self.context.get("method") or self.check["operation"]

    @property
    def evidence_kind(self):
        return self.execution.data["kind"] if self.execution else None

    @property
    def verdict(self):
        return self.execution.data["verdict"] if self.execution else None

    @property
    def criterion(self):
        return self.context.get("criterion")

    @property
    def period_seconds(self):
        start, end = self.context.get("period_start"), self.context.get("period_end")
        return (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds() if start and end else None

    @property
    def measured_value(self):
        if self.execution is None or self.criterion is None:
            return None
        measured = self.execution.data["measured"]
        if isinstance(measured, dict) and not {"value", "unit"} <= measured.keys():
            measured = measured.get(self.criterion["metric"])
        return measurement_number(measured, self.criterion["unit"])

    @property
    def available_at(self):
        return self.execution.available_at if self.execution else self.version.available_at

    @property
    def document_ids(self):
        ids = [source["document_version_id"] for source in self.check["citations"]]
        if self.execution:
            ids.extend(self.execution.data["documents"])
        return list(dict.fromkeys(ids))

    @property
    def sources_current(self):
        active = self.case.documents.intersection(self.case.current.data["active_documents"])
        return set(self.document_ids) <= active

    @property
    def execution_id(self):
        return self.execution.id if self.execution else None

    @property
    def production(self):
        if not self.execution:
            return []
        return [row for row in self.case.current.data["production"].values()
                if row["execution_id"] == self.execution_id and source_current(self.case, row["citation"])]

    @property
    def decisions(self):
        if not self.execution:
            return []
        return [row for row in self.case.current.data["decisions"].values()
                if self.execution_id in row["execution_ids"] and source_current(self.case, row["citation"])]

    def reference(self):
        return {"case_id": self.case.id, "case_version_id": self.version.id, "check_id": self.check["check_id"],
                "execution_id": self.execution_id}

    def matching_adoptions(self):
        for adoption in self.case.current.data["adoptions"].values():
            proposal = self.case.proposals.get(adoption["proposal_id"])
            if (self.execution_id and proposal and self.execution_id in proposal.data["executions"]
                    and adoption["option_id"] == self.check["option_id"]
                    and source_current(self.case, adoption["citation"])):
                yield adoption

    def valid_at(self, at):
        boundary = self.check["valid_until"]
        if boundary is None:
            return True
        cutoff = datetime.fromisoformat(boundary["at"])
        return at <= cutoff if boundary["inclusive"] else at < cutoff


def verifications(case):
    current_checks_with_results = set()
    inherited = set(case.current.data["inherited_executions"])
    for execution in case.executions.values():
        version = case.versions.get(execution.data["case_version_id"])
        if version is None:
            continue
        check = version.data["checks"].get(execution.data["check_id"])
        if check is not None:
            if version.id == case.current.id or execution.id in inherited:
                current_checks_with_results.add(check["check_id"])
            yield Verification(case, version, check, execution)
    for id_, check in case.current.data["checks"].items():
        if id_ not in current_checks_with_results:
            yield Verification(case, case.current, check, None)


def filter_verifications(cases, filters):
    requested_conditions = condition_map(item.model_dump(mode="json") for item in filters.conditions)
    for case in cases:
        for row in verifications(case):
            attributes = {
                "method": row.method, "data_kind": row.data_kind, "environment": row.environment,
                "evidence_kind": row.evidence_kind, "verdict": row.verdict, "metric": (row.criterion or {}).get("metric"),
            }
            if any(getattr(filters, name) is not None and value != getattr(filters, name)
                   for name, value in attributes.items()):
                continue
            if requested_conditions and not requested_conditions.items() <= condition_map(row.conditions).items():
                continue
            if filters.production_observed is not None:
                observed = any(has_production_measurement(item) for item in row.production)
                if observed != filters.production_observed:
                    continue
            yield row


def compare_conditions(conditions, requested):
    values = condition_map(conditions)
    comparison = {"matching": [], "different": [], "unknown": []}
    for item in requested:
        raw = item.model_dump(mode="json")
        name = item.name
        if name not in values:
            comparison["unknown"].append(raw)
        elif values[name] == condition_value(raw):
            comparison["matching"].append(raw)
        else:
            comparison["different"].append({"requested": raw, "recorded": next(
                value for value in conditions if value["name"] == name
            )})
    return comparison
