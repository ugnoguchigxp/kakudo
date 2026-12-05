(() => {
  "use strict";

  const ID_BYTES = 16;
  const REGISTER_INDEX_BITS = 10;
  const REGISTER_COUNT = 2 ** REGISTER_INDEX_BITS;
  const SUFFIX_BITS = 64 - REGISTER_INDEX_BITS;
  const SUFFIX_SHIFT = BigInt(SUFFIX_BITS);
  const SUFFIX_MASK = (1n << SUFFIX_SHIFT) - 1n;
  const ALPHA = 0.7213 / (1 + 1.079 / REGISTER_COUNT);
  const DURATION_MS = 100_000;
  const PV_LIMIT = 300_000;
  const AUTO_INTERVENTION_MS = 50_000;
  const INTERVENTION_VIEWS = 100;
  const NATURAL_PV_LIMIT = PV_LIMIT - INTERVENTION_VIEWS;
  const VIEWS_PER_ID = 5;
  const FIRST_VIEW_MS = Math.ceil(DURATION_MS / NATURAL_PV_LIMIT);
  const EXAMPLE_INTERVAL_MS = 2_000;

  async function hashBrowserId(id) {
    const bytes = new DataView(new ArrayBuffer(ID_BYTES));
    bytes.setBigUint64(ID_BYTES - 8, BigInt(id));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return new DataView(digest).getBigUint64(0);
  }

  class HyperLogLog {
    registers = new Uint8Array(REGISTER_COUNT);

    addHash(hash, captureEstimate = false) {
      const index = Number(hash >> SUFFIX_SHIFT);
      const suffix = hash & SUFFIX_MASK;
      const rank = suffix === 0n ? SUFFIX_BITS + 1 : SUFFIX_BITS - suffix.toString(2).length + 1;
      const before = this.registers[index];
      const after = Math.max(before, rank);
      const estimateBefore = captureEstimate && after > before ? this.estimateDetails() : null;
      this.registers[index] = after;
      if (estimateBefore) {
        return { index, rank, before, after, estimateBefore, estimateAfter: this.estimateDetails() };
      }
      return { index, rank, before, after };
    }

    estimate() {
      return this.estimateDetails().value;
    }

    estimateDetails() {
      let inverseSum = 0;
      let emptyRegisters = 0;
      for (const rank of this.registers) {
        inverseSum += 2 ** -rank;
        if (rank === 0) emptyRegisters += 1;
      }

      const estimate = ALPHA * REGISTER_COUNT ** 2 / inverseSum;
      if (estimate <= 2.5 * REGISTER_COUNT && emptyRegisters > 0) {
        return {
          method: "linear", emptyRegisters, inverseSum,
          value: REGISTER_COUNT * Math.log(REGISTER_COUNT / emptyRegisters),
        };
      }
      return { method: "harmonic", emptyRegisters, inverseSum, value: estimate };
    }
  }

  class ViewAggregation {
    #ids = new Set();
    #sketch = new HyperLogLog();
    #pageViews = 0;

    get uniqueCount() {
      return this.#ids.size;
    }

    get registerValues() {
      return this.#sketch.registers.slice();
    }

    async addViews(batch, { captureUpdates = false, captureEstimate = false } = {}) {
      // Finish hashing the batch before updating any counters.
      const hashes = await Promise.all(batch.map(({ id }) => hashBrowserId(id)));
      const updates = captureUpdates ? [] : undefined;
      let captureNextEstimate = captureUpdates && captureEstimate;
      for (const [index, { id, views }] of batch.entries()) {
        this.#pageViews += views;
        this.#ids.add(id);
        const hash = hashes[index];
        const update = this.#sketch.addHash(hash, captureNextEstimate);
        if (update.estimateBefore) captureNextEstimate = false;
        updates?.push({ id, hash, ...update });
      }
      return updates;
    }

    snapshot() {
      const exact = this.uniqueCount;
      const estimated = Math.round(this.#sketch.estimate());
      const difference = estimated - exact;
      const exactBytes = exact * ID_BYTES;
      const hllBytes = this.#sketch.registers.byteLength;
      return {
        pageViews: this.#pageViews,
        exact,
        estimated,
        difference,
        relativeError: exact ? Math.abs(difference) / exact : null,
        exactBytes,
        hllBytes,
        reduction: exactBytes ? (exactBytes - hllBytes) / exactBytes : null,
      };
    }
  }

  class ViewPlayback {
    #aggregation = new ViewAggregation();
    #naturalViews = 0;
    #interventionTrace = null;
    #registerActivity = { newIds: 0, updatedRegisters: new Set(), example: null };
    #samples = [];

    constructor() {
      this.#record(0);
    }

    get samples() { return this.#samples; }
    get current() { return this.#samples.at(-1); }
    get interventionMs() { return this.#interventionTrace?.elapsedMs ?? null; }
    get interventionTrace() { return this.#interventionTrace; }
    get registerValues() { return this.#aggregation.registerValues; }
    get registerActivity() { return this.#registerActivity; }

    async advance(elapsedMs, requestedInterventionMs = null) {
      const previousMs = this.current.elapsedMs;
      const targetMs = Math.max(previousMs, Math.min(elapsedMs, DURATION_MS));
      const interventionMs = Math.max(previousMs, FIRST_VIEW_MS,
        Math.min(requestedInterventionMs ?? AUTO_INTERVENTION_MS, AUTO_INTERVENTION_MS));
      this.#registerActivity.newIds = 0;
      this.#registerActivity.updatedRegisters.clear();

      if (this.#interventionTrace === null && interventionMs <= targetMs) {
        await this.#advanceNaturalViews(interventionMs);
        const estimateBefore = this.current.estimated;
        const [update] = await this.#aggregation.addViews(
          [{ id: 0, views: INTERVENTION_VIEWS }], { captureUpdates: true },
        );
        this.#record(interventionMs);
        this.#interventionTrace = {
          ...update,
          elapsedMs: interventionMs,
          estimateBefore,
          estimateAfter: this.current.estimated,
        };
      }
      await this.#advanceNaturalViews(targetMs);
    }

    async #advanceNaturalViews(elapsedMs) {
      if (elapsedMs <= this.current.elapsedMs) return;
      const targetViews = Math.floor(NATURAL_PV_LIMIT * elapsedMs / DURATION_MS);
      const batch = [];
      for (let start = this.#naturalViews; start < targetViews;) {
        const id = Math.floor(start / VIEWS_PER_ID);
        const end = Math.min(targetViews, (id + 1) * VIEWS_PER_ID);
        batch.push({ id, views: end - start });
        start = end;
      }
      if (batch.length) {
        const activity = this.#registerActivity;
        const before = this.#aggregation.uniqueCount;
        const captureEstimate = !activity.example || elapsedMs - activity.example.elapsedMs >= EXAMPLE_INTERVAL_MS;
        const updates = await this.#aggregation.addViews(batch, { captureUpdates: true, captureEstimate });
        activity.newIds += this.#aggregation.uniqueCount - before;
        for (const update of updates) {
          if (update.after > update.before) activity.updatedRegisters.add(update.index);
          if (update.estimateBefore) activity.example = { ...update, elapsedMs };
        }
      }
      this.#naturalViews = targetViews;
      this.#record(elapsedMs);
    }

    #record(elapsedMs) {
      this.#samples.push({ elapsedMs, ...this.#aggregation.snapshot() });
    }
  }

  const engine = {
    ID_BYTES, REGISTER_COUNT, REGISTER_INDEX_BITS, SUFFIX_BITS, DURATION_MS, PV_LIMIT, AUTO_INTERVENTION_MS,
    INTERVENTION_VIEWS,
    HyperLogLog, ViewAggregation, ViewPlayback,
  };
  if (typeof module === "object" && module.exports) {
    module.exports = engine;
  } else {
    globalThis.HyperLogLogEngine = engine;
  }
})();
