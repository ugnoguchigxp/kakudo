"""Rank verification records and return the evidence that can be read for each hit."""

from collections import defaultdict
from math import isfinite
import re
import unicodedata

from kakudo.integration.retrieval import BM25Index

from .history import compare_conditions, condition_map, has_production_measurement


def _documents(row):
    check = row.check
    context = row.context
    requirements = " ".join(f"{item['id']} {item['statement']}" for item in check["requirements"])
    conditions = " ".join(f"{item['name']}{item.get('operator', '=')}{item['value']} {item['unit'] or ''}"
                          for item in row.conditions)
    first = " ".join(part for part in (check["hypothesis"], context.get("decision_question"), requirements) if part)
    second = " ".join(part for part in (check["option"], context.get("approach"), row.method, conditions) if part)
    results = [row.verdict, row.execution.data["result"]] if row.execution else ["検証計画"]
    results.extend(f"{item['status']} {item['reason']} {item.get('change') or ''}" for item in row.decisions)
    results.extend(f"本番観測 {item['criterion']['metric']} {item['value']} {item['criterion']['unit']}"
                   for item in row.production if has_production_measurement(item))
    return [first[:1000], second[:1000], " ".join(results)[:1000]]


def _identifiers(row):
    check = row.check
    return {value.casefold() for value in (
        row.case.id, row.execution_id, check["check_id"], check["hypothesis_id"], check["option_id"],
        *(item["id"] for item in check["requirements"]),
    ) if value}


def _ranks(scores):
    return {key: position for position, key in enumerate(sorted(scores, key=lambda key: (-scores[key], key)), 1)}


def _group_key(row):
    check = row.check
    return (row.case.id, check["check_id"], check["option_id"], check["hypothesis_id"], check["operation"],
            check["purpose"], row.method, tuple(sorted(item["id"] for item in check["requirements"])))


def _best_by_group(rows, scores):
    best = {}
    for index, score in scores.items():
        key = _group_key(rows[index])
        best[key] = max(best.get(key, score), score)
    return best


def rank(rows, query, limit, provider=None, *, compare=()):
    if not rows:
        return []
    normalized = unicodedata.normalize("NFKC", query).casefold()
    words = set(re.findall(r"[a-z0-9_.-]+", normalized))
    exact = {index for index, row in enumerate(rows) if words & _identifiers(row)}
    facets = [_documents(row) for row in rows]
    documents = [document for record in facets for document in record]
    indexes = [str(index) for index in range(len(documents))]
    lexical = list(BM25Index(indexes, documents).score_all(query).values())
    bm25 = {index: score for index in range(len(rows))
            if (score := max(lexical[index * 3:index * 3 + 3])) > 0}
    embedding = {}
    if provider:
        query_vector = provider.encode([query], role="query")[0]
        unique_docs = list(dict.fromkeys(documents))
        vector_scores = dict(zip(unique_docs, provider.encode(unique_docs, role="document") @ query_vector, strict=True))
        embedding = {index: max(float(vector_scores[doc]) for doc in record) for index, record in enumerate(facets)}
        if any(not isfinite(value) for value in embedding.values()):
            raise ValueError("non-finite embedding score")
        embedding = {index: value for index, value in embedding.items() if value > 0}

    grouped = defaultdict(list)
    condition_fit = {}
    for index in exact | bm25.keys() | embedding.keys():
        grouped[_group_key(rows[index])].append(index)
        if compare:
            comparison = compare_conditions(rows[index].conditions, compare)
            condition_fit[index] = len(comparison["matching"]), -len(comparison["different"])
    exact_groups = {_group_key(rows[index]) for index in exact}
    ranks = [_ranks(_best_by_group(rows, scores)) for scores in (bm25, embedding)]
    fusion = {key: sum(1 / (30 + table[key]) for table in ranks if key in table) for key in grouped}

    def variant_order(index):
        matches, agreement = condition_fit.get(index, (0, 0))
        return (index not in exact, -matches, -agreement, -bm25.get(index, 0), -embedding.get(index, 0),
                rows[index].execution is None, -index)

    representatives = {key: min(indices, key=variant_order) for key, indices in grouped.items()}
    if condition_fit:
        fits = {key: condition_fit[index] for key, index in representatives.items() if condition_fit[index][0]}
        fit_ranks = {fit: position for position, fit in enumerate(sorted(set(fits.values()), reverse=True), 1)}
        for key, fit in fits.items():
            fusion[key] += 1 / (30 + fit_ranks[fit])

    def group_order(key):
        return key not in exact_groups, -fusion[key], key

    shortlist = sorted(grouped, key=group_order)[:max(limit * 2, 7)]
    if provider and shortlist:
        pairs = [(query, " / ".join(facets[representatives[key]])) for key in shortlist]
        scores = dict(zip(shortlist, provider.predict(pairs), strict=True))
        if any(not isfinite(value) for value in scores.values()):
            raise ValueError("non-finite reranker score")
        for key, position in _ranks(scores).items():
            fusion[key] += 1 / (30 + position)
        shortlist.sort(key=group_order)
    ranked = []
    for key in shortlist[:limit]:
        index = representatives[key]
        ranked.append({"key": key, "exact": index in exact, "index": index, "bm25": bm25.get(index, 0),
                       "embedding": embedding.get(index)})
    return ranked


def _proposal_uses(row):
    for proposal in reversed(row.case.proposals.values()):
        for option in proposal.data["options"]:
            requirements = option["evidence"].get(row.execution_id)
            if requirements or row.execution_id in option["estimates"]:
                yield {"proposal_id": proposal.id, "case_version_id": proposal.data["case_version_id"],
                       "as_of": proposal.data["as_of"], "option_status": option["status"],
                       "requirement_ids": requirements or [], "estimate": row.execution_id in option["estimates"]}


def _variant(row, at):
    datum = row.execution.data if row.execution else {}
    return {
        **row.reference(), "available_at": row.available_at, "method": row.method,
        "option_id": row.check["option_id"], "hypothesis_id": row.check["hypothesis_id"],
        "evidence_kind": row.evidence_kind, "data_kind": row.data_kind, "environment": row.environment,
        "verdict": row.verdict, "conditions": row.conditions, "criterion": row.criterion,
        "measurement_period_seconds": row.period_seconds, "measured_value": row.measured_value,
        "result": datum.get("result"), "basis_sha256": datum.get("basis_sha256"),
        "engine_version": datum.get("engine_version"),
        "source_documents": row.document_ids, "citations": row.check["citations"],
        "sources_current": row.sources_current, "within_validity": row.valid_at(at),
        "proposal_uses": list(_proposal_uses(row))[:10] if row.execution else [],
        "adoptions": [{key: item[key] for key in ("proposal_id", "option_id", "decided_at", "citation")}
                      for item in row.matching_adoptions()][:10],
        "decisions": row.decisions[:10], "production_observations": row.production[:10],
    }


def _other_executions(row, alternatives, limit):
    def outcome(item):
        return item.verdict, frozenset(condition_map(item.conditions).items())

    seen = {outcome(row)}
    different, repeated = [], []
    for item in alternatives:
        key = outcome(item)
        if key in seen:
            repeated.append(item)
        else:
            seen.add(key)
            different.append(item)
            if len(different) == limit:
                return different
    return different + repeated[:limit - len(different)]


def search_results(rows, ranked, at, comparison):
    groups = defaultdict(list)
    for row in rows:
        groups[_group_key(row)].append(row)
    hits = []
    for match in ranked:
        row = rows[match["index"]]
        alternatives = [item for item in reversed(groups[match["key"]]) if item is not row]
        hits.append({
            "case_name": row.case.name, "hypothesis": row.check["hypothesis"], "option_id": row.check["option_id"],
            "option": row.check["option"], "requirements": row.check["requirements"],
            "approach": row.context.get("approach"), "decision_question": row.context.get("decision_question"),
            "matching": {name: match[name] for name in ("exact", "bm25", "embedding")},
            "condition_comparison": compare_conditions(row.conditions, comparison),
            "verification": _variant(row, at), "other_execution_count": len(alternatives),
            "other_executions": [_variant(item, at) for item in _other_executions(row, alternatives, 4)],
        })
    return hits
