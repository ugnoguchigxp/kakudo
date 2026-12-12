"use strict";

// Requests that can change state or start work must come from the local demo page itself.
// Both servers call this first, so their own handlers need no further check. Route modules in other
// folders keep their own check because they are also created and tested on their own.
const SAFE_METHODS = new Set(["GET", "HEAD"]);

function rejectCrossOrigin(request, origin) {
  if (SAFE_METHODS.has(request.method) || request.headers.get("origin") === origin) return null;
  return Response.json({ error: "ローカルのデモ画面から実行してください。" },
    { status: 403, headers: { "Cache-Control": "no-store" } });
}

module.exports = { rejectCrossOrigin };
