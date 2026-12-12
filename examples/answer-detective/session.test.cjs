"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { animals, people, places } = require("./catalog.js");
const { evaluate, mergeCandidates } = require("../../src/kakudo/js/identification/engine.js");
const { buildLookup, lookupKey, nextLookup, readKnowledge, saveKnowledge } = require("../../src/kakudo/js/identification/session.js");

const options = { searchContext: true, adaptive: true, extendedClues: true };
const answer = (questionId, value) => ({ type: "answer", questionId, answer: value });

test("候補を分ける質問を出せる間は回答を使い、候補の不足が分かると検索する", () => {
  const { attributes, measures, candidates } = animals;
  const clues = [answer("aquatic", "no"), answer("flight", "no")];
  const run = (history) => evaluate(attributes, candidates, history, measures, { ...options, classify: false });
  const lookup = (snapshot, rejectedNames = []) => buildLookup("animals", attributes, measures, snapshot, rejectedNames, options);
  const initial = run(clues);
  assert.ok(lookup(initial));
  assert.equal(initial.question.id, "heavy");
  assert.equal(nextLookup(initial, lookup(initial), null, new Set()), null);
  const noFit = run([...clues, answer("heavy", "yes"), answer("fourLegs", "no")]);
  assert.equal(noFit.supported.length, 0);
  assert.equal(nextLookup(noFit, lookup(noFit), null, new Set()), "search");
});

test("最初の2種類の回答だけで検索し、次の否定や答え合わせの否定も再検索に反映する", () => {
  const { attributes, measures, candidates } = people;
  const history = [answer("modern", "no"), answer("recent", "no"), ...["real", "woman", "historical"].map((id) => answer(id, "unknown"))];
  const snapshot = () => evaluate(attributes, candidates, history, measures, options);
  const lookup = (rejectedNames = []) => buildLookup("people", attributes, measures, snapshot(), rejectedNames, options);
  assert.equal(lookup(), null);
  history.push(answer("japan", "yes"));
  const first = lookup();
  assert.ok(first);
  assert.equal(snapshot().question.id, "sport");
  assert.deepEqual(first.clues, [{ questionId: "birthYear:1901", answer: "no" }, { questionId: "japan", answer: "yes" }]);
  const sent = new Set([lookupKey(first)]);
  assert.equal(nextLookup(snapshot(), first, { received: true }, sent), null);
  history.push(answer("sport", "no"));
  const changed = lookup();
  assert.equal(nextLookup(snapshot(), changed, { received: true }, sent), "search");
  assert.ok(changed.clues.some(({ questionId, answer: value }) => questionId === "sport" && value === "no"));
  sent.add(lookupKey(changed));
  assert.equal(nextLookup(snapshot(), lookup(["否定した候補"]), { received: true }, sent), "search");
  const empty = { ...snapshot(), supported: [] };
  assert.equal(nextLookup(empty, changed, { received: true }, sent), "expand");
  sent.add(lookupKey(changed, "expand"));
  assert.equal(nextLookup(empty, changed, { received: true }, sent), null);
});

test("経歴がそろったら生年の範囲を広げ、未出の質問がなければ新たに検索する", () => {
  const { attributes, measures, candidates } = people;
  const clues = [answer("modern", "no"), answer("japan", "yes"), answer("birthYear:1850", "yes"), answer("science", "yes"), answer("invention", "yes")];
  const snapshot = evaluate(attributes, candidates, clues, measures, options);
  const query = buildLookup("people", attributes, measures, snapshot, [], options);
  assert.equal(query.canWidenBirth, true);
  assert.equal(nextLookup(snapshot, query, null, new Set()), "search");
  const sent = new Set([lookupKey(query)]);
  assert.equal(nextLookup(snapshot, query, { received: true }, sent), "widenBirth");
  sent.add(lookupKey(query, "widenBirth"));
  assert.notEqual(nextLookup(snapshot, query, { received: true }, sent), "widenBirth");
  const noQuestions = { ...snapshot, clues: [], question: null, canSearch: false };
  const askedQuestions = ["日本の人物ですか？"];
  const questions = buildLookup("people", attributes, measures, noQuestions, [], { ...options, askedQuestions });
  assert.equal(questions.questionOnly, true);
  assert.deepEqual(questions.askedQuestions, askedQuestions);
  assert.equal(nextLookup(noQuestions, questions, { received: true }, sent), "questions");
  sent.add(lookupKey(questions, "questions"));
  assert.equal(nextLookup(noQuestions, questions, { received: true }, sent), null);
});

test("候補と経歴の出典を再利用し、以前の分類質問は持ち越さない", () => {
  const entries = new Map();
  const storage = { getItem: (key) => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  const id = "learned:0000000000000010";
  const url = "https://example.org/profile";
  const question = { id, text: "ある事件で亡くなりましたか？", kind: "detail" };
  const stale = { id: "learned:0000000000000011", text: "政治や国の統治に関わった人物ですか？", kind: "scope" };
  const candidate = { id: "web:保存候補", name: "保存候補", facts: { japan: true, [id]: true },
    sources: { japan: url, [id]: url }, measurements: { birthYear: { value: 1534, url } } };
  saveKnowledge(storage, "people", people, [question, stale], [candidate]);
  const restored = readKnowledge(storage, "people", people);
  assert.deepEqual(restored.questions.map(({ id }) => id), [question.id]);
  const attributes = [...people.attributes, ...restored.questions];
  const candidates = mergeCandidates(people.candidates, restored.candidates);
  const history = [answer("modern", "no"), answer("japan", "yes"), answer(id, "yes"),
    ...["real", "woman", "historical"].map((key) => answer(key, "unknown"))];
  const result = evaluate(attributes, candidates, history, people.measures, options);
  assert.equal(result.guess?.candidate.id, candidate.id);
  assert.equal(result.guess?.matches.find(({ questionId }) => questionId === id).source, url);
  assert.equal(nextLookup(result, buildLookup("people", attributes, people.measures, result, [], options), null, new Set()), null);
});

test("出典で一意に特定できる条件を保存し、再開したゲームでも回答を照合する", () => {
  const entries = new Map();
  const storage = { getItem: (key) => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  const sourceUrl = "https://example.org/register";
  const facts = { tokyo: true, veryTall: true };
  const conditions = Object.entries(facts).map(([attributeId, value]) => ({ attributeId, value }));
  const candidate = { id: "web:tower", name: "登録された塔", facts, sources: { tokyo: sourceUrl, veryTall: sourceUrl },
    identification: { kind: "completeList", label: "登録簿で条件に合う施設", sourceUrl, conditions },
  };
  saveKnowledge(storage, "places", places, [], [candidate]);
  const recovered = readKnowledge(storage, "places", places).candidates;
  assert.deepEqual(recovered[0].identification, candidate.identification);
  const history = conditions.map(({ attributeId }) => answer(attributeId, "yes"));
  assert.equal(evaluate(places.attributes, recovered, history, places.measures, options).guess?.candidate.name, candidate.name);
  assert.equal(evaluate(places.attributes, recovered, history.slice(0, -1), places.measures, options).guess, null);
});

test("人物の検索は活動時代から始め、次に検索するときは詳しい時代や役割を優先する", () => {
  const { attributes, measures, candidates } = people;
  const history = [answer("real", "yes"), answer("japan", "yes"), answer("woman", "no")];
  const snapshot = () => evaluate(attributes, candidates, history, measures, options);
  const lookup = () => buildLookup("people", attributes, measures, snapshot(), [], options);
  assert.equal(lookup(), null);
  history.push(answer("historical", "yes"));
  const first = lookup();
  assert.ok(first.clues.some(({ questionId }) => questionId === "historical"));
  assert.equal(nextLookup(snapshot(), first, null, new Set()), "search");

  history.push(answer("beforeKamakura", "yes"), answer("beforeHeian", "yes"), answer("asuka", "yes"), answer("government", "yes"));
  const narrowed = lookup();
  const previous = { ...first, purpose: "search", received: true };
  const started = new Set([lookupKey(first)]);
  assert.equal(nextLookup(snapshot(), narrowed, previous, started), "search");
  assert.deepEqual(narrowed.clues.map(({ questionId }) => questionId).slice(0, 2), ["government", "asuka"]);
  assert.equal(narrowed.canWidenBirth, false);
  started.add(lookupKey(narrowed));
  assert.notEqual(nextLookup(snapshot(), narrowed, previous, started), "search");

  history.push(answer("reigned", "no"));
  const role = lookup();
  assert.equal(nextLookup(snapshot(), role, previous, started), "search");
  assert.deepEqual(role.clues[0], { questionId: "reigned", answer: "no" });
  history.push(answer("regent", "yes"));
  const office = lookup();
  assert.equal(nextLookup(snapshot(), office, previous, started), "search");
});

test("近現代の人物は分野を絞り、音楽活動と年代を最初の自動検索に反映する", () => {
  const { attributes, measures, candidates } = people;
  const history = [answer("real", "yes"), answer("japan", "yes"), answer("woman", "yes"), answer("historical", "no")];
  const snapshot = () => evaluate(attributes, candidates, history, measures, options);
  const runLookup = (playerHints) => {
    const turn = snapshot();
    return nextLookup(turn, buildLookup("people", attributes, measures, turn, [], { ...options, playerHints }), null, new Set());
  };

  assert.equal(snapshot().question.cluster, "field");
  assert.equal(runLookup(), null);
  assert.equal(runLookup(["日本の音楽フェスに出演"]), "search");
  for (let step = 0; step < 8 && snapshot().question?.id !== "music"; step++) {
    assert.equal(runLookup(), null);
    history.push(answer(snapshot().question.id, "no"));
  }
  assert.equal(snapshot().question.id, "music");
  history.push(answer("music", "yes"));
  assert.equal(snapshot().question.id, "recent");
  assert.equal(runLookup(), null);
  history.push(answer("recent", "yes"));
  assert.equal(snapshot().question.id, "birthYear:2000");
  assert.equal(runLookup(), null);
  history.push(answer("birthYear:2000", "yes"));
  assert.equal(runLookup(), "search");
  const query = buildLookup("people", attributes, measures, snapshot(), [], options);
  assert.ok(query.clues.some((clue) => clue.questionId === "music" && clue.answer === "yes"));
  assert.ok(query.clues.some((clue) => clue.questionId === "birthYear:2000" && clue.answer === "yes"));
});

test("発明の種類まで分かると、次の経歴検索でその手掛かりを優先する", () => {
  const { attributes, measures, candidates } = people;
  const history = [answer("japan", "yes"), answer("historical", "yes"), answer("beforeKamakura", "no"),
    answer("edo", "yes"), answer("science", "yes"), answer("invention", "yes")];
  const snapshot = () => evaluate(attributes, candidates, history, measures, options);
  const build = () => buildLookup("people", attributes, measures, snapshot(), [], options);
  const broad = build();
  history.push(answer("electricalInventions", "yes"));
  const focused = build();
  assert.equal(nextLookup(snapshot(), focused, { ...broad, received: true }, new Set([lookupKey(broad)])), "search");
  assert.deepEqual(focused.clues[0], { questionId: "electricalInventions", answer: "yes" });
});

test("検索失敗後は同じ回答で別の自動検索を始めず、新しい回答で再開する", () => {
  const snapshot = { question: null, supported: [] };
  const query = { adaptive: true, clues: [{ questionId: "japan", answer: "yes" }, { questionId: "science", answer: "yes" }],
    rejectedNames: [], askedQuestions: [], canWidenBirth: false };
  const sent = new Set([lookupKey(query)]);
  const failed = { failedFor: lookupKey(query) };
  assert.equal(nextLookup(snapshot, query, failed, sent), null);
  assert.equal(nextLookup(snapshot, { ...query, askedQuestions: ["こちらは既出の質問ですか？"] }, failed, sent), null);
  assert.equal(nextLookup(snapshot, { ...query, clues: [...query.clues, { questionId: "invention", answer: "yes" }] }, failed, sent), "search");
});

test("地域が未確定の海外人物は手掛かりを待ち、軍を率いた回答で役職検索を切り替える", () => {
  const { attributes, measures, candidates } = people;
  const history = [answer("real", "yes"), answer("japan", "no"), answer("woman", "no"), answer("historical", "yes"), answer("europe", "no")];
  const snapshot = () => evaluate(attributes, candidates, history, measures, options);
  const build = () => buildLookup("people", attributes, measures, snapshot(), [], options);
  assert.equal(build(), null);
  history.push(answer("government", "yes"), answer("reigned", "no"));
  const previous = build();
  const sent = new Set([lookupKey(previous)]);
  history.push(answer("regent", "no"), answer("royalFamily", "no"), answer("military", "yes"));
  const latest = build();
  assert.equal(latest.clues[0].questionId, "military");
  assert.equal(nextLookup(snapshot(), latest, { ...previous, received: true }, sent), "search");
  assert.equal(nextLookup(snapshot(), latest, { failedFor: lookupKey(previous) }, sent), "search");
});

test("新しい質問を検索し、読みの質問を保留しても同じ手掛かりでは繰り返さない", () => {
  const history = [];
  const run = () => evaluate([], [], history, [], { ...options, continueLocally: true });
  const queryFor = (askedQuestions, playerHints = []) => buildLookup("people", [], [], run(), [], { ...options, askedQuestions, playerHints });
  const first = run().question;
  const lookup = queryFor([first.text]);
  const attempted = new Set([lookupKey(lookup, "questions")]);
  assert.equal(nextLookup(run(), lookup, null, new Set()), "questions");
  history.push(answer(first.id, "unknown"));
  const next = queryFor([first.text, run().question.text]);
  assert.equal(nextLookup(run(), next, { received: true }, attempted), null);

  const supplemented = queryFor([first.text], ["独立戦争の指揮官"]);
  assert.equal(supplemented.questionOnly, false);
  assert.equal(nextLookup(run(), supplemented, { failedFor: lookupKey(lookup) }, attempted), "search");
  assert.equal(nextLookup(run(), supplemented, { ...lookup, received: true }, attempted), "search");
});
