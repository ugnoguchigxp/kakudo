(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const fmt = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 3 });
  const kg = (grams) => `${fmt.format(grams / 1000)} kg`;
  const kn = (force) => `${fmt.format(Math.round(force * 100) / 100)} kN`;
  const m3 = (volume) => `${fmt.format(volume / 1e9)} m³`;
  const mm = (length) => `${fmt.format(length)} mm`;
  const dimensions = ({ length, width, height }) => `${fmt.format(length)} × ${fmt.format(width)} × ${mm(height)}`;
  const yen = (price) => `${fmt.format(price)} 円`;
  const day = (value) => value < 0 ? `D-${-value}` : `D+${value}`;
  const percent = (value) => `${Math.round(value * 100)}%`;
  const readinessPercent = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
  const sum = (items, read) => items.reduce((total, item, index) => total + read(item, index), 0);
  const tones = ["#c0e4df", "#c9def1", "#f4dcad", "#e4d7ee", "#d3e6b9", "#f3cfbd", "#d4dff0", "#f0c9d3", "#b8dedd", "#cbd6f0"];
  const tabNames = ["shipping", "collection", "inventory", "settings"];
  const quickButtons = [...$("quick-actions").querySelectorAll("button")];
  let draft = shippingScenario.sample();
  let applied = null;
  let result = null;
  let settingsPending = false;
  let quickComparison = null;
  let routeIndex = 0;
  let containerIndex = 0;
  let packing3d = null;
  let showPacking3d = true;
  let selectedPackingItem = null;
  let partModel = null;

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

  function quickBaseline() {
    return quickComparison?.before ?? { conditions: applied, plan: result, preset: $("preset").value };
  }

  function quickChoices({ conditions, plan }) {
    const route = conditions.destinations[routeIndex];
    const reservedTypes = conditions.containers.filter(({ id }) => route.slots[id] > 0);
    const slotCount = sum(reservedTypes, ({ id }) => route.slots[id]);
    const volume = ({ length, width, height }) => length * width * height;
    const [smallest] = reservedTypes.sort((a, b) => volume(a) - volume(b));
    const earlier = Math.min(3, route.cutoffDay);
    const demand = plan.destinations[routeIndex].demand;
    return {
      slots: {
        enabled: slotCount > 1,
        apply(edited) {
          edited.slots = Object.fromEntries(conditions.containers.map(({ id }) => [id, Number(id === smallest.id)]));
          return `予約枠 ${fmt.format(slotCount)}本 → ${smallest.name} 1本`;
        },
      },
      cutoff: {
        label: earlier ? `搬入締切を${earlier}日早める` : "搬入締切を早める",
        enabled: earlier > 0,
        apply(edited) {
          edited.cutoffDay -= earlier;
          return `搬入締切 ${day(route.cutoffDay)} → ${day(edited.cutoffDay)}`;
        },
      },
      demand: {
        enabled: demand.some(({ target }) => target > 0),
        apply(edited) {
          const quantity = demand.map(({ partId, minimum, target }) => [partId, { minimum, target: target + Math.ceil(target / 5) }]);
          edited.demand = Object.fromEntries(quantity);
          const automatic = edited.local?.enabled !== false && edited.local?.useForDemand === true;
          if (automatic) edited.local.useForDemand = false;
          const before = fmt.format(sum(demand, ({ target }) => target));
          const after = fmt.format(sum(quantity, ([, { target }]) => target));
          return `希望数 ${before} → ${after} 個${automatic ? "（在庫から算定した数を手入力に切り替えて増量）" : ""}`;
        },
      },
    };
  }

  function renderQuickPlan() {
    $("quick-plan").hidden = false;
    $("quick-destination").textContent = applied.destinations[routeIndex].name;
    $("quick-actions").hidden = settingsPending;
    $("quick-pending").hidden = !settingsPending;
    const choices = quickChoices(quickBaseline());
    const active = quickComparison ? (quickComparison.routeIndex === routeIndex ? quickComparison.change : null) : "original";
    for (const button of quickButtons) {
      const change = button.dataset.change;
      const choice = choices[change];
      button.setAttribute("aria-pressed", String(change === active));
      button.disabled = choice?.enabled === false;
      if (choice?.label) button.textContent = choice.label;
    }

    $("quick-comparison").hidden = !quickComparison;
    if (!quickComparison) return;
    const { before, detail } = quickComparison;
    const changedRoute = applied.destinations[quickComparison.routeIndex].name;
    $("quick-change").textContent = `${changedRoute} · ${detail}`;
    const previous = before.plan.destinations[routeIndex];
    const current = result.destinations[routeIndex];
    const packages = ({ containers }) => sum(containers, (box) => box.packages);
    const metrics = [
      ["コンテナ本数", previous.containers.length, current.containers.length, "本"],
      ["出荷する梱包数", packages(previous), packages(current), "梱包"],
      ["最低必要数の不足", previous.minimumShortfall, current.minimumShortfall, "個", true],
      ["希望数の不足", previous.targetShortfall, current.targetShortfall, "個", true],
    ];
    $("quick-metrics").replaceChildren(...metrics.map(([label, from, to, unit, shortage]) => node("div", {},
      node("dt", {}, label),
      node("dd", {}, `${fmt.format(from)} → `, node("strong", { class: shortage && to > from ? "warn-text" : "" }, `${fmt.format(to)} ${unit}`)))));
  }

  function tryQuickChange(change) {
    if (settingsPending || !result) return;
    const before = quickBaseline();
    if (change === "original") {
      if (!quickComparison) return;
      quickComparison = null;
      showPlan(structuredClone(before.conditions), before.plan, before.preset);
      return;
    }

    const choice = quickChoices(before)[change];
    if (!choice?.enabled || (quickComparison?.change === change && quickComparison.routeIndex === routeIndex)) return;
    const conditions = structuredClone(before.conditions);
    const detail = choice.apply(conditions.destinations[routeIndex]);
    let next;
    try {
      next = shippingPlanner.planShipment(conditions);
    } catch (failure) {
      error(failure.message);
      return;
    }
    quickComparison = { before, change, routeIndex, detail };
    showPlan(conditions, next, "custom");
  }

  function renderRoute() {
    renderQuickPlan();
    const route = applied.destinations[routeIndex];
    const plan = result.destinations[routeIndex];
    const weightBound = plan.capacityBounds.weight > 1 && plan.capacityBounds.weight === plan.containerLowerBound ? "（重量）" : "";
    const bound = plan.containers.length ? ` · この出荷量に必要な下限 ${plan.containerLowerBound}本${weightBound}` : "";
    const voyage = plan.inventory ? ` · 出港 ${day(plan.inventory.departureDay)} · 工場着 ${day(plan.inventory.arrivalDay)}` : "";
    const incomplete = plan.containers.filter(({ securingPlan }) => securingPlan.status !== "calculated").length;
    const securing = incomplete ? ` · 荷締め未成立 ${incomplete}本` : "";
    $("route-description").textContent = `${route.name} · ${route.port}行き · 搬入締切 ${day(route.cutoffDay)}${voyage}${bound}${securing}`;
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

  function securingStatus(plan) {
    if (plan.status === "calculated") return "荷締め 計算成立";
    return plan.status === "unconfigured" ? "荷締め設備の入力が必要" : "荷締め条件が不足";
  }

  function securingQuantities(plan) {
    const quantities = `計算した当て木 ${fmt.format(plan.blocks.length)}個 · ベルト ${fmt.format(plan.belts.length)}本`;
    return plan.method === "group" ? `${quantities} · 一体化資材 ${fmt.format(plan.groups.length)}セット` : quantities;
  }

  function equipmentItems(plan) {
    const number = (index) => String(index + 1).padStart(3, "0");
    return [
      ...(plan.groups ?? []).flatMap((group) => [
        { ...group.kit, name: `荷まとめ ${group.id}の一体化資材`, unit: group.id, kind: "kit", top: group.top, packages: group.packages,
          limiting: group.limiting, tone: "#52706a", layer: 0, gear: true },
        { ...group.cap, name: `荷まとめ ${group.id}の荷重分散天板`, unit: group.id, kind: "cap", tone: "#52706a", layer: 0, gear: true },
      ]),
      ...plan.blocks.map((item, index) => ({ ...item, name: `当て木 A${number(index)}`, kind: "block", tone: "#bb7b3f", layer: 0, gear: true })),
      ...plan.belts.map((item, index) => ({ ...item, name: `固定ベルト B${number(index)}`, kind: "belt", tone: "#235ba7", layer: 0, gear: true,
        x: item.anchor.x - (item.widthMm ?? 12) / 2, y: item.farAnchor ? item.anchor.y : item.anchor.y - 6,
        length: item.widthMm ?? 12, width: item.farAnchor ? item.farAnchor.y - item.anchor.y : 12 })),
    ];
  }

  function renderSecuringPositions() {
    const box = result.destinations[routeIndex].containers[containerIndex];
    if (!box || !$("securing-positions").open) return;
    const kind = $("securing-device-type").value;
    const grouped = box.securingPlan.method === "group";
    const items = equipmentItems(box.securingPlan).filter((item) => item.kind === kind);
    const coordinates = ({ x, y, z }) => `${fmt.format(x)}／${fmt.format(y)}／${fmt.format(z)} mm`;
    const headings = kind === "kit" ? ["一体化資材", "対象", "パレット位置（奥行／幅／高さ）", "全体の高さ", "セットの質量"]
      : ["荷締め具", grouped ? "荷まとめ" : "積み山", "床取付点（奥行／幅／高さ）",
        kind === "belt" ? (grouped ? "反対側の床取付点" : "荷姿の金具") : "当て木の位置", grouped ? "標準張力 STF／許容" : "耐力"];
    table($("securing-table"), "荷締め具の取付位置", headings,
      items.map((item) => {
        const show = node("button", { type: "button", class: "part-link", title: "配置を確認" }, item.name);
        show.addEventListener("click", () => showEquipmentPosition(item));
        if (kind === "kit") return [show, `${fmt.format(item.packages)}梱包`, coordinates(item), mm(item.top), kg(item.grams)];
        const attachment = item.farAnchor ?? item.lug ?? item;
        const load = item.stfKn ?? item.loadKn;
        return [show, fmt.format(item.unit), coordinates(item.anchor), coordinates(attachment),
          load === undefined ? kn(item.capacityKn) : `${kn(load)} / ${kn(item.capacityKn)}`];
      }));
  }

  function showEquipmentPosition(item) {
    $("packing-show-gear").checked = true;
    if (!showPacking3d && !$("packing-show-3d").disabled) $("packing-show-3d").click();
    if (showPacking3d && packing3d) {
      $("packing-layer").selectedIndex = 0;
      filterPackingView();
      packing3d.focusEquipment(item.name);
      $("packing-scene").scrollIntoView({ block: "nearest" });
      return;
    }
    filterPackingView();
    const marker = [...$("drawing").querySelectorAll(".gear")].find((button) => button.title === item.name);
    marker?.click();
    marker?.focus();
  }

  function securingSummary(type, box) {
    const { center, securingPlan: plan } = box;
    const { frontGapMm, doorGapMm } = box.securingReview;
    const grouped = plan.method === "group";
    const details = plan.status === "calculated" ? [
      node("p", {}, securingQuantities(plan)),
      node("p", {}, grouped ? `一体化資材とベルト ${kg(plan.grams)}` : `${fmt.format(plan.design.units)}積み山 · 荷締め具 ${kg(plan.grams)}`),
      plan.limiting ? node("p", {}, `最も厳しい条件は荷まとめ ${plan.limiting.unit}の${plan.limiting.transport}・${plan.limiting.direction}方向。必要 ${kn(plan.limiting.demandKn)} ／ 保持可能 ${kn(plan.limiting.holdingKn)}`) : [],
      node("p", {}, `必要な水平保持力（方向別） ${plan.directions.map(({ label, horizontalKn }) => `${label} ${kn(horizontalKn)}`).join(" · ")}`),
    ] : [node("ul", {}, plan.issues.slice(0, 3).map((issue) => node("li", {}, issue))),
      plan.issues.length > 3 ? node("p", {}, `ほか ${plan.issues.length - 3}件は結果JSONを参照`) : []];
    return node("div", { class: "securing-review", role: "group", "aria-label": "荷締め計算", "data-status": plan.status },
      node("strong", {}, securingStatus(plan)),
      type.restraint?.enabled ? node("p", {}, type.restraint.name) : [],
      ...details,
      node("p", {}, `重心は奥から ${percent(center.x / type.length)}、幅の端から ${percent(center.y / type.width)}`),
      node("p", {}, `貨物端から奥の壁まで ${mm(frontGapMm)}、扉まで ${mm(doorGapMm)}`));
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
    const floorFraction = box.floorArea / (type.length * type.width);
    const emptyVolume = box.insideVolume - box.cargoVolume - box.materialVolume;
    $("container-metrics").replaceChildren(
      node("h3", {}, type.name), stats,
      meters("梱包の容積", `${m3(box.cargoVolume)} / ${m3(box.insideVolume)}`, box.cargoVolume / box.insideVolume),
      meters("梱包が使う床面", percent(floorFraction), floorFraction),
      meters("積載重量（固定材込み）", `${kg(charge)} / ${kg(box.limitGrams)}`, charge / box.limitGrams),
      node("p", { class: "packing-view-hint" }, `固定材 ${kg(box.securingGrams)} · 配置分 ${m3(box.materialVolume)}`),
      node("p", { class: "packing-view-hint" }, `空き容積 ${m3(emptyVolume)} · 貨物の推定重心高 ${mm(Math.round(box.center.z))}`),
      node("div", { class: "gross" }, node("span", {}, "推定総重量（自重込み）"), node("strong", {}, kg(box.grossGrams))),
      securingSummary(type, box));

    $("dimensions").textContent = dimensions(type);
    const equipment = equipmentItems(box.securingPlan);
    $("packing-material-key").hidden = box.materials.length === 0 && box.securingPlan.blocks.length === 0;
    $("packing-group-key").hidden = !box.securingPlan.groups?.length;
    $("packing-belt-key").hidden = box.securingPlan.belts.length === 0;
    $("packing-gear-control").hidden = equipment.length === 0;
    $("securing-positions").hidden = equipment.length === 0;
    const deviceType = $("securing-device-type");
    for (const option of deviceType.options) option.disabled = !equipment.some((item) => item.kind === option.value);
    if (!deviceType.value || deviceType.selectedOptions[0]?.disabled) {
      deviceType.value = box.securingPlan.belts.length ? "belt" : equipment[0]?.kind ?? "block";
    }
    renderSecuringPositions();
    const layers = box.placements.reduce((highest, item) => Math.max(highest, item.layer), 1);
    $("packing-layer").replaceChildren(
      node("option", { value: layers }, "全段"),
      ...Array.from({ length: layers - 1 }, (_, index) => node("option", { value: index + 1 }, `${index + 1}段目まで`)),
    );
    $("packing-layer").disabled = layers === 1;
    const units = [];
    const placements = box.placements.map((item, index) => {
      const unit = item.bay === undefined ? (item.support === null ? index + 1 : units[item.support]) : item.bay + 1;
      units.push(unit);
      return { ...item, part: parts.get(item.partId), tone: parts.get(item.partId).tone, number: index + 1, unit };
    });
    const materials = box.materials.map((item) => ({ ...item, tone: "#b47a49", layer: 0 }));
    showSelection();
    if (showPacking3d) {
      packing3d ??= shippingPackingView.create($("packing-scene"), () => {
        useFloorFallback();
        if (result.destinations[routeIndex].containers.length) renderContainer();
      });
      if (packing3d) {
        packing3d.load(type, [...placements, ...materials, ...equipment], (item) => showSelection(item, factories));
        filterPackingView();
        return;
      }
      useFloorFallback();
    }
    renderFloorPlan(box, type, [...materials, ...equipment.filter(({ kind }) => kind === "kit"), ...placements,
      ...equipment.filter(({ kind }) => kind === "belt" || kind === "block")], factories);
    filterPackingView();
  }

  function setPackingView(use3d) {
    showPacking3d = use3d;
    $("packing-show-3d").setAttribute("aria-pressed", String(use3d));
    $("packing-show-floor").setAttribute("aria-pressed", String(!use3d));
    $("packing-3d").hidden = !use3d;
    $("packing-floor").hidden = use3d;
  }

  function useFloorFallback() {
    const wasFocused = document.activeElement === $("packing-show-3d") || $("packing-3d").contains(document.activeElement);
    $("packing-show-3d").disabled = true;
    $("packing-view-status").hidden = false;
    setPackingView(false);
    if (wasFocused) $("packing-show-floor").focus();
  }

  function showSelection(item, factories) {
    selectedPackingItem = item;
    $("selected-model").hidden = !item?.part;
    const detail = $("selected-box");
    if (!item) {
      detail.textContent = "梱包や固定材を選ぶと寸法・重量・位置を確認できます。";
    } else if (item.kind === "belt" && item.farAnchor) {
      detail.textContent = `${item.name} ｜ 荷まとめ ${item.unit}に上掛け・長さ ${mm(Math.ceil(item.lengthMm))}・標準張力 ${kn(item.stfKn)} ／ 許容 ${kn(item.capacityKn)} ｜ 奥から ${mm(item.anchor.x)}の左右の床リング、高さ ${mm(item.anchor.z)}`;
    } else if (item.kind === "belt") {
      detail.textContent = `${item.name} ｜ 積み山 ${item.unit}・長さ ${mm(item.lengthMm)}・許容張力 ${kn(item.capacityKn)} ｜ 床取付点は奥から ${mm(item.anchor.x)}、幅方向 ${mm(item.anchor.y)}、荷姿の取付高さ ${mm(item.lug.z)}`;
    } else if (item.kind === "block") {
      detail.textContent = `${item.name} ｜ 積み山 ${item.unit}の${item.direction}側・${dimensions(item)} ｜ 反力 ${kn(item.loadKn)} / ${kn(item.capacityKn)} ｜ 床取付点は奥から ${mm(item.anchor.x)}、幅方向 ${mm(item.anchor.y)}`;
    } else if (item.kind === "kit") {
      detail.textContent = `${item.name} ｜ ${item.packages}梱包・資材 ${kg(item.grams)} ｜ 台座 ${dimensions(item)}・天板まで ${mm(item.top)} ｜ ${item.limiting.transport}の${item.limiting.direction}方向で必要 ${kn(item.limiting.demandKn)} ／ 保持可能 ${kn(item.limiting.holdingKn)}`;
    } else if (item.kind === "cap") {
      detail.textContent = `${item.name} ｜ ${dimensions(item)} ｜ 床から ${mm(item.z)}`;
    } else if (!item.part) {
      detail.textContent = `${item.name} ｜ ${dimensions(item)}・${kg(item.grams)} ｜ 奥から ${mm(item.x)}、幅方向 ${mm(item.y)}`;
    } else {
      detail.replaceChildren(
        node("strong", {}, `${item.partId} ${item.part.name}`),
        ` ｜ ${dimensions(item)}・${kg(item.grossGrams)}・${item.layer}段目 ｜ 上載 ${kg(item.loadAboveGrams)} / ${kg(item.maxTopGrams)}`,
        node("span", { class: "position-detail" },
          `奥から ${mm(item.x)}、幅方向 ${mm(item.y)}、床から ${mm(item.z)} ｜ ${factories.get(item.factoryId)}${item.bay === undefined ? "" : ` ｜ 荷まとめ ${item.unit}`}`),
      );
    }
  }

  function renderFloorPlan(box, type, items, factories) {
    const longest = Math.max(...applied.containers.map(({ length }) => length));
    $("drawing").style.width = percent(type.length / longest);
    const floor = node("div", { class: "floor" });
    floor.style.aspectRatio = `${type.length} / ${type.width}`;
    for (const item of items) {
      const label = item.part ? `${item.partId} ${item.part.name} ${item.layer}段目（配置${item.number}）` : item.name;
      const button = node("button", { type: "button", class: item.gear ? `crate gear gear-${item.kind}` : "crate", "aria-label": label, title: label,
        "aria-pressed": "false", "data-layer": item.layer }, item.partId ?? (item.gear ? "" : "固定材"));
      button.style.setProperty("--tone", item.tone);
      button.style.left = `${item.x / type.length * 100}%`;
      button.style.top = `${item.y / type.width * 100}%`;
      button.style.width = `${item.length / type.length * 100}%`;
      button.style.height = `${item.width / type.width * 100}%`;
      button.addEventListener("click", () => {
        floor.querySelector('.crate[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
        button.setAttribute("aria-pressed", "true");
        showSelection(item, factories);
      });
      floor.append(button);
    }
    const center = node("span", { class: "mass-center", "aria-hidden": "true" });
    center.style.left = `${box.center.x / type.length * 100}%`;
    center.style.top = `${box.center.y / type.width * 100}%`;
    floor.append(center);
    $("drawing").replaceChildren(floor, node("div", { class: "diagram-axis" },
      node("span", {}, "奥（前壁）"), node("span", { class: "center-legend" }, "貨物の推定重心"), node("span", {}, "扉")));
  }

  function filterPackingView() {
    const maxLayer = Number($("packing-layer").value);
    const showGear = $("packing-show-gear").checked;
    if (showPacking3d) {
      packing3d.filter(maxLayer, showGear);
      return;
    }
    for (const crate of $("drawing").querySelectorAll(".crate")) {
      crate.hidden = Number(crate.dataset.layer) > maxLayer || (!showGear && crate.classList.contains("gear"));
      if (crate.hidden && crate.getAttribute("aria-pressed") === "true") {
        crate.setAttribute("aria-pressed", "false");
        showSelection();
      }
    }
  }

  function openPartModel(raw, placement) {
    let part;
    try {
      part = shippingScenario.packagedPart(raw);
    } catch (failure) {
      error(failure.message);
      return;
    }
    const size = placement ?? part;
    $("part-model-title").textContent = `${part.id} ${part.name}の梱包外寸`;
    for (const axis of ["length", "width", "height"]) $(`part-model-${axis}`).textContent = mm(size[axis]);
    const density = Math.round(part.grossGrams * 1e6 / part.volume);
    $("part-model-properties").replaceChildren(
      node("span", {}, `1梱包 ${kg(part.grossGrams)}（うち梱包材 ${kg(part.packagingGrams)}） · ${m3(part.volume)}・${fmt.format(density)} kg/m³`),
      node("span", { class: "position-detail" }, `許容上載荷重 ${kg(part.maxTopGrams)}・最大${part.stack}段`),
    );
    $("part-model-dialog").showModal();
    const scene = $("part-model-scene");
    if (scene.hidden) return;
    partModel ??= shippingPackingView.create(scene, () => { scene.hidden = true; }, true);
    if (!partModel) {
      scene.hidden = true;
      return;
    }
    const { length, width, height } = size;
    const tone = tones[draft.parts.findIndex(({ id }) => id === part.id) % tones.length] ?? tones[0];
    partModel.load({ length, width, height, doorWidth: width, doorHeight: height },
      [{ length, width, height, x: 0, y: 0, z: 0, tone }], () => {});
  }

  function partModelButton(part) {
    const button = node("button", { class: "part-link part-label", type: "button", "aria-haspopup": "dialog" },
      node("span", { class: "part-id" }, part.id), part.name);
    button.addEventListener("click", () => openPartModel(part));
    return button;
  }

  function renderDemand() {
    const plan = result.destinations[routeIndex];
    const shortageOnly = $("shortage-only").checked;
    const planningBasis = plan.inventory?.useForDemand ? `工場着から ${day(plan.inventory.horizonDay)} までの必要数で算定 · ` : "";
    $("demand-description").textContent = `${planningBasis}最低量の不足 ${fmt.format(plan.minimumShortfall)}個 · 希望量の不足 ${fmt.format(plan.targetShortfall)}個`;
    const rows = plan.demand.flatMap((item, index) => {
      if (!item.target || (shortageOnly && !item.minimumShortfall)) return [];
      const part = applied.parts[index];
      const loaded = `${fmt.format(item.units)} (${fmt.format(item.packages)}梱包)`;
      return [[partModelButton(part),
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

  function renderReadiness({ readiness, minimumShortfall }) {
    const { cutoffDay, handlingDays, packages, status, bounds, loads, prediction } = readiness;
    $("readiness-cutoff").textContent = `搬入締切 ${day(cutoffDay)} · 倉庫の荷役 ${handlingDays}日 · 積付け済み ${fmt.format(packages)}梱包`;
    const shortage = $("readiness-shortfall");
    shortage.hidden = !minimumShortfall;
    shortage.textContent = minimumShortfall ? `最低必要量が ${fmt.format(minimumShortfall)}個不足しています。` : "";
    const estimated = bounds
      ? `積付け済みの全梱包が締切までに荷役を終える推定確率は ${readinessPercent.format(bounds.lower)}〜${readinessPercent.format(bounds.upper)} です。`
      : status === "no-loads" ? "荷揃いは未判定です。この仕向地に割り当てられた国内便がありません。"
        : "荷揃いは未判定です。遅延分布を推定できない国内便が含まれます。";
    $("readiness-result").textContent = estimated;
    const tableHost = $("readiness-loads");
    tableHost.hidden = !loads.length;
    if (loads.length) {
      const factories = new Map(applied.factories.map(({ id, name }) => [id, name]));
      table(tableHost, "仕向地の荷揃いに関係する国内便",
        ["国内コンテナ", "発地・輸送", "予定入庫", "締切までの余裕", "対象梱包", "締切内の荷役完了率"],
        loads.map(({ id, factoryId, mode, arrivalDay, slackDays, packages, probability }) => [
          id, `${factories.get(factoryId)} · ${shippingScenario.modeNames[mode]}`, day(arrivalDay), `${slackDays}日`, fmt.format(packages),
          probability === null ? "学習実績なし" : readinessPercent.format(probability),
        ]));
    } else tableHost.replaceChildren();
    $("readiness-evidence").textContent = `遅延実績の出典は「${prediction.source}」です（学習 ${fmt.format(prediction.training)}件）。推定範囲は、便同士の遅延の相関を仮定せずに計算します。`;
  }

  function renderInventory() {
    const destination = result.destinations[routeIndex];
    const { inventory: forecast } = destination;
    $("inventory-destination").value = String(routeIndex);
    renderReadiness(destination);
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
      ["国内便", "工場", "手段", "出発", "予定入庫", "荷役済み見込", "梱包", "貨物重量", "荷締め具", "締切内の推定確率", "運賃", "倉庫からの出庫明細"],
      loads.map((load) => [load.id, names.get(load.factoryId), shippingScenario.modeNames[load.mode],
        day(load.departureDay), day(load.arrivalDay), day(load.readyBy), String(load.packages), kg(load.cargoGrams),
        load.securingPlan.status === "calculated" ? securingQuantities(load.securingPlan) : securingStatus(load.securingPlan),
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
    if (!settingsPending) {
      settingsPending = true;
      if (result) renderQuickPlan();
    }
  }

  function input(record, key, label, type = "number", step = 1) {
    const list = type === "days";
    const optional = type === "optional-number";
    const numeric = optional || type === "number";
    const control = node("input", { type: list ? "text" : numeric ? "number" : type, "aria-label": label });
    if (type === "checkbox") control.checked = record[key];
    else if (list) control.value = record[key].map((value) => Number.isFinite(value) ? value : "?").join(", ");
    else control.value = record[key] ?? "";
    if (numeric) {
      control.min = "0";
      control.step = step;
    }
    control.addEventListener("input", () => {
      if (list) {
        record[key] = control.value.trim().split(/[\s,、]+/).filter(Boolean).map((value) => /^\d+$/.test(value) ? Number(value) : NaN);
      } else if (optional && control.value === "" && !control.validity.badInput) {
        delete record[key];
      } else {
        record[key] = numeric ? control.valueAsNumber : type === "checkbox" ? control.checked : control.value;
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

  function materialEditor(type) {
    const list = node("div");
    const materials = type.securingMaterials ?? [];
    const add = node("button", { class: "secondary", type: "button" }, "固定材を追加");
    function render() {
      list.replaceChildren(...materials.map((item, index) => {
        const remove = node("button", { class: "secondary", type: "button", "aria-label": `固定材${index + 1}を削除` }, "削除");
        remove.addEventListener("click", () => {
          materials.splice(index, 1);
          dirty();
          render();
          add.focus();
        });
        return node("fieldset", { class: "service-fields" }, node("legend", {}, `固定材 ${index + 1}`),
          node("div", { class: "fields" },
            field(item, "name", "資材名", "text"), field(item, "kg", "質量（kg）", "number", 0.001),
            field(item, "x", "奥からの位置（mm）"), field(item, "y", "幅方向の位置（mm）"),
            field(item, "length", "長さ（mm）"), field(item, "width", "幅（mm）"), field(item, "height", "高さ（mm）")),
          remove);
      }));
    }
    add.addEventListener("click", () => {
      materials.push({ name: "", x: 0, y: 0, length: 0, width: 0, height: 0, kg: 0 });
      type.securingMaterials = materials;
      dirty();
      render();
      list.lastElementChild.querySelector("input").focus();
    });
    render();
    return [list, add];
  }

  function restraintEditor(type) {
    const method = node("select", { "aria-label": "荷締め方式" },
      node("option", { value: "group" }, "荷まとめ・上掛けベルト"),
      node("option", { value: "individual" }, "積み山ごとの固定（取付グリッド）"));
    method.value = type.restraint ? (type.restraint.method ?? "individual") : "group";
    const individual = [
      ["固定床と一体化荷姿", [
        ["name", "設備名", "text"], ["pitchMm", "固定点のピッチ（mm）"], ["clearanceMm", "荷姿の各辺の作業余白（mm）"],
        ["anchorKn", "床取付点の許容力（kN）", "number", 0.001], ["deckHorizontalKn", "固定床の水平許容力（kN）", "number", 0.001],
        ["deckVerticalKn", "固定床の鉛直許容力（kN）", "number", 0.001], ["unitKg", "一体化した積み山の許容質量（kg）", "number", 0.001],
        ["unitKn", "一体化荷姿の許容力（kN）", "number", 0.001], ["liftG", "上向きの設計荷重（g）", "number", 0.001],
        ["reserveKg", "荷締め具用の重量予約（kg/本）", "number", 0.001],
      ]],
      ["当て木", [
        ["blockDepthMm", "当て木の奥行き（mm）"], ["blockWidthMm", "当て木の接触幅（mm）"],
        ["blockHeightMm", "当て木の高さ（mm）"], ["blockOffsetMm", "当て木の反力中心と固定点の許容ずれ（mm）"],
        ["blockKn", "当て木・取付セットの許容力（kN）", "number", 0.001], ["baseStopKn", "荷姿の当て面の許容力（kN）", "number", 0.001],
        ["blockKg", "当て木1個の質量（kg）", "number", 0.001],
      ]],
      ["固定ベルト", [
        ["beltLengthMm", "ベルトの使用可能長さ（mm）"], ["lugHeightMm", "荷姿の取付金具の高さ（mm）"],
        ["beltKn", "ベルトの許容張力（kN）", "number", 0.001], ["lugKn", "荷姿の取付金具の許容力（kN）", "number", 0.001],
        ["beltKg", "ベルト1本と金具の質量（kg）", "number", 0.001],
      ]],
    ];
    const grouped = [
      ["荷まとめの資材と寸法", [
        ["name", "設備名", "text"], ["bayCount", "最大荷まとめ数"], ["endClearanceMm", "奥と扉側の各余白（mm）"],
        ["bayGapMm", "荷まとめ間の離隔（mm）"], ["sideClearanceMm", "左右各側のベルト用余白（mm）"],
        ["baseMm", "パレットと滑り止めの厚さ（mm）"], ["postMm", "枠の支柱幅（mm）"],
        ["capMm", "荷重分散天板の厚さ（mm）"], ["capGapMm", "梱包上端と天板の間隔（mm）"],
        ["kitKg", "一体化資材1セットの質量（kg）", "number", 0.001], ["unitKg", "資材込みの荷まとめ質量上限（kg）", "number", 0.001],
        ["unitKn", "枠と内部固定の水平許容力（kN）", "number", 0.001], ["capKn", "天板と枠の許容押付力（kN）", "number", 0.001],
        ["friction", "床・滑り止め・台座の確認済み設計摩擦係数", "number", 0.001],
        ["liftG", "上向きの設計荷重（g）", "number", 0.001], ["reserveKg", "荷締め資材の重量予約（kg/本）", "number", 0.001],
      ]],
      ["床リングと上掛けベルト", [
        ["anchorXsMm", "左右で対になる床リングの位置（奥からのmm、カンマ区切り）", "days"],
        ["anchorInsetMm", "側面から床リングまでの距離（mm）"], ["anchorHeightMm", "床リングの高さ（mm）"],
        ["anchorKn", "使用角度での床リング1個の許容張力（kN）", "number", 0.001], ["sideRailKn", "側面レール片側の総許容張力（kN）", "number", 0.001],
        ["stfKn", "ベルトの標準張力 STF（kN）", "number", 0.001], ["beltKn", "ベルトの許容張力（kN）", "number", 0.001],
        ["beltLengthMm", "ベルトの使用可能長さ（mm）"], ["beltWidthMm", "ベルトの幅（mm）"], ["beltKg", "ベルト1本と金具の質量（kg）", "number", 0.001],
      ]],
    ];
    const versions = new Map(type.restraint ? [[method.value, type.restraint]] : []);
    const body = node("div");
    function render() {
      const useGroups = method.value === "group";
      if (!versions.has(method.value)) {
        const defaults = useGroups ? shippingScenario.sampleGroupedRestraint(type) : shippingScenario.sampleRestraint();
        versions.set(method.value, { ...defaults, enabled: false });
      }
      const equipment = versions.get(method.value);
      const enableLabel = "入力した設備と資材で荷締めを計算";
      const enabled = input(equipment, "enabled", enableLabel, "checkbox");
      const fields = node("div", {}, (useGroups ? grouped : individual).map(([heading, specs]) => node("fieldset", { class: "service-fields" },
        node("legend", {}, heading), node("div", { class: "fields" }, specs.map((spec) => field(equipment, ...spec))))));
      fields.hidden = !enabled.checked;
      enabled.addEventListener("input", () => { type.restraint = equipment; fields.hidden = !enabled.checked; });
      const explanation = useGroups
        ? "梱包を緩衝材と締結材で枠・台座に一体化し、台座の接地面全体に滑り止めを敷きます。実演値は使用資材の定格、確認済みの摩擦係数、実機の床リング位置と耐力に置き換えてください。"
        : "定格付きの床取付グリッドと、梱包を台座まで一体化した荷姿を使います。実演値は使用機材の仕様に置き換えてください。";
      body.replaceChildren(node("p", { class: "packing-view-hint" }, explanation),
        node("label", { class: "checkbox" }, enabled, enableLabel), fields);
    }
    method.addEventListener("change", () => { render(); type.restraint = versions.get(method.value); dirty(); });
    render();
    return [node("label", { class: "inline-field" }, "荷締め方式", method), body];
  }

  function renderSettings() {
    selectedSettings($("destination-settings"), "編集する仕向地", draft.destinations, (route) => {
      const seaArea = node("select", { "aria-label": "海上輸送の海域" },
        node("option", { value: "A" }, "海域A（有義波高8 m以下）"), node("option", { value: "B" }, "海域B（8 m超〜12 m）"),
        node("option", { value: "C" }, "海域C（12 m超）"));
      seaArea.value = route.seaArea ?? "C";
      seaArea.addEventListener("change", () => { route.seaArea = seaArea.value; dirty(); });
      const grid = node("div", { class: "fields" }, field(route, "name", "仕向地名", "text"), field(route, "port", "到着港", "text"),
        field(route, "cutoffDay", "搬入締切（基準日からの日数）"), field(route, "loadKg", "貨物重量上限（kg/本）", "number", 0.001),
        node("label", {}, "海上輸送の海域", seaArea),
        draft.containers.map(({ id, name }) => field(route.slots, id, `${name}の予約枠（本）`)));
      return [grid, ...destinationDemandSettings(route)];
    });

    const partFields = [
      ["name", "品目名", "text"], ["unitKg", "1個の質量（kg）", "number", 0.001], ["unitsPerPack", "入数"],
      ["packageKg", "梱包材（kg）", "number", 0.001], ["length", "長さ（mm）"], ["width", "幅（mm）"], ["height", "高さ（mm）"],
      ["stack", "段積み上限"], ["rotate", "平面90°回転", "checkbox"],
      ["maxTopKg", "許容上載荷重（kg）", "optional-number", 0.001],
      ["mixedStack", "異品目を支持", "checkbox"], ["floorOnly", "床置き指定", "checkbox"],
    ];
    table($("part-settings"), "部品の梱包条件", ["品目の寸法図", "生産工場", ...partFields.map(([, label]) => label)], draft.parts.map((part) => [partModelButton(part), producerField(part),
      ...partFields.map(([key, label, type, step]) => input(part, key, `${part.id} ${label}`, type, step)),
    ]));
    selectedSettings($("additional-packaging-settings"), "追加梱包材を編集する品目", draft.parts, (part) => {
      const packaging = part.additionalPackaging ?? { length: 0, width: 0, height: 0, kg: 0 };
      const fields = node("div", { class: "fields" },
        field(packaging, "length", "長さの増分（mm）"), field(packaging, "width", "幅の増分（mm）"),
        field(packaging, "height", "高さの増分（mm）"), field(packaging, "kg", "追加梱包材の質量（kg）", "number", 0.001));
      fields.addEventListener("input", () => { part.additionalPackaging = packaging; });
      return [fields];
    });

    renderFactorySettings();

    const domesticType = node("select", { "aria-label": "国内輸送コンテナの種別" },
      draft.containers.map(({ id, name }) => node("option", { value: id }, `${id} ${name}`)));
    domesticType.value = draft.domestic.typeId;
    domesticType.addEventListener("change", () => {
      draft.domestic.typeId = domesticType.value;
      dirty();
    });
    $("warehouse-settings").replaceChildren(node("div", { class: "fields" }, node("label", {}, "国内輸送コンテナの種別", domesticType),
      field(draft.domestic, "securingKg", "国内のその他固定材（kg/本）", "number", 0.001),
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
    $("container-settings").replaceChildren(node("div", { class: "fields" }, field(draft, "securingKg", "輸出のその他固定材（kg/本）", "number", 0.001)), specs);
    selectedSettings($("material-settings"), "固定材を編集するコンテナ", draft.containers, materialEditor);
    selectedSettings($("restraint-settings"), "荷締め設備を編集するコンテナ", draft.containers, restraintEditor);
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
    if (settingsPending) quickComparison = null;
    showPlan(draft, next, $("preset").value);
    if (openResults) {
      tab("shipping", true);
      window.scrollTo(0, 0);
    }
  }

  function showPlan(conditions, next, preset) {
    draft = conditions;
    result = next;
    applied = structuredClone(conditions);
    settingsPending = false;
    routeIndex = Math.min(routeIndex, applied.destinations.length - 1);
    containerIndex = 0;
    error("");
    $("factory-count").textContent = `国内${applied.factories.length}工場`;
    $("destination-count").textContent = `${applied.destinations.length}仕向地`;
    $("preset").value = preset;
    $("run-status").textContent = preset === "custom" ? "編集条件で試算済み" : "合成データで試算済み";
    $("inventory-destination").replaceChildren(...applied.destinations.map((route, index) => node("option", { value: index }, route.name)));
    renderSummary();
    renderDestinations();
    renderRoute();
    renderCollection();
    renderSettings();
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
  $("packing-show-3d").addEventListener("click", () => {
    if (showPacking3d) return;
    setPackingView(true);
    renderContainer();
  });
  $("packing-show-floor").addEventListener("click", () => {
    if (!showPacking3d) return;
    setPackingView(false);
    renderContainer();
  });
  $("packing-layer").addEventListener("change", filterPackingView);
  $("packing-show-gear").addEventListener("change", filterPackingView);
  $("securing-positions").addEventListener("toggle", renderSecuringPositions);
  $("securing-device-type").addEventListener("change", renderSecuringPositions);
  $("packing-reset-view").addEventListener("click", () => packing3d.resetView());
  $("selected-model").addEventListener("click", () => openPartModel(selectedPackingItem.part, selectedPackingItem));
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
    quickComparison = null;
    run(true);
  });
  for (const button of quickButtons) {
    button.addEventListener("click", () => tryQuickChange(button.dataset.change));
  }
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
