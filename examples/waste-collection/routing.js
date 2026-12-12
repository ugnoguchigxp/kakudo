const wasteRouting = (() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const town = node ? require("./town.js") : wasteTown;
  const sdk = node ? require("../../src/kakudo/js/collection/routing.js") : globalThis.Kakudo.collection.routing;
  const { DEPOT, DISTRICTS, GRID, SPOTS, settingsFor, excludedAt, buildTerrain } = town;

  function plan(overrides = {}) {
    const settings = settingsFor(overrides);
    return sdk.planCollection({
      depot: DEPOT, districts: DISTRICTS, grid: GRID, settings,
      terrain: buildTerrain(settings), depotClosed: excludedAt(DEPOT.x, DEPOT.y, settings),
      spots: SPOTS.map(spot => ({ ...spot, unavailable: excludedAt(spot.x, spot.y, settings) })),
    });
  }

  return { ...town, TRIALS: sdk.TRIALS, UNLOAD_TIME_MS: sdk.UNLOAD_TIME_MS, plan };
})();

if (typeof module === "object" && module.exports) module.exports = wasteRouting;
