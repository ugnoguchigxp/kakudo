(() => {
  "use strict";

  const evidence = typeof module === "object" && module.exports ? require("../shared/workload-profile-evidence.js") : globalThis.WorkloadProfileEvidence;
  const { summarizeIntervals } = typeof module === "object" && module.exports
    ? require("../shared/arrival-intervals.js") : globalThis.KakudoArrivalIntervals;
  const empirical = typeof module === "object" && module.exports ? require("./empirical.js") : globalThis.EmpiricalSlo;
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
    const arrivalTrace = profile.simulation?.arrival_intervals?.intervals_ms;
    const arrivalSummary = summarizeIntervals(arrivalTrace);
    const latency = empirical.read(profile, arrivalSummary?.count);
    const arrivals = arrivalSummary ? { ...arrivalSummary,
      ...empirical.arrivalModels(latency?.model, arrivalTrace, arrivalSummary.meanMs, profile.simulation?.seed) } : null;
    if (latency?.model) {
      const base = latency.model.meanMs;
      // Keep the profile's scenario width while using the weighted measured mean as its representative value.
      service = service ? { low: base * (service.low / service.base), base, high: base * (service.high / service.base) } : { low: base, base, high: base };
    }
    const name = typeof profile.name === "string" ? profile.name.trim().slice(0, 160) : "";
    return { name, peakRps: peakRps ?? null, service, ...(latency ? { latency } : {}), ...(arrivals ? { arrivals } : {}) };
  }

  function reviewProfile(profile, parsed) {
    const review = evidence.read(profile);
    const recordedArrivals = profile.simulation?.arrival_intervals;
    if (recordedArrivals != null && !(parsed ? parsed.arrivals : summarizeIntervals(recordedArrivals.intervals_ms))) {
      review.conditions.push("実測到着間隔を読み取れないため、ポアソン到着で試算しています。");
    }
    const latency = parsed?.latency ?? empirical.read(profile);
    if (latency) {
      review.pending.push(...latency.pending);
      review.conditions.push(...latency.conditions);
      return review;
    }
    const mix = profile.simulation?.api_mix;
    const routeCount = Array.isArray(mix) && mix.every(route => nonnegative(route?.share)) ?
      mix.filter(({ share }) => share > 0).length : profile.api_count ?? 0;
    const operations = profile.simulation?.operations;
    const httpCount = Array.isArray(operations) ? operations.filter(item => item?.trigger === "http" && item.frequency?.high > 0).length : 0;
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

  function evaluate({ arrivalRps, workers, serviceMs, targetMs, latencyModel }) {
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

  const api = { PROFILE_VERSION, MAX_WORKERS, readProfile, reviewProfile, evaluate, responseCurve };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.PerformanceSlo = api;
})();
