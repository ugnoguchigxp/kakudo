"""Optional offline ruri scoring for the candidate retrieval evaluation."""

from __future__ import annotations

import math
import unicodedata
from datetime import datetime, timezone
from importlib.metadata import version

from .models import Experiment, Field, SpecPair
from .problem import build_problem

EMBEDDING_MODEL = "cl-nagoya/ruri-v3-30m"
EMBEDDING_REVISION = "24899e5de370b56d179604a007c0d727bf144504"
RERANKER_MODEL = "cl-nagoya/ruri-v3-reranker-310m"
RERANKER_REVISION = "bb46934ee9ed09f850b9fcff17501b3ef7ddb2b3"
TOP_K = 2
SHORTLIST_K = 4


def field_text(field: Field) -> str:
    label = field.id.replace("_", " ").replace(".", " ")
    return unicodedata.normalize("NFKC", "\n".join(filter(None, [field.description, *field.aliases, label])))


def descending(scores: dict[str, int] | dict[str, float], limit: int) -> list[str]:
    return sorted(scores, key=lambda id_: (-scores[id_], id_))[:limit]


class Ruri:
    def __init__(self) -> None:
        try:
            from sentence_transformers import CrossEncoder, SentenceTransformer  # pyright: ignore[reportMissingImports]
        except ImportError as error:
            raise ValueError("install the ranking-eval extra to capture ruri scores") from error
        options = {
            "device": "cpu", "local_files_only": True, "trust_remote_code": False,
            "model_kwargs": {"use_safetensors": True},
        }
        self.encoder = SentenceTransformer(EMBEDDING_MODEL, revision=EMBEDDING_REVISION, **options)
        self.reranker = CrossEncoder(RERANKER_MODEL, revision=RERANKER_REVISION, **options)
        self.libraries = {name: version(name) for name in ("sentence-transformers", "transformers", "torch", "numpy")}

    def embeddings(self, groups: list[tuple[Field, list[Field]]]) -> list[dict[str, int]]:
        texts = list(dict.fromkeys(field_text(field) for target, sources in groups for field in (target, *sources)))
        vectors = self.encoder.encode(texts, normalize_embeddings=True, show_progress_bar=False)
        by_text = dict(zip(texts, vectors, strict=True))

        def affinity(target: Field, source: Field) -> int:
            cosine = float(by_text[field_text(target)] @ by_text[field_text(source)])
            if not math.isfinite(cosine):
                raise ValueError("nonfinite embedding similarity")
            return round(max(-1.0, min(1.0, cosine)) * 10000)

        return [{field.id: affinity(target, field) for field in sources} for target, sources in groups]

    def rerank(self, groups: list[tuple[Field, list[Field]]]) -> list[dict[str, float]]:
        pairs = [(field_text(target), field_text(source)) for target, sources in groups for source in sources]
        scores = self.reranker.predict(pairs, show_progress_bar=False)
        scores = [float(score) for score in scores]
        if len(scores) != len(pairs) or any(not math.isfinite(score) for score in scores):
            raise ValueError("invalid reranker scores")
        values = iter(scores)
        return [{field.id: round(next(values), 6) for field in sources} for _, sources in groups]

    def score(self, groups: list[tuple[Field, list[Field]]]) -> tuple[list[dict[str, int]], list[dict[str, float]]]:
        affinities = self.embeddings(groups)
        shortlists = []
        for (target, candidates), scores in zip(groups, affinities, strict=True):
            by_id = {field.id: field for field in candidates}
            shortlists.append((target, [by_id[id_] for id_ in descending(scores, SHORTLIST_K)]))
        return affinities, self.rerank(shortlists)


def suggest_references(spec: SpecPair) -> dict:
    """Rank structurally valid references for human review before ledger entry."""
    problem = build_problem(spec, Experiment(reference_pool="compatible"), generate_references=True)
    sources = {field.id: field for field in spec.source}
    grouped: dict[str, list[Field]] = {}
    for candidate in problem.candidates:
        if candidate.id.startswith("ref:"):
            output, = candidate.outputs
            grouped.setdefault(output, []).append(sources[candidate.inputs[0]])
    groups = [(field, grouped[field.id]) for field in spec.target if field.id in grouped]
    rows, libraries = [], {}
    if groups:
        ruri = Ruri()
        embedding, reranker = ruri.score(groups)
        libraries = ruri.libraries
        for (target, _), similarities, scores in zip(groups, embedding, reranker, strict=True):
            rows.extend({"target": target.id, "source": id_, "status": "needs_review",
                         "embedding_score": similarities[id_], "reranker_score": scores[id_]}
                        for id_ in descending(scores, TOP_K))
    return {"problem_id": problem.id, "recorded_on": datetime.now(timezone.utc).date().isoformat(),
            "embedding": {"model": EMBEDDING_MODEL, "revision": EMBEDDING_REVISION},
            "reranker": {"model": RERANKER_MODEL, "revision": RERANKER_REVISION},
            "libraries": libraries, "suggestions": rows}
