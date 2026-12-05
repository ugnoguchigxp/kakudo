"use strict";

function loadFixture() {
  const start = "2026-03-09T00:00:00Z", end = "2026-03-09T00:30:00Z";
  const input = {
    name: "手計算ケース", source: "synthetic", start, end, trials: 0,
    sites: [{ id: "a", timeZone: "UTC", region: "Asia", environment: "a", service: null }],
    architecture: { osMemoryGb: 0, maxReplicas: 4, targetCpuUtilization: 0.7, workersPerVm: 16,
      onDemand: { startupSeconds: 0 },
      regions: { Asia: "ap-northeast-1" },
      costs: { storageGb: 0, dbMonthly: 0, egressGbPerMonth: 0, monitoringMonthly: 0, licenseMonthly: 0,
        operationsPerPoolMonthly: 0, interRegionUsdPerGb: 0, stoppedStorageGb: 0 } },
    profile: { runtime: "python" },
  };
  function job(id, overrides = {}) {
    return { id, siteId: "a", cpu: 1, memoryGb: 0.5, durationSeconds: 120, deadlineSeconds: 900, latestStartSeconds: 450,
      schedule: { kind: "elapsed", periodSeconds: 900, anchor: start }, ...overrides };
  }
  const price = (amount) => ({ amount, unit: "USD/hour", status: "synthetic", checkedOn: "2026-12-05" });
  const entries = [4, 8, 16].map((vcpu) => ({ vcpu, perfFactor: 1, memoryGB: 64, sku: vcpu + "vCPU",
    kind: "vm", provider: "AWS", region: "ap-northeast-1", maxReplicas: 4, price: price(vcpu * 0.06) }));
  entries.push({ kind: "storage", provider: "AWS", region: "ap-northeast-1", price: price(0.02) });
  const catalog = { entries, currency: "USD", sharedCosts: { loadBalancerMonthly: price(0), egressPerGB: price(0) } };
  return { input, job, catalog };
}

module.exports = { loadFixture };
