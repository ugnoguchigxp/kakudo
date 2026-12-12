(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/quality/causal.js") : globalThis.Kakudo.quality.causal;
  const nodes = {
    factory: { label: "工場", x: 0.09, y: 0.18 },
    difficulty: { label: "製品難易度", x: 0.09, y: 0.68 },
    equipment: { label: "製造設備", x: 0.30, y: 0.30 },
    volume: { label: "生産数量／負荷", x: 0.30, y: 0.72 },
    action: { label: "品質改善施策", x: 0.53, y: 0.29 },
    unstable: { label: "工程不安定", x: 0.75, y: 0.14 },
    outcome: { label: "不良発生", x: 0.91, y: 0.46 },
    inspection: { label: "重点検査", x: 0.75, y: 0.73 },
    shock: { label: "未記録の工程異常", x: 0.50, y: 0.92 },
  };
  const api = { ...core, nodes };
  if (node) module.exports = api;
  else globalThis.qualityCausal = api;
})();
