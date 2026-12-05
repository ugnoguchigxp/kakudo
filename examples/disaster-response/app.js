(() => {
  "use strict";

  const { fields, operationalFields, defaults, cohorts, dispositions, phases, staffing, intakeTypes, horizon,
    seed, maxSeed, validateSeed, validateValue, exportLedger } = globalThis.disasterScenarios;
  const { simulate, scale, outcomePhases } = globalThis.disasterSimulation;
  const byId = (id) => document.getElementById(id);
  const cohortById = new Map(cohorts.map((cohort) => [cohort.id, cohort]));
  const dispositionById = new Map(dispositions.map((group) => [group.id, group]));
  const formatter = new Intl.NumberFormat("ja", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const breakdownFormatter = new Intl.NumberFormat("ja", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  const intake = byId("intake");
  const intakeForm = byId("intake-form");
  let settings;
  let result;
  let selectedPlan = "optimal";
  let selectedWave = 0;
  let discussion;
  let requestedSeed = seed;
  let revision = 0;
  let calculation = Promise.resolve();

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  function people(units) {
    return formatter.format(units / scale);
  }

  function chip(group, className) {
    const node = element("span", undefined, className);
    node.dataset.group = group;
    return node;
  }

  function highlight(container, key) {
    for (const button of byId(container).querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.choice === String(key)));
    }
  }

  function showError(id, message = "") {
    const target = byId(id);
    target.textContent = message;
    target.hidden = !message;
  }

  function showCaseStatus(message) {
    byId("case-results").textContent = result ? `${message} 症例一覧はシード ${result.seed} の結果です。` : message;
  }

  function renderGroups() {
    let received = 0;
    const batches = result.arrivals.map(({ time, count }) => {
      const first = received;
      received += count;
      const wave = element("div", undefined, "arrival-wave");
      wave.setAttribute("role", "listitem");
      const dots = element("div", undefined, "arrival-dots");
      dots.setAttribute("aria-hidden", "true");
      dots.append(...result.patients.slice(first, received).map(({ arrivalDisposition }) => chip(arrivalDisposition, "arrival-dot")));
      wave.append(element("strong", `${time}分`), element("p", `+${count}人・累計${received}人`), dots);
      return wave;
    });
    const items = result.groups.map(({ id, name, note, count }) => {
      const item = element("div", undefined, "group");
      const header = element("div", undefined, "group-title");
      header.append(chip(id, "key"), element("strong", name), element("b", `${count}人`));
      item.append(header, element("p", note, "small muted"));
      return item;
    });
    byId("arrival-map").replaceChildren(...batches);
    byId("groups").replaceChildren(...items);
  }

  function renderComparison() {
    const [optimal, , arrival] = result.plans;
    const advantage = optimal.survivorUnits - arrival.survivorUnits;
    byId("best-value").textContent = people(optimal.survivorUnits);
    byId("optimal-label").textContent = optimal.proof.optimal ? "全工程を合わせた最大値" : "探索で得られた最良の配分";
    byId("optimization-status").textContent = optimal.proof.optimal
      ? "列挙した経路と訓練条件の範囲で最大値を確認"
      : `探索上限に到達 · 期待生存数の上限 ${people(optimal.proof.upperUnits)}人`;
    if (advantage === 0) byId("difference").textContent = "受付順の案と同じ";
    else if (advantage < scale * .005) byId("difference").textContent = "受付順の案との差は0.01人未満";
    else byId("difference").textContent = `受付順の案より +${people(advantage)}人`;

    const buttons = result.plans.map((plan) => {
      const button = element("button", undefined, "policy");
      button.type = "button";
      button.dataset.choice = plan.id;
      const description = element("span", undefined, "policy-copy");
      const bounded = plan.id === "staged" && !plan.proof.optimal ? " · 後続工程の探索上限に到達" : "";
      description.append(element("strong", plan.name), element("span", plan.note + bounded, "muted small"));
      const value = element("span", undefined, "policy-value");
      value.append(element("b", `${people(plan.survivorUnits)}人`));
      const meter = element("meter");
      meter.max = result.total;
      meter.value = plan.survivorUnits / scale;
      meter.setAttribute("aria-hidden", "true");
      value.append(meter);
      button.append(description, value);
      button.addEventListener("click", () => {
        selectedPlan = plan.id;
        highlight("policies", selectedPlan);
        renderTimeline();
        renderPatients();
      });
      return button;
    });
    byId("policies").replaceChildren(...buttons);
    highlight("policies", selectedPlan);
    const scores = result.plans.map(({ shortName, survivorUnits }) => `${shortName} ${people(survivorUnits)}人`);
    byId("case-results").replaceChildren(
      element("strong", `シード ${result.seed} · ${horizon}分後の期待生存数`),
      `　${scores.join(" ・ ")}`,
    );
  }

  function renderBreakdown() {
    const plans = result.plans.slice().reverse();
    const [arrival, , optimal] = plans;
    const largest = Math.max(...outcomePhases.map((phase) => optimal.outcomes[phase].units - arrival.outcomes[phase].units));
    function makeRow(label, getUnits, phase) {
      const row = element("tr");
      const heading = element("th", label);
      heading.scope = "row";
      row.append(heading);
      for (const plan of plans) {
        const value = element("td", breakdownFormatter.format(getUnits(plan) / scale));
        if (phase) {
          const { zeroGain } = plan.outcomes[phase];
          const note = zeroGain ? `（上乗せ0は${zeroGain}件）` : "";
          value.append(element("span", `${plan.started[phase]}件${note}`, "small muted"));
        }
        row.append(value);
      }
      const difference = getUnits(optimal) - getUnits(arrival);
      row.append(element("td", (difference > 0 ? "+" : "") + breakdownFormatter.format(difference / scale)));
      if (phase && difference > 0 && difference === largest) row.classList.add("largest-gain");
      return row;
    }
    byId("breakdown-seed").textContent = `シード ${result.seed} · ${horizon}分後・単位 人`;
    byId("breakdown-rows").replaceChildren(
      makeRow("処置なしの基準", () => result.baselineUnits),
      ...outcomePhases.map((phase) => makeRow(phases[phase].name, (plan) => plan.outcomes[phase].units, phase)),
    );
    byId("breakdown-total").replaceChildren(makeRow("期待生存数", (plan) => plan.survivorUnits));
    byId("survival-breakdown").hidden = false;
  }

  function renderStaffing() {
    const { bed, theater, monitor } = result.resources;
    byId("staff-total").textContent = staffing.reduce((sum, { count }) => sum + count, 0);
    byId("resource-summary").textContent = `使用可能な救急ベッド ${bed}床 · 手術室 ${theater}室 · 共用モニター ${monitor}台`;
    const detail = {
      triage: `2列 · 1人${phases.triage.minutes}分`,
      aid: `2チーム · 1件${phases.aid.minutes}分`,
      stabilize: `2床を担当 · 1件${phases.stabilize.minutes}分`,
      surgery: `1チーム · 1件${settings.surgeryMinutes}分`,
      observe: `術後監視・経過観察 各${phases.observe.minutes}分`,
    };
    byId("staffing-list").replaceChildren(...staffing.map(({ id, name, staff, count }) => {
      const card = element("div", undefined, "staff-card");
      const heading = element("div", undefined, "staff-heading");
      heading.append(element("strong", name), element("b", `${count}人`));
      card.append(heading, element("p", staff, "small"), element("p", detail[id], "small muted"));
      return card;
    }));
  }

  function renderWave(wave) {
    byId("wave-heading").textContent = `${wave.start}〜${wave.end}分`;
    byId("wave-blood").textContent = `時間帯の終了直前の血液備蓄 ${wave.bloodLeft}訓練単位`;
    const rows = wave.phaseStats.map(({ phase, started, waiting, meanWait, constraints }) => {
      const row = element("tr");
      const label = element("th", phases[phase].name);
      label.scope = "row";
      const shortage = constraints.slice(0, 3).map(([name, count]) => `${name}（${count}人）`).join("、");
      row.append(
        label,
        element("td", `${started}人`),
        element("td", `${waiting}人`),
        element("td", meanWait === null ? "—" : `${meanWait.toFixed(1)}分`),
        element("td", shortage || "—"),
      );
      return row;
    });
    byId("wave-rows").replaceChildren(...rows);
  }

  function renderTimeline() {
    const plan = result.plans.find(({ id }) => id === selectedPlan);
    byId("timeline-method").textContent = plan.shortName;
    const { aid, stabilize, surgery, observe } = plan.started;
    byId("timeline-summary").textContent = `応急 ${aid}人 · 安定化 ${stabilize}人 · 手術 ${surgery}人 · 経過観察 ${observe}人`;
    byId("treatment-summary").textContent = `再評価で分類が変化 ${plan.changed}人 · 血液 ${plan.bloodUsed} / ${result.resources.blood}訓練単位使用`;
    const cards = plan.waves.map((wave, index) => {
      const button = element("button", undefined, "wave");
      button.type = "button";
      button.dataset.choice = index;
      const counts = Object.fromEntries(wave.phaseStats.map(({ phase, started }) => [phase, started]));
      button.append(
        element("strong", `${wave.start}〜${wave.end}分`),
        element("span", `搬入 ${wave.count}人 · 応急 ${counts.aid}人`, "small muted"),
        element("span", `安定化 ${counts.stabilize}人 · 手術 ${counts.surgery}人`, "wave-usage"),
      );
      button.addEventListener("click", () => {
        selectedWave = index;
        highlight("timeline", selectedWave);
        renderWave(wave);
      });
      return button;
    });
    byId("timeline").replaceChildren(...cards);
    highlight("timeline", selectedWave);
    renderWave(plan.waves[selectedWave]);
  }

  function renderPatients() {
    if (!result || !byId("patient-cases").open) return;
    const filter = byId("patient-filter").value;
    const plan = result.plans.find(({ id }) => id === selectedPlan);
    const patients = plan.patients.filter(({ type, arrivalDisposition, disposition }) => {
      if (filter === "all") return true;
      if (filter === "medical") return type === "medical";
      if (filter === "changed") return arrivalDisposition !== disposition;
      return disposition === filter;
    });
    const rows = patients.map((patient) => {
      const row = element("tr");
      const title = element("th", patient.id);
      title.scope = "row";
      const findings = element("td");
      const cohort = cohortById.get(patient.cohort);
      findings.append(
        element("strong", patient.type === "medical" ? cohort.name : `${intakeTypes[patient.type]} · ${patient.site}`),
        element("div", patient.symptoms.join("・"), "small"),
        element("div", `呼吸 ${patient.breathing} · 圧迫 ${patient.compression} · 出血 ${patient.bleeding} · 急変 ${patient.instability}`, "small muted"),
      );
      const arrival = element("td", `${patient.arrival}分搬入`);
      arrival.append(
        element("div", `受付 ${patient.triage.start}〜${patient.triage.end}分`, "small"),
        element("div", `受傷・発症から ${patient.elapsed + settings.arrivalDelay}分`, "small muted"),
      );
      const classification = element("td");
      classification.append(chip(patient.arrivalDisposition, "key"), ` ${dispositionById.get(patient.arrivalDisposition).name}`);
      if (patient.steps.some(({ phase }) => phase === "aid" || phase === "stabilize")) {
        const after = element("div", undefined, "small");
        after.append(chip(patient.disposition, "key"), ` → ${dispositionById.get(patient.disposition).name}`);
        classification.append(after);
      }
      function times(...choices) {
        const step = patient.steps.find(({ phase }) => choices.includes(phase));
        const waiting = choices.includes(patient.next);
        const label = step ? `${step.start}〜${step.end}分` : waiting ? "待機" : "—";
        const cell = element("td", label);
        if (step && choices.length > 1) cell.append(element("div", phases[step.phase].name, "small muted"));
        if (step?.blood) cell.append(element("div", `血液 ${step.blood}単位`, "small muted"));
        return cell;
      }
      row.append(title, findings, arrival, times("aid"), classification, times("stabilize"), times("surgery"), times("recovery", "observe"));
      return row;
    });
    byId("patient-count").textContent = `${patients.length} / ${result.total}人を表示 · ${plan.shortName} · シード ${result.seed}`;
    byId("patient-rows").replaceChildren(...rows);
  }

  function applyConditions(seedValue = requestedSeed) {
    const request = ++revision;
    requestedSeed = seedValue;
    byId("save-ledger").disabled = true;
    byId("save-outcome").disabled = true;
    let nextSettings;
    try {
      const numbers = fields.map((field) => [field.id, validateValue(field, Number(byId(field.id).value || NaN))]);
      nextSettings = Object.fromEntries(numbers);
    } catch (error) {
      showError("condition-error", error.message);
      byId("optimization-status").textContent = result ? "表示中は前回の計算結果です" : "";
      showCaseStatus("運用条件の入力に誤りがあります。");
      return;
    }
    showError("condition-error");
    byId("optimization-status").textContent = "全工程の配分を計算中です…";
    showCaseStatus(`シード ${seedValue} の比較を計算中です。`);
    calculation = calculation.then(async () => {
      if (request !== revision) return;
      const nextResult = await simulate(nextSettings, seedValue);
      if (request !== revision) return;
      result = nextResult;
      settings = nextSettings;
      byId("save-ledger").disabled = false;
      byId("save-outcome").disabled = false;
      byId("start-intake").disabled = false;
      byId("arrivals").textContent = result.total;
      byId("population-basis").textContent = Object.entries(result.mix).map(([key, count]) => `${intakeTypes[key]}${count}人`).join("・");
      renderStaffing();
      renderGroups();
      renderComparison();
      renderBreakdown();
      renderTimeline();
      renderPatients();
    }).catch((error) => {
      if (request !== revision) return;
      showError("condition-error", `計算を完了できませんでした。${error.message}`);
      byId("optimization-status").textContent = result ? "表示中は前回の計算結果です" : "計算を完了できませんでした";
      showCaseStatus(`シード ${seedValue} の計算を完了できませんでした。`);
    });
  }

  function setConditions(values, seedValue) {
    for (const [id, value] of Object.entries(values)) byId(id).value = value;
    applyConditions(seedValue);
  }

  function closeIntake() {
    discussion?.controller.abort();
    discussion = undefined;
    intake.close();
  }

  async function nextQuestion(session) {
    const remaining = operationalFields.filter(({ id }) => !Object.hasOwn(session.answers, id));
    if (!remaining.length) {
      closeIntake();
      setConditions(session.answers);
      return;
    }
    intakeForm.hidden = true;
    showError("intake-error");
    const status = byId("intake-status");
    status.textContent = "AIが運用条件を確認しています。";
    let question;
    try {
      if (!session.useGuide) {
        const response = await fetch("/api/disaster-response/intake", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answers: session.answers }), signal: session.controller.signal,
        });
        if (!response.ok) throw new Error("Question unavailable");
        question = await response.json();
        if (!remaining.some(({ id }) => id === question.field)) throw new Error("Unexpected question");
      }
    } catch {
      if (session.controller.signal.aborted) return;
      session.useGuide = true;
    }
    if (discussion !== session) return;
    const field = session.useGuide ? remaining[0] : remaining.find(({ id }) => id === question.field);
    session.field = field;
    status.textContent = session.useGuide ? `AIに接続できないため入力ガイドを表示します。残り${remaining.length}項目` : `AIの質問 · 残り${remaining.length}項目`;
    byId("intake-question").textContent = session.useGuide ? field.question : question.question;
    byId("intake-hint").textContent = session.useGuide ? field.basis : question.hint;
    byId("intake-label").textContent = `${field.title}（${field.unit}）`;
    const answer = byId("intake-value");
    answer.min = field.low;
    answer.max = field.high;
    answer.value = settings[field.id];
    intakeForm.hidden = false;
    byId("intake-question").focus();
  }

  for (const field of fields) {
    const input = byId(field.id);
    if (input.type === "number") {
      input.min = field.low;
      input.max = field.high;
      input.step = field.step ?? 1;
    }
  }
  const seedInput = byId("patient-seed");
  seedInput.min = 0;
  seedInput.max = maxSeed;
  seedInput.step = 1;
  seedInput.value = seed;
  byId("conditions").addEventListener("input", () => applyConditions());
  byId("conditions").addEventListener("submit", (event) => {
    event.preventDefault();
    applyConditions();
  });
  byId("reset").addEventListener("click", () => {
    selectedPlan = "optimal";
    selectedWave = 0;
    seedInput.value = seed;
    showError("patient-error");
    setConditions(defaults, seed);
  });
  for (const { id, name } of [{ id: "medical", name: "内科急変" }, { id: "changed", name: "再トリアージで分類が変わった症例" }, ...dispositions]) {
    const option = element("option", name);
    option.value = id;
    byId("patient-filter").append(option);
  }
  byId("show-patients").addEventListener("click", () => {
    byId("patient-cases").open = true;
    renderPatients();
  });
  byId("patient-cases").addEventListener("toggle", renderPatients);
  byId("patient-filter").addEventListener("change", renderPatients);
  byId("regenerate-patients").addEventListener("click", () => {
    const random = new Uint32Array(1);
    do {
      crypto.getRandomValues(random);
    } while (random[0] === requestedSeed || random[0] === result?.seed);
    const seedValue = random[0];
    seedInput.value = seedValue;
    showError("patient-error");
    applyConditions(seedValue);
  });
  byId("patient-seed-form").addEventListener("submit", (event) => {
    event.preventDefault();
    let seedValue;
    try {
      seedValue = validateSeed(seedInput.valueAsNumber);
    } catch (error) {
      showError("patient-error", error.message);
      return;
    }
    showError("patient-error");
    applyConditions(seedValue);
  });
  function download(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = element("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  byId("save-ledger").addEventListener("click", () => {
    const yaml = exportLedger(settings, new Date().toLocaleDateString("sv-SE"), result.seed);
    download("disaster-triage.yaml", yaml, "application/yaml");
  });
  byId("save-outcome").addEventListener("click", () => {
    const summary = disasterSimulation.summarize(result, settings);
    download("disaster-triage-result.json", JSON.stringify(summary, null, 2) + "\n", "application/json");
  });
  let localIntakeUsesGuide = false;
  void demoConnection.readStatus("/api/status").then((status) => {
    if (!status?.capabilities?.disasterIntake) return;
    localIntakeUsesGuide = status.sdk === "missing";
    byId("start-intake").hidden = false;
    if (localIntakeUsesGuide) byId("start-intake").textContent = "ガイドで運用条件を確認";
  });
  byId("start-intake").disabled = true;
  byId("start-intake").addEventListener("click", () => {
    discussion = { answers: {}, controller: new AbortController(), useGuide: localIntakeUsesGuide };
    intake.showModal();
    void nextQuestion(discussion);
  });
  byId("close-intake").addEventListener("click", closeIntake);
  intake.addEventListener("cancel", (event) => { event.preventDefault(); closeIntake(); });
  intakeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!discussion) return;
    try {
      const { field } = discussion;
      discussion.answers[field.id] = validateValue(field, byId("intake-value").valueAsNumber);
    } catch (error) {
      showError("intake-error", error.message);
      byId("intake-value").focus();
      return;
    }
    void nextQuestion(discussion);
  });

  const linkedSection = byId(location.hash.slice(1));
  if (linkedSection instanceof HTMLDetailsElement) linkedSection.open = true;
  setConditions(defaults);
  byId("startup-status").hidden = true;
})();
