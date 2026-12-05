"use strict";
globalThis.CloudProfile = {
  "name": "合成デモ: 小規模Web API",
  "source": "synthetic-demo",
  "runtime": "node",
  "containerized": true,
  "needsResident": false,
  "needsPersistentLocalStorage": false,
  "needsGpu": false,
  "scheduledBatch": false,
  "longestExecutionSec": 12,
  "users": 1000,
  "avgRps": 8,
  "peakRps": 40,
  "monthlyRequests": 20000000,
  "hoursPerMonth": 730,
  "cpuSecondsPerRequest": {
    "type": "triangular",
    "low": 0.02,
    "base": 0.05,
    "high": 0.12
  },
  "elapsedSecondsPerRequest": {
    "type": "triangular",
    "low": 0.08,
    "base": 0.2,
    "high": 0.5
  },
  "memory": {
    "baseGB": 0.3,
    "perConcurrentGB": 0.02,
    "overheadGB": 0.1,
    "alreadyIncludesOverhead": false
  },
  "correlation": 0.6,
  "db": {
    "engine": "postgres",
    "qpsAtPeak": 120,
    "queriesPerRequest": 3,
    "readRatio": 0.8,
    "dataGB": 50,
    "connections": 100,
    "complexity": "synthetic-indexed",
    "requiredIops": 1200
  },
  "storageGB": 200,
  "storageGrowthGBPerMonth": 10,
  "egressGBPerMonth": 500,
  "interServiceGBPerMonth": 2000,
  "retentionMonths": 12,
  "assumptions": [
    "CPU処理時間はWorkload Analysisの合成推定",
    "基礎メモリは利用者数に比例しない",
    "DB容量・QPS・IOPSは合成の比較条件"
  ],
  "unknowns": [],
  "coverage": 0.8,
  "basis": "合成Workload Profile（Workload Analysisドメインの出力を模したデモ）"
}
;
