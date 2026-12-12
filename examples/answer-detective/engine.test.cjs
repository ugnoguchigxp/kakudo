"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const themes = require("./catalog.js");
const { evaluate, questionFor, mergeCandidates, readLearnedQuestion } = require("../../src/kakudo/js/identification/engine.js");

function play({ attributes, candidates }, target) {
  const actions = [];
  for (;;) {
    const snapshot = evaluate(attributes, candidates, actions);
    if (!snapshot.question) return { snapshot, actions };
    const questionId = snapshot.question.id;
    assert.ok(!actions.some((action) => action.questionId === questionId), "質問を繰り返さない");
    const fact = target.facts[questionId];
    actions.push({ type: "answer", questionId, answer: fact === true ? "yes" : fact === false ? "no" : "unknown" });
  }
}

test("全テーマの内蔵候補を6問以内で推定し、はいで正解を確定する", () => {
  for (const theme of Object.values(themes)) {
    for (const target of theme.candidates) {
      const { snapshot, actions } = play(theme, target);
      assert.equal(snapshot.guess?.candidate.id, target.id, target.name);
      assert.ok(actions.length <= 6, target.name);
      const confirmation = { type: "guess", candidateId: target.id, answer: "yes" };
      const confirmed = evaluate(theme.attributes, theme.candidates, [...actions, confirmation]);
      assert.equal(confirmed.confirmed.candidate.id, target.id);
    }
  }
});

test("Lunaが有効でも、内蔵のイエネコへ絞れていればその場で答え合わせに進む", () => {
  const { attributes, candidates, measures } = themes.animals;
  const actions = [["aquatic", "no"], ["flight", "no"], ["heavy", "no"], ["claws", "yes"]]
    .map(([questionId, answer]) => ({ type: "answer", questionId, answer }));
  const run = (history) => evaluate(attributes, candidates, history, measures, { searchContext: true, adaptive: true, classify: false });
  const before = run(actions.slice(0, -1));
  assert.equal(before.question.id, "claws");
  assert.equal(before.guess, null);
  const after = run(actions);
  assert.deepEqual(after.compatible.map(({ candidate }) => candidate.id), ["cat"]);
  assert.equal(after.question, null);
  assert.equal(after.guess?.candidate.name, "イエネコ");
  const confirmed = run([...actions, { type: "guess", candidateId: "cat", answer: "yes" }]);
  assert.equal(confirmed.confirmed?.candidate.name, "イエネコ");
});

test("未回答の属性から期待情報利得が最大の質問を選び、はいで重みを更新する", () => {
  const attributes = [{ id: "skewed" }, { id: "balanced" }];
  const candidates = Array.from({ length: 4 }, (_, index) => ({
    id: String(index), facts: { skewed: index === 0, balanced: index < 2 },
  }));
  const initial = evaluate(attributes, candidates, []);
  assert.equal(initial.uncertainty, 2);
  assert.equal(initial.question.id, "balanced");
  assert.deepEqual(initial.question.split, { yes: 0.5, no: 0.5, unknown: 0 });
  assert.ok(initial.question.gain > 0.8 && initial.question.gain < 0.81);
  const next = evaluate(attributes, candidates, [{ type: "answer", questionId: "balanced", answer: "yes" }]);
  assert.deepEqual(next.ranked.map(({ probability }) => probability.toFixed(3)), ["0.485", "0.485", "0.015", "0.015"]);
  assert.equal(next.question.id, "skewed");
});

test("わからないは重みを保ち、同じ質問や答え合わせを繰り返さない", () => {
  const theme = themes.animals;
  const { attributes, candidates } = theme;
  const initial = evaluate(attributes, candidates, []);
  const skipped = evaluate(attributes, candidates, [{ type: "answer", questionId: initial.question.id, answer: "unknown" }]);
  assert.deepEqual(skipped.ranked, initial.ranked);
  assert.equal(skipped.uncertainty, initial.uncertainty);
  assert.notEqual(skipped.question.id, initial.question.id);
  assert.equal(skipped.clues.length, 0);

  const target = candidates.find(({ id }) => id === "giraffe");
  const { snapshot, actions } = play(theme, target);
  const holding = [...actions, { type: "guess", candidateId: target.id, answer: "unknown" }];
  const deferred = evaluate(attributes, candidates, holding);
  assert.equal(deferred.guess, null);
  assert.deepEqual(deferred.ranked, snapshot.ranked);
  assert.equal(evaluate(attributes, candidates, [...holding, actions[0]]).guess, null);
  const nextId = deferred.question.id;
  const fact = target.facts[nextId];
  assert.equal(typeof fact, "boolean");
  const newClue = { type: "answer", questionId: nextId, answer: fact ? "yes" : "no" };
  assert.equal(evaluate(attributes, candidates, [...holding, newClue]).guess?.candidate.id, target.id);
  const rejected = evaluate(attributes, candidates, [...actions, { type: "guess", candidateId: target.id, answer: "no" }]);
  assert.ok(!rejected.ranked.some(({ candidate }) => candidate.id === target.id));
  assert.deepEqual(evaluate(attributes, candidates, actions), snapshot);
});

test("候補の属性が不明なら、わかっている候補ほど強く一致や矛盾を示さない", () => {
  const attributes = [{ id: "mammal" }];
  const candidates = [
    { id: "one", facts: { mammal: false } },
    { id: "two", facts: {} },
    { id: "three", facts: { mammal: true } },
  ];
  const answered = evaluate(attributes, candidates, [{ type: "answer", questionId: "mammal", answer: "no" }]);
  assert.deepEqual(answered.ranked.map(({ candidate }) => candidate.id), ["one", "two", "three"]);
  assert.equal(answered.ranked[1].matches.length, 0);
  assert.equal(answered.ranked[1].conflicts.length, 0);
  assert.equal(answered.guess, null);
});

test("同じ特徴を持つ検索候補を、出典付きの生年から作った質問で絞る", () => {
  const { attributes, measures } = themes.people;
  const candidates = [1956, 1963].map((value) => ({
    id: String(value), facts: { woman: true, science: true }, measurements: { birthYear: { value, url: "https://example.org/profile" } },
  }));
  const actions = ["woman", "science"].map((questionId) => ({ type: "answer", questionId, answer: "yes" }));
  const { question } = evaluate(attributes, candidates, actions, measures);
  assert.equal(question.id, "birthYear:1960");
  assert.equal(question.text, "1960年以降に生まれましたか？");
  const after = evaluate(attributes, candidates, [...actions, { type: "answer", questionId: question.id, answer: "yes" }], measures);
  assert.equal(after.guess.candidate.id, "1963");
  assert.equal(after.guess.matches.at(-1).source, "https://example.org/profile");
});

test("アインシュタインは保留や1件の矛盾があっても答え合わせまで進める", () => {
  const { attributes, candidates, measures } = themes.people;
  const target = candidates.find(({ id }) => id === "einstein");
  for (const { overrides, conflicts } of [
    { overrides: { woman: "unknown", nobel: "unknown" }, conflicts: 0 },
    { overrides: { modern: "yes" }, conflicts: 1 },
  ]) {
    const actions = [];
    let snapshot = evaluate(attributes, candidates, actions, measures);
    while (snapshot.question && actions.length < 12) {
      const { id: questionId, nameCharacter } = snapshot.question;
      const fact = nameCharacter ? target.name.includes(nameCharacter) : target.facts[questionId];
      const answer = overrides[questionId] ?? (fact === true ? "yes" : fact === false ? "no" : "unknown");
      actions.push({ type: "answer", questionId, answer });
      snapshot = evaluate(attributes, candidates, actions, measures);
    }
    for (const [questionId, answer] of Object.entries(overrides)) {
      assert.ok(actions.some((action) => action.questionId === questionId && action.answer === answer));
    }
    assert.equal(snapshot.guess?.candidate.id, target.id);
    assert.equal(snapshot.guess.conflicts.length, conflicts);
    assert.equal(snapshot.confirmed, null);
    const accepted = evaluate(attributes, candidates, [...actions, { type: "guess", candidateId: target.id, answer: "yes" }], measures);
    assert.equal(accepted.confirmed.candidate.id, target.id);
  }
});

test("内蔵データで未出の質問が尽きても、保留した質問を再出題しない", () => {
  const { attributes, candidates, measures } = themes.people;
  const actions = [];
  let spelling = false;
  for (let index = 0; index < 105; index += 1) {
    const { question, guess, confirmed } = evaluate(attributes, candidates, actions, measures);
    assert.equal(guess, null);
    assert.equal(confirmed, null);
    if (!question) break;
    assert.ok(!actions.some(({ questionId }) => questionId === question.id));
    if (question.nameCharacter) {
      spelling = true;
      assert.equal(questionFor(attributes, measures, question.id).text, question.text);
    }
    actions.push({ type: "answer", questionId: question.id, answer: "unknown" });
  }
  assert.equal(spelling, true);
  const next = evaluate(attributes, candidates, actions, measures);
  assert.equal(next.question, null);
  assert.equal(next.clues.length, 0);
  assert.deepEqual(next.ranked, evaluate(attributes, candidates, [], measures).ranked);
});

test("質問を見直した回答は置き換え、同じ手掛かりを重複して加点しない", () => {
  const attributes = [{ id: "trait", text: "特徴がありますか？" }];
  const candidates = [{ id: "one", facts: { trait: true } }, { id: "two", facts: { trait: false } }];
  const answer = (value) => ({ type: "answer", questionId: "trait", answer: value });
  const repeated = evaluate(attributes, candidates, [answer("yes"), answer("yes")]);
  assert.equal(repeated.guess, null);
  assert.equal(repeated.clues.length, 1);
  assert.equal(repeated.question, null);
  const corrected = evaluate(attributes, candidates, [answer("yes"), answer("no"), answer("unknown")]);
  assert.deepEqual(corrected.ranked, evaluate(attributes, candidates, [answer("no")]).ranked);
  assert.equal(corrected.ranked[0].candidate.id, "two");
});

test("すべての候補を否定しても、新しい候補を探す手掛かりを集め続ける", () => {
  const { attributes, candidates, measures } = themes.people;
  const rejected = candidates.map(({ id }) => ({ type: "guess", candidateId: id, answer: "no" }));
  const first = evaluate(attributes, candidates, rejected, measures);
  assert.equal(first.ranked.length, 0);
  assert.ok(first.question);
  assert.equal(first.guess, null);
  const actions = [...rejected, ...attributes.slice(0, 2).map(({ id }) => ({ type: "answer", questionId: id, answer: "yes" }))];
  const continued = evaluate(attributes, candidates, actions, measures);
  assert.ok(continued.question);
  assert.equal(continued.canSearch, true);
});

test("松井秀喜と他の内蔵選手を区別し、検索時は競技と地域を先に確かめる", () => {
  const { attributes, candidates, measures } = themes.people;
  const target = candidates.find(({ id }) => id === "hideki-matsui");
  const offline = play(themes.people, target);
  assert.equal(offline.snapshot.guess.candidate.name, "松井秀喜");
  const awaiting = evaluate(attributes, candidates, offline.actions, measures, { deferGuess: true });
  assert.equal(awaiting.guess, null);
  assert.ok(awaiting.question);

  const actions = [{ type: "answer", questionId: "sport", answer: "yes" }];
  const options = { searchContext: true };
  const sport = evaluate(attributes, candidates, actions, measures, options);
  assert.equal(sport.question.id, "baseball");
  actions.push({ type: "answer", questionId: "baseball", answer: "yes" });
  const baseball = evaluate(attributes, candidates, actions, measures, options);
  assert.equal(baseball.question.id, "japan");
  actions.push({ type: "answer", questionId: "japan", answer: "unknown" });
  assert.notEqual(evaluate(attributes, candidates, actions, measures, options).question.id, "japan");
});

test("野球で活躍したと答えると、候補が尽きても別の職業に戻らない", () => {
  const { attributes, candidates, measures } = themes.people;
  for (const searchContext of [false, true]) {
    const options = { searchContext, deferGuess: true };
    const actions = ["sport", "baseball"].map((questionId) => ({ type: "answer", questionId, answer: "yes" }));
    if (searchContext) {
      for (const questionId of ["japan", "npb", "pacificLeague", "infielder"]) {
        assert.equal(evaluate(attributes, candidates, actions, measures, options).question.id, questionId);
        actions.push({ type: "answer", questionId, answer: "yes" });
      }
      assert.equal(evaluate(attributes, candidates, actions, measures, options).compatible.length, 0);
    }
    const clubs = new Set();
    for (let index = 0; index < 65; index += 1) {
      const { question } = evaluate(attributes, [], actions, measures, options);
      if (!question) break;
      assert.ok(!question.topic || question.topic === "baseball", question.text);
      assert.ok(!actions.some(({ questionId }) => question.id === questionId));
      if (question.club) clubs.add(question.id);
      actions.push({ type: "answer", questionId: question.id, answer: "unknown" });
    }
    assert.equal(clubs.size, 12);
    assert.equal(evaluate(attributes, [], actions, measures, options).question, null);
  }
});

test("肯定した球団歴をすべて照合し、再検索で得た出典を同じ候補に追加する", () => {
  const { attributes, measures } = themes.people;
  const clubIds = ["fightersPlayer", "eaglesPlayer"];
  const actions = ["baseball", "japan", "npb", "pacificLeague", "infielder", ...clubIds]
    .map((questionId) => ({ type: "answer", questionId, answer: "yes" }));
  const [firstClub, secondClub] = clubIds;
  const firstUrl = "https://example.org/first-club";
  const secondUrl = "https://example.org/second-club";
  const found = {
    id: "web:both", name: "追加候補A", facts: { baseball: true, npb: true, pacificLeague: true, infielder: true, [firstClub]: true },
    sources: { [firstClub]: firstUrl },
  };
  const single = { id: "web:one", name: "追加候補B", facts: { ...found.facts, [secondClub]: false } };
  const options = { searchContext: true };
  const initial = evaluate(attributes, [found, single], actions, measures, options);
  assert.deepEqual(initial.compatible.map(({ candidate }) => candidate.id), [found.id]);
  assert.equal(initial.supported.length, 0);
  assert.equal(initial.guess, null);

  const refreshed = mergeCandidates([found, single], [
    { id: "web:both", name: found.name, facts: { [secondClub]: true }, sources: { [secondClub]: secondUrl } },
  ]);
  const after = evaluate(attributes, refreshed, actions, measures, options);
  assert.equal(refreshed.length, 2);
  assert.equal(after.guess?.candidate.id, found.id);
  assert.deepEqual(after.guess.matches.filter(({ questionId }) => clubIds.includes(questionId)).map(({ source }) => source), [firstUrl, secondUrl]);
});

test("テスラの検索結果を以前の生年・分野の回答で照合し、矛盾と未確認を区別する", () => {
  const { attributes, candidates, measures } = themes.people;
  const answers = [
    ["literature", "no"], ["nobel", "no"], ["modern", "no"], ["science", "yes"],
    ["japan", "no"], ["woman", "no"], ["birthYear:1801", "yes"], ["birthYear:1850", "yes"],
    ["invention", "unknown"],
  ];
  const actions = answers.map(([questionId, answer]) => ({ type: "answer", questionId, answer }));
  const options = { searchContext: true };
  assert.equal(evaluate(attributes, candidates, actions, measures, options).guess, null);

  const knownFacts = { literature: false, nobel: false, science: true, japan: false, woman: false };
  const source = "https://americanhistory.si.edu/lighting/scripts/s19d.htm";
  const found = [
    { id: "web:tesla", name: "ニコラ・テスラ", facts: knownFacts, measurements: { birthYear: { value: 1856, url: source } } },
    { id: "web:darwin", name: "チャールズ・ダーウィン", facts: knownFacts, measurements: { birthYear: { value: 1809, url: "https://example.org/darwin" } } },
    { id: "web:unverified", name: "生年未確認の候補", facts: knownFacts },
  ];
  const result = evaluate(attributes, [...candidates, ...found], actions, measures, options);
  assert.ok(result.compatible.some(({ candidate }) => candidate.id === "web:unverified"));
  assert.ok(!result.compatible.some(({ candidate }) => candidate.id === "web:darwin"));
  assert.deepEqual(result.supported.map(({ candidate }) => candidate.id), ["web:tesla"]);
  assert.equal(result.guess?.candidate.name, "ニコラ・テスラ");
  assert.equal(result.guess.matches.find(({ questionId }) => questionId === "birthYear:1850").source, source);
});

test("一つの生年から分かる複数の回答を独立した確認の根拠に数えない", () => {
  const { attributes, measures } = themes.people;
  const candidates = [1810, 1856].map((value) => ({
    id: String(value), facts: {}, measurements: { birthYear: { value, url: "https://example.org/birth" } },
  }));
  const cutoff = { type: "answer", questionId: "birthYear:1850", answer: "yes" };
  const other = { type: "answer", questionId: "birthYear:1830", answer: "yes" };
  const one = evaluate(attributes, candidates, [cutoff], measures);
  const two = evaluate(attributes, candidates, [cutoff, other], measures);
  assert.deepEqual(two.ranked.map(({ probability }) => probability), one.ranked.map(({ probability }) => probability));
  assert.equal(two.guess, null);
});

test("検索候補が1人でも、その人物を区別する質問への回答から答え合わせに進む", () => {
  const { attributes, measures } = themes.people;
  const detail = readLearnedQuestion({ id: "learned:0000000000000001", text: "ある有名な事件で亡くなりましたか？", kind: "detail" });
  const source = "https://example.org/person";
  const candidate = { id: "outside", name: "追加候補", facts: { japan: true, [detail.id]: true }, sources: { [detail.id]: source },
    measurements: { birthYear: { value: 1534, url: source } } };
  const given = [
    { type: "answer", questionId: "modern", answer: "no" }, { type: "answer", questionId: "japan", answer: "yes" },
    ...["real", "woman", "historical", "government"].map((questionId) => ({ type: "answer", questionId, answer: "unknown" })),
  ];
  const options = { searchContext: true, adaptive: true };
  const before = evaluate([...attributes, detail], [candidate], given, measures, options);
  assert.equal(before.guess, null);
  assert.equal(before.question.id, detail.id);
  const same = evaluate([...attributes, detail], [candidate], [...given, { type: "answer", questionId: detail.id, answer: "yes" }], measures, options);
  assert.equal(same.guess.candidate.id, candidate.id);
  const declined = evaluate([...attributes, detail], [candidate], [
    ...given, { type: "answer", questionId: detail.id, answer: "yes" }, { type: "guess", candidateId: candidate.id, answer: "no" },
  ], measures, options);
  assert.equal(declined.guess, null);
  assert.notEqual(declined.question?.id, detail.id);
  const other = evaluate([...attributes, detail], [candidate], [...given, { type: "answer", questionId: detail.id, answer: "no" }], measures, options);
  assert.equal(other.guess, null);
  assert.equal(other.compatible.length, 0);
  assert.notEqual(other.question.id, "recent");
  assert.ok(!other.question.nameCharacter);
});

test("国と初代の役職が同じ資料で確認できたら、その役職を答えた直後に候補を提示する", () => {
  const { attributes, measures } = themes.people;
  const source = "https://www.archives.gov/legislative/features/gw-inauguration";
  const facts = { real: true, japan: false, woman: false, historical: true, europe: false, northAmerica: true,
    unitedStates: true, government: true, president: true, firstPresident: true };
  const candidate = { id: "first", name: "ジョージ・ワシントン", facts, sources: Object.fromEntries(Object.keys(facts).map((id) => [id, source])) };
  const history = Object.entries(facts).map(([questionId, value]) => ({ type: "answer", questionId, answer: value ? "yes" : "no" }));
  const run = (actions, candidates = [candidate]) => evaluate(attributes, candidates, actions, measures, { searchContext: true, adaptive: true });
  const before = run(history.slice(0, -1));
  assert.equal(before.supported.length, 1);
  assert.equal(before.guess, null);
  assert.equal(before.question.id, "firstPresident");
  assert.equal(run(history, []).guess, null);
  const after = run(history);
  assert.equal(after.guess.candidate.name, candidate.name);
  assert.equal(after.guess.identification.sourceUrl, source);
  assert.equal(after.question, null);
  assert.equal(run(history, [{ ...candidate, sources: { ...candidate.sources, firstPresident: undefined } }]).guess, null);
  assert.equal(run(history, [candidate, { ...candidate, id: "other", name: "同条件の人物" }]).guess, null);
  assert.equal(run([...history, { type: "answer", questionId: "firstPresident", answer: "no" }]).guess, null);
  assert.equal(run([...history, { type: "guess", candidateId: candidate.id, answer: "no" }]).guess, null);
  assert.equal(run([...history, { type: "guess", candidateId: candidate.id, answer: "unknown" }]).guess, null);
  assert.equal(run([...history, { type: "guess", candidateId: candidate.id, answer: "yes" }]).confirmed.candidate.name, candidate.name);
});

test("出典が一意と示す条件の組み合わせで、別テーマでも追加の質問なしに候補を提示する", () => {
  const { attributes, measures } = themes.places;
  const sourceUrl = "https://example.org/registry";
  const facts = { tokyo: true, veryTall: true };
  const conditions = Object.entries(facts).map(([attributeId, value]) => ({ attributeId, value }));
  const candidate = { id: "tower", name: "登録された塔", facts, sources: { tokyo: sourceUrl, veryTall: sourceUrl },
    identification: { kind: "completeList", label: "全件を掲載した登録簿で条件に合う施設", sourceUrl, conditions },
  };
  const history = conditions.map(({ attributeId, value }) => ({ type: "answer", questionId: attributeId, answer: value ? "yes" : "no" }));
  const run = (candidates) => evaluate(attributes, candidates, history, measures, { searchContext: true, adaptive: true, classify: false });
  assert.equal(run([candidate]).guess?.candidate.id, candidate.id);
  assert.equal(run([{ ...candidate, identification: undefined }]).guess, null);
  assert.equal(run([{ ...candidate, sources: { ...candidate.sources, veryTall: "https://example.org/another-list" } }]).guess, null);
});

test("候補を分けられない定型の追加質問より、候補の回答が分かれる質問を優先する", () => {
  const attributes = [
    { id: "field", text: "研究者ですか？", followUps: ["routine"] },
    { id: "routine", text: "著作を残しましたか？" },
    { id: "difference", text: "化学の研究で知られていますか？" },
  ];
  const candidates = [true, false].map((difference) => ({
    id: String(difference), name: String(difference), facts: { field: true, routine: true, difference }, sources: { difference: "https://example.org/bio" },
  }));
  const history = [{ type: "answer", questionId: "field", answer: "yes" }];
  const result = evaluate(attributes, candidates, history, [], { searchContext: true, adaptive: true });
  assert.equal(result.guess, null);
  assert.equal(result.question.id, "difference");
});

test("検索で得た質問を追加すると、100回以上の保留でも同じ質問を再出題せず続けられる", () => {
  const { attributes, measures } = themes.people;
  const actions = [];
  const learned = [];
  const options = { searchContext: true, adaptive: true };
  for (let index = 0; index < 105; index += 1) {
    let { question, guess } = evaluate([...attributes, ...learned], [], actions, measures, options);
    if (!question) {
      learned.push(readLearnedQuestion({ id: `learned:${String(index).padStart(16, "0")}`, text: `追加の経歴その${index}に当てはまりますか？`, kind: "scope" }));
      ({ question, guess } = evaluate([...attributes, ...learned], [], actions, measures, options));
    }
    assert.ok(question);
    assert.ok(!actions.some(({ questionId }) => question.id === questionId));
    assert.equal(guess, null);
    actions.push({ type: "answer", questionId: question.id, answer: "unknown" });
  }
  assert.ok(learned.length);
});

test("検索結果が一件も届かなくても、全テーマで110問を重複なしで出題できる", () => {
  for (const { attributes, candidates, measures } of Object.values(themes)) {
    const history = [];
    const seen = new Set();
    const options = { searchContext: true, adaptive: true, continueLocally: true };
    for (let index = 0; index < 110; index += 1) {
      const { question, guess } = evaluate(attributes, candidates, history, measures, options);
      assert.ok(question);
      assert.equal(guess, null);
      assert.equal(seen.has(question.text), false);
      seen.add(question.text);
      history.push({ type: "answer", questionId: question.id, answer: "unknown" });
    }
  }
});

test("名前の読みの回答で次の範囲を絞り、出典のある候補の重みは保つ", () => {
  const options = { adaptive: true, continueLocally: true };
  const { question: first, ranked: before } = evaluate([], [{ id: "alias", name: "別表記", facts: {} }], [], [], options);
  assert.match(first.id, /^reading:0:/);
  const actions = [{ type: "answer", questionId: first.id, answer: "yes" }];
  const candidates = [{ id: "alias", name: "別表記", facts: {} }];
  const { question: last, ranked } = evaluate([], candidates, actions, [], options);
  assert.match(last.id, /^reading:1:/);
  assert.deepEqual(ranked, before);
  actions.push({ type: "answer", questionId: last.id, answer: "yes" });
  const next = evaluate([], candidates, actions, [], options).question;
  assert.equal(next.readingSide, first.readingSide);
  assert.ok(next.cutoff < first.cutoff);
});

test("生年の回答だけが異なる場合は、出典付きの経歴で照合してから候補を提示する", () => {
  const { attributes, measures } = themes.people;
  const id = "learned:0000000000000009";
  const detail = readLearnedQuestion({ id, text: "歴史的な電気装置を復元しましたか？", kind: "detail" });
  const url = "https://example.org/researcher";
  const traits = ["real", "japan", "historical", "edo", "science", "invention", "electricalInventions"];
  const candidate = { id: "early-researcher", name: "江戸の研究者", facts: Object.fromEntries([...traits, id].map((key) => [key, true])),
    sources: Object.fromEntries([...traits, id].map((key) => [key, url])), measurements: { birthYear: { value: 1728, url } } };
  const makeAnswer = (questionId, answer = "yes") => ({ type: "answer", questionId, answer });
  const history = [...traits.map((key) => makeAnswer(key)), makeAnswer("beforeKamakura", "no"), makeAnswer("modern", "no"),
    makeAnswer("birthYear:1850"), makeAnswer("woman", "unknown"), makeAnswer("acMotor", "no")];
  const run = (answers) => evaluate([...attributes, detail], [candidate], answers, measures, { searchContext: true, adaptive: true });
  const before = run(history);
  assert.equal(before.compatible.length, 0);
  assert.equal(before.yearAlternatives.length, 1);
  assert.equal(before.guess, null);
  assert.equal(before.question.id, id);
  const after = run([...history, makeAnswer(id)]);
  assert.equal(after.guess.candidate.id, candidate.id);
  assert.equal(after.guess.birthDisagreement, true);
  assert.deepEqual(after.guess.conflicts.map(({ questionId }) => questionId), ["birthYear:1850"]);
  const unrelated = run([...history, makeAnswer("japan", "no"), makeAnswer(id)]);
  assert.equal(unrelated.yearAlternatives.length, 0);
  assert.equal(unrelated.guess, null);
});

test("候補が未取得でも、人物を実在性・地域・性別・活動時代から分類する", () => {
  const { attributes, candidates, measures } = themes.people;
  const paths = [
    [
      ["real", "yes"], ["japan", "yes"], ["woman", "no"], ["historical", "yes"],
      ["beforeKamakura", "yes"], ["beforeHeian", "yes"], ["asuka", "yes"], ["government", "yes"],
      ["reigned", "no"], ["regent", "yes"],
    ],
    [
      ["real", "yes"], ["japan", "yes"], ["woman", "yes"], ["historical", "yes"],
      ["beforeKamakura", "yes"], ["beforeHeian", "no"], ["government", "no"],
    ],
    [["real", "yes"], ["japan", "no"], ["woman", "unknown"], ["historical", "no"], ["europe", "yes"], ["sport", "no"]],
    [
      ["real", "yes"], ["japan", "no"], ["woman", "no"], ["historical", "yes"], ["europe", "no"],
      ["northAmerica", "yes"], ["unitedStates", "yes"], ["government", "yes"],
      ["president", "yes"], ["firstPresident", "yes"], ["military", "yes"],
    ],
    [["real", "no"], ["workJapan", "yes"], ["woman", "unknown"], ["fromWork", "no"], ["folklore", "yes"]],
  ];
  for (const path of paths) {
    const history = [];
    for (const [questionId, answer] of path) {
      for (const pool of [[], candidates]) {
        for (const adaptive of [true, false]) {
          const step = evaluate(attributes, pool, history, measures, { searchContext: adaptive, adaptive, classify: true });
          assert.equal(step.question?.id, questionId);
          assert.equal(step.guess, null);
        }
      }
      history.push({ type: "answer", questionId, answer });
    }
  }
});

test("歴史の回答を修正すると、以前の分岐の時代・役割を照合や出題に使わない", () => {
  const { attributes, candidates, measures } = themes.people;
  const answers = new Map([
    ["real", "yes"], ["japan", "yes"], ["woman", "no"], ["historical", "no"],
    ["beforeKamakura", "yes"], ["beforeHeian", "yes"], ["asuka", "yes"], ["government", "yes"],
    ["reigned", "no"], ["regent", "no"], ["royalFamily", "yes"],
  ]);
  const run = () => evaluate(attributes, candidates, [...answers].map(([questionId, answer]) => ({ type: "answer", questionId, answer })),
    measures, { searchContext: true, adaptive: true });
  const modern = run();
  assert.ok(!modern.clues.some(({ questionId }) => ["beforeKamakura", "beforeHeian", "asuka", "reigned", "regent", "royalFamily"].includes(questionId)));
  answers.set("real", "no");
  const fictional = run();
  assert.equal(fictional.question.id, "workJapan");
  assert.deepEqual(fictional.clues.map(({ questionId }) => questionId), ["real", "woman"]);
  assert.equal(fictional.supported.length, 0);
});

test("活動時代と役職が一致する候補を待つ間、過去に取得した別人の経歴を尋ねない", () => {
  const { attributes, measures } = themes.people;
  const source = "https://example.org/profile";
  const detail = readLearnedQuestion({ id: "learned:0000000000000002", text: "詩集を自費出版しましたか？", kind: "detail" });
  const unrelated = { id: "another-era", name: "別の時代の作家", facts: { asuka: false, [detail.id]: true }, sources: { [detail.id]: source } };
  const answers = {
    real: "yes", japan: "yes", woman: "no", historical: "yes", beforeKamakura: "yes", beforeHeian: "yes", asuka: "yes",
    government: "yes", reigned: "no", regent: "yes",
  };
  const actions = Object.entries(answers).map(([questionId, answer]) => ({ type: "answer", questionId, answer }));
  const result = evaluate([...attributes, detail], [unrelated], actions, measures, { searchContext: true, adaptive: true });
  assert.equal(result.supported.length, 0);
  assert.equal(result.question, null);
});

test("同じ質問文・同じ年代条件はIDが違っても重複出題しない", () => {
  const { measures } = themes.people;
  const attributes = [
    { id: "later", text: "20世紀以降に生まれましたか？", fromMeasure: { id: "birthYear", cutoff: 1901 } },
    { id: "anotherBoundary", text: "1901年以降に生まれましたか？", measureId: "birthYear", cutoff: 1901 },
    { id: "role", text: "作曲家ですか？" }, { id: "roleCopy", text: "作曲家ですか?" },
  ];
  const given = ["later", "role"].map((questionId) => ({ type: "answer", questionId, answer: "unknown" }));
  assert.equal(evaluate(attributes, [], given, measures, { searchContext: true, adaptive: true }).question, null);
});
