"""Shared request and response contracts for the PoC CLI and MCP tools."""

from typing import Annotated, Literal

from pydantic import Field, JsonValue, model_validator

from kakudo.mcp.contracts import Contract
from kakudo.rfp.contracts import DataKind, Instant, LocalId, PocConditions, PocEnvironment, RecordId, RfpContract

EvidenceKind = Literal["calculation", "simulation", "observation", "plan"]
Verdict = Literal["verified", "failed", "conditional", "partial", "supporting", "needs_input"]


class PocFilters(Contract):
    case_ids: Annotated[list[RecordId], Field(max_length=256)] = Field(default_factory=list)
    method: LocalId | None = None
    data_kind: DataKind | None = None
    environment: PocEnvironment | None = None
    evidence_kind: EvidenceKind | None = None
    verdict: Verdict | None = None
    metric: LocalId | None = None
    conditions: PocConditions = Field(default_factory=list)
    production_observed: bool | None = None


class SearchPoc(Contract):
    query: Annotated[str, Field(min_length=1, max_length=2000)]
    filters: PocFilters = Field(default_factory=PocFilters)
    compare_conditions: PocConditions = Field(default_factory=list)
    as_of: Instant | None = None
    limit: Annotated[int, Field(ge=1, le=20)] = 5
    mode: Literal["lexical", "hybrid"] = "lexical"


class PocStats(Contract):
    metric: Literal["verification_time", "delivery_time", "production_pass"]
    filters: PocFilters = Field(default_factory=PocFilters)
    as_of: Instant | None = None
    from_at: Instant | None = None
    until_at: Instant | None = None

    @model_validator(mode="after")
    def ordered_period(self):
        if self.from_at is not None and self.until_at is not None and self.from_at >= self.until_at:
            raise ValueError("the start must precede the end of the reporting period")
        return self


class PocResult(RfpContract):
    schemaVersion: Literal["kakudo.mcp.poc.v1"] = "kakudo.mcp.poc.v1"
    status: Literal["complete", "failed"] = "complete"
    data: dict[str, JsonValue]
    provenance: dict[str, JsonValue] = Field(default_factory=dict)
