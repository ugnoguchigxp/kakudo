(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const fmt = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 3 });
  const kg = (grams) => `${fmt.format(grams / 1000)} kg`;
  const m3 = (volume) => `${fmt.format(volume / 1e9)} m³`;
  const yen = (price) => `${fmt.format(price)} 円`;
  const day = (value) => value < 0 ? `D-${-value}` : `D+${value}`;
  const percent = (value) => `${Math.round(value * 100)}%`;
  const sum = (items, read) => items.reduce((total, item, index) => total + read(item, index), 0);
  const tones = ["#c0e4df", "#c9def1", "#f4dcad", "#e4d7ee", "#d3e6b9", "#f3cfbd", "#d4dff0", "#f0c9d3", "#b8dedd", "#cbd6f0"];
  const tabNames = ["shipping", "collection", "inventory", "settings"];
  let draft = shippingScenario.sample();
  let applied = null;
  let result = null;
  let routeIndex = 0;
  let containerIndex = 0;

  function node(tag, attributes = {}, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    element.append(...children.flat());
    return element;
  }

  function tab(name, focus = false) {
    for (const panel of tabNames) {
      const selected = panel === name;
      $(`tab-${panel}`).setAttribute("aria-selected", String(selected));
      $(`tab-${panel}`).tabIndex = selected ? 0 : -1;
      $(panel).hidden = !selected;
    }
    if (focus) $(`tab-${name}`).focus();
  }

  for (const [index, name] of tabNames.entries()) {
    const control = $(`tab-${name}`);
    control.addEventListener("click", () => tab(name));
    control.addEventListener("keydown", (event) => {
      const count = tabNames.length;
      const target = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      tab(tabNames[target], true);
    });
  }

  function table(host, label, headings, rows) {
    const head = node("thead", {}, node("tr", {}, headings.map((title) => node("th", { scope: "col" }, title))));
    const body = node("tbody", {}, rows.map((cells) => node("tr", {}, cells.map((cell, index) => (
      index === 0 ? node("th", { scope: "row" }, cell) : node("td", {}, cell)
    )))));
    host.tabIndex = 0;
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", label);
    host.replaceChildren(node("table", { "aria-label": label }, head, body));
  }

  function renderSummary() {
    const required = result.destinations.filter((item) => item.requiredKinds);
    const covered = required.filter((item) => !item.minimumShortfall).length;
    const missing = sum(required, (item) => item.minimumShortfall);
    const containers = sum(result.destinations, (item) => item.containers.length);
    const trucks = result.domestic.loads.filter(({ mode }) => mode === "truck").length;
    const trains = result.domestic.loads.length - trucks;
    const metrics = [
      ["最低量を満たす仕向地", required.length ? `${covered} / ${required.length}` : "指定なし", "全必須品目が最低量に到達", missing ? "warn" : "good"],
      ["使用コンテナ", `${containers} 本`, `${fmt.format(sum(result.destinations, (item) => sum(item.containers, (box) => box.packages)))} 梱包を出荷`, ""],
      ["最低量の不足", `${fmt.format(missing)} 個`, `${sum(required, (item) => item.requiredKinds - item.coveredKinds)} 件の仕向地・品目で不足`, missing ? "warn" : ""],
      ["国内輸送コンテナ", `${trucks + trains} 本`, `トラック ${trucks} 本 · 鉄道 ${trains} 本`, ""],
    ];
    $("summary").replaceChildren(...metrics.map(([label, value, detail, status]) => node("div", { class: "stat", "data-status": status },
      node("div", { class: "stat-label" }, label), node("strong", {}, value), node("small", {}, detail))));
  }

  function renderDestinations() {
    $("destinations").replaceChildren(...result.destinations.map((plan, index) => {
      const route = applied.destinations[index];
      const detail = plan.requiredKinds ? `最低量充足 ${plan.coveredKinds}/${plan.requiredKinds} 品目` : "最低量の指定なし";
      const button = node("button", { type: "button", class: "destination", "aria-pressed": String(index === routeIndex) },
        node("span", { class: "destination-line" }, node("strong", {}, route.name), node("span", { class: "route-count" }, `${plan.containers.length} 本`)),
        node("span", { class: "port" }, route.port),
        node("span", { class: plan.minimumShortfall ? "coverage warn-text" : "coverage" }, detail));
      button.addEventListener("click", () => {
        routeIndex = index;
        containerIndex = 0;
        for (const control of $("destinations").children) control.setAttribute("aria-pressed", String(control === button));
        renderRoute();
      });
      return button;
    }));
  }

  function renderRoute() {
    const route = applied.destinations[routeIndex];
    const plan = result.destinations[routeIndex];
    const bound = plan.containers.length ? ` · この出荷量に必要な下限 ${plan.containerLowerBound}本` : "";
    const voyage = plan.inventory ? ` · 出港 ${day(plan.inventory.departureDay)} · 工場着 ${day(plan.inventory.arrivalDay)}` : "";
    $("route-description").textContent = `${route.name} · ${route.port}行き · 搬入締切 ${day(route.cutoffDay)}${voyage}${bound}`;
    $("container-selector").replaceChildren(...plan.containers.map((box, index) => node("option", { value: index }, `${box.id} · ${box.typeId}`)));
    $("container-selector").value = String(containerIndex);
    $("container-selector-label").hidden = !plan.containers.length;
    $("packing-content").hidden = !plan.containers.length;
    $("no-containers").hidden = Boolean(plan.containers.length);
    if (plan.containers.length) renderContainer();
    renderDemand();
    renderInventory();
  }

  function meters(label, value, fraction) {
    const fill = node("span");
    fill.style.width = percent(fraction);
    return node("div", { class: "meter-item" },
      node("div", { class: "meter-copy" }, node("span", {}, label), node("strong", {}, value)),
      node("div", { class: "meter", role: "meter", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100,
        "aria-valuenow": Math.round(fraction * 100) }, fill));
  }

  function renderContainer() {
    const box = result.destinations[routeIndex].containers[containerIndex];
    const type = applied.containers.find(({ id }) => id === box.typeId);
    const parts = new Map(applied.parts.map((part, index) => [part.id, { ...part, tone: tones[index % tones.length] }]));
    const factories = new Map(applied.factories.map((factory) => [factory.id, factory.name]));
    const stats = node("div", { class: "box-stats" },
      node("div", {}, node("strong", {}, fmt.format(box.packages)), node("span", {}, "梱包")),
      node("div", {}, node("strong", {}, fmt.format(box.variety)), node("span", {}, "品目")));
    const charge = box.cargoGrams + box.securingGrams;
    $("container-metrics").replaceChildren(
      node("h3", {}, type.name), stats,
      meters("容積利用率", percent(box.cargoVolume / box.insideVolume), box.cargoVolume / box.insideVolume),
      meters("積載重量（固定材込み）", `${kg(charge)} / ${kg(box.limitGrams)}`, charge / box.limitGrams),
      node("div", { class: "gross" }, node("span", {}, "推定総重量（自重込み）"), node("strong", {}, kg(box.grossGrams))));

    $("dimensions").textContent = `${fmt.format(type.length)} × ${fmt.format(type.width)} × ${fmt.format(type.height)} mm`;
    const longest = Math.max(...applied.containers.map(({ length }) => length));
    $("drawing").style.width = percent(type.length / longest);
    const floor = node("div", { class: "floor" });
    floor.style.aspectRatio = `${type.length} / ${type.width}`;
    let selected = null;
    for (const [index, column] of box.columns.entries()) {
      const part = parts.get(column.partId);
      const count = column.sources.length;
      const label = `${part.id} ${part.name} ${count}段（配置${index + 1}）`;
      const button = node("button", { type: "button", class: "crate", "aria-label": label, title: label, "aria-pressed": "false" },
        node("span", {}, part.id), count > 1 ? node("small", {}, `×${count}`) : "");
      button.style.setProperty("--tone", part.tone);
      button.style.left = `${column.x / type.length * 100}%`;
      button.style.top = `${column.y / type.width * 100}%`;
      button.style.width = `${column.length / type.length * 100}%`;
      button.style.height = `${column.width / type.width * 100}%`;
      button.addEventListener("click", () => {
        selected?.setAttribute("aria-pressed", "false");
        selected = button;
        button.setAttribute("aria-pressed", "true");
        const origins = new Map();
        for (const source of column.sources) origins.set(source, (origins.get(source) ?? 0) + 1);
        const sources = Array.from(origins, ([id, qty]) => `${factories.get(id)} ${qty}梱包`).join("、");
        $("selected-box").textContent = `${part.id} ${part.name} ｜ ${count}段・${fmt.format(part.unitsPerPack * count)}個 ｜ 奥から ${fmt.format(column.x)} mm、図の上側から ${fmt.format(column.y)} mm ｜ ${sources}`;
      });
      floor.append(button);
    }
    const center = node("span", { class: "mass-center", "aria-hidden": "true" });
    center.style.left = `${box.center.x / type.length * 100}%`;
    center.style.top = `${box.center.y / type.width * 100}%`;
    floor.append(center);
    $("drawing").replaceChildren(floor, node("div", { class: "diagram-axis" },
      node("span", {}, "奥（前壁）"), node("span", { class: "center-legend" }, "貨物の推定重心"), node("span", {}, "扉")));
    $("selected-box").textContent = "梱包を選ぶと位置、段数、供給元の工場を確認できます。";
  }

  function renderDemand() {
    const plan = result.destinations[routeIndex];
    const shortageOnly = $("shortage-only").checked;
    const planningBasis = plan.inventory?.useForDemand ? `工場着から ${day(plan.inventory.horizonDay)} までの必要数で算定 · ` : "";
    $("demand-description").textContent = `${planningBasis}最低量の不足 ${fmt.format(plan.minimumShortfall)}個 · 希望量の不足 ${fmt.format(plan.targetShortfall)}個`;
    $("open-inventory").hidden = !plan.inventory;
    const rows = plan.demand.flatMap((item, index) => {
      if (!item.target || (shortageOnly && !item.minimumShortfall)) return [];
      const part = applied.parts[index];
      const loaded = `${fmt.format(item.units)} (${fmt.format(item.packages)}梱包)`;
      return [[node("span", { class: "part-label" }, node("span", { class: "part-id" }, item.partId), part.name),
        fmt.format(item.minimum), fmt.format(item.target), loaded,
        item.minimumShortfall ? node("strong", { class: "warn-text" }, fmt.format(item.minimumShortfall)) : "0",
        item.targetShortfall ? fmt.format(item.targetShortfall) : "0",
        item.overTarget ? `梱包単位の端数 +${fmt.format(item.overTarget)}個` : item.notes.join(" · ")]];
    });
    if (rows.length) {
      table($("demand-table"), "仕向地の品目別出荷量", ["品目", "最低（個）", "希望（個）", "積載（個）", "最低不足", "希望不足", "補足"],
        rows);
    } else {
      $("demand-table").replaceChildren(node("p", { class: "empty" }, shortageOnly ? "最低量が不足する品目はありません。" : "この仕向地には希望量が指定されていません。"));
    }
  }

  function orderByShortage(rows) {
    const date = (row) => row.firstShortDay ?? Number.MAX_SAFE_INTEGER;
    return [...rows].sort((a, b) => date(a) - date(b));
  }

  function renderInventory() {
    const forecast = result.destinations[routeIndex].inventory;
    $("inventory-destination").value = String(routeIndex);
    $("inventory-unconfigured").hidden = Boolean(forecast);
    $("inventory-overview").hidden = !forecast;
    $("replenishment-panel").hidden = !forecast;
    if (!forecast) {
      $("inventory-description").textContent = "";
      return;
    }
    $("inventory-description").textContent = `D+0 から ${day(forecast.horizonDay)} の使用分まで。着日の使用前に荷物が届く想定です。`;
    const milestones = [["開始在庫", 0], ["名古屋港出港", forecast.departureDay], ["現地港着", forecast.portArrivalDay], ["現地工場着", forecast.arrivalDay]];
    $("inventory-journey").replaceChildren(...milestones.map(([label, date]) => (
      node("div", {}, node("strong", {}, day(date)), node("span", {}, label))
    )));
    const atRisk = orderByShortage(forecast.rows).filter((row) => row.firstShortDay !== null);
    const beforeArrival = atRisk.filter((row) => row.firstShortDay < forecast.arrivalDay).length;
    const first = atRisk.length ? day(atRisk[0].firstShortDay) : "期間内なし";
    $("inventory-totals").replaceChildren(node("strong", {}, `最初の不足 ${first}`),
      node("span", {}, `今回便の予定着前 ${beforeArrival}品目`), node("span", {}, `期間内 ${atRisk.length}品目`));

    const control = $("inventory-part");
    const previous = control.value;
    control.replaceChildren(...applied.parts.map((part) => node("option", { value: part.id }, `${part.id} ${part.name}`)));
    control.value = applied.parts.some((part) => part.id === previous) ? previous : (atRisk[0]?.partId ?? applied.parts[0].id);
    renderInventoryChart();
    renderInventoryTable();

    const recommendations = forecast.rows.flatMap((row, index) => row.recommendations.map((item) => ({ ...item, part: applied.parts[index] })));
    recommendations.sort((a, b) => a.shipByDay - b.shipByDay || a.part.id.localeCompare(b.part.id));
    const labels = (item) => {
      if (item.shipByDay < 0) return "通常輸送の出港期限を経過";
      if (item.cutoffByDay < 0) return "搬入目安を経過";
      if (item.kind === "bridge") return "今回便の工場着までのつなぎ";
      return "評価終了日までの補充";
    };
    if (recommendations.length) {
      table($("replenishment-table"), "現地工場向け追加補充の期限と数量",
        ["品目", "名古屋港搬入目安", "出港期限", "現地工場着期限", "必要数（個）", "梱包単位の出荷数（個）", "補足"],
        recommendations.map((item) => [node("span", { class: "part-label" }, node("span", { class: "part-id" }, item.part.id), item.part.name),
          day(item.cutoffByDay), day(item.shipByDay), day(item.needDay), fmt.format(item.requiredUnits),
          `${fmt.format(item.shippedUnits)}（${fmt.format(item.packs)}梱包）`, node("span", { class: item.cutoffByDay < 0 ? "warn-text" : "" }, labels(item))]));
    } else {
      $("replenishment-table").replaceChildren(node("p", { class: "empty" }, "評価期間内の追加補充は不要です。"));
    }
  }

  function renderInventoryTable() {
    const forecast = result.destinations[routeIndex].inventory;
    if (!forecast) return;
    const names = new Map(applied.parts.map((part) => [part.id, part.name]));
    const shortageOnly = $("inventory-shortage-only").checked;
    const rows = orderByShortage(forecast.rows).filter((row) => !shortageOnly || row.firstShortDay !== null);
    const firstDate = (date) => date === null ? "期間内なし" : day(date);
    if (!rows.length) {
      $("inventory-table").replaceChildren(node("p", { class: "empty" }, "今回便を反映すると、評価期間内に不足する品目はありません。"));
      return;
    }
    table($("inventory-table"), "現地工場の品目別在庫と不足日",
      ["品目", "開始在庫（個）", "使用（個/日）", "今回の積載（個）", "出荷なしの初回不足", "今回便込みの初回不足", "不足（個）", "不足日数", "期末在庫（個）"],
      rows.map((row) => [node("span", { class: "part-label" }, node("span", { class: "part-id" }, row.partId), names.get(row.partId)),
        fmt.format(row.onHand), fmt.format(row.dailyUse), fmt.format(row.loaded), firstDate(row.withoutShipmentFirstShortDay),
        row.firstShortDay === null ? firstDate(null) : node("strong", { class: "warn-text" }, day(row.firstShortDay)),
        fmt.format(row.shortUnits), fmt.format(row.shortDays), fmt.format(row.closing)]));
  }

  function renderInventoryChart() {
    const forecast = result.destinations[routeIndex].inventory;
    if (!forecast) return;
    const row = forecast.rows.find(({ partId }) => partId === $("inventory-part").value);
    const baseline = row.withoutShipmentFirstShortDay === null ? [] : [{ fromDay: row.withoutShipmentFirstShortDay, throughDay: forecast.horizonDay }];
    const duration = forecast.horizonDay + 1;
    function track(label, spans, showArrival) {
      const pieces = spans.map(({ fromDay, throughDay }) => {
        const bar = node("span", { class: "risk-span", "aria-hidden": "true" });
        bar.style.left = `${100 * fromDay / duration}%`;
        bar.style.width = `${100 * (throughDay - fromDay + 1) / duration}%`;
        return bar;
      });
      if (showArrival && row.loaded && forecast.arrivalDay <= forecast.horizonDay) {
        const marker = node("span", { class: "arrival-marker", title: `今回便の工場着 ${day(forecast.arrivalDay)}`, "aria-hidden": "true" });
        marker.style.left = `${100 * forecast.arrivalDay / duration}%`;
        pieces.push(marker);
      }
      const dates = spans.map(({ fromDay, throughDay }) => fromDay === throughDay ? day(fromDay) : `${day(fromDay)}〜${day(throughDay)}`);
      return node("div", { class: "risk-row" }, node("span", {}, label), node("div", { class: "risk-track" }, pieces),
        node("span", { class: dates.length ? "warn-text" : "" }, dates.length ? `不足 ${dates.join("、")}` : "期間内に不足なし"));
    }
    $("inventory-chart").replaceChildren(track("今回便なし", baseline, false), track("今回便込み", row.shortages, true),
      node("div", { class: "risk-axis" }, node("span", {}, "D+0"), node("span", {}, day(forecast.horizonDay))));
  }

  function renderCollection() {
    const { loads, warehouse, prediction, fareYen, costYen, proven } = result.domestic;
    const names = new Map(applied.factories.map(({ id, name }) => [id, name]));
    const ports = new Map(applied.destinations.map(({ id, name }) => [id, name]));
    const trucks = loads.filter(({ mode }) => mode === "truck").length;
    const transportSummary = [`トラック ${trucks} 本 · 鉄道 ${loads.length - trucks} 本`, `${fmt.format(sum(loads, (load) => load.packages))} 梱包`,
      kg(sum(loads, (load) => load.cargoGrams)),
      `国内輸送・保管 ${yen(costYen)}（運賃 ${yen(fareYen)}）`,
      proven ? "採用した梱包群の便割当は探索完了" : "採用便は探索上限内の暫定案"];
    $("collection-total").replaceChildren(node("strong", {}, `${loads.length} 本`), ...transportSummary.map((text) => node("span", {}, text)));
    table($("transport-table"), "国内コンテナごとの便と倉庫への入庫日",
      ["国内便", "工場", "手段", "出発", "予定入庫", "荷役済み見込", "梱包", "貨物重量", "締切内の推定確率", "運賃", "倉庫からの出庫明細"],
      loads.map((load) => [load.id, names.get(load.factoryId), shippingScenario.modeNames[load.mode],
        day(load.departureDay), day(load.arrivalDay), day(load.readyBy), String(load.packages), kg(load.cargoGrams),
        load.probability === null ? "実績なし" : percent(load.probability), yen(load.fareYen),
        node("details", { class: "truck-detail" }, node("summary", {}, `${load.manifest.length} 件`),
          node("ul", {}, load.manifest.map((item) => node("li", {}, `${ports.get(item.destinationId)} · ${item.partId} · ${item.packages}梱包`))))]));
    if (!loads.length) $("transport-table").replaceChildren(node("p", { class: "empty" }, "輸出に割り当てられた国内便はありません。"));

    const warehouseSummary = [`ピーク / 容量 ${m3(warehouse.capacity)}`, `荷役 ${applied.warehouse.handlingDays}日`,
      `保管 ${fmt.format(warehouse.packageDays)} 梱包日`, `保管費 ${yen(warehouse.costYen)}`];
    $("warehouse-total").replaceChildren(node("strong", {}, m3(warehouse.peak)), ...warehouseSummary.map((text) => node("span", {}, text)));
    table($("warehouse-table"), "倉庫の入庫・出庫と保管容積", ["日", "入庫（梱包）", "出庫（梱包）", "日末在庫（梱包）", "日末在庫（m³）", "入庫直後の容積 / 上限"],
      warehouse.days.map((event) => [day(event.day), fmt.format(event.inbound), fmt.format(event.outbound), fmt.format(event.closingPackages),
        m3(event.closingVolume), meters(`${day(event.day)}の使用量`, `${m3(event.peak)} / ${m3(warehouse.capacity)}`, event.peak / warehouse.capacity)]));
    if (!warehouse.days.length) $("warehouse-table").replaceChildren(node("p", { class: "empty" }, "入出庫の予定はありません。"));

    const metricText = prediction.validation ? `遅延なしのブライアスコア ${fmt.format(prediction.brier)}。手段ごとの平均で予測した場合は ${fmt.format(prediction.baselineBrier)} でした。値が小さいほど予測誤差が少ない評価です。`
      : "時系列で取り分けた検証用の実績がありません。";
    $("prediction-report").replaceChildren(node("p", {}, `${prediction.source} · 学習 ${prediction.training}件 · 検証 ${prediction.validation}件 · 利用する推定確率の下限 ${applied.domestic.onTimePct}%`),
      node("p", {}, metricText));

    const rows = result.factories.map((plan, index) => {
      const factory = applied.factories[index];
      return [node("span", { class: "part-label" }, node("span", { class: "part-id" }, factory.id), factory.name),
        producedAt(factory).map((part) => `${part.id} ${part.name}`).join("、"), day(factory.readyDay), fmt.format(plan.packages),
        String(plan.trucks.length), String(plan.rails.length),
        ...applied.destinations.map((route) => fmt.format(Object.hasOwn(plan.allocations, route.id) ? plan.allocations[route.id] : 0)), fmt.format(plan.unassigned)];
    });
    table($("collection-table"), "工場の生産品目と仕向地別に割り当てた梱包数",
      ["工場", "生産品目", "出荷可能日", "出荷梱包数", "トラック（本）", "鉄道（本）", ...applied.destinations.map((route) => route.name), "未割当梱包"], rows);
  }

  function dirty() {
    $("preset").value = "custom";
    $("run-status").textContent = "入力条件に変更あり";
  }

  function input(record, key, label, type = "number", step = 1) {
    const list = type === "days";
    const control = node("input", { type: list ? "text" : type, "aria-label": label });
    if (type === "checkbox") control.checked = record[key];
    else if (list) control.value = record[key].map((value) => Number.isFinite(value) ? value : "?").join(", ");
    else control.value = record[key];
    if (type === "number") {
      control.min = "0";
      control.step = step;
    }
    control.addEventListener("input", () => {
      if (list) {
        record[key] = control.value.trim().split(/[\s,、]+/).filter(Boolean).map((value) => /^\d+$/.test(value) ? Number(value) : NaN);
      } else {
        record[key] = type === "number" ? control.valueAsNumber : type === "checkbox" ? control.checked : control.value;
      }
      dirty();
    });
    return control;
  }

  function field(record, key, label, type, step) {
    return node("label", {}, label, input(record, key, label, type, step));
  }

  function selectedSettings(host, label, items, render) {
    const previous = host.querySelector("select")?.value;
    const select = node("select", { "aria-label": label },
      items.map((item, index) => node("option", { value: index }, `${item.id} ${item.name}`)));
    if (previous !== undefined && items[Number(previous)]) select.value = previous;
    const content = node("div");
    const update = () => content.replaceChildren(...render(items[Number(select.value)]));
    select.addEventListener("change", update);
    host.replaceChildren(node("label", { class: "inline-field" }, label, select), content);
    update();
  }

  function producedAt(factory, settings = false) {
    const scenario = settings ? draft : applied;
    return scenario.parts.filter((part) => part.factoryId === factory.id || (part.factoryId === undefined && (settings || factory.stock[part.id] > 0)));
  }

  function producerField(part) {
    const select = node("select", { "aria-label": `${part.id} 生産工場` },
      part.factoryId === undefined ? node("option", { value: "", disabled: "" }, "旧供給設定") : [],
      draft.factories.map(({ id, name }) => node("option", { value: id }, `${id} ${name}`)));
    select.value = part.factoryId ?? "";
    select.addEventListener("change", () => {
      const total = sum(draft.factories, (factory) => factory.stock[part.id]);
      if (!Number.isSafeInteger(total) || draft.factories.some((factory) => !Number.isSafeInteger(factory.stock[part.id]) || factory.stock[part.id] < 0)) {
        select.value = part.factoryId ?? "";
        error(`${part.id}の供給数を修正してから生産工場を変更してください。`);
        return;
      }
      part.factoryId = select.value;
      for (const factory of draft.factories) factory.stock[part.id] = factory.id === part.factoryId ? total : 0;
      dirty();
      renderFactorySettings();
      error("");
    });
    return select;
  }

  function renderFactorySettings() {
    selectedSettings($("factory-settings"), "編集する工場", draft.factories, (factory) => {
      const grid = node("div", { class: "fields" }, field(factory, "name", "工場名", "text"),
        field(factory, "readyDay", "出荷可能日（基準日からの日数）"));
      const services = shippingScenario.modes.map((mode) => {
        const service = factory.transport[mode];
        const name = shippingScenario.modeNames[mode];
        return node("fieldset", { class: "service-fields" }, node("legend", {}, name), node("div", { class: "fields" },
          field(service, "distanceKm", `${name}の輸送距離（km）`), field(service, "days", `${name}の所要日数`),
          field(service, "payloadKg", `${name}の積載上限（kg/本）`, "number", 0.001),
          field(service, "yen", `${name}の運賃（円/本）`), field(service, "daysOut", `${name}の出発日一覧（カンマ区切り）`, "days"),
          field(service, "slots", `${name}の1日あたり予約枠（本）`)));
      });
      const supply = node("div", { class: "table-scroll" });
      const parts = producedAt(factory, true);
      if (parts.length) table(supply, "工場の品目別供給数", ["生産品目", "供給可能数（梱包）"], parts.map((part) => [
        `${part.id} ${part.name}`, input(factory.stock, part.id, `${part.id} ${part.name} 供給可能数（梱包）`),
      ]));
      else supply.append(node("p", { class: "empty" }, "この工場には生産品目が割り当てられていません。"));
      return [grid, ...services, supply];
    });
  }

  function destinationDemandSettings(route) {
    const emptyStock = Object.fromEntries(draft.parts.map(({ id }) => [id, { onHand: 0, dailyUse: 0 }]));
    const saved = route.local;
    const local = route.local = { enabled: saved !== undefined, departureDay: route.cutoffDay, seaDays: 0, localDays: 0,
      horizonDay: Math.max(30, route.cutoffDay), useForDemand: false, ...saved, stock: { ...emptyStock, ...saved?.stock } };
    const enabled = input(local, "enabled", "現地在庫試算を有効にする", "checkbox");
    const automatic = input(local, "useForDemand", "現地在庫から今回便の必要数を算定する", "checkbox");
    const voyage = node("div", { class: "fields" }, field(local, "departureDay", "名古屋港の出港日（基準日からの日数）"),
      field(local, "seaDays", "船便の所要日数（出港から現地港着まで）"), field(local, "localDays", "現地港から工場までの日数"),
      field(local, "horizonDay", "評価終了日（基準日からの日数）"));
    const stock = node("div", { class: "table-scroll" });
    table(stock, "現地工場の品目別在庫と日次使用量", ["品目", "開始時在庫（個）", "1日あたりの使用量（個/日）"], draft.parts.map((part) => [
      `${part.id} ${part.name}`, input(local.stock[part.id], "onHand", `${part.id} ${part.name} 開始時在庫（個）`),
      input(local.stock[part.id], "dailyUse", `${part.id} ${part.name} 1日あたりの使用量（個/日）`),
    ]));
    const localSettings = node("div", { class: "local-settings" }, voyage, stock,
      node("label", { class: "checkbox automatic-demand" }, automatic, "工場着から評価終了日までの必要数を今回便に反映する"));

    const manual = node("div", { class: "table-scroll" });
    route.demand = Object.fromEntries(draft.parts.map(({ id }) => [id, route.demand?.[id] ?? { minimum: 0, target: 0 }]));
    table(manual, "仕向地の品目別必要量", ["品目", "最低必要数（個）", "希望数（個）"], draft.parts.map((part) => [
      `${part.id} ${part.name}`, input(route.demand[part.id], "minimum", `${part.id} ${part.name} 最低必要数（個）`),
      input(route.demand[part.id], "target", `${part.id} ${part.name} 希望数（個）`),
    ]));
    const manualTitle = node("h3", { class: "manual-demand-title" }, "今回便の出荷必要数（手入力）");
    const note = node("p", { class: "inventory-note" }, "工場に届く前の不足は、現地在庫画面の追加補充で確認できます。");
    function update() {
      const derived = enabled.checked && automatic.checked;
      localSettings.hidden = !enabled.checked;
      manual.hidden = derived;
      manualTitle.hidden = derived;
      note.hidden = !derived;
    }
    enabled.addEventListener("input", update);
    automatic.addEventListener("input", update);
    update();
    return [node("label", { class: "checkbox" }, enabled, "現地在庫試算を有効にする"), localSettings, note, manualTitle, manual];
  }

  function renderSettings() {
    selectedSettings($("destination-settings"), "編集する仕向地", draft.destinations, (route) => {
      const grid = node("div", { class: "fields" }, field(route, "name", "仕向地名", "text"), field(route, "port", "到着港", "text"),
        field(route, "cutoffDay", "搬入締切（基準日からの日数）"), field(route, "loadKg", "貨物重量上限（kg/本）", "number", 0.001),
        draft.containers.map(({ id, name }) => field(route.slots, id, `${name}の予約枠（本）`)));
      return [grid, ...destinationDemandSettings(route)];
    });

    const partFields = [
      ["name", "品目名", "text"], ["unitKg", "1個の質量（kg）", "number", 0.001], ["unitsPerPack", "入数"],
      ["packageKg", "梱包材（kg）", "number", 0.001], ["length", "長さ（mm）"], ["width", "幅（mm）"], ["height", "高さ（mm）"],
      ["stack", "段積み上限"], ["rotate", "平面90°回転", "checkbox"],
    ];
    table($("part-settings"), "部品の梱包条件", ["コード", "生産工場", ...partFields.map(([, label]) => label)], draft.parts.map((part) => [part.id, producerField(part),
      ...partFields.map(([key, label, type, step]) => input(part, key, `${part.id} ${label}`, type, step)),
    ]));

    renderFactorySettings();

    const domesticType = node("select", { "aria-label": "国内輸送コンテナの種別" },
      draft.containers.map(({ id, name }) => node("option", { value: id }, `${id} ${name}`)));
    domesticType.value = draft.domestic.typeId;
    domesticType.addEventListener("change", () => {
      draft.domestic.typeId = domesticType.value;
      dirty();
    });
    $("warehouse-settings").replaceChildren(node("div", { class: "fields" }, node("label", {}, "国内輸送コンテナの種別", domesticType),
      field(draft.domestic, "securingKg", "国内コンテナ1本の固定材質量（kg）", "number", 0.001),
      field(draft.domestic, "onTimePct", "締切内の推定確率の下限（%）"), field(draft.warehouse, "capacityM3", "倉庫の有効保管容積（m³）", "number", 0.001),
      field(draft.warehouse, "handlingDays", "入庫から出荷可能になるまでの日数"), field(draft.warehouse, "yenPerPackDay", "保管費（円/梱包・日）")));
    $("history-source").textContent = `${draft.history.source} · ${fmt.format(draft.history.records.length)}件`;

    const containerFields = [
      ["name", "種別名", "text"], ["length", "内寸長さ（mm）"], ["width", "内寸幅（mm）"], ["height", "内寸高（mm）"],
      ["doorWidth", "開口幅（mm）"], ["doorHeight", "開口高（mm）"], ["tareKg", "自重（kg）", "number", 0.001],
      ["payloadKg", "最大積載質量（kg）", "number", 0.001],
    ];
    const specs = node("div", { class: "table-scroll" });
    table(specs, "コンテナの内寸と重量", ["コード", ...containerFields.map(([, label]) => label)], draft.containers.map((type) => [type.id,
      ...containerFields.map(([key, label, kind, step]) => input(type, key, `${type.id} ${label}`, kind, step)),
    ]));
    $("container-settings").replaceChildren(node("div", { class: "fields" }, field(draft, "securingKg", "コンテナ1本の固定材質量（kg）", "number", 0.001)), specs);
  }

  function error(message) {
    $("app-error").hidden = !message;
    $("app-error").textContent = message;
  }

  function run(openResults = false) {
    let next;
    try {
      next = shippingPlanner.planShipment(draft);
    } catch (failure) {
      error(failure.message);
      tab("settings", true);
      return;
    }
    result = next;
    applied = structuredClone(draft);
    routeIndex = Math.min(routeIndex, applied.destinations.length - 1);
    containerIndex = 0;
    error("");
    $("factory-count").textContent = `国内${applied.factories.length}工場`;
    $("destination-count").textContent = `${applied.destinations.length}仕向地`;
    $("run-status").textContent = $("preset").value === "custom" ? "編集条件で試算済み" : "合成データで試算済み";
    $("inventory-destination").replaceChildren(...applied.destinations.map((route, index) => node("option", { value: index }, route.name)));
    renderSummary();
    renderDestinations();
    renderRoute();
    renderCollection();
    renderSettings();
    if (openResults) {
      tab("shipping", true);
      window.scrollTo(0, 0);
    }
  }

  function save(filename, data) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
    const link = node("a", { href: url, download: filename, hidden: "" });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  $("container-selector").addEventListener("change", () => {
    containerIndex = Number($("container-selector").value);
    renderContainer();
  });
  $("shortage-only").addEventListener("change", renderDemand);
  $("inventory-destination").addEventListener("change", () => {
    routeIndex = Number($("inventory-destination").value);
    containerIndex = 0;
    renderDestinations();
    renderRoute();
  });
  $("inventory-part").addEventListener("change", renderInventoryChart);
  $("inventory-shortage-only").addEventListener("change", renderInventoryTable);
  $("open-inventory").addEventListener("click", () => tab("inventory", true));
  $("show-replenishment").addEventListener("click", () => {
    $("replenishment-panel").focus({ preventScroll: true });
    $("replenishment-panel").scrollIntoView({ block: "start" });
  });
  $("settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    run(true);
  });
  $("preset").addEventListener("change", () => {
    draft = shippingScenario.sample($("preset").value);
    run(true);
  });
  $("export-result").addEventListener("click", () => save("nagoya-shipment-plan.json", { conditions: applied, result }));
  $("export-settings").addEventListener("click", () => {
    try {
      shippingScenario.normalize(draft);
      save("nagoya-shipment-conditions.json", draft);
      error("");
    } catch (failure) {
      error(failure.message);
    }
  });
  $("import-settings").addEventListener("click", () => $("settings-file").click());
  $("settings-file").addEventListener("change", async () => {
    const [file] = $("settings-file").files;
    $("settings-file").value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const conditions = shippingScenario.upgrade(parsed?.conditions ?? parsed);
      shippingScenario.normalize(conditions);
      draft = conditions;
      dirty();
      renderSettings();
      error("");
    } catch (failure) {
      error(`条件ファイルを読み込めませんでした。${failure.message}`);
    }
  });

  $("import-history").addEventListener("click", () => $("history-file").click());
  $("history-file").addEventListener("change", async () => {
    const [file] = $("history-file").files;
    $("history-file").value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      draft.history = shippingScenario.normalizeHistory({ source: file.name, records: Array.isArray(parsed) ? parsed : parsed?.records });
      $("history-source").textContent = `${draft.history.source} · ${fmt.format(draft.history.records.length)}件`;
      dirty();
      error("");
    } catch (failure) {
      error(`輸送実績を読み込めませんでした。${failure.message}`);
    }
  });

  run();
})();
