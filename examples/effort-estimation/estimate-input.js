(function (model, scenarios, wbs, history, retrieval, ledger, legacy) {
  "use strict";

  const { requireValue } = model;
  const defaultProject = "if";
  const defaultTeam = "optimized";
  const holidays = ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-11", "2027-02-11",
    "2027-02-23", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05"];

  function projectById(id) {
    const project = scenarios.projects.find(item => item.id === id);
    requireValue(project, "案件IDを確認してください。");
    return project;
  }

  function previewWbs(bundle, { project = defaultProject, vendorDelay = 0 } = {}) {
    return wbs.buildWbs(legacy.applyBundle(projectById(project), bundle), { ledger, vendorDelay });
  }

  function getInput(config = {}) {
    const preset = config.preset ? scenarios.presets.find(item => item.id === config.preset) : null;
    requireValue(!config.preset || preset, "プリセットIDを確認してください。");
    const baseProject = projectById(config.project ?? preset?.project ?? defaultProject);
    const team = config.team ?? preset?.team ?? defaultTeam;
    requireValue(Object.hasOwn(scenarios.teamModes, team), "人員構成を確認してください。");
    return legacy.prepareLegacyInput(config, {
      baseProject, ledger, team, presetSettings: preset?.settings, holidays, history, retrieval,
      smallTeamSkills: (config.bundle?.project?.people ?? baseProject.people) === scenarios.people
        ? scenarios.commonSkills : undefined,
    });
  }

  const api = { getInput, previewWbs, defaultProject, defaultTeam };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortEstimateInput = api;
})(
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios,
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/wbs.js") : globalThis.Kakudo.effort.wbs,
  typeof module === "object" && module.exports ? require("./history.js") : globalThis.EffortHistory,
  typeof module === "object" && module.exports ? require("./retrieval-data.js") : globalThis.effortRetrieval,
  typeof module === "object" && module.exports ? require("./ledger-data.js") : globalThis.effortLedger,
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/legacy-input.js") : globalThis.Kakudo.effort.legacyInput,
);
