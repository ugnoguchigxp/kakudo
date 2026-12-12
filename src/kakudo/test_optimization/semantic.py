"""Optional local Ruri suggestions, independent of execution-plan selection."""

import re

from kakudo.integration.retrieval import ModelUnavailableError, RuriProvider


def suggest(query, tests, impacted, provider=None):
    if not isinstance(query, str) or not query.strip() or len(query) > 400:
        raise ValueError("Semantic query must be 1 to 400 characters")
    token = re.compile(r"[^\W_]+")
    wanted = set(token.findall(query.casefold()))
    texts = {}
    for id, meta in tests.items():
        names = ", ".join(meta.get("calls", [])[:20])
        assertions = ", ".join(item["kind"] for item in meta.get("assertions", [])[:12])
        evidence = meta["evidence"]
        contexts = ", ".join(symbol["symbol"] for symbol in evidence["source_symbols"][:16])
        texts[id] = f"{id}\n{names}\n{assertions}\n{contexts}"
    ids = sorted(texts, key=lambda id: (-len(wanted & set(token.findall(texts[id].casefold()))), id not in impacted, id))[:256]
    if not ids:
        return {"status": "no_tests", "suggestions": []}
    try:
        model = provider if provider is not None else RuriProvider(local_files_only=True)
    except ModelUnavailableError:
        return {"status": "model_unavailable", "suggestions": []}
    docs = model.encode([texts[id] for id in ids], role="document")
    vector = model.encode([query], role="query")[0]
    scores = dict(zip(ids, map(float, docs @ vector), strict=True))
    short = sorted(ids, key=lambda id: (-scores[id], id))[:20]
    reranked = model.predict([(query, texts[id]) for id in short])
    entries = [{"test_id": id, "embedding_score": scores[id], "reranker_score": score}
               for id, score in sorted(zip(short, reranked, strict=True), key=lambda pair: (-pair[1], pair[0]))]
    return {"status": "candidate_only", "model": model.metadata(), "scored_tests": len(ids), "suggestions": entries}
