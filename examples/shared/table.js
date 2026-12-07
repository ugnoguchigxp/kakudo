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

  // Cells that are Nodes are appended. Other values become text.
  function replaceRows(body, rows, {
    cellFallback = "—",
    stringifyCells = false,
    rowClass = null,
    selectedIndex = -1,
    numericColumns = [],
    highlight = null,
    rowHeaderColumn = -1,
    columnLabels = [],
  } = {}) {
    const content = document.createDocumentFragment();
    const nodeCells = [];
    rows.forEach((row, rowIndex) => {
      const tr = element("tr");
      const klass = typeof rowClass === "function" ? rowClass(rowIndex, row) : rowClass;
      if (klass) tr.className = klass;
      if (rowIndex === selectedIndex) tr.dataset.selected = "true";
      if (highlight && highlight(rowIndex, row)) tr.classList.add("chosen");
      row.forEach((value, columnIndex) => {
        const rowHeader = columnIndex === rowHeaderColumn;
        const cell = element(rowHeader ? "th" : "td");
        if (rowHeader) cell.scope = "row";
        if (columnLabels[columnIndex] !== undefined) cell.dataset.label = columnLabels[columnIndex];
        if (numericColumns.includes(columnIndex)) cell.classList.add("numeric");
        if (typeof Node !== "undefined" && value instanceof Node) nodeCells.push([cell, value]);
        else cell.textContent = stringifyCells ? String(value ?? cellFallback) : (value ?? cellFallback);
        tr.append(cell);
      });
      content.append(tr);
    });
    // A caller can reuse a live button or link. Move it once all rows are ready.
    for (const [cell, value] of nodeCells) cell.append(value);
    body.replaceChildren(content);
    return body;
  }

  function createTable(headings, rows, options = {}) {
    const { numericColumns = [] } = options;
    const table = element("table");
    const header = table.createTHead().insertRow();
    for (const [index, heading] of headings.entries()) {
      const cell = element("th", heading, numericColumns.includes(index) ? "numeric" : "");
      cell.scope = "col";
      header.append(cell);
    }
    replaceRows(table.createTBody(), rows, options);
    return table;
  }

  function scrollWrap(child, className = "table-scroll") {
    const wrap = element("div", undefined, className);
    wrap.append(child);
    return wrap;
  }

  const api = { escapeHtml, card, tableHtml, createTable, replaceRows, scrollWrap, element };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoTable = api;
})();
