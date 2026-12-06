"use strict";
globalThis.CloudProfile = {
  "name": "小規模Web API（Bun＋SQLite）",
  "source": "synthetic-demo",
  "runtime": "bun",
  "containerized": false,
  "needsResident": true,
  "needsPersistentLocalStorage": false,
  "needsGpu": false,
  "scheduledBatch": false,
  "longestExecutionSec": 1,
  "users": 100,
  "avgRps": 0.0380517503805175,
  "peakRps": 2,
  "monthlyRequests": 100000,
  "hoursPerMonth": 730,
  "cpuSecondsPerRequest": {
    "type": "triangular",
    "low": 0.00005,
    "base": 0.0002,
    "high": 0.001
  },
  "elapsedSecondsPerRequest": {
    "type": "triangular",
    "low": 0.0005,
    "base": 0.003,
    "high": 0.015
  },
  "memory": {
    "baseGB": 0.1,
    "perConcurrentGB": 0.005,
    "overheadGB": 0.05,
    "alreadyIncludesOverhead": false
  },
  "correlation": 0.6,
  "db": {
    "mode": "embedded",
    "engine": "sqlite",
    "qpsAtPeak": 2,
    "queriesPerRequest": 1,
    "readRatio": 0.9,
    "dataGB": 1,
    "complexity": "synthetic-indexed",
    "requiredIops": 8,
    "requiredMiBPerSecond": 0.03125,
    "ioUnitsPerStatement": 4,
    "capacityBasis": "disk-io-estimate"
  },
  "storageGB": 1,
  "egressGBPerMonth": 1,
  "interServiceGBPerMonth": 0,
  "assumptions": [
    "月10万件を20営業日・1日8時間に配分し、ピークは営業中の平均の10倍を切り上げて2件/秒",
    "CPU処理時間はBun＋SQLiteのローカル計測を参考に、HTTP処理や実行環境の差の余裕を加えた仮定",
    "1件につき主キーでの検索または更新を1回、4 KiB換算で1クエリあたり4 I/Oを想定",
    "外部向け通信は1件あたり10 kBで月1 GB"
  ],
  "basis": "Bun＋SQLiteのローカル計測を参考にした合成プロファイル。初期値の根拠はREADMEを参照"
}
;
