"""Use the same PoC retrieval and reporting service from CLI and MCP."""

import asyncio
from datetime import UTC, datetime
from functools import partial
import sqlite3
from threading import Lock
from time import perf_counter
from typing import cast

from pydantic import JsonValue

from kakudo.integration.retrieval import ModelUnavailableError, RuriProvider
from kakudo.project_store import data_directory
from kakudo.rfp.store import stamp

from .contracts import PocResult, SearchPoc
from .history import filter_verifications
from .index import read_cases
from .search import rank, search_results
from .statistics import compute_statistics


class PocService:
    def __init__(self, clock=None):
        self.clock = clock or partial(datetime.now, UTC)
        self._model_lock = Lock()
        self._provider = None

    def _hybrid_search(self, rows, request):
        with self._model_lock:
            if self._provider is None:
                cache = data_directory() / "poc-embeddings"
                cache.mkdir(mode=0o700, parents=True, exist_ok=True)
                self._provider = RuriProvider(cache_dir=cache, local_files_only=True)
            ranked = rank(rows, request.query, request.limit, self._provider, compare=request.compare_conditions)
            return ranked, self._provider.metadata()

    def search(self, request):
        now = self.clock()
        at = request.as_of or now
        if at > now:
            return PocResult(status="failed", data={"reason": "as_of_in_future"})
        cases, provenance = read_cases(at, request.filters.case_ids)
        started = perf_counter()
        rows = list(filter_verifications(cases, request.filters))
        mode = "lexical"
        ranked = None
        if request.mode == "hybrid" and rows:
            try:
                ranked, model = self._hybrid_search(rows, request)
                provenance["model"] = model
                mode = "hybrid"
            except (ModelUnavailableError, OSError, RuntimeError, ValueError, sqlite3.Error):
                provenance["fallback"] = "semantic_search_unavailable"
        if ranked is None:
            ranked = rank(rows, request.query, request.limit, compare=request.compare_conditions)
        hits = search_results(rows, ranked, at, request.compare_conditions)
        return PocResult(data={
            "as_of": stamp(at), "mode": mode, "query": request.query, "results": hits,
            "evidence_status": "candidates_found" if hits else "no_matching_records",
        }, provenance={
            **provenance, "cases_considered": len(cases), "records_scored": len(rows),
            "search_ms": round((perf_counter() - started) * 1000, 3),
        })

    def stats(self, request):
        now = self.clock()
        at = request.as_of or now
        if at > now:
            return PocResult(status="failed", data={"reason": "as_of_in_future"})
        started = perf_counter()
        cases, provenance = read_cases(at, request.filters.case_ids)
        groups, excluded = compute_statistics(cases, request)
        return PocResult(data={
            "as_of": stamp(at), "metric": request.metric,
            "filters": request.filters.model_dump(mode="json"), "data_kind": request.filters.data_kind or "actual",
            "from_at": stamp(request.from_at) if request.from_at else None,
            "until_at": stamp(request.until_at) if request.until_at else None,
            "groups": groups, "excluded": cast(JsonValue, excluded),
        }, provenance={
            **provenance, "cases_considered": len(cases),
            "stats_ms": round((perf_counter() - started) * 1000, 3),
        })

    async def call(self, _name, request):
        operation = self.search if isinstance(request, SearchPoc) else self.stats
        return await asyncio.to_thread(operation, request)
