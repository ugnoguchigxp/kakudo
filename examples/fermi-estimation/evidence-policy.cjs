"use strict";

function normalized(value) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function mentions(value, aliases) {
  const words = value.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const key = normalized(value);
  return aliases.some((alias) => {
    const short = normalized(alias);
    return short && (short.length < 4 && /^[a-z]+$/.test(short) ? words.includes(short) : key.includes(short));
  });
}

function targetRegions(target) {
  return target ? [target.geography, ...(target.geography_aliases ?? [])] : [];
}

function searchesForAnswer(text, geography, target) {
  if (!target) return false;
  const regions = targetRegions(target);
  return mentions(text, [target.metric, ...(target.answer_terms ?? [])])
    && (mentions(geography, regions) || mentions(text, regions));
}

const japaneseDigits = "〇一二三四五六七八九";
const magnitudes = { 十: 10, 百: 100, 千: 1000, 万: 1e4, 億: 1e8, 兆: 1e12 };

function quotedNumber(token) {
  if (token === "半分") return 0.5;
  const multiplier = token.endsWith("%") ? 0.01 : token.endsWith("割") ? 0.1 : 1;
  const sign = token.startsWith("-") ? -1 : 1;
  let total = 0;
  let section = 0;
  let number;
  const pieces = token.match(/(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|[十百千万億兆]/gu);
  for (const piece of pieces) {
    const magnitude = magnitudes[piece];
    if (!magnitude) {
      number = Number(piece);
      continue;
    }
    if (magnitude < 1e4) section += (number ?? 1) * magnitude;
    else {
      total += (section + (number ?? (section ? 0 : 1))) * magnitude;
      section = 0;
    }
    number = undefined;
  }
  return sign * (total + section + (number ?? 0)) * multiplier;
}

function matchesNumber(quote, value) {
  const text = quote.normalize("NFKC").replaceAll("−", "-").replaceAll("零", "〇")
    .replace(/[〇一二三四五六七八九]/gu, (digit) => japaneseDigits.indexOf(digit))
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "").replace(/(?<=\d)点(?=\d)/gu, ".");
  const tokens = text.match(/[+-]?(?:(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|[十百千万億兆])+(?:%|割)?|半分/gu) ?? [];
  return tokens.some((token) => {
    const actual = quotedNumber(token);
    return Number.isFinite(actual) && Math.abs(actual - value) <= Math.max(Math.abs(actual), Math.abs(value)) * 4 * Number.EPSILON;
  });
}

module.exports = { normalized, mentions, targetRegions, searchesForAnswer, matchesNumber };
