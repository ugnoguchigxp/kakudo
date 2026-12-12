(() => {
  "use strict";

  const REGISTER_INDEX_BITS = 10;
  const REGISTER_COUNT = 2 ** REGISTER_INDEX_BITS;
  const SUFFIX_BITS = 64 - REGISTER_INDEX_BITS;
  const SUFFIX_SHIFT = BigInt(SUFFIX_BITS);
  const SUFFIX_MASK = (1n << SUFFIX_SHIFT) - 1n;
  const ALPHA = 0.7213 / (1 + 1.079 / REGISTER_COUNT);
  const MAX_HASH = (1n << 64n) - 1n;

  class HyperLogLog {
    registers = new Uint8Array(REGISTER_COUNT);

    addHash(hash, captureEstimate = false) {
      if (typeof hash !== "bigint" || hash < 0n || hash > MAX_HASH) {
        throw new RangeError("hash must be an unsigned 64-bit bigint");
      }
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

  const api = { HyperLogLog, REGISTER_COUNT, REGISTER_INDEX_BITS, SUFFIX_BITS };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).statistics ??= {}).hyperloglog = api;
})();
