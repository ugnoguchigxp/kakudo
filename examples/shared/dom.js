(() => {
  "use strict";

  // Standard element builder. Existing per-demo helpers keep working as
  // thin wrappers over this (their argument orders differ by demo).
  function el(tag, { text, className, attrs, children } = {}) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    if (attrs) for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (children != null) node.append(...[children].flat(Infinity));
    return node;
  }

  function setOptions(select, items, { preserveValue = true, preferred = null } = {}) {
    const previous = preferred ?? (preserveValue ? select.value : null);
    select.replaceChildren(...items.map(([value, text]) => {
      const option = el("option", { text });
      option.value = value;
      return option;
    }));
    if (previous !== null && items.some(([value]) => value === previous)) select.value = previous;
    return select;
  }

  // Play/pause timer base: the demo owns its state and tick rendering.
  function createPlayback({ intervalMs, onTick }) {
    let timer = null;
    return {
      play() { if (timer === null) timer = setInterval(onTick, intervalMs); },
      pause() { if (timer !== null) { clearInterval(timer); timer = null; } },
      toggle() { if (timer === null) this.play(); else this.pause(); return timer !== null; },
      get playing() { return timer !== null; },
    };
  }

  function download(name, content, { type = "text/plain", revokeMs = 1000 } = {}) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = el("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), revokeMs);
  }

  function downloadJson(name, data) {
    download(name, JSON.stringify(data, null, 2) + "\n", { type: "application/json;charset=utf-8" });
  }

  const api = { el, setOptions, createPlayback, download, downloadJson };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoDom = api;
})();
