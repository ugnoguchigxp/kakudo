"use strict";

const E = globalThis.Kakudo.tolerance.engine;
const { byId: $, fixed: format, percentFixed: percent, numberField, showError } = globalThis.KakudoFormat;
const gapLo = 0;
const gapHi = 0.30;

function partsA() {
  const tol = numberField("tolPart", "部品公差", { nonnegative: true });
  const caseTol = numberField("tolCase", "ケース公差", { nonnegative: true });
  const sigma = $("sigmaPart").valueAsNumber;
  const caseSigma = $("sigmaCase").valueAsNumber;
  return [
    { name: "ケース", nominal: 30.15, tol: caseTol, sigma: caseSigma, sensitivity: 1 },
    { name: "部品A", nominal: 10, tol, sigma, sensitivity: -1 },
    { name: "部品B", nominal: 10, tol, sigma, sensitivity: -1 },
    { name: "部品C", nominal: 10, tol, sigma, sensitivity: -1, bias: 0.03 },
  ];
}

const card = globalThis.KakudoTable.card;
const tableHtml = globalThis.KakudoTable.tableHtml;

function drawHistogram(gaps) {
  const canvas = $("hist");
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  canvas.hidden = !gaps.length;
  if (!gaps.length) return;
  const min = -0.3, max = 0.6, bins = 45;
  const counts = Array(bins).fill(0);
  for (const gap of gaps) {
    const index = Math.floor((gap - min) / (max - min) * bins);
    counts[Math.max(0, Math.min(bins - 1, index))]++;
  }
  const peak = Math.max(...counts);
  ctx.fillStyle = "#25636e";
  counts.forEach((count, i) => {
    const height = count / peak * 220;
    ctx.fillRect(i / bins * canvas.width, canvas.height - 20 - height, canvas.width / bins - 1, height);
  });
  ctx.fillStyle = "#b02a1e";
  for (const limit of [gapLo, gapHi]) {
    ctx.fillRect((limit - min) / (max - min) * canvas.width, 10, 2, canvas.height - 30);
  }
  ctx.fillStyle = "#222";
  ctx.fillText("赤線　隙間規格 0.00〜0.30 mm", 10, 14);
}

function renderCost(result) {
  if (result.reason) {
    $("opt").textContent = result.reason;
    return;
  }
  const { best, rows, assumption } = result;
  const comparison = best
    ? `最適倍率 ${best.scale}（適合率 ${percent(best.yield)}、原価 ${format(best.cost, 0)}）`
    : "目標を満たす倍率なし";
  $("opt").innerHTML = `<p>${assumption} ${comparison}</p>
    ${tableHtml(["倍率", "σ_gap", "適合率", "原価"], rows
      .filter((_, i) => i % 4 === 0)
      .map((row) => [row.scale, format(row.sigmaGap, 4), percent(row.yield), format(row.cost, 0)]))}`;
}

function runA() {
  try {
    const parts = partsA();
    const rho = $("rho").valueAsNumber;
    const covariance = E.buildCov(parts, rho);
    const worst = E.worstCase(parts, gapLo, gapHi);
    const independent = E.rss(parts);
    const correlated = E.rss(parts, covariance);
    const independentYield = E.probInSpec(independent.mean, independent.sigma, gapLo, gapHi);
    const correlatedYield = E.probInSpec(correlated.mean, correlated.sigma, gapLo, gapHi);
    const capability = E.capability(independent.mean, independent.sigma, gapLo, gapHi);
    const screen = $("screen").checked;
    const simulation = E.sampleModelA({
      parts, gapLo, gapHi, n: numberField("trials", "試行数", { nonnegative: true, integer: true }),
      seed: numberField("seed", "シード", { integer: true }), distribution: $("dist").value, screen, rho,
    });
    const sensitivity = E.sensitivity(parts, null, gapLo, gapHi);
    const costs = parts.map((part) => ({ ...part, baseCost: 100, costK: 50, tolRef: part.tol }));
    const optimization = E.optimizeTolerances(costs, gapLo, gapHi, 0.99);

    $("resultA").innerHTML = [
      card("最悪値解析",
        `隙間 ${format(worst.min, 2)}〜${format(worst.max, 2)} mm（公称 ${format(worst.nominal, 2)}）。全組合せ保証 <b>${worst.guaranteed ? "可" : "不可"}</b>。`),
      card("RSS（独立）",
        `選別前の正規近似。平均 ${format(independent.mean)} mm、σ ${format(independent.sigma, 4)} mm、適合率 ${percent(independentYield)}。Cp ${format(capability.cp, 2)} / Cpk ${format(capability.cpk, 2)}。`),
      card("共分散（ρ適用）",
        `選別前の正規近似。σ ${format(correlated.sigma, 4)} mm、適合率 ${percent(correlatedYield)}。`),
      card("モンテカルロ",
        `${screen ? "選別後" : "選別なし"}の組立 ${simulation.assembled} / 製造 ${simulation.manufactured} 組。隙間平均 ${format(simulation.mean)} mm、σ ${format(simulation.sigma, 4)} mm。完成品適合率（組立分母）${percent(simulation.finalYieldOnAssembled)}、（製造分母）${percent(simulation.finalYieldOnManufactured)}。`),
      card("率の内訳（製造組数が分母）",
        `全部品が規格内 ${percent(simulation.partYield)}、組立した組 ${percent(simulation.assemblyRate)}、規格外部品を含む組 ${percent(simulation.scrapRate)}。`),
    ].join("");
    drawHistogram(simulation.gaps);
    $("sens").innerHTML = tableHtml(["部品", "分散寄与", "σ+20%時 適合率"], sensitivity
      .map((entry) => [entry.name, percent(entry.varianceShare, 1), percent(entry.yieldIfSigmaPlus20)]));
    renderCost(optimization);
    showError("errorA", null);
  } catch (error) {
    showError("errorA", error);
  }
}

function fitSummary(result) {
  return `適合 ${result.passed} / ${result.eligiblePairs} 組（${percent(result.passRate, 1)}）。組んだ ${result.count} 組の隙間平均 ${format(result.mean)} mm、σ ${format(result.sigma, 4)} mm。`;
}

function runB() {
  try {
    const { shafts, holes } = E.generateFitParts({
      count: numberField("fitCount", "個数", { nonnegative: true, integer: true }), seed: 11,
      shaftSigma: $("shaftSigma").valueAsNumber, holeSigma: $("holeSigma").valueAsNumber,
    });
    const lo = $("fitLo").valueAsNumber;
    const hi = $("fitHi").valueAsNumber;
    const random = E.assemble(shafts, holes, "random", lo, hi);
    const selective = E.assemble(shafts, holes, "selective", lo, hi);
    $("resultB").innerHTML = [
      card("無作為組立", fitSummary(random)),
      card("選択組立（適合組数を最大化）",
        `${fitSummary(selective)} 部品規格外 ${selective.rejectedParts} 個、相手のない規格内部品 ${selective.unpairedParts} 個。`),
    ].join("");
    $("mes").innerHTML = selective.count
      ? tableHtml(["#", "シャフト", "穴", "設備", "ロット", "隙間 mm", "判定"], selective.pairs.slice(0, 20)
        .map((pair) => [pair.no, `${pair.shaftId} (${format(pair.shaftDim)})`, `${pair.holeId} (${format(pair.holeDim)})`, pair.machine, pair.lot, format(pair.clearance), "適合"]))
      : "<p>適合する組はありません。</p>";
    showError("errorB", null);
  } catch (error) {
    showError("errorB", error);
  }
}

$("rho").min = E.minCorrelation(4);
$("runA").addEventListener("click", runA);
$("runB").addEventListener("click", runB);
runA();
runB();
