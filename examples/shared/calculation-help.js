(() => {
  "use strict";

  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = new URL("calculation-help.css", document.currentScript.src);

  const template = document.createElement("template");
  template.innerHTML = `
    <button class="help-trigger" part="trigger" type="button"
      aria-haspopup="dialog" aria-controls="help-dialog" aria-expanded="false">計算方法</button>
    <dialog id="help-dialog" aria-labelledby="help-title" aria-describedby="help-summary">
      <header class="help-header">
        <h2 id="help-title">計算方法</h2>
        <button class="help-close" type="button" aria-label="閉じる" autofocus><span aria-hidden="true">×</span></button>
      </header>
      <div class="help-body" tabindex="0" role="region" aria-label="計算の解説"></div>
    </dialog>`;

  class CalculationHelp extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      root.append(stylesheet.cloneNode(), template.content.cloneNode(true));
      const trigger = root.querySelector(".help-trigger");
      const dialog = root.querySelector("dialog");
      let backdropPressed = false;

      trigger.addEventListener("click", () => {
        if (dialog.open) return;
        backdropPressed = false;
        dialog.showModal();
        trigger.setAttribute("aria-expanded", "true");
      });
      root.querySelector(".help-close").addEventListener("click", () => dialog.close());
      dialog.addEventListener("pointerdown", (event) => { backdropPressed = event.target === dialog; });
      dialog.addEventListener("click", (event) => {
        if (backdropPressed && event.target === dialog) dialog.close();
        backdropPressed = false;
        const link = event.target.closest('a[href^="#"]');
        if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const target = this.ownerDocument.getElementById(link.hash.slice(1));
        if (!(target instanceof HTMLDetailsElement)) return;
        // Native fragment navigation can move focus away from the summary after the dialog closes.
        event.preventDefault();
        target.open = true;
        if (location.hash !== link.hash) history.pushState(history.state, "", link.hash);
        dialog.close();
        target.scrollIntoView();
        target.querySelector(":scope > summary")?.focus({ preventScroll: true });
      });
      dialog.addEventListener("close", () => {
        if (dialog.open) return;
        trigger.setAttribute("aria-expanded", "false");
        const { activeElement, body } = this.ownerDocument;
        if (activeElement === this || activeElement === body) trigger.focus({ preventScroll: true });
      });
    }

    connectedCallback() {
      const root = this.shadowRoot;
      const title = this.getAttribute("dialog-title") || "計算方法";
      const trigger = root.querySelector(".help-trigger");
      trigger.textContent = this.getAttribute("trigger-text") || title;
      if (trigger.textContent !== title) {
        trigger.setAttribute("aria-label", title);
        trigger.title = title;
      } else {
        trigger.removeAttribute("aria-label");
        trigger.removeAttribute("title");
      }
      root.querySelector("#help-title").textContent = title;
      const guide = this.querySelector("template");
      if (guide) root.querySelector(".help-body").replaceChildren(guide.content.cloneNode(true));
    }
  }

  customElements.define("calculation-help", CalculationHelp);
})();
