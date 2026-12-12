"""Transports for optional model proposals."""

from __future__ import annotations

import http.client
import json
import os
import time
from pathlib import Path
from typing import Protocol, runtime_checkable

from .candidates import LLMUsage, MappingCandidate
from .dsl import DslNode
from .retrieval import RetrievalReport
from .schema import FieldSpec, SystemSpec


@runtime_checkable
class LLMProvider(Protocol):
    model_name: str

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        ...


class SnapshotLLMProvider:
    """Replays pre-recorded structured LLM proposals deterministically."""

    def __init__(self, snapshot_path: Path):
        data = json.loads(snapshot_path.read_text(encoding="utf-8"))
        self.model_name: str = data.get("model", "snapshot-llm")
        self.proposals: list[MappingCandidate] = [
            MappingCandidate.model_validate(item) for item in data.get("candidates", [])
        ]
        self.usage = LLMUsage.model_validate(data.get("usage", {"model": self.model_name}))

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        target_ids = {f.field_id for f in target_fields}
        return [c for c in self.proposals if c.target_field_id in target_ids], self.usage


class OpenAILLMProvider:
    """Optional OpenAI structured-JSON candidate proposer (reuses .env key pattern)."""

    def __init__(self, env_file: Path | None = None, model: str = "gpt-4.1-mini"):
        self.model_name = model
        self.env_file = env_file or Path(".env")

    def _api_key(self) -> str:
        for name in ("OPEN_AI_API_KEY", "OPENAI_API_KEY"):
            val = os.environ.get(name, "").strip()
            if val:
                return val
        if self.env_file.is_file():
            try:
                from dotenv import dotenv_values
            except ImportError as exc:
                raise RuntimeError("Install python-dotenv to read .env for OpenAILLMProvider") from exc
            vals = dotenv_values(self.env_file, interpolate=False, verbose=False)
            for name in ("OPEN_AI_API_KEY", "OPENAI_API_KEY"):
                val = (vals.get(name) or "").strip()
                if val:
                    return val
        raise RuntimeError("OPENAI_API_KEY / OPEN_AI_API_KEY not configured")

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        src_idx = source_system.field_index()
        prompt_items = []
        for tf in target_fields:
            top = retrieval.candidates_by_target.get(tf.field_id, [])[:5]
            prompt_items.append({
                "target": {"id": tf.field_id, "desc": tf.ja_definition, "type": tf.data_type, "unit": tf.unit},
                "candidates": [
                    {
                        "id": c.source_field_id,
                        "desc": src_idx[c.source_field_id].ja_definition if c.source_field_id in src_idx else "",
                        "type": src_idx[c.source_field_id].data_type if c.source_field_id in src_idx else "",
                        "unit": src_idx[c.source_field_id].unit if c.source_field_id in src_idx else None,
                    }
                    for c in top
                ],
            })
        body = json.dumps({
            "model": self.model_name,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "Return JSON with key 'proposals': list of {target_field_id, source_field_ids, pattern, "
                        "rationale, requires_confirmation, question_text}. Never invent defaults or hidden rules."
                    ),
                },
                {"role": "user", "content": json.dumps(prompt_items, ensure_ascii=False)},
            ],
        }, ensure_ascii=False).encode("utf-8")
        t0 = time.perf_counter()
        conn = http.client.HTTPSConnection("api.openai.com", timeout=60)
        try:
            conn.request("POST", "/v1/chat/completions", body=body, headers={
                "Authorization": f"Bearer {self._api_key()}",
                "Content-Type": "application/json",
            })
            resp = conn.getresponse()
            if resp.status != 200:
                raise RuntimeError(f"OpenAI API returned HTTP {resp.status}")
            payload = json.loads(resp.read())
        finally:
            conn.close()
        elapsed = round((time.perf_counter() - t0) * 1000.0, 3)
        usage_raw = payload.get("usage", {})
        tin = int(usage_raw.get("prompt_tokens", 0))
        tout = int(usage_raw.get("completion_tokens", 0))
        usage = LLMUsage(
            tokens_in=tin,
            tokens_out=tout,
            cost_usd=round((tin * 0.4 + tout * 1.6) / 1_000_000, 6),
            latency_ms=elapsed,
            model=self.model_name,
        )
        content = json.loads(payload["choices"][0]["message"]["content"])
        out: list[MappingCandidate] = []
        for idx, item in enumerate(content.get("proposals", [])):
            srcs = item.get("source_field_ids", [])
            if not srcs:
                continue
            out.append(
                MappingCandidate(
                    candidate_id=f"llm:{idx:03d}",
                    target_field_id=item["target_field_id"],
                    source_field_ids=srcs,
                    pattern=item.get("pattern", "1:1"),
                    dsl=DslNode(op="Copy", field_id=srcs[0]),
                    semantic_score=7500,
                    requires_confirmation=bool(item.get("requires_confirmation", False)),
                    question_text=item.get("question_text"),
                    certainty="llm_inferred",
                    rationale=item.get("rationale", "LLM提案"),
                    proposed_by=self.model_name,
                )
            )
        return out, usage
