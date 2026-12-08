(() => {
  "use strict";

  function buildSignal(signal, timeoutMs) {
    if (!timeoutMs || typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
      return signal;
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!signal) return timeoutSignal;
    if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeoutSignal]);
    return signal;
  }

  async function requestJson(url, {
    method = "GET",
    body,
    headers = {},
    signal,
    timeoutMs,
    fallbackError = "ローカルアプリとの通信に失敗しました。",
  } = {}) {
    const requestHeaders = { ...headers };
    let serialized = body;
    if (body !== undefined && typeof body !== "string") {
      serialized = JSON.stringify(body);
      if (!("Content-Type" in requestHeaders)) requestHeaders["Content-Type"] = "application/json";
    } else if (body !== undefined && !("Content-Type" in requestHeaders)) {
      requestHeaders["Content-Type"] = "application/json";
    }
    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      signal: buildSignal(signal, timeoutMs),
      ...(serialized !== undefined ? { body: serialized } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || fallbackError);
    }
    return data;
  }

  function postJson(url, body, options = {}) {
    return requestJson(url, { ...options, method: "POST", body });
  }

  const api = { requestJson, postJson };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoApi = api;
})();
