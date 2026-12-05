(() => {
  "use strict";

  const themes = window.DetectiveCatalog;
  const { answerLabels, evaluate, measureOf, questionFor, mergeCandidates, maxPlayerHintLength, cleanPlayerHint } = window.DetectiveEngine;
  const {
    SEARCH_RESPONSE_TIMEOUT_MS, buildLookup, lookupKey, nextLookup, mergeQuestions, readKnowledge, saveKnowledge,
  } = window.DetectiveSession;
  const byId = (id) => document.getElementById(id);
  const answerButtons = [...document.querySelectorAll("[data-answer]")];
  const splitBars = [...document.querySelectorAll("[data-split]")];
  const percent = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
  let storage;
  try { storage = window.localStorage; } catch { /* Play with in-memory knowledge. */ }
  const saved = Object.fromEntries(Object.entries(themes).map(([id, theme]) => [id, readKnowledge(storage, id, theme)]));
  const catalogs = Object.fromEntries(Object.entries(themes).map(([id, theme]) => [id, mergeCandidates(theme.candidates, saved[id].candidates)]));
  const learned = Object.fromEntries(Object.entries(saved).map(([id, { questions }]) => [id, questions]));
  const searchedQueries = new Set();

  let themeId = Object.keys(themes)[0];
  let actions = [];
  let shownTurn = null;
  let searchModel = null;
  let extendedClues = false;
  let adaptive = false;
  let pendingSearch = null;
  let lastSearch = null;
  let searchPaused = false;
  let searchMessage = "";

  function element(tag, content, className) {
    const node = document.createElement(tag);
    node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  function questionText(questionId) {
    return questionFor(attributes(), themes[themeId].measures, questionId).text;
  }

  function attributes() {
    return [...themes[themeId].attributes, ...learned[themeId]];
  }

  function isRejection(action) {
    return action?.type === "guess" && action.answer === "no";
  }

  function state() {
    return evaluate(attributes(), catalogs[themeId], actions, themes[themeId].measures, {
      searchContext: Boolean(searchModel), adaptive, classify: themeId === "people", continueLocally: true,
    });
  }

  function showThemeOptions() {
    for (const [id, { label }] of Object.entries(themes)) {
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "theme";
      input.value = id;
      input.checked = id === themeId;
      const option = document.createElement("label");
      option.append(input, element("span", label));
      byId("themes").append(option);
    }
  }

  function resultFact(text, source) {
    const fact = element("li", text);
    if (source) {
      const link = element("a", "出典");
      link.href = source;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      fact.append(" ", link);
    }
    return fact;
  }

  function showResultFacts(result) {
    const facts = byId("result-facts");
    facts.replaceChildren();
    facts.hidden = !result;
    if (!result) return;
    const identification = result.identification;
    if (identification) facts.append(resultFact(identification.label, identification.sourceUrl));
    const birth = result.candidate.measurements?.birthYear;
    if (adaptive && birth?.url && result.conflicts.some(({ questionId }) => (
      measureOf(questionFor(attributes(), themes[themeId].measures, questionId))?.id === "birthYear"
    ))) {
      const year = birth.value < 0 ? `紀元前${Math.abs(birth.value)}年` : `${birth.value}年`;
      facts.append(resultFact(`資料で確認した生年は${year}です。年代の回答と異なります。`, birth.url));
    }
    const sourcedFirst = result.matches.filter(({ questionId, source }) => source !== identification?.sourceUrl ||
      !identification?.conditions.some(({ attributeId }) => attributeId === questionId))
      .reverse().sort((a, b) => Number(Boolean(b.source)) - Number(Boolean(a.source)));
    for (const { questionId, answer, source } of sourcedFirst.slice(0, 3)) {
      facts.append(resultFact(`${questionText(questionId)} ${answerLabels[answer]}`, source));
    }
  }

  function showPrompt({ question, guess, confirmed, compatible, clues }) {
    const { label, examples } = themes[themeId];
    const instruction = themeId === "objects" ? "身近な道具を1つ" :
      themeId === "people" ? "実在の人物や物語の登場人物を1人" : `${label}を1つ`;
    byId("instruction").textContent = `${instruction}思い浮かべて、魔人の質問に答えてください。`;
    byId("examples").textContent = `例 ${examples.join("、")}`;
    byId("examples").hidden = actions.length !== 0;
    const step = byId("question-step");
    const title = byId("prompt-title");
    const note = byId("prompt-note");
    const cleared = Boolean(confirmed);
    byId("instruction").hidden = cleared;
    byId("question-card").classList.toggle("cleared", cleared);
    byId("genie-idle").hidden = cleared;
    byId("genie-clear").hidden = !cleared;
    note.textContent = "";
    if (confirmed) {
      step.textContent = "クリア！";
      title.textContent = confirmed.candidate.name;
      note.textContent = `${clues.length}件の手掛かりから答えが見つかりました。`;
    } else if (guess) {
      step.textContent = "答え合わせ";
      title.textContent = `「${guess.candidate.name}」ですか？`;
      note.textContent = guess.identification ? "回答と出典から、この候補に絞れました。" :
        adaptive && !guess.candidate.builtIn ? `候補を区別する手掛かりを確認しました。回答との一致 ${guess.matches.length}件。` :
        `候補内の重み ${percent.format(guess.probability)}　回答との一致 ${guess.matches.length}件`;
    } else if (pendingSearch) {
      step.textContent = "検索中";
      title.textContent = lastSearch.purpose === "questions" ? "次の質問を調べています。" : "候補を調べています。";
      note.textContent = "結果が届いたら、推理を再開します。";
    } else if (question) {
      step.textContent = `質問 ${actions.filter(({ type }) => type === "answer").length + 1}`;
      title.textContent = question.text;
      if (question.readingSide !== undefined) note.textContent = "濁音・半濁音は元の行で考えます。「ん」と「ー」は行に含めません。";
      else if (question.continuation) note.textContent = "名前の読みから手掛かりを集めています。";
      else if (question.learned) note.textContent = "検索で得た情報から選んだ質問です。";
      else if (question.clarifiesSearch || (question.club && searchModel && !searchPaused)) note.textContent = "候補を検索する範囲を絞るための質問です。";
      else if (clues.length && !compatible.length) note.textContent = "回答と両立する候補を探すため、手掛かりを集めています。";
    } else {
      step.textContent = "次の質問";
      title.textContent = "覚えている特徴を教えてください。";
      note.textContent = "これまでの回答に手掛かりを追加できます。";
    }
    showResultFacts(confirmed ?? guess);
    byId("answer-actions").hidden = !question && !guess;
    byId("hint-form").hidden = Boolean(pendingSearch || cleared || guess || (question && !question.continuation && !lastSearch?.failedFor));
    byId("undo").disabled = Boolean(pendingSearch) || !actions.length;
    byId("play-again").hidden = !cleared;
  }

  function showAnalysis({ ranked, compatible, yearAlternatives, clues, uncertainty, question, confirmed }) {
    const showSplit = Boolean(question && Object.values(question.split).some((value) => value > 0));
    byId("analysis-title").textContent = confirmed ? "答え合わせ前の内訳" : showSplit ? "なぜこの質問？" : "絞り込みの内訳";
    byId("candidate-count").textContent = compatible.length;
    byId("catalog-count").textContent = `照合した候補 ${ranked.length}件`;
    const birthMatches = byId("birth-alternatives");
    birthMatches.hidden = !yearAlternatives.length;
    birthMatches.textContent = yearAlternatives.length ? `生年以外の条件と両立する候補 ${yearAlternatives.length}件` : "";
    byId("uncertainty").textContent = adaptive && !compatible.length ? "—" : uncertainty.toFixed(2);
    byId("split").hidden = !showSplit;
    if (showSplit) {
      byId("gain").textContent = `${question.gain.toFixed(2)} bit`;
      for (const bar of splitBars) {
        const answer = bar.dataset.split;
        bar.style.width = `${question.split[answer] * 100}%`;
        byId(`split-${answer}`).textContent = percent.format(question.split[answer]);
      }
    }
    const shown = compatible.length || adaptive ? compatible : ranked;
    byId("ranking").hidden = !shown.length;
    byId("ranking-note").textContent = compatible.length ? "矛盾のない候補を表示します。未確認の属性は一致に数えません。" :
      "現在の候補には矛盾があります。下の候補は回答を見直すときの参考です。";
    byId("ranking-list").replaceChildren(...shown.slice(0, 5).map(({ candidate, probability, matches, conflicts }) => {
      const item = document.createElement("li");
      const name = element("span", candidate.name);
      if (candidate.sources) name.append(" ", element("small", "検索"));
      const bar = document.createElement("progress");
      bar.max = 1;
      bar.value = probability;
      bar.setAttribute("aria-hidden", "true");
      const unknown = clues.length - matches.length - conflicts.length;
      const evidence = `一致 ${matches.length} · 矛盾 ${conflicts.length} · 未確認 ${unknown}`;
      item.append(name, element("span", percent.format(probability), "share"), bar, element("small", evidence, "candidate-evidence"));
      return item;
    }));
  }

  function showHistory() {
    byId("history-count").textContent = actions.length ? `${actions.length}件` : "";
    byId("history-empty").hidden = actions.length > 0;
    byId("history-list").replaceChildren(...actions.map((action, index) => {
      const item = document.createElement("li");
      const number = element("span", String(index + 1), "row-number");
      number.setAttribute("aria-hidden", "true");
      if (action.type === "hint") {
        item.append(number, element("span", `手掛かり　${action.text}`, "row-hint"));
        return item;
      }
      const question = action.type === "answer" ? questionText(action.questionId) :
        `「${catalogs[themeId].find(({ id }) => id === action.candidateId).name}」ですか？`;
      const answer = element(action.type === "answer" && !shownTurn.confirmed ? "select" : "span", "", "row-answer");
      if (answer.tagName === "SELECT") {
        answer.dataset.actionIndex = index;
        answer.setAttribute("aria-label", `${index + 1}問目 ${question}の回答を変更`);
        for (const [id, label] of Object.entries(answerLabels)) {
          const option = element("option", label);
          option.value = id;
          answer.append(option);
        }
        answer.value = action.answer;
        answer.disabled = Boolean(pendingSearch);
      } else answer.textContent = answerLabels[action.answer];
      answer.dataset.answer = action.answer;
      item.append(number, element("span", question), answer);
      return item;
    }));
  }

  function showKnowledge({ confirmed, guess, question, compatible }, query) {
    const count = catalogs[themeId].length - themes[themeId].candidates.length;
    const retry = !pendingSearch && query && lastSearch?.failedFor === lookupKey(query);
    const retryInGame = retry && !question && !guess && !confirmed;
    byId("knowledge-status").textContent = searchModel ?
      `Codex SDK · ${searchModel}${count ? ` · 検索候補 ${count}件` : ""}` : "内蔵データでプレイ中";
    byId("search").hidden = !searchModel || Boolean(pendingSearch || confirmed || retryInGame);
    byId("search").disabled = !query;
    byId("search").textContent = retry ? "検索をやり直す" : searchPaused ? "検索を再開" :
      query && !question ? "新しい質問を探す" : "今すぐ候補を検索";
    byId("in-game-search").hidden = !(pendingSearch || retryInGame);
    byId("in-game-search").textContent = pendingSearch ? "検索を中止" : "検索をやり直す";
    byId("search-jump").hidden = Boolean(pendingSearch || !query || retryInGame || (compatible.length > 0 && question));
    const idleMessage = searchPaused ? "自動検索を一時停止しました。" : themeId === "people" && adaptive ?
      "活動時代・経歴・登場作品などの手掛かりがそろうと、Lunaが検索を始めます。" :
      "手掛かりがそろい、候補の追加が必要になると、Lunaが検索を始めます。";
    const pendingMessage = lastSearch?.purpose === "widenBirth" ? "Lunaが生年の範囲を広げ、経歴から候補を検索中です。" :
      lastSearch?.purpose === "questions" ? "Lunaがこれまでと異なる質問を探しています。" : "Lunaが候補と出典を検索中です。";
    byId("search-status").textContent = pendingSearch ? pendingMessage : searchMessage ||
      (searchModel && !confirmed ? idleMessage : "");
    byId("connection-help").hidden = Boolean(searchModel);
    byId("local-search-link").hidden = Boolean(searchModel) || location.protocol !== "file:";
    byId("search-trace").hidden = !lastSearch;
    if (lastSearch) {
      const hints = lastSearch.playerHints ?? [];
      byId("search-purpose").textContent = lastSearch.purpose === "widenBirth" ? "検索では生年を目安にし、経歴を優先します。" : "";
      byId("search-clue-count").textContent = `${lastSearch.clues.length + hints.length}件`;
      byId("web-search-count").textContent = lastSearch.searchCount ? `Web検索 ${lastSearch.searchCount}回` : "";
      byId("search-clue-list").replaceChildren(
        ...lastSearch.clues.map(({ questionId, answer }) => element("li", `${questionText(questionId)} ${answerLabels[answer]}`)),
        ...hints.map((hint) => element("li", hint)),
      );
    }
  }

  function render({ focus = false } = {}) {
    const snapshot = state();
    const query = pendingSearch ? null : searchQuery(snapshot);
    const action = searchPaused ? null : nextLookup(snapshot, query, lastSearch, searchedQueries);
    if (action) {
      void search(query, action);
      return;
    }
    shownTurn = pendingSearch ? { ...snapshot, question: null, guess: null } : snapshot;
    showPrompt(shownTurn);
    showAnalysis(shownTurn);
    showHistory();
    showKnowledge(shownTurn, query);
    if (focus) byId("prompt-title").focus({ preventScroll: true });
  }

  function stopSearch() {
    pendingSearch?.abort();
    pendingSearch = null;
  }

  function reset(focus) {
    stopSearch();
    lastSearch = null;
    searchPaused = false;
    searchedQueries.clear();
    searchMessage = "";
    actions = [];
    byId("hint-form").reset();
    byId("hint-status").textContent = "";
    byId("ranking").open = false;
    render({ focus });
  }

  function answerQuestion(answer) {
    if (pendingSearch || !Object.hasOwn(answerLabels, answer)) return;
    const { guess, question } = shownTurn;
    if (guess) actions.push({ type: "guess", candidateId: guess.candidate.id, answer });
    else if (question) actions.push({ type: "answer", questionId: question.id, answer });
    else return;
    render({ focus: true });
  }

  function searchQuery(snapshot) {
    if (!searchModel) return null;
    const rejected = new Set(actions.filter(isRejection).map(({ candidateId }) => candidateId));
    const rejectedNames = catalogs[themeId].filter(({ id }) => rejected.has(id)).map(({ name }) => name).slice(-32);
    const available = adaptive ? attributes() : themes[themeId].attributes;
    const askedQuestions = actions.filter(({ type }) => type === "answer").map(({ questionId }) => questionText(questionId));
    const playerHints = actions.filter(({ type }) => type === "hint").map(({ text }) => text);
    return buildLookup(themeId, available, themes[themeId].measures, snapshot, rejectedNames, { adaptive, extendedClues, askedQuestions, playerHints });
  }

  function showSearchFailure(query, message) {
    searchMessage = message;
    lastSearch.failedFor = lookupKey(query);
  }

  async function search(query, action) {
    if (!query || pendingSearch) return;
    const controller = new AbortController();
    pendingSearch = controller;
    const purpose = action === "expand" ? "search" : action;
    lastSearch = { ...query, purpose, received: false };
    searchedQueries.add(lookupKey(query, action));
    const { canWidenBirth, questionOnly, askedLearned, awaitingClassification, ...payloadQuery } = query;
    const request = { ...payloadQuery, purpose, ...(action === "expand" ? {
      knownNames: catalogs[query.themeId].filter(({ sources }) => sources).slice(-32).map(({ name }) => name),
    } : {}) };
    render({ focus: true });
    try {
      const options = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SEARCH_RESPONSE_TIMEOUT_MS)]),
      };
      const response = await fetch("/api/knowledge/search", options);
      const payload = await response.json();
      if (pendingSearch !== controller) return;
      if (!response.ok) {
        showSearchFailure(query, response.status === 504 ? "検索結果が届きませんでした。推理は続けられます。" :
          payload.error || "検索に接続できませんでした。");
        return;
      }
      const previous = catalogs[query.themeId];
      const merged = mergeCandidates(previous, payload.candidates);
      const added = merged.length - previous.length;
      catalogs[query.themeId] = merged;
      learned[query.themeId] = mergeQuestions(learned[query.themeId], payload.questions ?? []);
      saveKnowledge(storage, query.themeId, themes[query.themeId], learned[query.themeId], merged);
      lastSearch.received = true;
      lastSearch.searchCount = payload.searchCount;
      searchMessage = added ? `${added}件の候補を追加し、今までの回答で絞り込み直しました。` :
        payload.questions?.length ? "検索で新しい質問の手掛かりが見つかりました。" :
        payload.candidates.length ? "候補の出典を照合し、今までの回答で絞り込み直しました。" :
          "出典付きの候補は見つかりませんでした。";
    } catch (error) {
      if (pendingSearch !== controller) return;
      showSearchFailure(query, error.name === "TimeoutError" ? "検索結果が届きませんでした。推理は続けられます。" : "検索に接続できませんでした。");
    } finally {
      if (pendingSearch === controller) {
        pendingSearch = null;
        render({ focus: true });
      }
    }
  }

  function toggleSearch() {
    if (!pendingSearch) {
      searchPaused = false;
      const snapshot = state();
      const query = searchQuery(snapshot);
      if (query) {
        const fallback = query.questionOnly ? "questions" : query.canWidenBirth ? "widenBirth" : "search";
        void search(query, nextLookup(snapshot, query, lastSearch, searchedQueries) ?? fallback);
      }
      return;
    }
    stopSearch();
    searchPaused = true;
    searchMessage = "";
    render({ focus: true });
  }

  async function checkConnection() {
    const status = await demoConnection.readStatus("/api/knowledge/status");
    if (typeof status?.model !== "string" || !status.model) return;
    if (status.sdk === "missing") {
      searchMessage = "ローカルアプリは接続済みです。Codex SDKを導入すると知識検索を使えます。";
    } else {
      searchModel = status.model;
      extendedClues = status.extendedClues === true;
      adaptive = status.adaptiveQuestions === true;
    }
    render();
  }

  showThemeOptions();
  byId("hint-input").maxLength = maxPlayerHintLength;
  byId("hint-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (pendingSearch) return;
    const input = byId("hint-input");
    const text = cleanPlayerHint(input.value);
    if (!text || actions.some((action) => action.type === "hint" && action.text === text)) {
      byId("hint-status").textContent = text ? "この手掛かりは追加済みです。" : "短い文で手掛かりを入力してください。";
      return;
    }
    actions.push({ type: "hint", text });
    input.value = "";
    byId("hint-status").textContent = "手掛かりを追加しました。";
    render({ focus: true });
  });
  byId("themes").addEventListener("change", (event) => {
    themeId = event.target.value;
    reset(false);
  });
  for (const button of answerButtons) button.addEventListener("click", () => answerQuestion(button.dataset.answer));
  byId("undo").addEventListener("click", () => {
    if (pendingSearch || !actions.length) return;
    actions.pop();
    render({ focus: true });
  });
  byId("reset").addEventListener("click", () => reset(true));
  byId("play-again").addEventListener("click", () => reset(true));
  byId("history-list").addEventListener("change", (event) => {
    if (pendingSearch) return;
    const index = Number(event.target.dataset.actionIndex);
    const selected = event.target.value;
    if (actions[index]?.type === "answer" && Object.hasOwn(answerLabels, selected)) {
      actions[index] = { ...actions[index], answer: selected };
      render({ focus: true });
    }
  });
  byId("search").addEventListener("click", toggleSearch);
  byId("in-game-search").addEventListener("click", toggleSearch);
  render();
  void checkConnection();
})();
