"use strict";

const { integrationMigration } = require("./scenarios.js");

function migrationWithExtraStudies(signal = 0) {
  const plan = integrationMigration();
  const original = plan.studies[0];
  const extra = Array.from({ length: 97 }, (_, index) => ({
    ...original, id: `extra-${index}`, group: `extra-${index}`, title: `追加調査 ${index + 1}`,
    cost: 1, days: 1, basis: "100件の探索を検証するための合成確率。",
    likelihoods: original.likelihoods.map(([positive]) => {
      const probability = positive > 0.5 ? 0.5 + signal : 0.5 - signal;
      return [probability, 1 - probability];
    }),
  }));
  return { ...plan, studies: [...plan.studies, ...extra] };
}

module.exports = { migrationWithExtraStudies };
