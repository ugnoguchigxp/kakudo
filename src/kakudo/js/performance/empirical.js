(() => {
  "use strict";

  const { randomGenerator } = typeof module === "object" && module.exports ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const minimumObservations = 12000;
  const warmup = 2000;
  const nonnegative = value => Number.isFinite(value) && value >= 0;
  const positive = value => Number.isFinite(value) && value > 0;

  function readHistogram({ input_items, bins } = {}) {
    if ((input_items !== null && (!Number.isSafeInteger(input_items) || input_items < 0 || input_items > 1e9)) ||
        !Array.isArray(bins) || !bins.length || bins.some(bin => !nonnegative(bin?.ms) || bin.ms > 1e9 ||
          !Number.isSafeInteger(bin.count) || bin.count < 1 || bin.count > 1e9)) return null;
    const count = bins.reduce((sum, bin) => sum + bin.count, 0);
    const mean = bins.reduce((sum, bin) => sum + bin.ms * bin.count, 0) / count;
    return { inputItems: input_items, bins, count, mean };
  }

  function weightedHistogram(histogram, mean = histogram.mean) {
    const factor = mean === histogram.mean ? 1 : mean / histogram.mean;
    const bins = histogram.bins.map(bin => ({ ms: bin.ms * factor, share: bin.count / histogram.count }));
    return { bins, count: histogram.count, mean };
  }

  function cumulativeBins(histogram) {
    let count = 0;
    return histogram.bins.toSorted((a, b) => a.ms - b.ms).map(bin => {
      count += bin.count;
      return { ms: bin.ms, quantile: count / histogram.count };
    });
  }

  function interpolateHistograms(lower, upper, size) {
    const fraction = (size - lower.inputItems) / (upper.inputItems - lower.inputItems);
    const lowerBins = cumulativeBins(lower), upperBins = cumulativeBins(upper);
    const bins = [];
    let left = 0, right = 0, previous = 0;
    // Use the union of the CDF breakpoints so equal quantiles keep their probability mass.
    while (left < lowerBins.length && right < upperBins.length) {
      const a = lowerBins[left], b = upperBins[right];
      const end = Math.min(a.quantile, b.quantile);
      if (end > previous) bins.push({ ms: a.ms + (b.ms - a.ms) * fraction, share: end - previous });
      if (a.quantile === end) left++;
      if (b.quantile === end) right++;
      previous = end;
    }
    return { bins, count: lower.count + upper.count, mean: lower.mean + (upper.mean - lower.mean) * fraction,
      interpolatedFrom: [lower.inputItems, upper.inputItems] };
  }

  function extrapolatedMean(histograms, size, calibration) {
    const { cpu_ms: cpu, wait_ms: wait } = calibration ?? {};
    if ((cpu?.points?.length > 1 || wait?.points?.length > 1) && nonnegative(cpu?.base) && nonnegative(wait?.base)) return cpu.base + wait.base;
    if (histograms.length < 2) return null;
    const [a, b] = size < histograms[0].inputItems ? histograms : histograms.slice(-2);
    return a.mean + (b.mean - a.mean) * (size - a.inputItems) / (b.inputItems - a.inputItems);
  }

  function selectHistogram(distributions, size, calibration) {
    if (!Array.isArray(distributions) || !distributions.length) return null;
    const histograms = distributions.map(item => item && readHistogram(item));
    if (histograms.some(item => !item) || new Set(histograms.map(item => item.inputItems)).size !== histograms.length ||
        (histograms.length > 1 && histograms.some(item => item.inputItems === null))) return null;
    const exact = histograms.find(item => item.inputItems === null || item.inputItems === size);
    if (exact) return weightedHistogram(exact);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    histograms.sort((a, b) => a.inputItems - b.inputItems);
    const upper = histograms.findIndex(item => item.inputItems > size);
    if (upper > 0) return interpolateHistograms(histograms[upper - 1], histograms[upper], size);
    const nearest = upper === 0 ? histograms[0] : histograms.at(-1);
    const mean = extrapolatedMean(histograms, size, calibration);
    if (!positive(mean) || !positive(nearest.mean)) return null;
    return { ...weightedHistogram(nearest, mean), extrapolatedFrom: nearest.inputItems };
  }

  function observationCount(intervalCount) {
    return intervalCount ? intervalCount * Math.ceil(minimumObservations / intervalCount) : minimumObservations;
  }

  function modelFor(bins, meanMs, seed, observations) {
    const ordered = bins.toSorted((a, b) => a.ms - b.ms);
    const cumulative = new Float64Array(ordered.length);
    let sum = 0;
    for (let i = 0; i < ordered.length; i++) cumulative[i] = sum += ordered[i].share;
    function durationAt(fraction) {
      const target = sum * fraction;
      let low = 0, high = cumulative.length - 1;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (cumulative[middle] + 1e-15 < target) low = middle + 1;
        else high = middle;
      }
      return ordered[low].ms / meanMs;
    }
    function shareWithin(target) {
      let low = 0, high = ordered.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (ordered[middle].ms / meanMs <= target) low = middle + 1;
        else high = middle;
      }
      return low ? cumulative[low - 1] / sum : 0;
    }

    return { meanMs, varyingService: ordered[0].ms !== ordered.at(-1).ms,
      ...sampleService(durationAt, shareWithin, seed, observations) };
  }

  function sampleService(durationAt, shareWithin, seed, observations) {
    const random = randomGenerator(Number.isInteger(seed) ? seed : 2026);
    const durations = new Float64Array(warmup + observations);
    // Stratify the retained service times, then shuffle to preserve the mixture and simulate queueing bursts.
    for (let i = 0; i < warmup; i++) durations[i] = durationAt(random());
    for (let i = 0; i < observations; i++) durations[i + warmup] = durationAt((i + 0.5) / observations);
    for (let i = durations.length - 1; i > warmup; i--) {
      const j = warmup + Math.floor(random() * (i - warmup + 1));
      [durations[i], durations[j]] = [durations[j], durations[i]];
    }
    const gaps = Float64Array.from(durations, () => -Math.log1p(-random()));
    return { unloadedP95: durationAt(0.95), shareWithin, durations, gaps,
      maxGap: durations.reduce((total, value) => total + value, 0) };
  }

  function arrivalModels(empiricalService, { intervals_ms: intervals, processing_ms: processing }, summary, seed) {
    const observations = observationCount(intervals.length);
    // Make the retained requests span whole recording cycles. Warm up from the end of the same sequence.
    const offset = (intervals.length - warmup % intervals.length) % intervals.length;
    const traceIndex = index => (index + offset) % intervals.length;
    let poissonModel = empiricalService;
    if (processing) {
      const mean = summary.meanProcessingMs;
      const model = modelFor(processing.map(ms => ({ ms, share: 1 / processing.length })), mean, seed, observations);
      const durations = Float64Array.from(model.durations, (_, index) => processing[traceIndex(index)] / mean);
      poissonModel = { ...model, durations, maxGap: durations.reduce((total, value) => total + value, 0) };
    }
    poissonModel ??= sampleService(fraction => -Math.log1p(-fraction), target => -Math.expm1(-target), seed, observations);
    const gaps = Float64Array.from(poissonModel.durations, (_, index) => intervals[traceIndex(index)] / summary.meanMs);
    return { poissonModel, measuredModel: { ...poissonModel, gaps } };
  }

  function read(profile, intervalCount = 0) {
    const { api_latency: latency, api_mix: mix, operations, distributions, seed } = profile.simulation ?? {};
    if (latency == null) return null;
    const pending = [], conditions = [], routes = [], bins = [];
    const result = { model: null, pending, conditions, routes };
    if (!Array.isArray(latency) || !Array.isArray(mix) || mix.some(route => !nonnegative(route?.share))) {
      pending.push("API別の遅延分布またはAPI構成比を確認してください。");
      return result;
    }
    if (Array.isArray(operations) && operations.some(item => item?.trigger === "http" && item.frequency?.high > 0)) {
      pending.push("手入力で追加されたHTTP処理を含むため、すべてのHTTP処理の遅延分布と構成比を確認できません。");
    }
    const byRoute = new Map();
    for (const api of latency) {
      if (typeof api?.route !== "string" || byRoute.has(api.route)) {
        pending.push("遅延分布とAPIの対応を確認してください。");
        return result;
      }
      byRoute.set(api.route, api.distributions);
    }
    const active = mix.filter(({ share }) => share > 0);
    const sum = active.reduce((total, { share }) => total + share, 0);
    const size = nonnegative(distributions?.input_items?.base) ? Math.round(distributions.input_items.base) : null;
    if (!positive(sum)) pending.push("試算対象のAPI構成比が未確認です。");
    if (size !== null && nonnegative(distributions.input_items.low) && nonnegative(distributions.input_items.high) &&
        Math.round(distributions.input_items.low) !== Math.round(distributions.input_items.high)) {
      conditions.push("入力件数はWorkload Profileの標準値で遅延分布に適用しています。");
    }
    let mean = 0;
    for (const route of active) {
      const label = route.label || route.process || "API";
      if (!byRoute.has(route.id)) {
        pending.push(`${label}の遅延分布が未計測です。`);
        continue;
      }
      const histogram = selectHistogram(byRoute.get(route.id), size, route.calibration);
      if (!histogram) {
        pending.push(`${label}の入力件数に適用できる遅延分布または時間係数がありません。`);
        continue;
      }
      const share = route.share / sum;
      if (histogram.interpolatedFrom) {
        const [lower, upper] = histogram.interpolatedFrom;
        conditions.push(`${label}の処理時間の分布は、入力${lower}件と${upper}件の計測分布から${size}件へ補間しています。`);
      } else if (histogram.extrapolatedFrom !== undefined) {
        conditions.push(`${label}の処理時間の分布は、入力${histogram.extrapolatedFrom}件の計測値から${size}件へ外挿しています。`);
      }
      routes.push({ label, share, samples: histogram.count, ...(histogram.interpolatedFrom ? { interpolated: true } : {}) });
      mean += share * histogram.mean;
      for (const bin of histogram.bins) bins.push({ ms: bin.ms, share: share * bin.share });
    }
    if (!pending.length && (!positive(mean) || bins.some(bin => !nonnegative(bin.ms / mean)))) pending.push("APIの平均処理時間を確認してください。");
    if (!pending.length) result.model = modelFor(bins, mean, seed, observationCount(intervalCount));
    return result;
  }

  function replaceEarliest(readyAt, finish) {
    let index = 0;
    for (let child = 1; child < readyAt.length; child = index * 2 + 1) {
      if (child + 1 < readyAt.length && readyAt[child + 1] < readyAt[child]) child++;
      if (readyAt[child] >= finish) break;
      readyAt[index] = readyAt[child];
      index = child;
    }
    readyAt[index] = finish;
  }

  function runQueue(model, workers, load, target, responses) {
    const readyAt = new Float64Array(workers);
    const { gaps, durations, maxGap } = model;
    const offered = workers * load;
    let arrival = 0, within = 0;
    for (let i = 0; i < durations.length; i++) {
      // A gap longer than the total sampled work always leaves the queue idle.
      arrival += Math.min(maxGap, gaps[i] / offered);
      const start = Math.max(readyAt[0], arrival);
      const service = durations[i];
      replaceEarliest(readyAt, start + service);
      if (i < warmup) continue;
      const response = start - arrival + service;
      if (response <= target) within++;
      if (responses) responses[i - warmup] = response;
    }
    return within / (durations.length - warmup);
  }

  function sampleP95(model, samples) {
    return Math.max(model.unloadedP95, samples.sort()[Math.ceil(samples.length * 0.95) - 1]);
  }

  function positiveLoadP95(model, workers, load) {
    const samples = new Float64Array(model.durations.length - warmup);
    runQueue(model, workers, load, Infinity, samples);
    return sampleP95(model, samples);
  }

  function lastPassing(high, pass) {
    let low = 0;
    for (let i = 0; i < 24; i++) {
      const middle = (low + high) / 2;
      if (pass(middle)) low = middle;
      else high = middle;
    }
    return low;
  }

  function evaluate({ arrivalRps, workers, serviceMs, targetMs, latencyModel: model }, capacityRps) {
    const utilization = arrivalRps / capacityRps;
    const target = targetMs / serviceMs;
    const saturated = utilization >= 1;
    const unloadedP95Ms = serviceMs * model.unloadedP95;
    const passes = (load, threshold) => threshold >= model.unloadedP95 &&
      (load > 0 ? runQueue(model, workers, load, threshold) >= 0.95 : model.shareWithin(threshold) >= 0.95 - 1e-15);
    const sloLimitRps = target < model.unloadedP95 ? null : capacityRps * lastPassing(1, load => passes(load, target));
    const maxService = Math.min(targetMs / model.unloadedP95, arrivalRps ? workers * 1000 / arrivalRps : Infinity);
    const serviceLimitMs = !Number.isFinite(maxService) ? null : !arrivalRps ? maxService : lastPassing(maxService, duration =>
      passes(arrivalRps * (duration / (workers * 1000)), targetMs / duration));

    let p95Ms = unloadedP95Ms;
    let onTimeRatio = model.shareWithin(target);
    if (saturated) p95Ms = onTimeRatio = null;
    else if (utilization > 0) {
      const samples = new Float64Array(model.durations.length - warmup);
      onTimeRatio = runQueue(model, workers, utilization, target, samples);
      p95Ms = serviceMs * sampleP95(model, samples);
    }
    const status = saturated ? "saturated" : sloLimitRps === null ? "unattainable" : p95Ms <= targetMs ? "within" : "exceeds";
    return { arrivalRps, workers, serviceMs, targetMs, capacityRps, utilization, status, unloadedP95Ms, p95Ms,
      onTimeRatio, sloLimitRps, serviceLimitMs, latencyModel: model };
  }

  function responseCurve({ latencyModel: model, workers, serviceMs, capacityRps }) {
    return Array.from({ length: 31 }, (_, index) => {
      const load = 0.9999 * index / 30;
      const p95 = index ? positiveLoadP95(model, workers, load) : model.unloadedP95;
      return { rps: capacityRps * load, p95Ms: serviceMs * p95 };
    });
  }

  const api = { read, arrivalModels, evaluate, responseCurve };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).performance ??= {}).empirical = api;
})();
