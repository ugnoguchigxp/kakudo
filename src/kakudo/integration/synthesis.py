"""Generate, validate and combine deterministic and model-proposed mapping candidates."""

from __future__ import annotations

from .candidates import LLMUsage as LLMUsage, MappingCandidate as MappingCandidate, MappingPattern as MappingPattern
from .candidates import SynthesisResult as SynthesisResult, validate_candidate
from .dsl import dsl_complexity as dsl_complexity
from .proposal_providers import LLMProvider as LLMProvider, OpenAILLMProvider as OpenAILLMProvider
from .proposal_providers import SnapshotLLMProvider as SnapshotLLMProvider
from .retrieval import RetrievalReport
from .schema import ApiSpec, SystemSpec
from .synthesis_rules import RuleCandidates


class CandidateSynthesizer:
    """Generates typed DSL mapping candidates across all 14 mapping patterns."""

    def __init__(self, llm_provider: LLMProvider | None = None):
        self.llm_provider = llm_provider

    def synthesize(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        source_api: ApiSpec,
        target_api: ApiSpec,
        retrieval: RetrievalReport,
    ) -> SynthesisResult:
        rules = RuleCandidates(source_system, target_system, source_api, target_api, retrieval)
        candidates: list[MappingCandidate] = []
        for field in target_api.request_fields:
            if field.certainty == "unconfirmed":
                rules.unconfirmed(field, candidates)
                continue
            rules.combined(field, candidates)
            rules.aggregate(field, candidates)
            rules.retrieved(field, candidates)
            rules.gap(field, candidates)

        llm_usage = LLMUsage()
        if self.llm_provider is not None:
            llm_props, llm_usage = self.llm_provider.propose(
                source_system, target_system, target_api.request_fields, retrieval
            )
            for prop in llm_props:
                candidates.append(validate_candidate(prop, rules.src_index, rules.tgt_index))

        # Deduplicate by candidate_id deterministically
        deduped: dict[str, MappingCandidate] = {}
        for cand in candidates:
            deduped.setdefault(cand.candidate_id, cand)
        return SynthesisResult(candidates=sorted(deduped.values(), key=lambda c: c.candidate_id), llm_usage=llm_usage)
