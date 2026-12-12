"use strict";

const { demoGroups } = require("./demo-navigation.js");

function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function preview(id, className, lazy = false) {
  return `<img class="${className}" src="/demo-previews/${id}.webp" alt="" width="800" height="450"${lazy ? ' loading="lazy"' : ""} decoding="async">`;
}

function card({ id, label, description, hint, input }) {
  return `<li>
    <a class="catalog-card" href="/${id}/index.html" aria-labelledby="${id}-title" aria-describedby="${id}-description ${id}-requirements">
      ${preview(id, "catalog-preview", true)}
      <div class="catalog-card-body">
        <div class="catalog-card-title">
          <h3 id="${id}-title">${escapeHtml(label)}</h3>
          <span aria-hidden="true">→</span>
        </div>
        <p id="${id}-description">${escapeHtml(description)}</p>
        <p id="${id}-requirements" class="catalog-requirements">${escapeHtml(hint || "ブラウザで直接開けます")}${input ? "。 " + escapeHtml(input) : ""}</p>
      </div>
    </a>
  </li>`;
}

function section({ id, label, description, demos }) {
  return `<section class="catalog-group" id="${id}" aria-labelledby="${id}-heading" aria-describedby="${id}-summary">
    <div class="catalog-group-heading">
      <h2 id="${id}-heading">${escapeHtml(label)}</h2>
      <span>${demos.length}件</span>
    </div>
    <p class="catalog-group-summary" id="${id}-summary">${escapeHtml(description)}</p>
    <ul class="catalog-grid">
      ${demos.map(card).join("\n      ")}
    </ul>
  </section>`;
}

const shortcuts = demoGroups.map(({ id, label }) =>
  `<a href="#${id}"><span>${escapeHtml(label)}</span><span aria-hidden="true">↓</span></a>`);

const demoCatalog = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Kakudoの見積もり・シミュレーションを、ソフトウェア開発、製造・物流、公共・暮らし、データ分析と推定の手法の4分類から選べます。">
  <title>デモ一覧 | Kakudo</title>
  <link rel="stylesheet" href="/shared/demo-layout.css">
  <link rel="stylesheet" href="/shared/demo-catalog.css">
</head>
<body>
  <header class="demo-header" id="catalog-top">
    <div class="demo-shell demo-header-inner"><span class="demo-brand">Kakudo</span></div>
  </header>
  <main>
    <div class="catalog-hero">
      <div class="demo-shell catalog-hero-inner">
        <div>
          <h1>デモ一覧</h1>
          <p>条件を変えて結果を比べ、どの前提が判断を左右するかを確かめられます。付属のデータは架空のものです。</p>
          <p>初めて試す方は <a href="/information-value-optimization/index.html">調査計画</a> で、先に調べる場合と今決める場合を比べられます。</p>
        </div>
        <div class="catalog-mosaic" aria-hidden="true">
          ${preview("cloud-architecture", "catalog-mosaic-cloud")}
          ${preview("mountain-search", "catalog-mosaic-mountain")}
          ${preview("production-line", "catalog-mosaic-production")}
        </div>
      </div>
    </div>
    <div class="demo-shell">
      <nav class="catalog-shortcuts" aria-label="分類">${shortcuts.join("\n        ")}</nav>
      ${demoGroups.map(section).join("\n      ")}
    </div>
  </main>
  <footer class="demo-shell catalog-footer"><a href="#catalog-top">ページ上部へ <span aria-hidden="true">↑</span></a></footer>
</body>
</html>`;

module.exports = { demoCatalog };
