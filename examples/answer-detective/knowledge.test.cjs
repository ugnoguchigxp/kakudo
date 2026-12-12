"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const test = require("node:test");
const { animals, people, places } = require("./catalog.js");
const { candidateKey, evaluate, mergeCandidates } = require("../../src/kakudo/js/identification/engine.js");
const { DEFAULT_MODEL, searchKnowledge } = require("./knowledge.cjs");
const { createApp } = require("./serve.cjs");

const origin = "http://127.0.0.1:4179";
const sourceUrl = "https://example.org/ostrich";
const clues = [
  { questionId: "aquatic", answer: "no" },
  { questionId: "fourLegs", answer: "no" },
  { questionId: "mammal", answer: "no" },
];
const query = { themeId: "animals", clues, knownNames: [] };

function request(body, requestOrigin = origin) {
  return new Request(`${origin}/api/knowledge/search`, {
    method: "POST", body: JSON.stringify(body), headers: { origin: requestOrigin, "Content-Type": "application/json" },
  });
}

test("ローカル検索APIがSDKの検索結果を検査し、回答済みの手掛かりで追加候補を評価する", async () => {
  const client = {
    startThread(options) {
      assert.equal(options.model, "gpt-6-luna");
      assert.equal(options.webSearchMode, "live");
      assert.equal(options.sandboxMode, "read-only");
      assert.equal(options.approvalPolicy, "never");
      return {
        async run(prompt, { outputSchema, signal }) {
          assert.match(prompt, /"attributeId":"mammal","value":false/);
          assert.doesNotMatch(prompt, /"answer"|"probability"/);
          assert.ok(!signal.aborted);
          const factSchema = outputSchema.properties.candidates.items.properties.facts.items;
          assert.ok(factSchema.properties.attributeId.enum.includes("fourLegs"));
          return {
            items: [{ type: "web_search", query: "ダチョウ 特徴" }],
            finalResponse: JSON.stringify({ candidates: [
              { name: "スズメ", facts: [{ attributeId: "mammal", value: false, sourceUrl }] },
              { name: "ダチョウ", facts: [
                ...clues.map(({ questionId }) => ({ attributeId: questionId, value: false, sourceUrl })),
                { attributeId: "flight", value: false, sourceUrl },
                { attributeId: "feather", value: true, sourceUrl },
                { attributeId: "heavy", value: true, sourceUrl },
                { attributeId: "outOfTheme", value: true, sourceUrl },
                { attributeId: "teeth", value: false, sourceUrl: "javascript:void(0)" },
                { attributeId: "backbone", value: true, sourceUrl },
                { attributeId: "backbone", value: false, sourceUrl },
              ], measurements: [
                { attributeId: "massKg", value: 105, sourceUrl },
                { attributeId: "birthYear", value: 1990, sourceUrl },
              ] },
              { name: "出典なし", facts: [{ attributeId: "mammal", value: true, sourceUrl: "" }] },
            ] }),
          };
        },
      };
    },
  };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request(query));
  assert.equal(response.status, 200);
  const { candidates } = await response.json();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, "ダチョウ");
  assert.deepEqual(candidates[0].facts, { aquatic: false, fourLegs: false, mammal: false, flight: false, feather: true, heavy: true });
  assert.equal(candidates[0].sources.mammal, sourceUrl);
  assert.deepEqual(candidates[0].measurements, { massKg: { value: 105, url: sourceUrl } });

  const actions = clues.map((clue) => ({ ...clue, type: "answer" }));
  const before = evaluate(animals.attributes, animals.candidates, actions);
  assert.equal(before.guess.candidate.id, "sparrow");
  actions.push({ type: "guess", candidateId: before.guess.candidate.id, answer: "no" });
  const catalog = mergeCandidates(animals.candidates, candidates);
  const after = evaluate(animals.attributes, catalog, actions);
  assert.equal(after.guess.candidate.name, "ダチョウ");
  assert.equal(after.guess.matches.length, clues.length);
});

test("検索エンドポイントが同一オリジンと既知の質問への3択中の確定回答を確認する", async () => {
  let calls = 0;
  const handle = createApp({ search: async () => { calls += 1; return []; } });
  assert.equal((await handle(request(query, "https://example.org"))).status, 403);
  assert.equal((await handle(request({ ...query, themeId: "constructor" }))).status, 400);
  assert.equal((await handle(request({ ...query, clues: [clues[0], clues[0]] }))).status, 400);
  assert.equal((await handle(request({ ...query, clues: [{ questionId: "aquatic", answer: "unknown" }, clues[1]] }))).status, 400);
  assert.equal((await handle(request({ ...query, clues: [{ questionId: "birthYear:1960", answer: "yes" }, clues[1]] }))).status, 400);
  assert.equal((await handle(request({ ...query, rejectedNames: "ダチョウ" }))).status, 400);
  assert.equal(calls, 0);
  assert.equal((await handle(request({ ...query, clues: [...clues, { questionId: "massKg:100", answer: "yes" }] }))).status, 200);
  assert.equal(calls, 1);
  assert.equal((await handle(request({ ...query, clues: [...clues, { questionId: "nameChar:30c0", answer: "yes" }] }))).status, 200);
  assert.equal(calls, 2);
  const status = await handle(new Request(`${origin}/api/knowledge/status`));
  const { sdk, ...configuration } = await status.json();
  assert.ok(["installed", "missing"].includes(sdk));
  assert.deepEqual(configuration, { model: DEFAULT_MODEL, extendedClues: true, adaptiveQuestions: true });
  const entry = await handle(new Request(`${origin}/`));
  assert.equal(entry.headers.get("location"), "/answer-detective/index.html");
  const html = await handle(new Request(`${origin}${entry.headers.get("location")}`));
  assert.match(await html.text(), /<title>魔法瓶の魔人/);
  for (const file of ["genie.png", "genie-clear.png"]) {
    const picture = await handle(new Request(`${origin}/answer-detective/${file}`));
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await picture.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  }
});

test("答え合わせで否定した候補をLunaに伝え、戻ってきた結果からも除外する", async () => {
  const client = {
    startThread: () => ({
      async run(prompt) {
        assert.deepEqual(JSON.parse(prompt).rejectedNames, ["ダチョウ"]);
        const facts = [{ attributeId: "flight", value: false, sourceUrl }];
        return {
          items: [{ type: "web_search" }],
          finalResponse: JSON.stringify({ candidates: [{ name: "ダチョウ", facts }, { name: "エミュー", facts }] }),
        };
      },
    }),
  };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request({ ...query, rejectedNames: ["ダチョウ"] }));
  assert.equal(response.status, 200);
  const { candidates } = await response.json();
  assert.deepEqual(candidates.map(({ name }) => name), ["エミュー"]);
});

test("NPBの検索では複数球団と守備位置を一つの照合条件にしてLunaへ渡す", async () => {
  const baseballClues = ["baseball", "npb", "infielder", "fightersPlayer", "eaglesPlayer", "lionsPlayer"].map((questionId) => ({
    questionId, answer: questionId === "lionsPlayer" ? "no" : "yes",
  }));
  let called = false;
  const client = {
    startThread: () => ({
      async run(prompt, { outputSchema }) {
        const input = JSON.parse(prompt);
        assert.deepEqual(input.lookup.clubHistory.map(({ played }) => played), [true, true, false]);
        assert.equal(input.lookup.clubHistory[1].club, "東北楽天ゴールデンイーグルス");
        assert.ok(input.lookup.sources.includes("https://npb.jp/bis/players/"));
        assert.match(input.lookup.method, /同一人物/);
        assert.ok(input.searchHints.some(({ attributeId, value }) => attributeId === "infielder" && value));
        assert.ok(input.attributes.every(({ id }) => id !== "shogi"));
        assert.ok(outputSchema.properties.candidates.items.properties.facts.items.properties.attributeId.enum.includes("fightersPlayer"));
        called = true;
        return { items: [{ type: "web_search" }], finalResponse: '{"candidates":[]}' };
      },
    }),
  };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request({ themeId: "people", clues: baseballClues }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(called, true);
});

test("SDKがWeb検索を実行しなかった応答を候補に採用しない", async () => {
  const client = { startThread: () => ({ run: async () => ({ items: [], finalResponse: '{"candidates":[]}' }) }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request(query));
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /Web検索を確認できませんでした/);
});

test("複数の回答を一件に絞る出典をAPIから渡し、照合できない根拠を採用しない", async () => {
  const sourceUrl = "https://example.org/official-register";
  const conditions = [{ attributeId: "tokyo", value: true }, { attributeId: "veryTall", value: true }];
  const clues = conditions.map(({ attributeId }) => ({ questionId: attributeId, answer: "yes" }));
  let corroborated = true;
  const client = { startThread: () => ({ async run(prompt, { outputSchema }) {
    assert.deepEqual(JSON.parse(prompt).searchHints.map(({ attributeId }) => attributeId), ["tokyo", "veryTall"]);
    assert.ok(outputSchema.properties.candidates.items.properties.identification);
    const identification = { kind: "completeList", label: "全施設の登録簿で該当する一件", sourceUrl, conditions };
    const facts = conditions.map((condition) => ({ ...condition, sourceUrl }));
    if (!corroborated) facts[1].sourceUrl = "https://example.org/article";
    return { items: [{ type: "web_search" }], finalResponse: JSON.stringify({ questions: [], candidates: [
      { name: "登録された構造物", detail: null, identification, facts },
    ] }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const body = { themeId: "places", adaptive: true, clues };
  const actions = clues.map((clue) => ({ type: "answer", ...clue }));
  const read = async () => {
    const response = await handle(request(body));
    assert.equal(response.status, 200);
    const { candidates } = await response.json();
    return { candidate: candidates[0], snapshot: evaluate(places.attributes, candidates, actions, places.measures, { searchContext: true, adaptive: true }) };
  };
  const supported = await read();
  assert.equal(supported.candidate.identification.sourceUrl, sourceUrl);
  assert.equal(supported.snapshot.guess?.candidate.id, supported.candidate.id);
  corroborated = false;
  const unsupported = await read();
  assert.equal(unsupported.candidate.identification, undefined);
  assert.equal(unsupported.snapshot.guess, null);
});

test("作品の作者を明記する出典は、その作品への回答一つで特定の根拠になる", async () => {
  const text = "版画「神奈川沖浪裏」を制作しましたか？";
  const id = `learned:${createHash("sha256").update(candidateKey(text).replace(/[?？]$/u, "")).digest("hex").slice(0, 16)}`;
  const questions = [{ id, text, kind: "detail" }];
  const sourceUrl = "https://online.bunka.go.jp/heritages/detail/246760";
  const clues = ["japan", id].map((questionId) => ({ questionId, answer: "yes" }));
  let attributed = id;
  const client = { startThread: () => ({ async run() {
    const facts = clues.map(({ questionId: attributeId }) => ({ attributeId, value: true, sourceUrl }));
    const identification = { kind: "uniqueRecord", label: "『神奈川沖浪裏』の作者", sourceUrl,
      conditions: [{ attributeId: attributed, value: true }] };
    return { items: [{ type: "web_search" }], finalResponse: JSON.stringify({ questions: [], candidates: [
      { name: "葛飾北斎", detail: null, identification, facts },
    ] }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const play = async (history = clues) => {
    const response = await handle(request({ themeId: "people", adaptive: true, clues, questions }));
    assert.equal(response.status, 200);
    const { candidates } = await response.json();
    return evaluate([...people.attributes, ...questions], candidates, history.map((clue) => ({ type: "answer", ...clue })), people.measures,
      { searchContext: true, adaptive: true, classify: false });
  };
  const atAnswer = await play();
  assert.equal(atAnswer.guess?.candidate.name, "葛飾北斎");
  assert.equal(atAnswer.guess?.identification.sourceUrl, sourceUrl);
  assert.equal(atAnswer.question, null);
  attributed = "japan";
  assert.equal((await play(clues.slice(0, 1))).guess, null);
});

test("Lunaの候補を生年と回答に照合し、候補を区別する質問を次回の検索にも渡す", async () => {
  const historicalClues = [
    { questionId: "japan", answer: "yes" }, { questionId: "birthYear:1500", answer: "yes" },
    { questionId: "birthYear:1601", answer: "no" },
  ];
  const text = "本能寺の変で亡くなりましたか？";
  const detailSource = "https://www.example.org/battle";
  let calls = 0;
  const client = { startThread: () => ({ async run(prompt, { outputSchema }) {
    calls += 1;
    const input = JSON.parse(prompt);
    assert.deepEqual(input.ranges.birthYear, { atLeast: 1500, before: 1601 });
    assert.ok(outputSchema.properties.candidates.items.properties.detail);
    const lost = input.searchHints.find(({ text: question }) => question === text);
    const record = (name, year, japan) => ({
      name,
      facts: [{ attributeId: "japan", value: japan, sourceUrl }],
      measurements: [{ attributeId: "birthYear", value: year, sourceUrl }],
      detail: { question: "本能寺の変で亡くなりました。", sourceUrl: detailSource },
    });
    const correct = record("織田信長", 1534, true);
    if (calls > 1) {
      assert.equal(lost?.value, false);
      correct.facts.push({ attributeId: lost.attributeId, value: true, sourceUrl: detailSource });
    }
    return { items: [{ type: "web_search", query: "16世紀 日本 歴史 人物" }], finalResponse: JSON.stringify({
      questions: [], candidates: [record("足利義満", 1358, true), record("別の地域の人物", 1560, false), correct],
    }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const first = await handle(request({ themeId: "people", adaptive: true, clues: historicalClues }));
  assert.equal(first.status, 200, await first.clone().text());
  const result = await first.json();
  const [question] = result.questions;
  assert.equal(question.text, text);
  assert.equal(result.searchCount, 1);
  assert.deepEqual(result.candidates.map(({ name }) => name), ["織田信長"]);
  assert.equal(result.candidates[0].sources[question.id], detailSource);
  const later = await handle(request({
    themeId: "people", adaptive: true, questions: [question], clues: [...historicalClues, { questionId: question.id, answer: "no" }],
  }));
  assert.equal(later.status, 200, await later.clone().text());
  assert.deepEqual((await later.json()).candidates, []);
  assert.equal(calls, 2);
});

test("生年を参考にする検索でも経歴を照合し、回答済みの質問を追加しない", async () => {
  const prior = "江戸時代に活動しましたか？";
  const sourceUrl = "https://example.org/edo-science";
  const clues = [
    { questionId: "japan", answer: "yes" }, { questionId: "science", answer: "yes" }, { questionId: "birthYear:1850", answer: "yes" },
  ];
  const client = { startThread: () => ({ async run(prompt) {
    const input = JSON.parse(prompt);
    assert.deepEqual(input.birthReference, { atLeast: 1850, before: null });
    assert.ok(!input.ranges.birthYear);
    assert.deepEqual(input.askedQuestions, [prior]);
    assert.ok(!input.searchHints.some(({ attributeId }) => attributeId.includes("birthYear")));
    const record = (name, value) => ({
      name, facts: [{ attributeId: "japan", value: true, sourceUrl }, { attributeId: "science", value, sourceUrl }],
      measurements: [{ attributeId: "birthYear", value: 1728, sourceUrl }],
      detail: { question: "電気を使う歴史的な装置を復元しましたか？", sourceUrl },
    });
    return { items: [{ type: "web_search" }], finalResponse: JSON.stringify({
      candidates: [record("江戸の研究者", true), record("条件外の候補", false)],
      questions: [{ id: "newQuestion1", text: "江戸時代に活動しましたか?", kind: "scope" }],
    }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request({ themeId: "people", adaptive: true, purpose: "widenBirth", clues, askedQuestions: [prior] }));
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.deepEqual(result.candidates.map(({ name }) => name), ["江戸の研究者"]);
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0].text, "電気を使う歴史的な装置を復元しましたか？");
});

test("活動時代と即位の有無をLunaへ渡し、同じ時代でも役割が異なる候補は除外する", async () => {
  const answers = {
    real: true, japan: true, woman: false, historical: true, beforeKamakura: true, beforeHeian: true,
    asuka: true, government: true, reigned: false, regent: true,
  };
  const factRecords = (facts) => Object.entries(facts).map(([attributeId, value]) => ({ attributeId, value, sourceUrl }));
  const clues = Object.entries(answers).map(([questionId, value]) => ({ questionId, answer: value ? "yes" : "no" }));
  const client = { startThread: () => ({ async run(prompt) {
    const input = JSON.parse(prompt);
    assert.deepEqual(input.ranges, {});
    assert.equal(input.searchHints.find(({ attributeId }) => attributeId === "asuka")?.classification, "period");
    assert.deepEqual(input.searchHints.find(({ attributeId }) => attributeId === "reigned"), {
      attributeId: "reigned", value: false, classification: "role", text: "天皇や国王などの君主として即位しましたか？",
    });
    assert.match(input.personSearch, /補佐した人/);
    assert.match(input.searchObjective, /役職名/);
    return { items: [{ type: "web_search" }], finalResponse: JSON.stringify({ questions: [], candidates: [
      { name: "即位した人物", facts: factRecords({ ...answers, reigned: true }) },
      { name: "同じ時代の補佐役", facts: factRecords(answers), detail: { question: "ある法令の制定に関わりましたか？", sourceUrl } },
    ] }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request({ themeId: "people", adaptive: true, clues }));
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.deepEqual(result.candidates.map(({ name }) => name), ["同じ時代の補佐役"]);

  const [detail] = result.questions;
  const attributes = [...people.attributes, detail];
  const actions = clues.map((clue) => ({ type: "answer", ...clue }));
  const options = { searchContext: true, adaptive: true };
  assert.equal(evaluate(attributes, result.candidates, actions, people.measures, options).question.id, detail.id);
  actions.push({ type: "answer", questionId: detail.id, answer: "yes" });
  const guess = evaluate(attributes, result.candidates, actions, people.measures, options).guess;
  assert.equal(guess?.candidate.name, "同じ時代の補佐役");
  actions.push({ type: "guess", candidateId: guess.candidate.id, answer: "yes" });
  assert.equal(evaluate(attributes, result.candidates, actions, people.measures, options).confirmed.candidate.name, guess.candidate.name);
});

test("すべての回答が保留でも、出題済みの内容をLunaへ送り新しい質問を検索できる", async () => {
  const askedQuestions = ["日本の人物ですか？"];
  const handle = createApp({ search: async (input) => {
    assert.equal(input.purpose, "questions");
    assert.deepEqual(input.clues, []);
    assert.deepEqual(input.askedQuestions, askedQuestions);
    return { candidates: [], questions: [], searchCount: 1 };
  } });
  const response = await handle(request({ themeId: "people", adaptive: true, purpose: "questions", clues: [], askedQuestions }));
  assert.equal(response.status, 200);
});

test("ゲームを続けながら補足した特徴で検索でき、読みの答えは属性の照合と分ける", async () => {
  const client = { startThread: () => ({ async run(prompt) {
    const input = JSON.parse(prompt);
    assert.deepEqual(input.playerHints, ["北米の独立戦争の指揮官"]);
    assert.deepEqual(input.searchHints, []);
    assert.deepEqual(input.readingHints.map(({ value }) => value), [true]);
    return { items: [{ type: "web_search" }], finalResponse: '{"candidates":[],"questions":[]}' };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const body = { themeId: "people", adaptive: true, clues: [{ questionId: "reading:0:4", answer: "yes" }],
    playerHints: [" 北米の独立戦争の指揮官 "] };
  const response = await handle(request(body));
  assert.equal(response.status, 200);
  assert.equal((await handle(request({ ...body, playerHints: ["x".repeat(81)] }))).status, 400);
});

test("海外の政治家を活動地域と軍歴で検索し、記録が見つからない否定条件は未確認として扱う", async () => {
  const profile = { real: true, japan: false, historical: true, europe: false, government: true, reigned: false, regent: false, military: true };
  const narrowed = { northAmerica: true, unitedStates: true, president: true, firstPresident: true };
  const toClues = (facts) => Object.entries(facts).map(([questionId, value]) => ({ questionId, answer: value ? "yes" : "no" }));
  const client = { startThread: () => ({ async run(prompt) {
    const input = JSON.parse(prompt);
    assert.ok(input.priorityFacts.includes("military"));
    assert.equal(input.searchHints.find(({ attributeId }) => attributeId === "regent").value, false);
    if (input.priorityFacts.includes("unitedStates")) {
      assert.match(input.initialQuery, /アメリカ合衆国 1900年以前 .*初代大統領/);
    } else {
      assert.equal(input.initialQuery, undefined);
    }
    const facts = { real: true, historical: true, government: true, military: true, ...narrowed };
    return { items: [{ type: "web_search" }], finalResponse: JSON.stringify({ questions: [], candidates: [{ name: "軍を率いた政治家",
      facts: Object.entries(facts).map(([attributeId, value]) => ({ attributeId, value, sourceUrl })),
    }] }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  for (const answers of [profile, { ...profile, ...narrowed }]) {
    const clues = toClues(answers);
    const response = await handle(request({ themeId: "people", adaptive: true, clues }));
    assert.equal(response.status, 200, await response.clone().text());
    const { candidates } = await response.json();
    const actions = clues.map((clue) => ({ type: "answer", ...clue }));
    const snapshot = evaluate(people.attributes, candidates, actions, people.measures, { searchContext: true, adaptive: true });
    assert.equal(snapshot.supported[0]?.candidate.name, "軍を率いた政治家");
    assert.equal(snapshot.supported[0]?.matches.some(({ questionId }) => questionId === "regent"), false);
  }
});

test("詳しい業績が判明したら、時代と業績の検索語を先に渡して回答履歴でも照合する", async () => {
  const clues = [
    { questionId: "japan", answer: "yes" }, { questionId: "edo", answer: "yes" }, { questionId: "science", answer: "yes" },
    { questionId: "invention", answer: "yes" }, { questionId: "electricalInventions", answer: "yes" },
    { questionId: "radioactivity", answer: "no" },
  ];
  const client = { startThread: () => ({ async run(prompt) {
    const input = JSON.parse(prompt);
    assert.equal(input.initialQuery, "江戸時代 電気 装置 製作 復元 人物");
    assert.equal(input.attributes, undefined);
    assert.deepEqual(input.searchHints.map(({ attributeId }) => attributeId), clues.map(({ questionId }) => questionId));
    const record = (name, radioactivity) => ({ name, facts: [
      { attributeId: "edo", value: true, sourceUrl }, { attributeId: "science", value: true, sourceUrl },
      { attributeId: "electricalInventions", value: true, sourceUrl }, { attributeId: "radioactivity", value: radioactivity, sourceUrl },
    ] });
    return { items: [{ type: "web_search", query: input.initialQuery }], finalResponse: JSON.stringify({
      questions: [], candidates: [record("条件に合う研究者", false), record("条件と矛盾する研究者", true)],
    }) };
  } }) };
  const handle = createApp({ search: (input, options) => searchKnowledge(input, { ...options, client }) });
  const response = await handle(request({ themeId: "people", adaptive: true, clues }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).candidates.map(({ name }) => name), ["条件に合う研究者"]);
});

test("中止した検索の終了を待ってから後続の検索を始める", async () => {
  const entered = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let calls = 0;
  const handle = createApp({ search: async () => {
    calls += 1;
    if (calls === 1) {
      entered.resolve();
      await cleanup.promise;
    }
    return [];
  } });
  const controller = new AbortController();
  const first = handle(new Request(request(query), { signal: controller.signal }));
  await entered.promise;
  assert.equal((await handle(request(query))).status, 429);
  controller.abort();
  const replacement = handle(request(query));
  assert.equal(calls, 1);
  cleanup.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await replacement).status, 200);
  assert.equal(calls, 2);
});

test("既定の検索は3分まで待ち、期限に達すると新しい検索を受け付ける", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  let calls = 0;
  const handle = createApp({ search: (_, { signal }) => {
    calls += 1;
    if (calls > 1) return [];
    entered.resolve(signal);
    return late.promise;
  } });
  const pending = handle(request(query));
  const firstSignal = await entered.promise;
  t.mock.timers.tick(179_999);
  assert.equal(firstSignal.aborted, false);
  t.mock.timers.tick(1);
  const timedOut = await pending;
  assert.equal(timedOut.status, 504);
  assert.match((await timedOut.json()).error, /時間内/);
  assert.equal(firstSignal.aborted, true);
  assert.equal((await handle(request(query))).status, 200);
  late.resolve([]);
});

test("中止した検索が応答しなくても、後続の検索は再開できる", async () => {
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  let calls = 0;
  const handle = createApp({ search: () => {
    calls += 1;
    if (calls > 1) return [];
    entered.resolve();
    return late.promise;
  } });
  const controller = new AbortController();
  const first = handle(new Request(request(query), { signal: controller.signal }));
  await entered.promise;
  controller.abort();
  const second = handle(request(query));
  assert.equal((await first).status, 499);
  assert.equal((await second).status, 200);
  late.resolve([]);
});
