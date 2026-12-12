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

  // The demo owns its clock and rendering. Smooth animations can use frame timestamps.
  function createPlayback({ intervalMs, onTick, animationFrame = false }) {
    let timer = null;
    function tick(timestamp) {
      if (timer === null) return;
      timer = requestAnimationFrame(tick);
      onTick(timestamp);
    }
    return {
      play() {
        if (timer === null) timer = animationFrame ? requestAnimationFrame(tick) : setInterval(onTick, intervalMs);
      },
      pause() {
        if (timer === null) return;
        if (animationFrame) cancelAnimationFrame(timer);
        else clearInterval(timer);
        timer = null;
      },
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

  function bindTabs(tabs, { onChange, activateOnKey = true, setTabIndex = true, resolvePanel } = {}) {
    const tabList = Array.from(tabs || []);
    if (!tabList.length) {
      return { activate() { return null; }, get active() { return null; }, destroy() {} };
    }
    const resolve = (tab) => {
      if (resolvePanel) return resolvePanel(tab);
      const id = tab.getAttribute?.("aria-controls");
      return id ? document.getElementById(id) : null;
    };
    function activate(target, { focus = false, emit = true } = {}) {
      let index = -1;
      if (typeof target === "number") index = target;
      else if (typeof target === "string") {
        index = tabList.findIndex((t) => t.id === target || t.getAttribute?.("aria-controls") === target);
      } else {
        index = tabList.indexOf(target);
      }
      if (index < 0 || index >= tabList.length) return null;
      tabList.forEach((candidate, i) => {
        const selected = i === index;
        candidate.setAttribute("aria-selected", String(selected));
        if (setTabIndex) candidate.tabIndex = selected ? 0 : -1;
        const panel = resolve(candidate);
        if (panel) panel.hidden = !selected;
      });
      const selectedTab = tabList[index];
      const selectedPanel = resolve(selectedTab);
      if (focus && typeof selectedTab.focus === "function") selectedTab.focus();
      if (emit) onChange?.(selectedTab, selectedPanel, index);
      return selectedTab;
    }
    const cleanups = [];
    tabList.forEach((tab, index) => {
      const onClick = () => activate(index);
      const onKeyDown = (event) => {
        let next = null;
        if (event.key === "ArrowLeft") next = (index - 1 + tabList.length) % tabList.length;
        else if (event.key === "ArrowRight") next = (index + 1) % tabList.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = tabList.length - 1;
        if (next === null) return;
        event.preventDefault();
        if (activateOnKey) activate(next, { focus: true });
        else tabList[next].focus?.();
      };
      tab.addEventListener("click", onClick);
      tab.addEventListener("keydown", onKeyDown);
      cleanups.push(() => {
        tab.removeEventListener("click", onClick);
        tab.removeEventListener("keydown", onKeyDown);
      });
    });
    return {
      activate,
      get active() { return tabList.find((t) => t.getAttribute?.("aria-selected") === "true") ?? null; },
      destroy() { for (const cleanup of cleanups) cleanup(); },
    };
  }

  function bindFilePicker(input, {
    trigger = null,
    maxBytes = null,
    readAs = "text",
    clearAfter = true,
    onStart = null,
    onFile,
    onError = null,
    onFinally = null,
  } = {}) {
    if (!input) return { cancel() {}, destroy() {} };
    let token = 0;
    const cancel = () => {
      token++;
      if (clearAfter) input.value = "";
    };
    const triggers = trigger
      ? (Array.isArray(trigger) || (typeof NodeList !== "undefined" && trigger instanceof NodeList) ? Array.from(trigger) : [trigger])
      : [];
    const onTriggerClick = () => input.click();
    for (const button of triggers) button?.addEventListener("click", onTriggerClick);
    const onChange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const current = ++token;
      try {
        if (maxBytes != null && file.size > maxBytes) {
          throw new RangeError(`ファイルサイズが上限（${maxBytes} バイト）を超えています。`);
        }
        onStart?.(file);
        let payload = file;
        if (readAs === "text") payload = await file.text();
        else if (readAs === "json") payload = JSON.parse(await file.text());
        if (current !== token) return;
        await onFile(payload, file);
      } catch (error) {
        if (current !== token) return;
        onError?.(error, file);
      } finally {
        if (clearAfter && current === token) input.value = "";
        if (current === token) onFinally?.(file);
      }
    };
    input.addEventListener("change", onChange);
    return {
      cancel,
      destroy() {
        cancel();
        input.removeEventListener("change", onChange);
        for (const button of triggers) button?.removeEventListener("click", onTriggerClick);
      },
    };
  }

  const api = { el, setOptions, createPlayback, download, downloadJson, bindTabs, bindFilePicker };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoDom = api;
})();
