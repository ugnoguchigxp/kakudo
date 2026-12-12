"use strict";

// Requests that can change state or start work must come from the local demo page itself.
// Each route keeps its own check as well; this guard covers routes that forget one.
const SAFE_METHODS = new Set(["GET", "HEAD"]);

function rejectCrossOrigin(request, origin) {
  if (SAFE_METHODS.has(request.method) || request.headers.get("origin") === origin) return null;
  return Response.json({ error: "ローカルのデモ画面から実行してください。" },
    { status: 403, headers: { "Cache-Control": "no-store" } });
}

module.exports = { rejectCrossOrigin };
