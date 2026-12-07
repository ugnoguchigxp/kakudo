(() => {
  "use strict";

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Card markup identical to the per-demo copies (title/body inserted as HTML).
  function card(title, body) {
    return `<article class="card"><h3>${title}</h3><p>${body}</p></article>`;
  }

  // Table markup in the style of the per-demo string builders:
  // <table><tr><th>…</th></tr><tr><td>…</td></tr></table> (cells inserted as HTML).
  function tableHtml(headings, rows) {
    const head = `<tr>${headings.map((heading) => `<th>${heading}</th>`).join("")}</tr>`;
    const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
    return `<table>${head}${body}</table>`;
  }

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  // DOM table shared by the DOM-building demos. Cells that are Nodes are
  // appended; other values become text with `cellFallback` for null/undefined.
  function createTable(headings, rows, {
    cellFallback = "—",
    stringifyCells = false,
    rowClass = null,
    selectedIndex = -1,
    numericColumns = [],
    highlight = null,
    rowHeaderColumn = -1,
  } = {}) {
    const table = element("table");
    const header = table.createTHead().insertRow();
    for (const [index, heading] of headings.entries()) {
      const cell = element("th", heading, numericColumns.includes(index) ? "numeric" : "");
      cell.scope = "col";
      header.append(cell);
    }
    const body = table.createTBody();
    rows.forEach((row, rowIndex) => {
      const tr = body.insertRow();
      const klass = typeof rowClass === "function" ? rowClass(rowIndex, row) : rowClass;
      if (klass) tr.className = klass;
      if (rowIndex === selectedIndex) tr.dataset.selected = "true";
      if (highlight && highlight(rowIndex, row)) tr.classList.add("chosen");
      row.forEach((value, columnIndex) => {
        const rowHeader = columnIndex === rowHeaderColumn;
        const cell = rowHeader ? element("th") : tr.insertCell();
        if (rowHeader) {
          cell.scope = "row";
          tr.append(cell);
        }
        if (numericColumns.includes(columnIndex)) cell.classList.add("numeric");
        if (typeof Node !== "undefined" && value instanceof Node) cell.append(value);
        else cell.textContent = stringifyCells ? String(value ?? cellFallback) : (value ?? cellFallback);
      });
    });
    return table;
  }

  function scrollWrap(child, className = "table-scroll") {
    const wrap = element("div", undefined, className);
    wrap.append(child);
    return wrap;
  }

  const api = { escapeHtml, card, tableHtml, createTable, scrollWrap, element };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoTable = api;
})();
