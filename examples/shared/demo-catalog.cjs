"use strict";

const { demoGroups } = require("./demo-navigation.js");

function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function preview(id, className, lazy = false) {
  return `<img class="${className}" src="/demo-previews/${id}.webp" alt="" width="800" height="450"${lazy ? ' loading="lazy"' : ""} decoding="async">`;
}

function card({ id, label, description }) {
  return `<li>
    <a class="catalog-card" href="/${id}/index.html" aria-labelledby="${id}-title" aria-describedby="${id}-description">
      ${preview(id, "catalog-preview", true)}
      <div class="catalog-card-body">
        <div class="catalog-card-title">
          <h3 id="${id}-title">${escapeHtml(label)}</h3>
          <span aria-hidden="true">→</span>
        </div>
        <p id="${id}-description">${escapeHtml(description)}</p>
      </div>
    </a>
  </li>`;
}

function section({ id, label, demos }) {
  return `<section class="catalog-group" id="${id}" aria-labelledby="${id}-heading">
    <div class="catalog-group-heading">
      <h2 id="${id}-heading">${escapeHtml(label)}</h2>
      <span>${demos.length}件</span>
    </div>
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
  <meta name="description" content="Kakudoの見積もり・シミュレーションを、開発、生産工程、応用の3ジャンルから選べます。">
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
          <p>条件を変えて、見積もりやシミュレーションの結果を比べられます。</p>
        </div>
        <div class="catalog-mosaic" aria-hidden="true">
          ${preview("cloud-architecture", "catalog-mosaic-cloud")}
          ${preview("mountain-search", "catalog-mosaic-mountain")}
          ${preview("production-line", "catalog-mosaic-production")}
        </div>
      </div>
    </div>
    <div class="demo-shell">
      <nav class="catalog-shortcuts" aria-label="ジャンル">${shortcuts.join("\n        ")}</nav>
      ${demoGroups.map(section).join("\n      ")}
    </div>
  </main>
  <footer class="demo-shell catalog-footer"><a href="#catalog-top">ページ上部へ <span aria-hidden="true">↑</span></a></footer>
</body>
</html>`;

module.exports = { demoCatalog };
