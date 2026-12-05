(() => {
  "use strict";

  const demos = [
    { id: "waste-collection", label: "ごみ収集" },
    { id: "container-shipping", label: "コンテナ最適化" },
    { id: "classroom-cooling", label: "教室の冷房" },
    { id: "mountain-search", label: "山岳捜索" },
    { id: "fermi-estimation", label: "フェルミ推定", hint: "ローカルアプリが必要" },
    { id: "answer-detective", label: "魔法瓶の魔人", hint: "検索にはローカルアプリが必要" },
    { id: "data-architecture", label: "データ配置・処理分担最適化", documents: ["ledger.yaml", "README.md"] },
  ];
  if (typeof module === "object" && module.exports) {
    module.exports = { demos };
    return;
  }

  const menu = document.querySelector(".demo-nav");
  if (!menu) return;
  const trigger = menu.querySelector("summary");
  if (menu.dataset.demo) {
    const list = menu.querySelector("nav");
    for (const { id, label, hint } of demos) {
      const current = id === menu.dataset.demo;
      const item = document.createElement(current ? "span" : "a");
      item.textContent = label;
      if (current) item.setAttribute("aria-current", "page");
      else item.href = `../${id}/index.html`;
      if (hint) {
        const detail = document.createElement("small");
        detail.textContent = hint;
        item.append(detail);
      }
      list.append(item);
    }
  }

  document.addEventListener("pointerdown", (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  menu.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    event.preventDefault();
    event.stopPropagation();
    menu.open = false;
    trigger.focus();
  });
  menu.addEventListener("click", (event) => {
    if (event.target.closest("a")) menu.open = false;
  });
})();
