const crowdCtm = (() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const ctm = node ? require("../../src/kakudo/js/crowd/ctm.js") : globalThis.Kakudo.crowd.ctm;
  const { geometry } = node ? require("./network.js") : crowdNetwork;
  return { ...ctm, simulate: (settings, policy, options) => ctm.simulate(settings, policy, { geometry, ...options }) };
})();

if (typeof module === "object" && module.exports) module.exports = crowdCtm;
