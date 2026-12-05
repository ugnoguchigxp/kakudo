"use strict";

const { create } = require("./scenarios.js");

// Ground truth is used by the evaluator. The browser and diagnosis CLI do not load this module.
const truth = {
  s01: { causes: ["VPN_DOWN@gateway-a"], feasible: true },
  s02: { causes: ["DNS_FAILURE@dns"], feasible: true },
  s03: { causes: ["OOM_KILL@worker/tokyo"], feasible: true },
  s04: { causes: ["OOM_KILL@vm/tokyo"], feasible: true },
  s05: { causes: ["DB_CONNECTION_LIMIT@db"], feasible: true },
  s06: { causes: ["DB_LOCK_CONTENTION@orders-table"], feasible: true },
  s07: { causes: ["EXTERNAL_RATE_LIMIT@partner"], feasible: true },
  s08: { causes: ["CERT_EXPIRED@cert"], feasible: true },
  s09: { causes: ["DEPLOY_REGRESSION@service/tokyo"], feasible: true },
  s10: { causes: ["ROUTE_FAILURE@edge-router-a"], feasible: true },
  s11: { causes: ["TRANSACTION_ERROR@db"], feasible: false, held: ["order-1"] },
  s12: { causes: ["UNKNOWN_OTHER"], feasible: true, unknownExpected: true,
    replay: [...Array.from({ length: 30 }, (_, index) => "order-" + (961 + index)), "order-998", "order-999", "order-1000"],
    committed: [...Array.from({ length: 960 }, (_, index) => "order-" + (index + 1)),
      ...Array.from({ length: 7 }, (_, index) => "order-" + (991 + index))] },
  s13: { causes: ["EXTERNAL_API_DOWN@partner"], feasible: true },
  s14: { causes: ["DB_LOCK_CONTENTION@orders-table", "VPN_DOWN@gateway-a"], feasible: true },
  s15: { causes: ["APPLICATION_EXCEPTION@service/tokyo"], feasible: false, unknownExpected: true },
  s16: { causes: ["PROCESS_STOPPED@ops-monitor"], feasible: false },
  s17: { causes: ["FIREWALL_CONFIG@firewall-a"], feasible: false, unknownExpected: true },
  s18: { causes: ["UNKNOWN_OTHER"], feasible: false, unknownExpected: true },
};

function calibratedProbeCase() {
  const input = create("s17");
  const vpn = "VPN_DOWN@gateway-a", firewall = "FIREWALL_CONFIG@firewall-a";
  const route = "ROUTE_FAILURE@edge-router-a", unknown = "UNKNOWN_OTHER";
  const result = (abnormal) => ({ abnormal, normal: 0.99 - abnormal, inconclusive: 0.01 });
  input.probabilityModel = {
    basis: "識別調査の評価用に置いた合成の事前確率と尤度", exclusive: true, independentGroups: true,
    priors: { [vpn]: 0.25, [firewall]: 0.25, [route]: 0.25, [unknown]: 0.25 },
    probeOutcomes: {
      "vpnStatus@gateway-a": { [vpn]: result(0.97), [route]: result(0.97), [firewall]: result(0.02), [unknown]: result(0.02) },
      "firewallHistory@firewall-a": { [vpn]: result(0.02), [route]: result(0.02), [firewall]: result(0.97), [unknown]: result(0.02) },
    },
  };
  input.probeOverrides = { "vpnStatus@gateway-a": { reliability: 0.99 }, "firewallHistory@firewall-a": { reliability: 0.99 } };
  const results = {
    "cloudHealth@vm/tokyo": "normal", "utilization@vm/tokyo": "normal", "dnsLookup@dns": "normal", "apiResponse@partner": "normal",
    "vpnStatus@gateway-a": "normal", "firewallHistory@firewall-a": "abnormal",
  };
  return { input, truth: firewall, results, checklist: Object.keys(results) };
}

module.exports = { truth, calibratedProbeCase };
