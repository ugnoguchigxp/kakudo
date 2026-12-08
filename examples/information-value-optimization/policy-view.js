(() => {
  "use strict";

  const { el } = globalThis.KakudoDom;
  const { byId, percentLocale } = globalThis.KakudoFormat;
  const { createTable, renderMetrics } = globalThis.KakudoTable;

  function createPolicyView({ label, money }) {
    const summary = byId("policy-summary");
    const dialog = byId("policy-dialog");
    let planning;

    function firstStep(node) {
      return node.kind === "study" ? `${label(node)}から始める` : `今決める · ${label(node)}`;
    }

    function costRange(next) {
      return next.lowerBound < next.total
        ? `${money(next.lowerBound)}〜${money(next.total)}` : money(next.total);
    }

    function branchesOf(node) {
      return el("ul", { className: "iv-policy-branches", children: node.branches.map(branch => {
        const { outcome, next, probability } = branch;
        const outcomeLabel = el("strong", { text: `${outcome.label}（${percentLocale(probability)}）` });
        let step = next ? label(next) : "発生しない";
        if (next?.kind === "study") step = `調査 · ${step}`;
        if (next?.kind === "decision") step = `決定 · ${step}`;
        const cost = next ? el("span", { text: `ここからの期待費用 ${costRange(next)}`, className: "iv-note muted" }) : null;
        const content = [outcomeLabel, el("span", { text: step }), cost].filter(Boolean);
        if (next?.kind !== "study") {
          return el("li", { children: el("div", { className: "iv-policy-branch-row", children: content }) });
        }

        const detail = el("details", { children: el("summary", { className: "iv-policy-branch-row", children: content }) });
        detail.addEventListener("toggle", () => {
          if (!detail.open || detail.children.length > 1) return;
          detail.append(el("p", { className: "iv-note iv-policy-gain", text: `この時点で決めるより平均${money(next.stopCost - next.total)}少ない` }),
            branchesOf(next));
        });
        return el("li", { children: detail });
      }) });
    }

    function showRoute(route) {
      byId("policy-detail-heading").textContent = firstStep(route);
      const message = byId("policy-detail-summary");
      const branches = byId("policy-branches");
      if (route.kind === "decision") {
        message.textContent = `今すぐ採用した場合の期待費用は${money(route.total)}です。`;
        branches.replaceChildren();
        return;
      }
      const continueProbability = route.branches.reduce((total, branch) =>
        total + (branch.next?.kind === "study" ? branch.probability : 0), 0);
      message.textContent = route.branches.some(branch => branch.next?.kind === "uncertain")
        ? "結果によって、次の一手が未確定の分岐があります。"
        : `最初の調査結果を受けて追加調査に進む確率は${percentLocale(continueProbability)}です。`;
      branches.replaceChildren(branchesOf(route));
    }

    function renderDialog() {
      const { alternatives, exhaustive, depth, policy } = planning;
      const uncertain = policy.kind === "uncertain";
      const hasIntervals = alternatives.some(route => route.lowerBound < route.total);
      byId("policy-scope").textContent = exhaustive
        ? "入力済みの調査について、予算と期限内で期待費用が最も低い経路を比較しています。最初の一手を選ぶと、結果別の分岐が見られます。"
        : `各経路は最大${depth}件まで比較しています。${uncertain
          ? "未探索の経路で期待費用が下がり得るため、推奨未確定です。"
          : "最初の一手は期待費用の上下界で確定しています。"}`;
      const best = alternatives[0];
      const buttons = alternatives.map((route, index) => {
        const button = el("button", {
          className: "demo-button iv-policy-option", text: firstStep(route),
          attrs: { type: "button", "aria-pressed": String(index === 0), "aria-controls": "policy-detail" },
        });
        button.addEventListener("click", () => {
          for (const candidate of buttons) candidate.setAttribute("aria-pressed", String(candidate === button));
          showRoute(route);
        });
        return button;
      });
      const rows = alternatives.map((route, index) => [
        buttons[index], ...(hasIntervals ? [money(route.lowerBound)] : []), money(route.total), money(route.researchCost),
        index === 0 ? (uncertain ? "試算の最小値" : "おすすめ") : money(Math.max(0, route.total - best.total)),
      ]);
      const headers = ["最初の一手", ...(hasIntervals ? ["期待費用の下限", "期待費用の上限"] : ["期待総費用"]),
        "調査・待ちの期待費用", uncertain ? "試算の最小値との差" : "おすすめとの差"];
      const ranking = createTable(headers, rows, { numericColumns: hasIntervals ? [1, 2, 3, 4] : [1, 2, 3], rowHeaderColumn: 0 });
      ranking.className = "iv-table iv-policy-ranking";
      byId("policy-ranking").replaceChildren(ranking);
      showRoute(best);
    }

    byId("open-policy").addEventListener("click", () => {
      if (summary.hidden || dialog.open) return;
      renderDialog();
      dialog.showModal();
    });
    byId("close-policy").addEventListener("click", () => dialog.close());

    function render(next) {
      planning = next;
      summary.hidden = !planning || (planning.alternatives.length < 2 && !planning.uninformativeCount);
      if (summary.hidden) {
        if (dialog.open) dialog.close();
        return;
      }
      const recommended = planning.policy;
      const now = planning.alternatives.find(route => route.kind === "decision");
      const uncertain = recommended.kind === "uncertain";
      summary.dataset.status = uncertain ? "uncertain" : "certified";
      byId("policy-caption").textContent = uncertain ? "比較結果" : "おすすめ";
      byId("policy-pick").textContent = uncertain ? label(recommended) : firstStep(recommended);
      const note = byId("policy-note");
      const notes = [];
      if (!planning.exhaustive) notes.push(`最大${planning.depth}件で比較`);
      if (planning.uninformativeCount) notes.push(`無情報の調査 ${planning.uninformativeCount}件を除外`);
      note.hidden = !notes.length;
      note.textContent = notes.join(" · ");
      const interval = recommended.lowerBound < recommended.total;
      const costs = [[interval ? "期待費用の上限" : "期待総費用", money(recommended.total)]];
      if (interval) costs.unshift(["期待費用の下限", money(recommended.lowerBound)]);
      else if (recommended !== now && now) costs.push(["今決める費用", money(now.total)]);
      renderMetrics(byId("policy-costs"), costs);
      if (dialog.open) renderDialog();
    }

    return { render };
  }

  globalThis.KakudoPolicyView = { createPolicyView };
})();
