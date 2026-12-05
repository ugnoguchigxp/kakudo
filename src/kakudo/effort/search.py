"""Rank previously available project or work-package records with the existing Ruri providers."""

from __future__ import annotations

import math
import unicodedata
from datetime import date
from typing import Any

from kakudo.integration.retrieval import BM25Index, DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL, RuriProvider


def _normalized(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _rank(scores: dict[str, float], *, positives_only: bool = False) -> dict[str, int]:
    return {key: rank for rank, key in enumerate(
        sorted((key for key in scores if not positives_only or scores[key] > 0),
               key=lambda key: (-scores[key], key)), 1)}


def _similarity(query: dict, row: dict) -> dict[str, float]:
    categorical = ["family", "stack", "novelty", "complexity", "quality", "team", "experience", "ai", "reuse"]
    scores = {key: float(row.get(key) == query[key]) for key in categorical if query.get(key)}
    scores["size"] = min(query["size"], row["size"]) / max(query["size"], row["size"], 1)
    dependencies = set(query.get("dependencies", []))
    other = set(row.get("dependencies", []))
    scores["dependencies"] = len(dependencies & other) / max(1, len(dependencies | other)) if dependencies or other else 1
    query_constraints = set(query.get("nonfunctional", "").split())
    row_constraints = set(row.get("nonfunctional", "").split())
    scores["nonfunctional"] = len(query_constraints & row_constraints) / max(1, len(query_constraints | row_constraints))
    age_years = (date.fromisoformat(query["asOf"]) - date.fromisoformat(row["availableAt"])).days / 365.25
    scores["recency"] = 1 / (1 + age_years)
    if query.get("stage"):
        scores["stage"] = float(row.get("stage") == query["stage"])
    return scores


def _document(row: dict) -> str:
    return " / ".join(filter(None, (row["text"], row.get("stack"), row.get("quality"), row.get("nonfunctional"))))


def hybrid_search(queries: list[dict], records: list[dict], provider: RuriProvider | None, *, limit: int = 5) -> dict[str, Any]:
    """Reciprocal rank fusion and structural checks. Returned rank is unrelated to project success."""
    if len({row["id"] for row in records}) != len(records):
        raise ValueError("Historical record IDs must be unique")
    if len({query["id"] for query in queries}) != len(queries) or not 1 <= limit <= 20:
        raise ValueError("Query IDs must be unique and limit must be in 1–20")
    query_vectors, document_vectors = {}, {}
    if provider and queries and records:
        # Do not present any future record, even as an embedding input, unless at least one query can see it.
        cutoff = max(date.fromisoformat(query["asOf"]) for query in queries)
        visible = [row for row in records if date.fromisoformat(row["availableAt"]) < cutoff]
        if visible:
            query_texts = list(dict.fromkeys(_document(row) for row in queries))
            docs = list(dict.fromkeys(_document(row) for row in visible))
            query_vectors = dict(zip(query_texts, provider.encode(query_texts, role="query"), strict=True))
            document_vectors = dict(zip(docs, provider.encode(docs, role="document"), strict=True))
    results = {}
    for query in queries:
        ranked = _search_one(query, records, provider, query_vectors, document_vectors, limit)
        results[query["id"]] = {"queryId": query["queryId"], "level": query["level"], "results": ranked}
    status = provider.metadata() if provider else {
        "mode": "lexical-structured", "embedding_model": DEFAULT_EMBEDDING_MODEL,
        "reranker_model": DEFAULT_RERANKER_MODEL,
    }
    return {"status": status, "queries": results}


def _search_one(query, records, provider, query_vectors, document_vectors, limit):
    cutoff = date.fromisoformat(query["asOf"])
    candidates = [row for row in records if row["level"] == query["level"]
                  and date.fromisoformat(row["availableAt"]) < cutoff and row["size"] > 0]
    if not candidates:
        return []
    documents = [_document(row) for row in candidates]
    ids = [row["id"] for row in candidates]
    bm25 = BM25Index(ids, documents).score_all(_document(query))
    embedding = {}
    if provider:
        query_vector = query_vectors[_document(query)]
        embedding = {key: float(query_vector @ document_vectors[doc]) for key, doc in zip(ids, documents, strict=True)}
    exact = {row["id"]: float(_normalized(row["text"]) == _normalized(query["text"])) for row in candidates}
    structured = {row["id"]: _similarity(query, row) for row in candidates}
    structural = {key: sum(scores.values()) / len(scores) for key, scores in structured.items()}
    ranks = [_rank(bm25, positives_only=True), _rank(embedding), _rank(exact, positives_only=True), _rank(structural)]
    rrf = {key: sum(1 / (30 + rank[key]) for rank in ranks if key in rank) for key in ids}
    shortlist_ids = sorted(ids, key=lambda key: (-rrf[key], key))[: max(limit * 2, 7)]
    by_id = {row["id"]: row for row in candidates}
    reranked = {}
    if provider:
        pairs = [(_document(query), _document(by_id[key])) for key in shortlist_ids]
        reranked = dict(zip(shortlist_ids, provider.predict(pairs), strict=True))
    if any(not math.isfinite(value) for value in [*embedding.values(), *reranked.values()]):
        raise ValueError("Non-finite semantic retrieval score")
    final_rank = _rank(reranked)
    selected = sorted(shortlist_ids, key=lambda key: (
        -(rrf[key] + (1 / (30 + final_rank[key]) if key in final_rank else 0)), key))[:limit]
    return [{
        "id": key, "text": by_id[key]["text"], "availableAt": by_id[key]["availableAt"], "synthetic": by_id[key].get("synthetic", False),
        "effort": by_id[key]["effort"], "size": by_id[key]["size"], "unit": by_id[key]["unit"], "stage": by_id[key].get("stage"),
        "compatible": all(by_id[key].get(name) == query.get(name) for name in ("unit", "quality", "ai"))
        and (not query.get("stage") or by_id[key].get("stage") == query["stage"]) and bool(by_id[key].get("completed")),
        "exact": bool(exact[key]), "bm25": bm25[key], "embedding": round(embedding[key], 6) if key in embedding else None,
        "reranker": reranked.get(key), "structured": structured[key],
    } for key in selected]
