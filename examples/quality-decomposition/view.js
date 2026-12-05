(() => {
  "use strict";

  const get = (id) => document.getElementById(id);
  const set = (id, value) => { get(id).textContent = value; };
  const num = new Intl.NumberFormat("ja-JP");
  const oneDecimal = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const quantity = (value) => num.format(value);
  const expected = (value) => oneDecimal.format(value);
  const yen = (value) => `${quantity(value)}円`;
  const pct = (value, digits = 2) => Number.isFinite(value) ? `${(100 * value).toFixed(digits)}%` : "—";
  const tone = (value) => !Number.isFinite(value) || Math.abs(value) < 1e-12 ? "" : value < 0 ? "negative" : "positive";
  function pp(value, digits = 2) {
    if (!Number.isFinite(value)) return "—";
    const unsigned = Math.abs(value * 100).toFixed(digits);
    return `${Number(unsigned) === 0 ? "" : value < 0 ? "−" : "+"}${unsigned} pp`;
  }
  function diff(id, value) {
    set(id, pp(value));
    get(id).className = `pill ${tone(value)}`;
  }

  function node(tag, content, className) {
    const element = document.createElement(tag);
    if (content !== undefined) element.append(content);
    if (className) element.className = className;
    return element;
  }

  function row(values, className) {
    const result = node("tr", undefined, className);
    values.forEach((value, i) => {
      const cell = node(i ? "td" : "th", value);
      if (!i) cell.scope = "row";
      result.append(cell);
    });
    return result;
  }

  function options(id, entries, selected) {
    const select = get(id);
    select.replaceChildren(...entries.map(([value, label]) => {
      const item = node("option", label);
      item.value = value;
      return item;
    }));
    if (entries.some(([value]) => value === selected)) select.value = selected;
    select.disabled = entries.length === 0;
  }

  function catalog(dataset) {
    const factories = new Map(dataset.factories.map(({ id, name }) => [id, name]));
    const products = new Map(dataset.products.map(({ id, name }) => [id, name]));
    return (axis, id) => {
      if (id === null || id === undefined || id === "") return "分類不明";
      if (axis === "factory") return factories.get(id) ?? id;
      if (axis === "product") return products.get(id) ?? id;
      const [factory, line] = id.split("-");
      return `${factories.get(factory) ?? factory} ${line ?? ""}`.trim();
    };
  }

  globalThis.qualityView = { get, set, quantity, expected, yen, pct, pp, diff, tone, node, row, options, catalog };
})();
