"use strict";

const fermiLearning = (() => {
  const minGroups = 12;
  const maxRows = 1000;
  const maxFeatures = 8;
  const maxGroupLength = 120;
  const maxFeatureNameLength = 80;
  const maxInputLength = 1_000_000;
  const innerFolds = 3;
  const treeCount = 32;
  const treeDepth = 6;
  const minLeafSize = 2;

  function text(value, label, maxLength) {
    if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
      throw new Error(`${label}を確認してください。`);
    }
    return value.trim();
  }

  function groupId(name) {
    return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  }

  function number(value, label) {
    if (!Number.isFinite(value) || Math.abs(value) > 1e100) throw new Error(`${label}には有限の数値を指定してください。`);
    return value;
  }

  function readData(input, unit) {
    if (typeof input !== "string" || input.length > maxInputLength) throw new Error("比較データは100万文字以内で入力してください。");
    let data;
    try {
      data = JSON.parse(input);
    } catch {
      throw new Error("比較データのJSONを読み取れませんでした。");
    }
    const source = text(data?.source, "比較データの出典（source）", 500);
    if (text(data.unit, "比較データの単位（unit）", 40) !== unit.trim()) {
      throw new Error(`比較データの単位を式の入力と同じ「${unit}」にそろえてください。`);
    }
    const targetGroup = text(data.target?.group, "推定対象のグループ名（target.group）", maxGroupLength);
    const targetId = groupId(targetGroup);
    if (Object.hasOwn(data.target, "value")) throw new Error("推定対象にはグループ名と特徴量を指定してください。");
    const features = Object.keys(data.target.features ?? data.rows?.[0]?.features ?? {}).sort();
    if (!features.length || features.length > maxFeatures || features.some((key) => !key.trim() || key.length > maxFeatureNameLength)) {
      throw new Error(`特徴量の名前を1〜${maxFeatures}件指定してください。`);
    }
    function featureValues(values, label) {
      if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length !== features.length
        || features.some((key) => !Object.hasOwn(values, key))) {
        throw new Error(`${label}の特徴量の名前を推定対象とそろえてください。`);
      }
      return features.map((key) => number(values[key], `${label}の「${key}」`));
    }
    const target = data.target.features === null ? null : featureValues(data.target.features, "推定対象");
    if (!Array.isArray(data.rows) || !data.rows.length || data.rows.length > maxRows) {
      throw new Error(`比較データの行（rows）を1〜${maxRows}件指定してください。`);
    }
    const rows = [];
    for (const [index, row] of data.rows.entries()) {
      const label = `比較データの${index + 1}行目`;
      const group = groupId(text(row?.group, `${label}のグループ名`, maxGroupLength));
      if (group === targetId) continue;
      rows.push({ group, x: featureValues(row.features, label), y: number(row.value, `${label}の実測値`) });
    }
    const groups = [...new Set(rows.map(({ group }) => group))].sort();
    if (groups.length < minGroups) throw new Error(`推定対象を除いて${minGroups}以上の比較グループが必要です。現在は${groups.length}グループです。`);
    return { source, targetGroup, target, features, rows, groups, excluded: data.rows.length - rows.length };
  }

  function mean(values) {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  function randomFrom(seed) {
    let state = seed;
    return () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  function shuffle(values, random) {
    const mixed = values.slice();
    for (let i = mixed.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [mixed[i], mixed[j]] = [mixed[j], mixed[i]];
    }
    return mixed;
  }

  function bounds(rows) {
    return rows[0].x.map((_, i) => {
      const values = rows.map(({ x }) => x[i]);
      return [Math.min(...values), Math.max(...values)];
    });
  }

  function fitNeighbors(rows) {
    const scales = bounds(rows).map(([low, high]) => high - low);
    const fallback = mean(rows.map(({ y }) => y));
    return (point) => {
      const neighbors = rows.map(({ x, y }) => ({
        distance: Math.hypot(...scales.map((scale, i) => scale ? (x[i] - point[i]) / scale : 0)),
        y,
      })).sort((a, b) => a.distance - b.distance).slice(0, 5);
      const nearest = neighbors[0].distance;
      if (!Number.isFinite(nearest)) return fallback;
      if (nearest === 0) return mean(neighbors.filter(({ distance }) => distance === 0).map(({ y }) => y));
      const weights = neighbors.map(({ distance }) => nearest / distance);
      const weighted = neighbors.reduce((sum, { y }, i) => sum + y * weights[i], 0);
      return weighted / weights.reduce((sum, weight) => sum + weight, 0);
    };
  }

  function growTree(rows, depth, columns, random) {
    const center = mean(rows.map(({ y }) => y));
    if (depth === treeDepth || rows.length < 2 * minLeafSize) return () => center;

    let best;
    const candidates = shuffle(columns, random).slice(0, Math.ceil(Math.sqrt(columns.length)));
    for (const column of candidates) {
      const ordered = rows.slice().sort((a, b) => a.x[column] - b.x[column]);
      const total = ordered.reduce((sum, { y }) => sum + (y - center), 0);
      let left = 0;
      for (let count = 1; count <= ordered.length - minLeafSize; count += 1) {
        left += ordered[count - 1].y - center;
        const lower = ordered[count - 1].x[column];
        const upper = ordered[count].x[column];
        if (count < minLeafSize || lower === upper) continue;
        const right = total - left;
        // Reduction in squared error after fitting a separate mean on each side.
        const gain = left ** 2 / count + right ** 2 / (ordered.length - count) - total ** 2 / ordered.length;
        if (gain <= (best?.gain ?? 0)) continue;
        const midpoint = lower + (upper - lower) / 2;
        best = { column, ordered, count, gain, threshold: midpoint < upper ? midpoint : lower };
      }
    }
    if (!best) return () => center;
    const { column, ordered, count, threshold } = best;
    const left = growTree(ordered.slice(0, count), depth + 1, columns, random);
    const right = growTree(ordered.slice(count), depth + 1, columns, random);
    return (point) => point[column] <= threshold ? left(point) : right(point);
  }

  function fitForest(rows) {
    const random = randomFrom(91317);
    const columns = rows[0].x.map((_, index) => index);
    const trees = Array.from({ length: treeCount }, () => {
      const sample = Array.from({ length: rows.length }, () => rows[Math.floor(random() * rows.length)]);
      return growTree(sample, 0, columns, random);
    });
    return (point) => mean(trees.map((tree) => tree(point)));
  }

  const models = [
    { name: "距離加重k近傍法", fit: fitNeighbors },
    { name: "ランダムフォレスト", fit: fitForest },
  ];

  function groupedMae(trials, predict, scale = () => 1) {
    const errors = new Map();
    for (const row of trials) {
      if (!errors.has(row.group)) errors.set(row.group, []);
      errors.get(row.group).push(Math.abs(row.y - predict(row)) * scale(row));
    }
    return mean([...errors.values()].map(mean));
  }

  function compareModels(training, groups) {
    const folds = new Map(groups.map((group, index) => [group, index % innerFolds]));
    return models.map(({ name, fit }) => {
      const trials = [];
      for (let fold = 0; fold < innerFolds; fold += 1) {
        const predict = fit(training.filter(({ group }) => folds.get(group) !== fold));
        trials.push(...training.filter(({ group }) => folds.get(group) === fold)
          .map((row) => ({ ...row, prediction: predict(row.x) })));
      }
      return { name, mae: groupedMae(trials, ({ prediction }) => prediction), fit };
    }).sort((a, b) => a.mae - b.mae);
  }

  function evaluate(input, assumption, total) {
    const data = readData(input, assumption.unit);
    const denominatorIndex = total ? data.features.indexOf(total.feature) : -1;
    const exposure = ({ x }) => x[denominatorIndex];
    if (total && (denominatorIndex < 0 || data.rows.some((row) => exposure(row) <= 0)
      || (data.target && data.target[denominatorIndex] <= 0))) {
      throw new Error("総数の検証には、正の母数を持つ特徴量を指定してください。");
    }
    const shuffled = shuffle(data.groups, randomFrom(48152));
    // Reserve entire groups before comparing the candidate models.
    const heldOut = new Set(shuffled.slice(0, Math.ceil(shuffled.length / 4)));
    const training = data.rows.filter(({ group }) => !heldOut.has(group));
    const testing = data.rows.filter(({ group }) => heldOut.has(group));
    const candidates = compareModels(training, shuffled.filter((group) => !heldOut.has(group)));
    const chosen = candidates[0];
    const predict = chosen.fit(training);
    const average = total
      ? mean(training.map((row) => row.y * exposure(row))) / mean(training.map(exposure))
      : mean(training.map(({ y }) => y));
    const trials = testing.map((row) => ({ ...row, prediction: predict(row.x) }));
    const mae = groupedMae(trials, ({ prediction }) => prediction);
    const meanMae = groupedMae(testing, () => average);
    const currentMae = groupedMae(testing, () => assumption.base);
    const totalErrors = total ? {
      unit: total.unit,
      mae: groupedMae(trials, ({ prediction }) => prediction, exposure),
      meanMae: groupedMae(testing, () => average, exposure),
      currentMae: groupedMae(testing, () => assumption.base, exposure),
    } : null;
    const outside = data.target ? bounds(training).flatMap(([low, high], i) => data.target[i] < low || data.target[i] > high ? [data.features[i]] : []) : [];
    const maxError = Math.max(...trials.map(({ y, prediction: fitted }) => Math.abs(y - fitted)));
    const improves = mae < Math.min(meanMae, currentMae)
      && (!totalErrors || totalErrors.mae < Math.min(totalErrors.meanMae, totalErrors.currentMae));
    const prediction = data.target && improves && !outside.length ? predict(data.target) : null;
    const range = prediction === null ? null : {
      low: prediction - Math.max(maxError, assumption.base - assumption.low),
      base: prediction,
      high: prediction + Math.max(maxError, assumption.high - assumption.base),
    };
    return {
      source: data.source, unit: assumption.unit, targetGroup: data.targetGroup,
      missingTarget: !data.target,
      targetFeatures: data.target ? Object.fromEntries(data.features.map((name, i) => [name, data.target[i]])) : null,
      excludedRows: data.excluded, trainingRows: training.length, trainingGroups: data.groups.length - heldOut.size,
      testRows: testing.length, testGroups: [...heldOut].sort(),
      candidates: candidates.map(({ name, mae: selectionMae }) => ({ name, mae: selectionMae })),
      model: chosen.name, mae, mean: average, meanMae, current: assumption.base, currentMae,
      outside, maxError, range, totalErrors,
    };
  }

  return { evaluate, groupId, minGroups, maxGroupLength, maxFeatureNameLength };
})();

module.exports = fermiLearning;
