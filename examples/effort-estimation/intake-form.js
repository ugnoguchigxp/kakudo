(function (intake, report, connection) {
  "use strict";

  function mount({ previewWbs, useWbs, trialConditions }) {
    const byId = id => document.getElementById("intake-" + id);
    const context = byId("context");
    const scope = byId("scope");
    const conditions = byId("conditions");
    const preview = byId("preview");
    const problem = byId("problem");
    const outside = byId("outside");
    const dependency = byId("dependency");
    const dependencyDetail = byId("dependency-detail");
    const waitFields = Object.fromEntries(["low", "base", "high"].map(key => [key, byId("wait-" + key)]));
    const gates = byId("gates");
    const status = byId("message");
    const aiStart = byId("ai-start");
    const aiRefresh = byId("ai-refresh");
    const aiCancel = byId("ai-cancel");
    const scopeNext = byId("scope-next");
    const sections = { context, scope, conditions, preview };
    const conditionFields = ["acceptance", "acceptance-count", "dependency", "dependency-detail", "dependency-wait", "dependency-stages"];
    const questionLabels = Object.fromEntries(["scope", "outside", ...conditionFields].map(field => [field,
      byId(field + (field === "scope" ? "-title" : "-label")),
    ]));
    const defaultQuestions = Object.fromEntries(Object.entries(questionLabels).map(([field, label]) => [field, label.textContent]));
    let draft = globalThis.EffortIntakeExample.exampleDraft();
    let isExample = true;
    let startFresh = false;
    let bundle;
    let currentEstimate;
    let aiReady = false;
    let aiDetails = false;
    let pending;
    let askedScope;
    let previewSettings;

    function element(tag, text) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function showMessage(message = "", error = false) {
      status.textContent = message;
      status.toggleAttribute("data-error", error);
      status.hidden = !message;
    }

    function syncAiControls() {
      const canAskQuestions = aiReady && Boolean(draft.interview);
      aiStart.classList.toggle("intake-primary", aiReady);
      byId("manual-start").classList.toggle("intake-primary", !aiReady);
      aiStart.disabled = aiRefresh.disabled = !aiReady || Boolean(pending);
      scopeNext.disabled = byId("conditions-next").disabled = Boolean(pending);
      scopeNext.textContent = canAskQuestions ? "AIで見積条件を確認する" : "見積条件を確認する";
      byId("scope-manual").hidden = aiRefresh.hidden = !canAskQuestions;
      aiCancel.hidden = !pending;
    }

    async function connect() {
      const hint = byId("ai-connection");
      if (location.protocol !== "http:" || location.hostname !== "127.0.0.1") {
        hint.textContent = "AIはローカル版で利用できます。";
        byId("local").hidden = false;
        return;
      }
      hint.textContent = "AIへの接続を確認しています。";
      // A synchronous first calculation can outlast the status request on slower devices.
      const app = await connection.readStatus("/api/status") ?? await connection.readStatus("/api/status");
      aiReady = app?.connected === true && app.capabilities?.effortInterview === true && app.sdk === "installed";
      aiDetails = app?.capabilities?.effortInterviewDetails === true;
      if (aiReady) hint.textContent = "AIを使うと、課題文と確認した範囲・回答をCodexに送ります。"
        + (!aiDetails ? " 外部待ちと複雑さのAI質問を使うには、ローカル版を再起動してください。" : "");
      else if (app?.sdk === "missing") hint.textContent = "AIを使うには、ローカル版にCodex SDKをインストールしてください。";
      else if (app?.connected === true) hint.textContent = "AIを使うには、フェルミ推定と共通のローカル版を再起動してください。";
      else hint.textContent = "AIを使うには、対応するローカル版を起動してください。";
      syncAiControls();
    }

    async function askAi(button, input, message, onSuccess, onFailure) {
      if (!aiReady || pending) return;
      const controller = new AbortController();
      pending = { controller, button };
      syncAiControls();
      showMessage(message);
      let result;
      let failure;
      try {
        const response = await fetch("/api/effort-estimation/interview", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
          body: JSON.stringify(input), signal: controller.signal,
        });
        result = await response.json();
        if (!response.ok) failure = result.error || "AIの結果を取得できませんでした。";
      } catch {
        failure = "AIに接続できませんでした。入力を保持したままやり直せます。";
      }
      if (pending?.controller !== controller) return;
      pending = undefined;
      syncAiControls();
      if (failure) onFailure(failure);
      else onSuccess(result);
    }

    function cancelAi(message) {
      if (!pending) return;
      const canceled = pending;
      pending = undefined;
      canceled.controller.abort();
      syncAiControls();
      showMessage(message);
      return canceled.button;
    }

    function show(step, focus = true) {
      for (const [name, panel] of Object.entries(sections)) {
        panel.hidden = name !== step;
        const indicator = byId("step-" + name);
        if (name === step) indicator.setAttribute("aria-current", "step");
        else indicator.removeAttribute("aria-current");
      }
      byId("new").hidden = isExample;
      syncAiControls();
      showMessage();
      if (step === "preview") refreshTrialConditions();
      if (focus) (step === "context" ? problem : byId(step + "-title")).focus();
    }

    function captureScope() {
      draft.items = [...byId("items").children].map((row, index) => {
        const label = row.querySelector("input").value;
        const type = row.querySelector("select").value;
        const previous = draft.items[index];
        return previous.type === type ? { ...previous, label } : { label, type, count: null };
      });
      draft.outside = outside.value;
      const valid = new Set(intake.dependencyTargets(draft.items).map(target => target.id));
      draft.dependencyStages = (draft.dependencyStages ?? []).filter(id => valid.has(id));
    }

    function labeled(id, label, input) {
      const group = element("div");
      const caption = element("label", label);
      caption.htmlFor = id;
      input.id = id;
      group.append(caption, input);
      return group;
    }

    function showQuestion(field, questions) {
      const question = questions?.find(entry => entry.target === field);
      questionLabels[field].textContent = question?.question ?? defaultQuestions[field];
      const note = byId(field + "-note");
      note.textContent = question?.reason ?? "";
      note.hidden = !question;
    }

    function renderScope() {
      for (const field of ["scope", "outside"]) showQuestion(field, draft.interview?.scopeQuestions);
      byId("scope-refine").hidden = !draft.interview || Boolean(draft.interview.proposals.length);
      const rows = draft.items.map((item, i) => {
        const row = element("div");
        row.className = "intake-scope-row";
        const label = element("input");
        Object.assign(label, { type: "text", value: item.label, required: true, maxLength: 160, placeholder: "例　申請を承認できる" });
        const type = element("select");
        for (const [value, { label: name }] of Object.entries(intake.types)) type.add(new Option(name, value));
        type.value = item.type;
        const remove = element("button", "削除");
        remove.className = "demo-button";
        remove.type = "button";
        remove.disabled = draft.items.length === 1;
        remove.setAttribute("aria-label", `${i + 1}件目の成果・機能を削除`);
        remove.addEventListener("click", () => {
          cancelAi();
          isExample = false;
          captureScope();
          draft.items.splice(i, 1);
          draft.dependencyStages = draft.dependencyStages.flatMap(id => {
            const [index, stage] = id.split("/");
            if (index === "shared" || +index < i) return [id];
            return +index === i ? [] : [`${+index - 1}/${stage}`];
          });
          renderScope();
          byId("item-" + Math.min(i, draft.items.length - 1)).focus();
        });
        row.append(labeled("intake-item-" + i, `成果・機能 ${i + 1}`, label),
          labeled("intake-type-" + i, "作業の種類", type), remove);
        const proposal = draft.interview?.proposals.find(entry => entry.label === item.label && entry.type === item.type);
        if (proposal) {
          const quote = element("p", `課題文の引用　「${proposal.quote}」`);
          quote.className = "small intake-quote";
          quote.id = "intake-source-" + i;
          label.setAttribute("aria-describedby", quote.id);
          row.append(quote);
          row.addEventListener("input", () => {
            quote.hidden = label.value.trim() !== proposal.label || type.value !== proposal.type;
            if (quote.hidden) label.removeAttribute("aria-describedby");
            else label.setAttribute("aria-describedby", quote.id);
          });
        }
        return row;
      });
      byId("items").replaceChildren(...rows);
      outside.value = draft.outside;
      byId("add").disabled = rows.length >= intake.limit;
    }

    function showDependencyQuestion() {
      const needsAnswer = dependency.value === "required";
      byId("dependency-question").hidden = !needsAnswer;
      dependencyDetail.required = needsAnswer;
      dependencyDetail.disabled = !needsAnswer;
      byId("wait-fields").disabled = !needsAnswer;
      byId("gate-fields").disabled = !needsAnswer;
    }

    function gateValues() {
      return [...gates.querySelectorAll("select")].map(input => input.value);
    }

    function renderGates(selected) {
      const targets = intake.dependencyTargets(draft.items);
      const choices = selected.length ? selected : [""];
      const rows = choices.map((value, i) => {
        const row = element("div");
        row.className = "intake-gate-row";
        const input = element("select");
        input.add(new Option("未確認", ""));
        for (const target of targets) input.add(new Option(target.label, target.id));
        input.value = value;
        input.addEventListener("change", () => { byId("gate-add").disabled = gateValues().includes(""); });
        const remove = element("button", "削除");
        remove.className = "demo-button intake-example";
        remove.type = "button";
        remove.hidden = choices.length === 1;
        remove.setAttribute("aria-label", `${i + 1}件目の影響工程を削除`);
        remove.addEventListener("click", () => {
          cancelAi();
          renderGates(gateValues().filter((_, index) => index !== i));
          byId("dependency-gate-" + Math.min(i, choices.length - 2)).focus();
        });
        row.append(labeled("intake-dependency-gate-" + i, `止まる工程 ${i + 1}`, input), remove);
        return row;
      });
      gates.replaceChildren(...rows);
      byId("gate-add").hidden = choices.length >= targets.length;
      byId("gate-add").disabled = gateValues().includes("");
    }

    function complexityControls(item, i, questions, titleId) {
      const input = element("select");
      for (const [value, label] of Object.entries(intake.complexityLevels)) input.add(new Option(label, value));
      input.value = item.complexity ?? "unknown";
      const question = questions.get("complexity-" + i);
      const group = labeled("intake-complexity-" + i, question?.question ?? "作業の複雑さはどの程度ですか？", input);
      const note = element("p", [question?.reason, `追加の処理や検証が必要なら「複雑」を選びます。例　${intake.types[item.type].complexityHint}`]
        .filter(Boolean).join(" "));
      note.className = "small intake-hint";
      note.id = "intake-complexity-note-" + i;
      input.setAttribute("aria-describedby", `${titleId} ${note.id}`);
      const detail = element("input");
      Object.assign(detail, { type: "text", value: item.complexityDetail ?? "", maxLength: 160 });
      const detailQuestion = questions.get("complexity-detail-" + i);
      const detailGroup = labeled("intake-complexity-detail-" + i, detailQuestion?.question ?? "どの追加条件に対応しますか？", detail);
      detail.setAttribute("aria-describedby", titleId);
      if (detailQuestion) {
        const reason = element("p", detailQuestion.reason);
        reason.className = "small intake-hint";
        reason.id = "intake-complexity-detail-note-" + i;
        detailGroup.append(reason);
        detail.setAttribute("aria-describedby", `${titleId} ${reason.id}`);
      }
      function toggleDetail() {
        const complex = input.value === "complex";
        detailGroup.hidden = detail.disabled = !complex;
        detail.required = complex;
      }
      input.addEventListener("change", toggleDetail);
      toggleDetail();
      group.append(note, detailGroup);
      return group;
    }

    function renderConditions() {
      const questions = draft.interview?.questions;
      for (const field of conditionFields) showQuestion(field, questions);
      const byTarget = new Map(questions?.map(entry => [entry.target, entry]));
      const counts = draft.items.map((item, i) => {
        const field = element("input");
        Object.assign(field, { type: "number", value: item.count ?? "", min: 1, max: 100, step: 1, placeholder: "未確認" });
        const question = byTarget.get("count-" + i);
        const group = labeled("intake-count-" + i, question?.question ?? intake.types[item.type].question, field);
        const title = element("p", item.label);
        title.className = "intake-item-name";
        title.id = "intake-count-label-" + i;
        const note = element("p", question ? `入力単位 ${intake.types[item.type].unit}。${question.reason}` : "");
        note.className = "small intake-hint";
        note.id = "intake-count-note-" + i;
        field.setAttribute("aria-describedby", question ? `${title.id} ${note.id}` : title.id);
        group.prepend(title);
        if (question) group.append(note);
        group.append(complexityControls(item, i, byTarget, title.id));
        return group;
      });
      byId("counts").replaceChildren(...counts);
      byId("allow-assumptions").checked = draft.allowAssumptions;
      byId("acceptance").value = draft.acceptance;
      byId("acceptance-count").value = draft.acceptanceCount ?? "";
      dependency.value = draft.dependency;
      dependencyDetail.value = draft.dependencyDetail;
      for (const [key, input] of Object.entries(waitFields)) input.value = draft.dependencyWait?.[key] ?? "";
      renderGates(draft.dependencyStages ?? []);
      showDependencyQuestion();
    }

    function readCount(input) {
      return input.value === "" ? null : input.valueAsNumber;
    }

    function captureConditions() {
      draft.items = draft.items.map((item, i) => ({ ...item, count: readCount(byId("count-" + i)),
        complexity: byId("complexity-" + i).value, complexityDetail: byId("complexity-detail-" + i).value }));
      draft.allowAssumptions = byId("allow-assumptions").checked;
      draft.acceptance = byId("acceptance").value;
      draft.acceptanceCount = readCount(byId("acceptance-count"));
      draft.dependency = dependency.value;
      draft.dependencyDetail = dependencyDetail.value;
      const wait = Object.fromEntries(Object.entries(waitFields).map(([key, input]) => [key, readCount(input)]));
      draft.dependencyWait = Object.values(wait).every(value => value === null) ? null : wait;
      draft.dependencyStages = [...new Set(gateValues().filter(Boolean))];
    }

    function renderPreview(tasks, snapshot) {
      byId("preview-summary").textContent = `${snapshot.items.length}件の成果から${tasks.length}件の作業を作成しました。下の合計は各作業の人日を足した値です。`;
      const keys = [["low", "少なめ"], ["base", "標準"], ["high", "多め"]];
      byId("totals").replaceChildren(...keys.map(([key, label]) => {
        const block = element("div");
        block.append(element("dt", label), element("dd", report.number(tasks.reduce((total, task) => total + task.effort[key], 0)) + " 人日"));
        return block;
      }));
      const body = byId("wbs").tBodies[0];
      const waiting = new Set(tasks.filter(task => task.wait).map(task => task.id));
      body.replaceChildren(...tasks.map(task => {
        const row = element("tr");
        const size = task.size;
        const estimate = size.estimate;
        const complexity = task.basis.complexity;
        const blockers = task.dependencies.filter(id => waiting.has(id));
        const sizeText = [size.value + " " + size.unit, estimate?.basis ?? "工程の規模に基づく件数",
          estimate && estimate.low !== estimate.high ? `${estimate.low}〜${estimate.high} ${size.unit}` : null,
          task.wait && `外部待ち ${keys.map(([key]) => task.wait[key]).join("・")} 暦日（${task.waitIncludesRisk ? "回答" : "台帳・試算条件"}）`,
          blockers.length && `着手前の外部待ち ${blockers.join("、")}`,
          complexity && `複雑さ ${complexity.low}・${complexity.base}・${complexity.high} 倍（${complexity.detail}、台帳 ${complexity.estimateId}）`,
          "台帳 " + task.basis.revision].filter(Boolean).join(" / ");
        row.append(element("td", task.id), element("td", task.name + " ／ " + task.deliverable), element("td", sizeText));
        for (const [key] of keys) {
          const cell = element("td", report.number(task.effort[key]));
          cell.className = "numeric";
          row.append(cell);
        }
        return row;
      }));
      byId("assumptions").replaceChildren(...snapshot.assumptions.map(item => element("li", item)));
      const exchange = snapshot.interview?.exchange ?? [];
      byId("interview-record").hidden = !exchange.length;
      byId("exchange").replaceChildren(...exchange.flatMap(entry => [element("dt", entry.question), element("dd", entry.answer)]));
    }

    function renderBundle(prepared, trial, snapshot = prepared.intake) {
      const { tasks } = previewWbs(prepared, trial);
      bundle = prepared;
      previewSettings = { project: trial.project, vendorDelay: trial.vendorDelay, snapshot };
      renderPreview(tasks, snapshot);
    }

    function refreshTrialConditions() {
      if (preview.hidden || !bundle) return;
      const trial = trialConditions();
      byId("trial-start").textContent = trial.start || "未入力";
      byId("trial-deadline").textContent = trial.deadline || "未入力";
      byId("trial-budget").textContent = trial.budget === "" ? "未入力" : trial.budget + " 人日";
      byId("trial-people").textContent = trial.people === "" ? "未入力" : trial.people + " 人";
      if (previewSettings.project !== trial.project || previewSettings.vendorDelay !== trial.vendorDelay) {
        renderBundle(bundle, trial, previewSettings.snapshot);
      }
    }

    function showCurrentEstimate() {
      byId("current-estimate").textContent = !currentEstimate ? "" : bundle === currentEstimate.bundle
        ? "このWBSを下の試算に使用中です。"
        : "下に表示中の試算　" + currentEstimate.title;
    }

    function readProblem() {
      const nextProblem = problem.value.trim();
      if (!nextProblem) {
        showMessage("解決したい課題を入力してください。", true);
        problem.focus();
      }
      return nextProblem;
    }

    function showScope() {
      startFresh = false;
      bundle = undefined;
      renderScope();
      show("scope");
    }

    context.addEventListener("submit", event => {
      event.preventDefault();
      cancelAi();
      const nextProblem = readProblem();
      if (!nextProblem) return;
      if (startFresh || isExample && draft.problem !== nextProblem) {
        draft = intake.newDraft(nextProblem);
        isExample = false;
      } else {
        if (draft.problem !== nextProblem) delete draft.interview;
        draft.problem = nextProblem;
      }
      showScope();
    });

    aiStart.addEventListener("click", () => {
      if (!problem.reportValidity()) return;
      const nextProblem = readProblem();
      if (!nextProblem) return;
      askAi(aiStart, { action: "decompose", problem: nextProblem }, "課題を分解しています。", result => {
        draft = intake.newDraft(nextProblem);
        const { items, questions, model, version } = result;
        if (items.length) draft.items = items.map(({ label, type }) => ({ label, type, count: null }));
        draft.interview = { model, version, proposals: items, scopeQuestions: questions, questions: [] };
        askedScope = undefined;
        isExample = false;
        showScope();
      }, message => {
        showMessage(message, true);
        aiStart.focus();
      });
    });

    byId("example").addEventListener("click", () => {
      cancelAi();
      draft = globalThis.EffortIntakeExample.exampleDraft();
      isExample = true;
      startFresh = false;
      bundle = undefined;
      problem.value = draft.problem;
      show("context");
    });

    byId("new").addEventListener("click", () => {
      cancelAi();
      startFresh = true;
      problem.value = "";
      showMessage("新しく解決したい課題を書いてください。");
      problem.focus();
    });

    for (const form of [context, scope, conditions]) form.addEventListener("input", () => {
      if (form !== context) isExample = false;
      cancelAi("入力が変わったため、AIへの問い合わせを取り消しました。");
    });
    aiCancel.addEventListener("click", () => cancelAi("AIへの問い合わせを取り消しました。")?.focus());

    byId("add").addEventListener("click", () => {
      cancelAi();
      captureScope();
      if (draft.items.length >= intake.limit) return;
      isExample = false;
      draft.items.push(intake.emptyItem());
      renderScope();
      byId("item-" + (draft.items.length - 1)).focus();
    });

    function scopeKey() {
      return JSON.stringify([draft.problem, draft.outside, draft.items.map(({ label, type }) => [label, type])]);
    }

    function requestQuestions(button, enterConditions) {
      const key = scopeKey();
      const { problem, items, outside, acceptance, acceptanceCount, dependency, dependencyDetail } = draft;
      const scope = { problem, outside, acceptance, acceptanceCount, dependency, dependencyDetail,
        items: items.map(({ label, type, count, complexity, complexityDetail }) => ({ label, type, count,
          ...(aiDetails ? { complexity: complexity ?? "unknown", complexityDetail: complexityDetail ?? "" } : {}) })),
        ...(aiDetails ? { dependencyWait: draft.dependencyWait?.base == null ? null : draft.dependencyWait,
          dependencyStages: draft.dependencyStages ?? [] } : {}),
      };
      const input = { action: "questions", scope };
      const finish = (message, error = false) => {
        renderConditions();
        if (enterConditions) show("conditions");
        else button.focus();
        showMessage(message, error);
      };
      askAi(button, input, "この案件の未回答項目を確認しています。", result => {
        const questions = new Map(draft.interview.questions.map(entry => [entry.target, entry]));
        for (const entry of result.questions) questions.set(entry.target, entry);
        draft.interview.questions = [...questions.values()];
        draft.interview.model = result.model;
        draft.interview.version = result.version;
        askedScope = key;
        finish(!enterConditions && !result.questions.length ? "追加の確認質問はありません。" : "");
      }, message => finish(message + " 画面の質問に回答して見積を続けられます。", true));
    }

    function leaveScope(useAi) {
      try {
        captureScope();
        Object.assign(draft, intake.readScope(draft));
        if (draft.interview && askedScope !== scopeKey()) {
          draft.interview.questions = [];
          askedScope = undefined;
          if (useAi && aiReady) {
            requestQuestions(scopeNext, true);
            return;
          }
        }
        renderConditions();
        show("conditions");
      } catch (error) {
        showMessage(error.message, true);
      }
    }

    scope.addEventListener("submit", event => {
      event.preventDefault();
      if (!pending) leaveScope(true);
    });
    byId("scope-manual").addEventListener("click", () => {
      cancelAi();
      if (scope.reportValidity()) leaveScope(false);
    });

    aiRefresh.addEventListener("click", () => {
      for (const field of conditions.querySelectorAll('input[type="number"]')) if (!field.reportValidity()) return;
      captureConditions();
      requestQuestions(aiRefresh, false);
    });

    dependency.addEventListener("change", showDependencyQuestion);
    byId("gate-add").addEventListener("click", () => {
      cancelAi();
      const selected = gateValues();
      renderGates([...selected, ""]);
      byId("dependency-gate-" + selected.length).focus();
    });
    conditions.addEventListener("submit", event => {
      event.preventDefault();
      if (pending) return;
      try {
        captureConditions();
        const prepared = intake.toBundle(draft);
        renderBundle(prepared, trialConditions());
        showCurrentEstimate();
        show("preview");
      } catch (error) {
        showMessage(error.message, true);
      }
    });

    document.querySelectorAll("[data-intake-back]").forEach(button => button.addEventListener("click", () => {
      cancelAi();
      const step = button.dataset.intakeBack;
      if (step === "context") captureScope();
      if (step === "scope") {
        captureConditions();
        renderScope();
      }
      if (step === "conditions") renderConditions();
      show(step);
    }));

    byId("use").addEventListener("click", () => {
      try {
        if (bundle) useWbs(bundle);
      } catch (error) {
        showMessage(error.message, true);
      }
    });

    problem.value = draft.problem;
    show("context", false);
    void connect();
    return {
      restore(saved) {
        cancelAi();
        if (!saved?.intake) return;
        const restored = structuredClone(saved.intake);
        intake.readScope(restored);
        const interview = intake.recordInterview(restored);
        if (interview) restored.interview = interview;
        else delete restored.interview;
        const trial = trialConditions();
        // Validate the saved WBS before replacing the draft.
        renderBundle(saved, trial, restored);
        draft = restored;
        askedScope = draft.interview?.questions.length ? scopeKey() : undefined;
        isExample = false;
        startFresh = false;
        problem.value = draft.problem;
        showCurrentEstimate();
        show("preview", false);
      },
      setCurrent(title, appliedBundle) {
        currentEstimate = { title, bundle: appliedBundle };
        showCurrentEstimate();
      },
      refreshTrialConditions,
    };
  }

  globalThis.EffortIntakeForm = { mount };
})(globalThis.Kakudo.effort.intake, globalThis.EffortReport, globalThis.demoConnection);
