((root) => {
  "use strict";

  const engine = typeof module === "object" && module.exports ? require("./engine.js") : root.DetectiveEngine;
  const { candidateKey, mergeCandidates, minSearchClues, maxSearchClues, maxPlayerHints, questionFor, questionTextKey, readLearnedQuestion, readIdentification } = engine;
  const storageKey = "kakudo.answer-detective.knowledge.v1";
  const SEARCH_TIMEOUT_MS = 180_000;
  // Let the browser receive the server's response after the search deadline.
  const SEARCH_RESPONSE_TIMEOUT_MS = SEARCH_TIMEOUT_MS + 10_000;

  function buildLookup(themeId, attributes, measures, snapshot, rejectedNames, { adaptive, extendedClues, askedQuestions = [], playerHints = [] }) {
    if (snapshot.guess || snapshot.confirmed) return null;
    const needsQuestion = adaptive && (!snapshot.question || snapshot.question.continuation);
    if (!snapshot.canSearch && !needsQuestion && !playerHints.length) return null;
    const available = snapshot.clues.map((clue) => ({ clue, question: questionFor(attributes, measures, clue.questionId) }))
      .filter(({ question }) => question && (extendedClues || (!question.extended && !question.nameCharacter)));

    // Keep both ends of the tightest birth-year interval and send each other confirmed answer once.
    const selected = [];
    const birth = new Map();
    const readingBounds = new Map();
    const readingCharacters = [];
    for (const entry of available) {
      const { clue, question } = entry;
      if (question.continuation) {
        if (question.readingSide === undefined) {
          if (clue.answer === "yes") readingCharacters.push(entry);
        } else {
          const key = `${question.readingSide}:${clue.answer}`;
          const previous = readingBounds.get(key)?.question.cutoff;
          if (previous === undefined || (clue.answer === "yes" ? question.cutoff < previous : question.cutoff > previous)) readingBounds.set(key, entry);
        }
        continue;
      }
      if ((question.measureId ?? question.fromMeasure?.id) !== "birthYear") {
        selected.push(entry);
        continue;
      }
      const cutoff = question.cutoff ?? question.fromMeasure.cutoff;
      const prior = birth.get(clue.answer);
      if (prior === undefined || (clue.answer === "yes" ? cutoff > prior : cutoff < prior)) birth.set(clue.answer, cutoff);
    }
    for (const [answer, cutoff] of birth) {
      const questionId = `birthYear:${cutoff}`;
      selected.push({ clue: { questionId, answer }, question: questionFor(attributes, measures, questionId) });
    }
    const groups = new Set(selected.map(({ question }) => (
      question.measureId ?? question.fromMeasure?.id ?? question.evidenceGroup ?? question.id
    )));
    const containsSearchTerms = !adaptive || themeId !== "people" || selected.some(({ question }) => (
      !["existence", "region", "gender"].includes(question.cluster)
    ));
    const unlocatedPeople = adaptive && themeId === "people" && selected.some(({ clue }) => clue.questionId === "japan" && clue.answer === "no") &&
      selected.every(({ question }) => ["existence", "region", "gender", "period"].includes(question.cluster)) &&
      !selected.some(({ clue, question }) => question.cluster === "region" && clue.answer === "yes");
    const hasClues = (adaptive && playerHints.length > 0) ||
      (containsSearchTerms && !unlocatedPeople && (adaptive ? groups.size : selected.length) >= minSearchClues);
    if (!hasClues && !needsQuestion) return null;

    function priority({ clue, question }) {
      if (question.learned) return 6;
      if (question.cluster === "role") return 5;
      if (clue.answer === "yes" && question.searchTopic) return question.extended ? 5 : 4;
      if (question.measureId || question.fromMeasure || question.cluster || question.scope) return 3;
      if (question.continuation) return 2;
      return clue.answer === "yes" ? 2 : 1;
    }
    const reading = adaptive ? [...readingBounds.values(), ...readingCharacters.slice(-6)] : [];
    const entries = [...reading, ...selected].reverse().sort((a, b) => priority(b) - priority(a)).slice(0, maxSearchClues);
    const query = { themeId, clues: entries.map(({ clue: { questionId, answer } }) => ({ questionId, answer })), rejectedNames };
    if (adaptive) {
      query.adaptive = true;
      query.questions = entries.filter(({ question }) => question.learned).map(({ question: { id, text, kind } }) => ({ id, text, kind }));
      query.candidateNames = [...snapshot.supported, ...(snapshot.yearAlternatives ?? [])]
        .filter(({ candidate }) => candidate.sources).slice(0, 8).map(({ candidate }) => candidate.name);
      query.askedQuestions = [...new Set(askedQuestions)].slice(-128);
      query.playerHints = playerHints.slice(-maxPlayerHints);
      const asked = new Set(askedQuestions.map(questionTextKey));
      query.askedLearned = attributes.filter((question) => question.learned && asked.has(questionTextKey(question.text))).map(({ id }) => id).sort();
      query.questionOnly = !hasClues;
      const hasSubject = (entry) => entry.clue.answer === "yes" && entry.question.searchTopic === true;
      query.canWidenBirth = birth.size > 0 && selected.filter(hasSubject).length >= (needsQuestion ? 1 : 2);
      query.canRefineEarly = query.canWidenBirth && selected.some((entry) => hasSubject(entry) && entry.question.extended);
      const roles = selected.filter(({ question }) => question.cluster === "role");
      const specifics = selected.filter((entry) => hasSubject(entry) && (entry.question.extended || entry.question.locksTopic));
      query.focusLevel = themeId === "people" ? Math.max(
        Number(selected.some(hasSubject)),
        roles.length ? 2 + Math.min(roles.filter(hasSubject).length, 2) : 0,
        specifics.length ? 1 + Math.min(specifics.length, 2) : 0,
      ) : 0;
    }
    return query;
  }

  function lookupKey({ clues, rejectedNames, playerHints = [], askedLearned = [] }, purpose = "search") {
    const conditions = purpose === "widenBirth" ? clues.filter(({ questionId }) => !questionId.startsWith("birthYear:")) : clues;
    return JSON.stringify([conditions.map(({ questionId, answer }) => `${questionId}:${answer}`).sort(), [...rejectedNames].sort(), purpose,
      playerHints, ...(purpose === "questions" ? [askedLearned] : [])]);
  }

  function nextLookup(snapshot, query, previous, searched) {
    if (!query || snapshot.confirmed || snapshot.guess || previous?.failedFor === lookupKey(query)) return null;
    const widened = searched.has(lookupKey(query, "widenBirth"));
    if (previous && query.canWidenBirth && !widened) return "widenBirth";
    if (!query.questionOnly && !searched.has(lookupKey(query)) && !widened) return "search";
    if (query.adaptive && (!snapshot.question || snapshot.question.continuation) && !searched.has(lookupKey(query, "questions"))) return "questions";
    if (previous?.received && !query.questionOnly && !snapshot.supported.length && !widened && !searched.has(lookupKey(query, "expand"))) return "expand";
    return null;
  }

  function refinementPurpose(snapshot, query, previous, searched) {
    if (snapshot.guess || snapshot.confirmed || !query || !previous) return null;
    if (query.playerHints?.some((hint) => !previous.playerHints?.includes(hint)) && !searched.has(lookupKey(query))) return "search";
    if (previous.purpose !== "search") return null;
    if (query.canRefineEarly && !searched.has(lookupKey(query, "widenBirth"))) return "widenBirth";
    if (query.focusLevel > previous.focusLevel && !searched.has(lookupKey(query))) return "search";
    return null;
  }

  function mergeQuestions(current, additions) {
    const byId = new Map(current.map((question) => [question.id, question]));
    for (const value of additions) {
      const question = readLearnedQuestion(value);
      if (question && !byId.has(question.id)) byId.set(question.id, question);
    }
    return [...byId.values()];
  }

  function readStore(storage) {
    try {
      return JSON.parse(storage?.getItem(storageKey) ?? "{}") ?? {};
    } catch {
      return {};
    }
  }

  function reusableQuestions(themeId, questions) {
    return themeId === "people" ? questions.filter(({ kind }) => kind === "detail") : questions;
  }

  function readKnowledge(storage, themeId, theme) {
    const saved = readStore(storage)[themeId];
    const questions = reusableQuestions(themeId, mergeQuestions([], Array.isArray(saved?.questions) ? saved.questions.slice(-256) : []));
    const allowed = new Set([...theme.attributes, ...questions].filter(({ measureId }) => !measureId).map(({ id }) => id));
    const candidates = [];
    for (const row of Array.isArray(saved?.candidates) ? saved.candidates.slice(-128) : []) {
      if (!row || typeof row.name !== "string" || !row.name.trim() || row.name.length > 64) continue;
      const fields = Object.entries(row.facts ?? {}).filter(([id, value]) => (
        allowed.has(id) && typeof value === "boolean" && isSource(row.sources?.[id])
      ));
      const measurements = Object.fromEntries(theme.measures.flatMap(({ id, min, max }) => {
        const measure = row.measurements?.[id];
        return Number.isFinite(measure?.value) && measure.value >= min && measure.value <= max && isSource(measure.url) ? [[id, measure]] : [];
      }));
      if (!fields.length && !Object.keys(measurements).length) continue;
      const candidate = {
        id: `web:${candidateKey(row.name)}`, name: row.name, facts: Object.fromEntries(fields),
        sources: Object.fromEntries(fields.map(([id]) => [id, row.sources[id]])), measurements,
      };
      const identification = readIdentification(row.identification, candidate);
      if (identification) candidate.identification = identification;
      candidates.push(candidate);
    }
    return { questions, candidates };
  }

  function isSource(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  function saveKnowledge(storage, themeId, theme, questions, candidates) {
    const previous = readKnowledge(storage, themeId, theme);
    const saved = {
      questions: mergeQuestions(previous.questions, reusableQuestions(themeId, questions)).slice(-256),
      candidates: mergeCandidates(previous.candidates, candidates.filter(({ sources }) => sources)).slice(-128),
    };
    try {
      storage?.setItem(storageKey, JSON.stringify({ ...readStore(storage), [themeId]: saved }));
    } catch {
      // The current game can still use its results when storage is unavailable.
    }
  }

  const session = {
    SEARCH_TIMEOUT_MS, SEARCH_RESPONSE_TIMEOUT_MS,
    buildLookup, lookupKey, nextLookup, refinementPurpose, mergeQuestions, readKnowledge, saveKnowledge,
  };
  if (typeof module === "object" && module.exports) module.exports = session;
  else root.DetectiveSession = session;
})(globalThis);
