const crowdOptimizer = (() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { geometry } = node ? require("./network.js") : crowdNetwork;
  const { createOptimizer } = node ? require("../../src/kakudo/js/crowd/optimizer.js") : globalThis.Kakudo.crowd.optimizer;
  const staggerSchedules = [
      { name: "緩やか時差 (0/10/14/4分)", staggerMin: { Z1: 0, Z2: 10, Z3: 14, Z4: 4 } },
      { name: "中央後発分散 (4/20/8/0分)", staggerMin: { Z1: 4, Z2: 20, Z3: 8, Z4: 0 } },
      { name: "段階ウェーブ (8/28/0/4分)", staggerMin: { Z1: 8, Z2: 28, Z3: 0, Z4: 4 } },
      { name: "容量整合ウェーブ (14/36/0/8分)", staggerMin: { Z1: 14, Z2: 36, Z3: 0, Z4: 8 } },
      { name: "強力分散ウェーブ (18/44/0/10分)", staggerMin: { Z1: 18, Z2: 44, Z3: 0, Z4: 10 } },
  ];

  const quickComposite = [
          { tag: "無", map: {} },
          { tag: "中", map: { Z1: 10, Z2: 28, Z3: 0, Z4: 6 } },
        ]
;
  const compositeLevels = [
          { tag: "無", map: {} },
          { tag: "弱", map: { Z1: 4, Z2: 14, Z3: 0, Z4: 3 } },
          { tag: "中", map: { Z1: 10, Z2: 28, Z3: 0, Z4: 6 } },
          { tag: "強", map: { Z1: 16, Z2: 40, Z3: 0, Z4: 8 } },
        ];
  function extraFindings(settings) {
    const findings = [];
    if ((settings.roadWidths?.BR_C ?? 6) >= 12) {
      findings.push(
        `拡幅によるボトルネック移動：中央桜橋を ${settings.roadWidths.BR_C}m に広げた条件では、橋通過後の下流（中央駅前通り・川瀬中央駅）に混雑が移りやすくなります。`
      );
    }

    return findings;
  }

  return createOptimizer(geometry, { staggerSchedules, quickStagger: [staggerSchedules[1], staggerSchedules[3]],
    compositeLevels, quickComposite, extraFindings });
})();

if (typeof module === "object" && module.exports) module.exports = crowdOptimizer;
