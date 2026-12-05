"""Lightweight local HTTP server for interactive semantic-integration re-optimization and fault execution."""

from __future__ import annotations

import argparse
import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from pydantic import ValidationError

from kakudo.integration import (
    CandidateSynthesizer,
    FaultInjector,
    HybridRetriever,
    IntegrationExecutor,
    OptimizationWeights,
    RuriSnapshotProvider,
    VirtualSystemA,
    VirtualSystemB,
    compile_integration_flow,
    load_openapi_system,
    optimize_mapping_cpsat,
)

DEMO = Path(__file__).resolve().parent
SHARED = DEMO.parent / "shared"
SPECS = DEMO / "specs"
SNAPSHOT = DEMO / "benchmark" / "ruri-snapshot.json"

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".yaml": "application/yaml; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
}


MAX_BODY_BYTES = 1_048_576
_CONTEXT_CACHE: dict[str, Any] | None = None


def _get_context() -> dict[str, Any]:
    global _CONTEXT_CACHE
    if _CONTEXT_CACHE is None:
        sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
        sys_b = load_openapi_system(SPECS / "system-b-wms-v1.openapi.yaml", SPECS / "system-b-wms-v1.semantics.yaml")
        source_api = sys_a.get_api("erp_get_order")
        target_api = sys_b.get_api("wms_create_outbound_order")
        api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
        ruri = RuriSnapshotProvider(SNAPSHOT) if SNAPSHOT.is_file() else None
        retriever = HybridRetriever(shortlist_k=15, top_k=8, ruri=ruri)
        read_sources = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
        ret = retriever.retrieve(read_sources, target_api.request_fields, api_index)
        synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
        _CONTEXT_CACHE = {
            "source_api": source_api,
            "target_api": target_api,
            "api_index": api_index,
            "synth": synth,
        }
    return _CONTEXT_CACHE


class DemoHandler(BaseHTTPRequestHandler):
    def _send_json(self, payload: object, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path in {"/", "/index.html"}:
            target = DEMO / "index.html"
        elif path.startswith("/shared/"):
            target = (SHARED / path.removeprefix("/shared/")).resolve()
            if not target.is_relative_to(SHARED.resolve()):
                self.send_error(HTTPStatus.FORBIDDEN)
                return
        else:
            target = (DEMO / path.lstrip("/")).resolve()
            if not target.is_relative_to(DEMO.resolve()):
                self.send_error(HTTPStatus.FORBIDDEN)
                return
        if not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        ctype = CONTENT_TYPES.get(target.suffix, "application/octet-stream")
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        raw_len = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json({"error": "Invalid Content-Length header"}, status=HTTPStatus.BAD_REQUEST)
            return
        if length < 0:
            self._send_json({"error": "Negative Content-Length header"}, status=HTTPStatus.BAD_REQUEST)
            return
        if length > MAX_BODY_BYTES:
            self._send_json({"error": "Request body too large"}, status=HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError as exc:
            self._send_json({"error": f"Invalid JSON payload: {exc.msg}"}, status=HTTPStatus.BAD_REQUEST)
            return
        if not isinstance(body, dict):
            self._send_json({"error": "JSON body must be an object"}, status=HTTPStatus.BAD_REQUEST)
            return

        ctx = _get_context()
        source_api = ctx["source_api"]
        target_api = ctx["target_api"]
        api_index = ctx["api_index"]
        synth = ctx["synth"]

        if path == "/api/reoptimize":
            try:
                w = OptimizationWeights.model_validate(body.get("weights", {}))
            except (ValidationError, ValueError) as exc:
                self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                return
            allow_conf = bool(body.get("allow_confirmations", True))
            opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index, weights=w, allow_confirmations=allow_conf)
            self._send_json(opt.model_dump(mode="json"))
            return

        if path == "/api/execute":
            opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index, allow_confirmations=True)
            flow = compile_integration_flow("master_lookup", "live", source_api, target_api, opt, api_index)
            executor = IntegrationExecutor(VirtualSystemA(), VirtualSystemB())
            res = executor.execute_order_to_outbound(
                flow,
                opt.selected_mappings,
                str(body.get("order_no", "ORD-2026-0001")),
                accepted_assumptions=body.get("assumptions", {"warehouse_id": "WH-TOKYO-01"}),
                fault=FaultInjector(scenario=body.get("fault", "none"), stale_cache_pieces_per_box=99),
            )
            self._send_json(res.model_dump(mode="json"))
            return

        self.send_error(HTTPStatus.NOT_FOUND)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), DemoHandler)
    print(f"Serving semantic-integration demo at http://{args.host}:{args.port}/")
    server.serve_forever()


if __name__ == "__main__":
    main()
