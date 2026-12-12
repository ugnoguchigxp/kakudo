(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const evidence = node ? require("../workload/evidence.js") : globalThis.Kakudo.workload.evidence;
  const { summarizeIntervals } = node ? require("../workload/arrival-intervals.js") : globalThis.Kakudo.workload.arrivalIntervals;
  const empirical = node ? require("./empirical.js") : globalThis.Kakudo.performance.empirical;
  const PROFILE_VERSION = evidence.VERSION;
  const MAX_WORKERS = 256;
  const TAIL = 0.05;
  const UNLOADED_P95 = -Math.log(TAIL);
  const RESPONSE_SEARCH_LIMIT = -2 * Math.log(TAIL / 2);
  const nonnegative = (value) => Number.isFinite(value) && value >= 0;
  const positive = (value) => Number.isFinite(value) && value > 0;

  function readProfile(profile) {
    if (profile?.schema_version !== PROFILE_VERSION) {
      throw new RangeError(`${PROFILE_VERSION} の JSON を選んでください。`);
    }
    const { peakRps, elapsedSecondsPerRequest: elapsed } = profile;
    if (peakRps != null && !nonnegative(peakRps)) {
      throw new RangeError("peakRps は0以上の数値で指定してください。");
    }
    let service = null;
    if (elapsed != null) {
      const { low, base, high } = typeof elapsed === "number" ? { low: elapsed, base: elapsed, high: elapsed } : elapsed;
      if (![low, base, high].every(nonnegative) || low > base || base > high) {
        throw new RangeError("elapsedSecondsPerRequest に小さめ・代表・大きめの順で処理秒数を指定してください。");
      }
      const durations = { low: low * 1000, base: base * 1000, high: high * 1000 };
      if (Object.values(durations).some((ms) => ms > 0 && (!Number.isFinite(MAX_WORKERS * 1000 / ms)
        || !Number.isFinite(UNLOADED_P95 * ms)))) {
        throw new RangeError("elapsedSecondsPerRequest を計算可能な範囲で指定してください。");
      }
      if (base > 0) service = durations;
    }
    const arrivalTrace = profile.simulation?.arrival_intervals;
    const arrivalSummary = summarizeIntervals(arrivalTrace?.intervals_ms, arrivalTrace?.processing_ms, arrivalTrace?.route_ids);
    if ((arrivalTrace?.processing_ms !== undefined || arrivalTrace?.route_ids !== undefined) && !arrivalSummary) {
      throw new RangeError("同じリクエストに対応する到着間隔、処理時間、対象APIを確認してください。");
    }
    const latency = arrivalSummary?.meanProcessingMs ? null : empirical.read(profile, arrivalSummary?.count);
    const arrivals = arrivalSummary ? { ...arrivalSummary,
      ...empirical.arrivalModels(latency?.model, arrivalTrace, arrivalSummary, profile.simulation?.seed) } : null;
    const base = arrivalSummary?.meanProcessingMs ?? latency?.model?.meanMs;
    if (base !== undefined) {
      // Keep the profile's scenario width while using the weighted measured mean as its representative value.
      service = service ? { low: base * (service.low / service.base), base, high: base * (service.high / service.base) } : { low: base, base, high: base };
    }
    const name = typeof profile.name === "string" ? profile.name.trim().slice(0, 160) : "";
    return { name, peakRps: peakRps ?? null, service, ...(latency ? { latency } : {}), ...(arrivals ? { arrivals } : {}) };
  }

  function pairedCoverageIssue(routeIds, activeRoutes, routeCount, httpCount) {
    if (!routeIds) return routeCount + httpCount > 1 ? "複数のHTTP処理があり、トレースの対象APIと構成比を確認できません。" : null;
    const observed = new Map();
    for (const id of routeIds) observed.set(id, (observed.get(id) ?? 0) + 1);
    if (!activeRoutes || httpCount || observed.size !== activeRoutes.length || activeRoutes.some(({ id }) => !observed.has(id))) {
      return "トレースの対象APIが想定負荷のHTTP処理と一致しません。";
    }
    const weight = activeRoutes.reduce((total, { share }) => total + share, 0);
    const mismatched = activeRoutes.some(({ id, share }) => {
      const p = share / weight;
      const expected = p * routeIds.length;
      // Allow the count variation of a finite trace sampled at the configured mix.
      return Math.abs(observed.get(id) - expected) > Math.max(1, 3 * Math.sqrt(expected * (1 - p)));
    });
    return mismatched ? "トレースに含まれるリクエストの構成比が想定負荷と一致しません。" : null;
  }

  function reviewProfile(profile, parsed) {
    const review = evidence.read(profile);
    const recordedArrivals = profile.simulation?.arrival_intervals;
    const arrivalSummary = parsed ? parsed.arrivals :
      summarizeIntervals(recordedArrivals?.intervals_ms, recordedArrivals?.processing_ms, recordedArrivals?.route_ids);
    if (recordedArrivals != null && !arrivalSummary) {
      review.conditions.push("実測到着間隔を読み取れないため、ポアソン到着で試算しています。");
    }
    const mix = profile.simulation?.api_mix;
    const activeRoutes = Array.isArray(mix) && mix.every(route => nonnegative(route?.share)) ?
      mix.filter(({ share }) => share > 0) : null;
    const routeCount = activeRoutes?.length ?? profile.api_count ?? 0;
    const operations = profile.simulation?.operations;
    const httpCount = Array.isArray(operations) ? operations.filter(item => item?.trigger === "http" && item.frequency?.high > 0).length : 0;
    if (arrivalSummary?.meanProcessingMs) {
      const issue = pairedCoverageIssue(recordedArrivals.route_ids, activeRoutes, routeCount, httpCount);
      if (issue) review.pending.push(issue);
      return review;
    }
    const latency = parsed?.latency ?? empirical.read(profile);
    if (latency) {
      review.pending.push(...latency.pending);
      review.conditions.push(...latency.conditions);
      if (latency.model?.varyingService) {
        review.conditions.push("到着時刻と個々の処理時間の対応が未確認です。重い処理が連続する影響は反映していません。");
      }
      return review;
    }
    if (routeCount + httpCount > 1) {
      review.pending.push("複数のHTTP処理をまとめた平均時間だけではp95を判定できません。処理別の構成比と応答時間分布が必要です。");
    }
    return review;
  }

  function queueAt(workers, utilization) {
    const spare = workers * (1 - utilization);
    const offered = workers * utilization;
    // Erlang B recursion avoids powers and factorials. Convert its result to Erlang C.
    let blocked = 1;
    for (let n = 1; n <= workers; n++) {
      const busy = offered * blocked;
      blocked = busy / (n + busy);
    }
    return { spare, waits: blocked / (1 - utilization + utilization * blocked) };
  }

  function responseTail(time, { spare, waits }) {
    // Time is measured in mean service durations. A positive wait is exponential with rate `spare`.
    const direct = Math.exp(-time);
    if (!waits || time === Infinity) return direct;
    const gap = Math.abs(spare - 1);
    const overlap = gap === 0 ? time : -Math.expm1(-gap * time) / gap;
    return Math.min(1, direct + waits * Math.exp(-Math.min(spare, 1) * time) * overlap);
  }

  function lastPassing(low, high, passes) {
    for (let i = 0; i < 52; i++) {
      const middle = low + (high - low) / 2;
      if (passes(middle)) low = middle;
      else high = middle;
    }
    return low;
  }

  function responseP95(workers, utilization, serviceMs, queue) {
    if (workers === 1) return (UNLOADED_P95 / (1 - utilization)) * serviceMs;
    if (!queue.waits) return UNLOADED_P95 * serviceMs;
    // At this upper endpoint, each of the service and waiting tails at half the time is at most 2.5%.
    const high = RESPONSE_SEARCH_LIMIT / Math.min(1, queue.spare);
    return serviceMs * lastPassing(UNLOADED_P95, high, (time) => responseTail(time, queue) > TAIL);
  }

  function evaluateSlo({ arrivalRps, workers, serviceMs, targetMs, latencyModel }) {
    if (!nonnegative(arrivalRps)) throw new RangeError("想定ピーク負荷は0以上の数値を入力してください。");
    if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) {
      throw new RangeError(`並列ワーカー数は1〜${MAX_WORKERS}の整数を入力してください。`);
    }
    if (!positive(serviceMs)) throw new RangeError("平均処理時間は0より大きい数値を入力してください。");
    if (!positive(targetMs)) throw new RangeError("p95 応答時間の目標は0より大きい数値を入力してください。");

    const capacityRps = workers * 1000 / serviceMs;
    const unloadedP95Ms = UNLOADED_P95 * serviceMs;
    if (!positive(capacityRps) || !positive(unloadedP95Ms)) {
      throw new RangeError("平均処理時間を計算可能な範囲で入力してください。");
    }
    if (latencyModel) return empirical.evaluate({ arrivalRps, workers, serviceMs, targetMs, latencyModel }, capacityRps);
    const utilization = arrivalRps / capacityRps;
    const queue = utilization < 1 ? queueAt(workers, utilization) : null;
    const target = targetMs / serviceMs;
    const sloLimitRps = targetMs < unloadedP95Ms ? null : targetMs === unloadedP95Ms ? 0 :
      capacityRps * lastPassing(0, 1, (load) => load < 1 && responseTail(target, queueAt(workers, load)) <= TAIL);

    const serviceLimitWithoutWait = targetMs / UNLOADED_P95;
    const serviceLimitMs = arrivalRps === 0 ? serviceLimitWithoutWait : lastPassing(
      0,
      Math.min(serviceLimitWithoutWait, workers * 1000 / arrivalRps),
      (duration) => {
        const load = arrivalRps / (workers * 1000 / duration);
        return load < 1 && responseTail(targetMs / duration, queueAt(workers, load)) <= TAIL;
      }
    );
    const p95Ms = queue ? responseP95(workers, utilization, serviceMs, queue) : null;
    const status = !queue ? "saturated" : sloLimitRps === null ? "unattainable"
      : arrivalRps <= sloLimitRps ? "within" : "exceeds";

    return {
      arrivalRps, workers, serviceMs, targetMs, capacityRps, utilization, status,
      unloadedP95Ms, p95Ms, sloLimitRps, serviceLimitMs,
      onTimeRatio: queue ? 1 - responseTail(target, queue) : null,
    };
  }

  function evaluateParsedProfile(profile, inputs, { arrivalMode = "measured", review } = {}) {
    const measured = profile.arrivals && arrivalMode === "measured";
    const latencyModel = measured ? profile.arrivals.measuredModel : profile.arrivals?.poissonModel ?? profile.latency?.model;
    const result = evaluateSlo({ ...inputs, latencyModel });
    const pending = [...(review?.pending ?? [])];
    const conditions = [...(review?.conditions ?? [])];
    if (profile.arrivals?.meanProcessingMs && !measured) {
      conditions.push("実測した処理の順序に対して、到着間隔をポアソン過程で置き換えています。");
    }
    if (review && (inputs.arrivalRps !== profile.peakRps || inputs.serviceMs !== profile.service?.base)) {
      conditions.push("ピーク負荷または平均処理時間に画面で指定した値を使っています。");
    }
    const status = pending.length ? "pending" : conditions.length ? "conditional" : result.status;
    return { result, status, pending, conditions, arrivalMode: measured ? "measured" : "poisson" };
  }

  function evaluateProfile(raw, { arrivalMode, arrivalRps, workers, serviceMs, targetMs }) {
    const profile = readProfile(raw);
    const review = reviewProfile(raw, profile);
    const missingPeak = arrivalRps === undefined && profile.peakRps === null;
    const missingService = serviceMs === undefined && profile.service === null;
    if (missingPeak || missingService) {
      if (missingPeak) review.pending.push("想定ピーク負荷が未確認です。");
      if (missingService) review.pending.push("平均処理時間が未確認です。");
      return { result: null, status: "pending", pending: review.pending, conditions: review.conditions, arrivalMode: null };
    }
    const inputs = {
      arrivalRps: arrivalRps === undefined ? profile.peakRps : arrivalRps,
      serviceMs: serviceMs === undefined ? profile.service?.base : serviceMs,
      workers, targetMs,
    };
    return evaluateParsedProfile(profile, inputs, { arrivalMode, review });
  }

  function evaluateServiceRange(range, result) {
    if (!range || range.high <= range.low) return [];
    return ["low", "base", "high"].filter(id => range[id] > 0)
      .map(id => ({ id, result: evaluateSlo({ ...result, serviceMs: range[id] }) }));
  }

  function responseCurve(result) {
    if (result.latencyModel) return empirical.responseCurve(result);
    const { workers, serviceMs, capacityRps } = result;
    return Array.from({ length: 101 }, (_, index) => {
      const utilization = index / 100 * 0.9999;
      return {
        rps: capacityRps * utilization,
        p95Ms: responseP95(workers, utilization, serviceMs, queueAt(workers, utilization)),
      };
    });
  }

  const api = { PROFILE_VERSION, MAX_WORKERS, readProfile, reviewProfile, evaluateSlo, evaluate: evaluateSlo,
    evaluateProfile, evaluateParsedProfile, evaluateServiceRange, responseCurve };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).performance ??= {}).slo = api;
})();
