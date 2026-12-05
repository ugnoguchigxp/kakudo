const polymerSchema = (() => {
  "use strict";

  const PROCESS_TYPES = {
    fdm: {
      id: "fdm",
      label: "FDM方式 3Dプリンター",
      implemented: true,
      description: "フィラメント溶融積層。スプール残量・パージ・サポート・タワー・プレート配置を直接計算します。",
      extensionParams: {
        plateWidthMm: 250,
        plateDepthMm: 250,
        nozzleDiameterMm: 0.4,
        residuePerBatchG: 4,
      },
    },
    sla: {
      id: "sla",
      label: "光造形方式 (SLA/MSLA) [拡張構造]",
      implemented: false,
      description: "液槽光重合。造形面積・バット残留レジン・洗浄アルコール損失・サポート除去を想定した拡張パラメータ構造です。",
      extensionParams: {
        vatCapacityG: 1200,
        vatResidueLossPct: 4.5,
        washSolventDragOutPct: 3.0,
        trayWidthMm: 218,
        trayDepthMm: 123,
      },
    },
    injection: {
      id: "injection",
      label: "射出成形 (Injection Molding) [拡張構造]",
      implemented: false,
      description: "金型多数個取り。スプル・ランナー再生率・シリンダーパージ・ショット重量を想定した拡張パラメータ構造です。",
      extensionParams: {
        cavityCount: 8,
        sprueRunnerPct: 18,
        barrelPurgeG: 320,
        cycleTimeSec: 28,
        regrindBlendLimitPct: 25,
      },
    },
  };

  const RESINS = {
    PLA: {
      id: "PLA",
      name: "PLA",
      tensileMPa: 58,
      modulusMPa: 3400,
      impactKJm2: 18,
      dimStability: 0.92,
      meltFlowIndex: 7.5,
      densityGcm3: 1.24,
      virginCostPerKg: 2800,
      maxRecycleGen: 3,
      nozzleTempC: 210,
      moistureSensitivity: "medium",
      maxSafeMoisturePct: 0.08,
    },
    PETG: {
      id: "PETG",
      name: "PETG",
      tensileMPa: 50,
      modulusMPa: 2100,
      impactKJm2: 32,
      dimStability: 0.88,
      meltFlowIndex: 6.2,
      densityGcm3: 1.27,
      virginCostPerKg: 3400,
      maxRecycleGen: 3,
      nozzleTempC: 240,
      moistureSensitivity: "high",
      maxSafeMoisturePct: 0.05,
    },
    ABS: {
      id: "ABS",
      name: "ABS",
      tensileMPa: 44,
      modulusMPa: 2300,
      impactKJm2: 38,
      dimStability: 0.84,
      meltFlowIndex: 5.0,
      densityGcm3: 1.04,
      virginCostPerKg: 3600,
      maxRecycleGen: 2,
      nozzleTempC: 255,
      moistureSensitivity: "high",
      maxSafeMoisturePct: 0.04,
    },
  };

  const COLORS = {
    white: { id: "white", label: "白", hex: "#f5f6f3", border: "#b8c4bd", lightness: 96 },
    natural: { id: "natural", label: "ナチュラル", hex: "#ece7d8", border: "#bfb79f", lightness: 90 },
    yellow: { id: "yellow", label: "黄", hex: "#e8be3a", border: "#b38c17", lightness: 78 },
    cyan: { id: "cyan", label: "シアン", hex: "#3895b8", border: "#226885", lightness: 56 },
    red: { id: "red", label: "赤", hex: "#c94943", border: "#8f2c27", lightness: 46 },
    blue: { id: "blue", label: "青", hex: "#2d5ea6", border: "#1b3f75", lightness: 38 },
    black: { id: "black", label: "黒", hex: "#252b28", border: "#101412", lightness: 12 },
  };

  const COLOR_ORDER = ["white", "natural", "yellow", "cyan", "red", "blue", "black"];

  function areResinsCompatible(resinA, resinB) {
    if (!resinA || !resinB) return false;
    return resinA === resinB;
  }

  function stateKey(resin, color) {
    return `${resin}:${color}`;
  }

  function parseStateKey(key) {
    const [resin, color] = String(key || "").split(":");
    return { resin: resin || "PLA", color: color || "white" };
  }

  function formatStateLabel(key) {
    const { resin, color } = parseStateKey(key);
    const c = COLORS[color];
    return `${resin} ${c ? c.label : color}`;
  }

  function createRng(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return function next() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function assertNonNegative(value, name) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      throw new RangeError(`${name} は 0 以上の有限値である必要があります (got ${value})`);
    }
    return n;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function round(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  return {
    PROCESS_TYPES,
    RESINS,
    COLORS,
    COLOR_ORDER,
    areResinsCompatible,
    stateKey,
    parseStateKey,
    formatStateLabel,
    createRng,
    assertNonNegative,
    clamp,
    round,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerSchema;
else globalThis.polymerSchema = polymerSchema;
