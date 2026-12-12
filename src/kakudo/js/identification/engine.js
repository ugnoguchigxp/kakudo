((root) => {
  "use strict";

  const answerLabels = Object.freeze({ yes: "はい", no: "いいえ", unknown: "わからない" });
  const reliability = 0.97;
  const guessThreshold = 0.86;
  const exactMatchThreshold = 0.75;
  const minSearchClues = 2;
  const maxSearchClues = 80;
  const maxPlayerHints = 8;
  const maxPlayerHintLength = 80;
  const kanaRows = ["あいうえおぁぃぅぇぉゔ", "かきくけこがぎぐげごゕゖ", "さしすせそざじずぜぞ", "たちつてとだぢづでどっ",
    "なにぬねの", "はひふへほばびぶべぼぱぴぷぺぽ", "まみむめも", "やゆよゃゅょ", "らりるれろ", "わゐゑをゎ", "んー"];
  const readingRanges = ["最初", "最後"].map((position, index) => kanaRows.slice(0, -1).map(([kana], cutoff) => ({
    id: `reading:${index}:${cutoff}`, text: `名前の読みの${position}の文字は${cutoff ? `「あ」行〜「${kana}」行` : "「あ」行"}ですか？`,
    continuation: true, readingSide: index, cutoff,
  })));
  const readingCharacters = [...kanaRows.join("")].map((kana) => ({
    id: `reading:contains:${kana.codePointAt(0).toString(16)}`, text: `名前の読みをひらがなで書くと「${kana}」が入りますか？`,
    continuation: true,
  }));
  const readingQuestions = new Map([...readingRanges.flat(), ...readingCharacters].map((question) => [question.id, question]));

  function cleanPlayerHint(value) {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    return trimmed.length <= maxPlayerHintLength && !/[\p{Cc}\p{Cf}]/u.test(trimmed) ? trimmed : "";
  }

  function entropy(probabilities) {
    return probabilities.reduce((total, probability) => (
      probability > 0 ? total - probability * Math.log2(probability) : total
    ), 0);
  }

  function likelihood(fact, answer) {
    if (typeof fact !== "boolean") return 0.5;
    return fact === (answer === "yes") ? reliability : 1 - reliability;
  }

  function numericQuestion(measure, cutoff) {
    const beforeEra = cutoff < 0 && measure.negativeQuestion;
    const text = beforeEra ? measure.negativeQuestion.replace("{value}", Math.abs(cutoff)) : measure.question.replace("{value}", cutoff);
    return { id: `${measure.id}:${cutoff}`, text, measureId: measure.id, cutoff };
  }

  function nameQuestion(character) {
    return {
      id: `nameChar:${character.codePointAt(0).toString(16)}`,
      text: `思い浮かべた名前の表記に「${character}」が入りますか？`,
      nameCharacter: character,
    };
  }

  function questionFor(attributes, measures, id) {
    const fixed = attributes.find((attribute) => attribute.id === id) ?? readingQuestions.get(id);
    if (fixed || typeof id !== "string") return fixed;
    const spelling = /^nameChar:([0-9a-f]{2,6})$/.exec(id);
    if (spelling) {
      const codePoint = Number.parseInt(spelling[1], 16);
      if (codePoint > 0x10ffff) return undefined;
      const character = String.fromCodePoint(codePoint);
      const question = nameQuestion(character);
      return /^[\p{L}\p{N}]$/u.test(character) && candidateKey(character) === character && question.id === id ? question : undefined;
    }
    const numeric = /^([a-zA-Z]+):(-?[1-9]\d{0,5})$/.exec(id);
    if (!numeric) return undefined;
    const measure = measures.find(({ id }) => id === numeric[1]);
    const cutoff = Number(numeric[2]);
    return measure && cutoff >= measure.min && cutoff <= measure.max ? numericQuestion(measure, cutoff) : undefined;
  }

  function numericQuestions(measures, candidates) {
    return measures.flatMap((measure) => {
      const values = [...new Set(candidates.map(({ measurements }) => measurements?.[measure.id]?.value)
        .filter((value) => value >= measure.min && value <= measure.max))].sort((a, b) => a - b);
      const cutoffs = new Set();
      for (let index = 1; index < values.length; index += 1) {
        const min = Math.floor(values[index - 1]) + 1;
        const max = Math.floor(values[index]);
        if (min > max) continue;
        const rounded = Math.ceil(min / measure.step) * measure.step;
        const cutoff = rounded <= max ? rounded : max;
        if (cutoff) cutoffs.add(cutoff);
        else if (max > 0) cutoffs.add(1);
      }
      return [...cutoffs].map((cutoff) => numericQuestion(measure, cutoff));
    });
  }

  function factFor(candidate, attribute) {
    if (!attribute) return undefined;
    if (attribute.nameCharacter) {
      return candidate.name && candidateKey(candidate.name).includes(attribute.nameCharacter);
    }
    if (attribute.fromMeasure) {
      const { id, cutoff } = attribute.fromMeasure;
      const value = candidate.measurements?.[id]?.value;
      if (Number.isFinite(value)) return value >= cutoff;
    }
    if (!attribute.measureId) return candidate.facts[attribute.id];
    const measurement = candidate.measurements?.[attribute.measureId];
    return measurement && measurement.value >= attribute.cutoff;
  }

  function measureOf(question) {
    return question?.measureId ? { id: question.measureId, cutoff: question.cutoff } : question?.fromMeasure;
  }

  function questionTextKey(text) {
    return (text ?? "").normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");
  }

  function questionKey(question) {
    const measure = measureOf(question);
    return measure ? `${measure.id}:${measure.cutoff}` : questionTextKey(question.text) || question.id;
  }

  function measurementLimits(observations) {
    const limits = new Map();
    for (const { attribute, clue } of observations) {
      const measure = measureOf(attribute);
      if (!measure) continue;
      const range = limits.get(measure.id) ?? { minimum: -Infinity, maximum: Infinity };
      if (clue.answer === "yes") range.minimum = Math.max(range.minimum, measure.cutoff);
      else range.maximum = Math.min(range.maximum, measure.cutoff);
      limits.set(measure.id, range);
    }
    return limits;
  }

  function impliedAnswer(attribute, limits) {
    const measure = measureOf(attribute);
    const range = limits.get(measure?.id);
    if (!range || range.minimum >= range.maximum) return undefined;
    if (measure.cutoff <= range.minimum) return "yes";
    if (measure.cutoff >= range.maximum) return "no";
    return undefined;
  }

  function fitsClues(candidate, attributes, measures, clues) {
    return clues.every(({ questionId, answer }) => {
      const fact = factFor(candidate, questionFor(attributes, measures, questionId));
      return typeof fact !== "boolean" || fact === (answer === "yes");
    });
  }

  function readLearnedQuestion(value) {
    if (!value || typeof value.id !== "string" || !/^learned:[a-f0-9]{16}$/.test(value.id) ||
        typeof value.text !== "string" || value.text.length < 7 || value.text.length > 100 || /[\p{Cc}\p{Cf}]/u.test(value.text) ||
        !/[？?]$/u.test(value.text) || !["scope", "detail"].includes(value.kind)) return null;
    return {
      id: value.id, text: value.text, kind: value.kind, learned: true,
      scope: value.kind === "scope", requireMatch: value.kind === "detail",
    };
  }

  function readIdentification(value, candidate) {
    if (!value || !["uniqueRecord", "completeList"].includes(value.kind) || typeof value.label !== "string" ||
        value.label.length > 100 || !value.label.trim() || /[\p{Cc}\p{Cf}]/u.test(value.label) ||
        typeof value.sourceUrl !== "string" || !Array.isArray(value.conditions) || value.conditions.length > 8 ||
        value.conditions.length < (value.kind === "uniqueRecord" ? 1 : 2)) return null;
    const ids = new Set();
    let recordCited = false;
    for (const condition of value.conditions) {
      const { attributeId, value: fact } = condition ?? {};
      const source = candidate.sources?.[attributeId];
      if (typeof attributeId !== "string" || typeof fact !== "boolean" || ids.has(attributeId) || !source ||
          (value.kind === "completeList" && source !== value.sourceUrl) ||
          !Object.hasOwn(candidate.facts, attributeId) || candidate.facts[attributeId] !== fact) return null;
      ids.add(attributeId);
      recordCited ||= source === value.sourceUrl;
    }
    if (!recordCited) return null;
    try {
      const url = new URL(value.sourceUrl);
      if (url.protocol !== "https:" || url.username || url.password) return null;
    } catch {
      return null;
    }
    return { kind: value.kind, label: value.label.trim(), sourceUrl: value.sourceUrl,
      conditions: value.conditions.map(({ attributeId, value: fact }) => ({ attributeId, value: fact })),
    };
  }

  function scopedIdentification(row, lookupQuestion) {
    const yes = row.matches.filter(({ answer, source }) => answer === "yes" && source);
    for (const { questionId, source } of yes) {
      const question = lookupQuestion(questionId);
      if (!question?.identifiesWithin) continue;
      const scope = yes.find((clue) => clue.source === source && lookupQuestion(clue.questionId)?.identityScope === question.identifiesWithin);
      if (!scope) continue;
      return readIdentification({ kind: "uniqueRecord", label: `${lookupQuestion(scope.questionId).searchTerms}の${question.searchTerms}`, sourceUrl: source,
        conditions: [{ attributeId: scope.questionId, value: true }, { attributeId: questionId, value: true }],
      }, row.candidate);
    }
    return null;
  }

  function identifiedCandidate(supported, compatible, lookupQuestion, clueMap) {
    const proposals = [];
    for (const row of supported) {
      const scoped = scopedIdentification(row, lookupQuestion);
      const searched = readIdentification(row.candidate.identification, row.candidate);
      const identification = [scoped, searched].find((record) => {
        if (!record) return false;
        const questions = record.conditions.map(({ attributeId }) => lookupQuestion(attributeId));
        if (!questions.every((question) => question && !question.continuation && !question.nameCharacter && !measureOf(question))) return false;
        if (!record.conditions.every(({ attributeId, value }) => clueMap.get(attributeId)?.answer === (value ? "yes" : "no"))) return false;
        const positive = questions.filter((_, index) => record.conditions[index].value);
        const groups = new Set(questions.map((question) => question.evidenceGroup ?? question.id));
        const distinctive = positive.some((question) => question.distinguishes || question.kind === "detail");
        const exactRecord = record.kind === "uniqueRecord" && questions.length === 1 && distinctive;
        const roster = record.kind === "completeList" && positive.some((question) => question.requireMatch && question.cluster === "period") &&
          positive.some((question) => question.cluster === "role");
        const anchor = record === scoped || roster || distinctive || positive.some((question) => (
          (question.identifiesWithin && positive.some((entry) => entry.identityScope === question.identifiesWithin)) ||
          (!question.opening && !question.scope && !question.cluster && !question.locksTopic && !question.narrowsTopic)
        ));
        if (!exactRecord && (groups.size < 2 || !anchor)) return false;
        return !compatible.some(({ candidate }) => candidate.id !== row.candidate.id && record.conditions.every(({ attributeId, value }) => (
          candidate.facts[attributeId] === value && candidate.sources?.[attributeId]
        )));
      });
      if (identification) proposals.push({ ...row, identification });
    }
    return proposals.length === 1 ? proposals[0] : null;
  }

  function rankCandidates(candidates, observations) {
    const ranked = candidates.map((candidate) => {
      let logWeight = 0;
      const matches = [];
      const conflicts = [];
      const measureLikelihoods = new Map();
      for (const { clue, attribute } of observations) {
        const fact = factFor(candidate, attribute);
        const factor = likelihood(fact, clue.answer);
        const measureId = attribute?.measureId ?? attribute?.fromMeasure?.id;
        // Several answers about the same measurement constrain one value.
        if (!measureId) logWeight += Math.log(factor);
        else if (typeof fact === "boolean") measureLikelihoods.set(measureId, Math.min(measureLikelihoods.get(measureId) ?? 1, factor));
        else if (!measureLikelihoods.has(measureId)) measureLikelihoods.set(measureId, undefined);
        if (typeof fact !== "boolean") continue;
        const source = candidate.measurements?.[measureId]?.url ?? candidate.sources?.[attribute.id];
        (fact === (clue.answer === "yes") ? matches : conflicts).push({ ...clue, source });
      }
      for (const factor of measureLikelihoods.values()) logWeight += Math.log(factor ?? 0.5);
      return { candidate, logWeight, matches, conflicts };
    });
    if (!ranked.length) return [];
    const maxLogWeight = Math.max(...ranked.map(({ logWeight }) => logWeight));
    const weighted = ranked.map(({ logWeight, ...row }) => ({ ...row, weight: Math.exp(logWeight - maxLogWeight) }));
    const total = weighted.reduce((sum, { weight }) => sum + weight, 0);
    return weighted.map(({ weight, ...row }) => ({ ...row, probability: weight / total }))
      .sort((a, b) => b.probability - a.probability || a.candidate.id.localeCompare(b.candidate.id));
  }

  function scoreQuestion(attribute, ranked) {
    const split = { yes: 0, no: 0, unknown: 0 };
    let yesProbability = 0;
    let conditionalEntropy = 0;
    for (const { candidate, probability } of ranked) {
      const fact = factFor(candidate, attribute);
      const answer = fact === true ? "yes" : fact === false ? "no" : "unknown";
      const yes = likelihood(fact, "yes");
      split[answer] += probability;
      yesProbability += probability * yes;
      conditionalEntropy += probability * entropy([yes, 1 - yes]);
    }
    const gain = Math.max(0, entropy([yesProbability, 1 - yesProbability]) - conditionalEntropy);
    return { ...attribute, gain, split };
  }

  function withinPool(rows) {
    const weight = rows.reduce((total, row) => total + row.probability, 0);
    return rows.map((row) => ({ ...row, probability: weight ? row.probability / weight : 1 / rows.length }));
  }

  function chooseQuestion(attributes, measures, asked, ranked, limits, clueMap, classify, followUp) {
    const available = (question) => !asked.has(questionKey(question)) && (!limits || !impliedAnswer(question, limits));
    const fixed = new Set(attributes.map(questionKey));
    const candidates = ranked.map(({ candidate }) => candidate);
    const knownDetail = (question) => !classify || question.kind !== "detail" || candidates.some((candidate) => (
      factFor(candidate, question) === true && candidate.sources?.[question.id]
    ));
    const primary = [...attributes, ...numericQuestions(measures, candidates).filter((question) => !fixed.has(questionKey(question)))]
      .filter((question) => available(question) && knownDetail(question));
    const allowBirthQuestions = !classify || new Set(candidates.map(({ measurements }) => measurements?.birthYear)
      .filter((year) => year?.url).map(({ value }) => value)).size >= 2;
    const learnedScope = (question) => classify && question.learned && question.kind === "scope";
    const browse = primary.filter((question) => !learnedScope(question) && (!classify || measureOf(question)?.id !== "birthYear"));
    // A sourced fact can resolve an open question even when only one named candidate has been retrieved.
    const questionPool = limits && ranked.length === 1 ? [
      { ...ranked[0], probability: 0.7 }, { candidate: { facts: {} }, probability: 0.3 },
    ] : ranked;

    function mostInformative(questions) {
      let best = null;
      for (const question of questions) {
        const scored = scoreQuestion(question, questionPool);
        if (scored.gain > (best?.gain ?? 0) + 1e-10) best = scored;
      }
      return best;
    }

    if (followUp) {
      const followUpScore = scoreQuestion(followUp, ranked);
      const separating = limits && ranked.length > 1 && candidates.some(({ sources }) => sources) ? mostInformative(browse.filter((question) => (
        candidates.some((candidate) => factFor(candidate, question) === true) &&
        candidates.some((candidate) => factFor(candidate, question) === false)
      ))) : null;
      return separating?.gain > followUpScore.gain + 1e-10 ? separating : { ...followUpScore, clarifiesSearch: true };
    }

    const scopeRank = ({ learned, scopeOrder, lowerPriorityWhen }) => (learned ? 0 : scopeOrder ?? 10) +
      (lowerPriorityWhen && clueMap.get(lowerPriorityWhen.id)?.answer === lowerPriorityWhen.answer ? lowerPriorityWhen.penalty ?? 10 : 0);
    if (classify && !attributes.some((question) => question.cluster === "field" && asked.has(questionKey(question)))) {
      const field = browse.filter(({ cluster }) => cluster === "field").sort((a, b) => scopeRank(a) - scopeRank(b))[0];
      if (field) return { ...scoreQuestion(field, questionPool), clarifiesSearch: true };
    }

    let scope;
    if (limits) {
      const learned = mostInformative(primary.filter((question) => question.learned && (!learnedScope(question) || (
        candidates.some((candidate) => factFor(candidate, question) === true) &&
        candidates.some((candidate) => factFor(candidate, question) === false)
      ))));
      if (learned) return learned;
      const context = browse.find(({ scope, when, adaptiveScope }) => scope && (when || adaptiveScope));
      if (context) return { ...scoreQuestion(context, questionPool), clarifiesSearch: true };
      scope = browse.filter(({ scope }) => scope).sort((a, b) => scopeRank(a) - scopeRank(b))[0];
      if (scope && !ranked.some(({ candidate }) => candidate.sources)) return { ...scoreQuestion(scope, questionPool), clarifiesSearch: true };
    }

    const primaryQuestion = mostInformative(primary.filter((question) => (
      !learnedScope(question) && (allowBirthQuestions || measureOf(question)?.id !== "birthYear")
    )));
    if (primaryQuestion) return primaryQuestion;

    // With few known players, a club answer can make the next lookup more useful than a letter in their names.
    const clubClue = browse.find(({ club }) => club);
    if (clubClue) return scoreQuestion(clubClue, questionPool);

    if (scope) return { ...scoreQuestion(scope, questionPool), clarifiesSearch: true };

    const characters = new Set(candidates.filter((candidate) => !limits || candidate.sources)
      .flatMap(({ name }) => candidateKey(name ?? "").match(/[\p{L}\p{N}]/gu) ?? []));
    const spelling = [...characters].map(nameQuestion).filter(available);
    const nameClue = mostInformative(spelling);
    if (nameClue) return nameClue;

    const unused = browse[0] ?? primary.find(learnedScope) ?? spelling[0];
    return unused ? scoreQuestion(unused, questionPool) : null;
  }

  function confirmedClues(actions) {
    const latest = new Map();
    for (const clue of actions) {
      if (clue.type !== "answer" || clue.answer === "unknown") continue;
      latest.delete(clue.questionId);
      latest.set(clue.questionId, clue);
    }
    return latest;
  }

  function readingContinuation(asked, clues) {
    let balanced = null;
    let bestGain = 0;
    for (const questions of readingRanges) {
      let low = 0;
      let high = kanaRows.length - 1;
      for (const { id, cutoff } of questions) {
        const answer = clues.get(id)?.answer;
        if (answer === "yes") high = Math.min(high, cutoff);
        if (answer === "no") low = Math.max(low, cutoff + 1);
      }
      for (const question of questions) {
        if (asked.has(questionKey(question)) || question.cutoff < low || question.cutoff >= high) continue;
        const yes = (question.cutoff - low + 1) / (high - low + 1);
        const gain = entropy([yes, 1 - yes]);
        if (gain <= bestGain) continue;
        balanced = question;
        bestGain = gain;
      }
    }
    const question = balanced ?? readingCharacters.find((entry) => !asked.has(questionKey(entry)));
    return question ? scoreQuestion(question, []) : null;
  }

  function clarification(attributes, measures, clues, asked, limits) {
    const byId = new Map(attributes.map((question) => [question.id, question]));
    for (const clue of [...clues].reverse()) {
      if (clue.answer !== "yes") continue;
      const parent = questionFor(attributes, measures, clue.questionId);
      for (const id of parent?.followUps ?? []) {
        const question = byId.get(id);
        if (question && !asked.has(questionKey(question)) && (!limits || !impliedAnswer(question, limits))) return question;
      }
    }
    return null;
  }

  function evaluate(attributes, candidates, actions, measures = [], {
    searchContext = false, deferGuess = false, adaptive = false, classify = adaptive, skipped = [], continueLocally = false,
  } = {}) {
    const answers = actions.filter(({ type }) => type === "answer");
    const allClues = confirmedClues(answers);
    const lookupQuestion = (id) => questionFor(attributes, measures, id);
    function inBranch(question) {
      if (!question) return true;
      if (classify && allClues.get("real")?.answer === "no" && !question.fictional && !question.learned) return false;
      return Object.entries(question.when ?? {}).every(([id, answer]) => (
        allClues.get(id)?.answer === answer && inBranch(lookupQuestion(id))
      ));
    }
    const clueMap = classify ? new Map([...allClues].filter(([id]) => inBranch(lookupQuestion(id)))) : allClues;
    const clues = [...clueMap.values()];
    const rejected = new Set(actions.filter(({ type, answer }) => type === "guess" && answer === "no")
      .map(({ candidateId }) => candidateId));
    const active = candidates.filter(({ id }) => !rejected.has(id));
    const asked = new Set([...answers.map(({ questionId }) => questionId), ...skipped].map(lookupQuestion).filter(Boolean).map(questionKey));
    const observations = clues.map((clue) => ({ clue, attribute: lookupQuestion(clue.questionId) }))
      .filter(({ attribute }) => !attribute?.continuation);
    const limits = adaptive ? measurementLimits(observations) : null;
    const ranked = rankCandidates(active, observations);
    const compatible = ranked.filter(({ conflicts }) => conflicts.length === 0);
    const focusedIds = new Set(observations.filter(({ clue, attribute }) => (
      attribute?.measureId || (clue.answer === "yes" && attribute?.extended && attribute.searchTopic)
    )).map(({ clue }) => clue.questionId));
    const requiredIds = observations.filter(({ clue, attribute }) => (
      (classify && attribute?.cluster === "existence" && clue.answer === "no") ||
      (classify && attribute?.cluster === "role" && clue.answer === "yes") ||
      (clue.answer === "yes" && (attribute?.requireMatch || (adaptive && attribute?.narrowsTopic)))
    ))
      .map(({ clue }) => clue.questionId);
    const isBirth = ({ questionId }) => measureOf(lookupQuestion(questionId))?.id === "birthYear";
    const subjectIds = [...focusedIds].filter((questionId) => !isBirth({ questionId }));
    function hasSupport({ matches }, focus) {
      const matchingIds = new Set(matches.map(({ questionId }) => questionId));
      return requiredIds.every((id) => matchingIds.has(id)) && (!focus.length || focus.some((id) => matchingIds.has(id)));
    }
    const supported = compatible.filter((row) => hasSupport(row, [...focusedIds]));
    const yearAlternatives = adaptive ? ranked.filter((row) => (
      row.candidate.measurements?.birthYear?.url && row.conflicts.length > 0 && row.conflicts.every(isBirth) && hasSupport(row, subjectIds) &&
      row.matches.some((clue) => clue.answer === "yes" && clue.source && !isBirth(clue) && lookupQuestion(clue.questionId)?.searchTopic)
    )) : [];
    const confirmedDetail = (row) => row.matches.some(({ questionId, answer, source }) => (
      answer === "yes" && source && lookupQuestion(questionId)?.kind === "detail"
    ));
    const guessPool = [...supported, ...yearAlternatives.filter(confirmedDetail)].sort((a, b) => b.probability - a.probability);
    const identified = adaptive && searchContext ? identifiedCandidate(supported, compatible, lookupQuestion, clueMap) : null;
    const best = identified ?? (searchContext || (classify && clueMap.get("real")?.answer === "no") ? withinPool(guessPool)[0] : ranked[0]);
    const lastAction = actions.at(-1);
    const confirmed = lastAction?.type === "guess" && lastAction.answer === "yes" ?
      (identified?.candidate.id === lastAction.candidateId ? identified : ranked.find(({ candidate }) => candidate.id === lastAction.candidateId)) ?? null : null;
    const lastDeferred = actions.findLastIndex(({ type, answer, candidateId }) => (
      type === "guess" && answer === "unknown" && candidateId === best?.candidate.id
    ));
    const beforeDeferred = lastDeferred === -1 ? null : confirmedClues(actions.slice(0, lastDeferred));
    const canPropose = !beforeDeferred || observations.some(({ clue }) => beforeDeferred.get(clue.questionId)?.answer !== clue.answer);
    const topic = observations.findLast(({ clue, attribute }) => (
      clue.answer === "yes" && (attribute?.locksTopic || ((adaptive || classify) && attribute?.narrowsTopic))
    ))?.attribute.topic;
    const inTopic = (question) => !topic || question.topic === topic || (!question.topic && (!classify || question.cluster !== "field"));
    const applicable = attributes.filter((question) => {
      const { requires, excludeWhen, excludeWhenNo } = question;
      return (adaptive || (classify && (question.cluster || question.when)) || (!question.adaptiveOnly && !question.learned)) && inTopic(question) &&
        ((!searchContext && !classify) || !requires || (adaptive && question.adaptiveScope) || clueMap.get(requires)?.answer === "yes") &&
        ((!adaptive && !classify) || inBranch(question)) &&
        ![excludeWhen].flat().some((id) => clueMap.get(id)?.answer === "yes") &&
        (!excludeWhenNo || clueMap.get(excludeWhenNo)?.answer !== "no");
    });
    const opener = classify && applicable.filter((question) => question.opening && !asked.has(questionKey(question)))
      .sort((a, b) => a.opening - b.opening)[0];
    const followUp = (searchContext || classify) && !confirmed ? clarification(applicable, measures, clues, asked, limits) : null;
    const evidence = new Set(best?.matches.map(({ questionId }) => {
      const attribute = questionFor(attributes, measures, questionId);
      return attribute?.measureId ?? attribute?.fromMeasure?.id ?? attribute?.evidenceGroup ?? questionId;
    }));
    const distinctive = best?.matches.filter(({ answer, questionId }) => answer === "yes").map(({ questionId, source }) => ({
      attribute: questionFor(attributes, measures, questionId), source,
    })) ?? [];
    const hasIdentityClue = distinctive.some(({ attribute, source }) => attribute?.distinguishes || (attribute?.kind === "detail" && source)) ||
      distinctive.filter(({ attribute }) => attribute?.nameCharacter).length >= 2;
    const strongest = ranked[0];
    const leadsCatalog = best?.candidate.builtIn && best.conflicts.length === 0 && strongest?.candidate.id === best.candidate.id;
    const soleCatalogMatch = leadsCatalog && compatible.length === 1 && evidence.size >= 3 &&
      best.matches.length === observations.length;
    const exactCatalogMatch = soleCatalogMatch && strongest.probability >= exactMatchThreshold;
    const catalogMatch = leadsCatalog && (exactCatalogMatch || strongest.probability >= guessThreshold);
    const hasGuessEvidence = adaptive ? hasIdentityClue || (catalogMatch && !followUp) : !followUp;
    const birthDisagreement = Boolean(adaptive && best?.conflicts.length);
    const ready = !opener && hasGuessEvidence && (exactCatalogMatch || best?.probability >= guessThreshold) && evidence.size >= 2 &&
      best.matches.length >= 3 * (birthDisagreement ? 1 : best.conflicts.length);
    const guess = !confirmed && !deferGuess && canPropose && (identified || ready) ? { ...best, birthDisagreement } : null;
    let question = null;
    if (!confirmed && !guess) {
      const current = yearAlternatives.length ? rankCandidates([...supported, ...yearAlternatives].map(({ candidate }) => candidate),
        observations.filter(({ clue }) => !isBirth(clue))) : supported;
      // A close alternative can supply a useful comparison while the only full match still has low weight.
      const closeCatalogMatches = adaptive && soleCatalogMatch && !exactCatalogMatch && !yearAlternatives.length ?
        ranked.filter(({ candidate, conflicts }) => candidate.builtIn && conflicts.length <= 1) : current;
      const questionPool = adaptive ? withinPool(closeCatalogMatches) :
        searchContext && (topic || compatible.length > 1) ? withinPool(compatible) : ranked;
      if (opener) question = { ...scoreQuestion(opener, questionPool), clarifiesSearch: true };
      else question = chooseQuestion(applicable, measures.filter(inTopic), asked, questionPool, limits, clueMap, classify, followUp);
      if (!question && continueLocally) question = readingContinuation(asked, clueMap);
    }

    return {
      ranked, compatible, supported, yearAlternatives, clues, question, guess, confirmed,
      uncertainty: entropy((adaptive ? withinPool(compatible) : ranked).map(({ probability }) => probability)),
      canSearch: clues.length >= minSearchClues && !confirmed,
    };
  }

  function candidateKey(name) {
    return name.normalize("NFKC").toLowerCase().replace(/[\s・]/gu, "");
  }

  function mergeCandidates(catalog, additions) {
    const byName = new Map(catalog.map((candidate) => [candidateKey(candidate.name), candidate]));
    for (const candidate of additions) {
      const key = candidateKey(candidate.name);
      const previous = byName.get(key);
      if (!previous) byName.set(key, candidate);
      else if (candidate.sources) {
        byName.set(key, {
          ...previous,
          facts: { ...previous.facts, ...candidate.facts },
          sources: { ...previous.sources, ...candidate.sources },
          measurements: { ...previous.measurements, ...candidate.measurements },
          identification: candidate.identification ?? previous.identification,
        });
      }
    }
    return [...byName.values()];
  }

  const engine = {
    answerLabels, minSearchClues, maxSearchClues, maxPlayerHints, maxPlayerHintLength, cleanPlayerHint, evaluate, questionFor, candidateKey, mergeCandidates,
    fitsClues, measureOf, measurementLimits, questionTextKey, readLearnedQuestion, readIdentification,
  };
  if (typeof module === "object" && module.exports) module.exports = engine;
  else ((root.Kakudo ??= {}).identification ??= {}).engine = root.DetectiveEngine = engine;
})(globalThis);
