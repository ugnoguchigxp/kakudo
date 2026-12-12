(() => {
  "use strict";

  function csvRows(input) {
    const rows = [];
    let fields = [], field = "", quoted = false, closed = false, rowStart = 1, line = 1;
    function endField() {
      fields.push(field);
      field = "";
      closed = false;
    }
    function endRow() {
      endField();
      if (fields.some(cell => cell.trim())) rows.push({ fields, line: rowStart });
      fields = [];
    }
    for (let index = 0; index < input.length; index++) {
      const char = input[index];
      if (quoted) {
        if (char === '"' && input[index + 1] === '"') {
          field += '"';
          index++;
        } else if (char === '"') {
          quoted = false;
          closed = true;
        } else {
          field += char;
          if (char === "\n" || char === "\r" && input[index + 1] !== "\n") line++;
        }
      } else if (char === ",") {
        endField();
      } else if (char === "\n" || char === "\r") {
        if (char === "\r" && input[index + 1] === "\n") index++;
        endRow();
        rowStart = ++line;
      } else if (char === '"' && !field && !closed) {
        quoted = true;
      } else if (char === '"' || closed) {
        throw new Error("CSV " + line + "行目の引用符を確認してください。");
      } else {
        field += char;
      }
    }
    if (quoted) throw new Error("CSVの引用符が閉じられていません。");
    endRow();
    return rows;
  }

  // Output quoting matches the per-demo CSV writers: quote fields that
  // contain a comma, quote, or newline, and double inner quotes.
  function toCsv(rows) {
    return rows.map((row) => row.map((value) => {
      const text = String(value ?? "");
      return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    }).join(",")).join("\n") + "\n";
  }

  const api = { csvRows, toCsv };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).data ??= {}).csv = api;
})();
