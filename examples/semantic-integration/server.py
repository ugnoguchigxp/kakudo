"""Standalone entry point for the semantic-integration demo."""

from __future__ import annotations

import argparse
import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from worker import DEMO, OPERATIONS

SHARED = DEMO.parent / "shared"
SDK = DEMO.parents[1] / "src/kakudo/js"
DESIGN_SCRIPTS = {
    "/src/kakudo/js/" + script: SDK / script
    for script in ("integration/openapi.js", "integration/source-policy.js", "integration/design.js", "integration/project.js",
                   "data/csv.js", "vendor/js-yaml.js")
}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".yaml": "application/yaml; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
}


MAX_BODY_BYTES = 1_048_576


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
        elif path in DESIGN_SCRIPTS:
            target = DESIGN_SCRIPTS[path]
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
        operation = OPERATIONS.get(path.removeprefix("/api/")) if path.startswith("/api/") else None
        if operation is None:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        origin = self.headers.get("Origin")
        if origin and origin != "http://" + self.headers.get("Host", ""):
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
            return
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

        try:
            result = operation(body)
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
        else:
            self._send_json(result)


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
