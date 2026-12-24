# Kakudo SDK

仮定台帳、設計比較、制約診断、費用対効果の計算を Python から呼び出せます。Python 3.11 以上で、Kakudo の wheel またはチェックアウトをインストールします。

```sh
python -m pip install /path/to/kakudo-0.1.0-py3-none-any.whl
```

## 案を比べる

[注文と出荷の入力](../examples/order-shipping)から `comparison.json`、`ledger.yaml`、`confirmed-addresses.schema.json`、`shipment.schema.json` を同じフォルダに置きます。

```python
from kakudo.sdk import evaluate_design, load_design

inputs = load_design("comparison.json")
result = evaluate_design(inputs)
print(result.adoption, result.solve_status)
assert result.comparison is not None
print(result.comparison.comparison.rankings["typical"])
shared_report = result.to_dict(shared=True)
```

入力をすでにメモリに持つ場合は `DesignInput.from_bytes(design, files, case_id=None)` を使います。`design` は設計 JSON のバイト列、`files` は設計から参照する論理ファイル名と台帳・仕様ファイルのバイト列の対応です。SDKは参照する名前をこの対応から解決します。

```python
from pathlib import Path
from kakudo.sdk import DesignInput, evaluate_design

files = {
    name: Path(name).read_bytes()
    for name in ("ledger.yaml", "confirmed-addresses.schema.json", "shipment.schema.json")
}
inputs = DesignInput.from_bytes(Path("comparison.json").read_bytes(), files)
report = evaluate_design(inputs).to_dict()
```

## 実測を反映する

調査結果のファイルを `MeasurementDraft.model_validate_json` で検証し、`record_measurement` に渡します。既存の見積と単位が一致することを確認した上で、新しい台帳を返します。

```python
from pathlib import Path
from kakudo.sdk import MeasurementDraft, evaluate_design, reassess, record_measurement

draft = MeasurementDraft.model_validate_json(Path("E-007-measurement.json").read_bytes())
updated = record_measurement(inputs.ledger, draft)
print([review.decision_id for review in reassess(updated)])
updated_result = evaluate_design(inputs.with_ledger(updated))
```

[YAML の台帳](guide.md#仮定台帳)は `load_ledger(path)` または `parse_ledger(text)` で読めます。制約は `load_constraint_problem(path)` で読み、`diagnose_constraints(problem, ledger=ledger)` で衝突と修正候補を確認します。`ledger` は参照を検証する場合に指定します。

## 費用対効果を計算する

```python
from pathlib import Path
from kakudo.sdk import BenefitAssumptions, calculate_benefit

assumptions = BenefitAssumptions.model_validate_json(Path("benefit-assumptions.json").read_bytes())
assert result.comparison is not None
benefit = calculate_benefit(result.comparison, assumptions)
print(benefit.status, benefit.scenarios.get("typical"))
```

[CLI とブラウザの手順](guide.md#意思決定の費用対効果)に、基準案と追加費用を指定する例があります。

## API の契約

公開名は `kakudo.sdk` から読み込みます。`DesignResult.to_dict()` は CLI の JSON と同じ形式で、`shared=True` を指定するとサンプルの値を検査件数に置き換えます。呼出側でファイル出力、記録への保存および利用者への表示を行います。

- ファイル読込には `OSError`、設計や台帳の検証には `ValueError`（Pydantic の `ValidationError` を含む）や `yaml.YAMLError` が発生します。
- 解なし・時間切れ・採用保留はレポートの状態で確認できます。制約診断でソルバーの判定が食い違った場合は `SolverDisagreement` が発生します。
- 初版で設計比較、台帳、制約診断、費用対効果を公開しました。公開 API の破壊的変更には移行例と廃止予定を案内します。

## デモで使うドメイン別 SDK

Python のパッケージには、各分野の Python モジュール、JavaScript の `kakudo/js/`、表計算の TypeScript ソース `kakudo/ts/workbook/` が入っています。JavaScript と TypeScript のフォルダーは別のプロジェクトにコピーして使えます。インストール先は次のコマンドで確認できます。

```sh
python -c 'from importlib.resources import files; print(files("kakudo"))'
```

### Python から使う

例では、利用者が持つ教師データと問い合わせを渡します。文字列方式は NumPy を使い、追加のモデルを取得しません。ベクトルを使う場合は、正規化済みのベクトルを作る関数を `embedder=` に渡します。`hybrid` にはさらに SciPy と scikit-learn が必要です。

```python
from kakudo.classification import classify_inquiries

references = [
    {"id": "billing-1", "text": "請求書を再発行したい", "label": "請求"},
    {"id": "shipping-1", "text": "配送状況を確認したい", "label": "配送"},
]
result = classify_inquiries(references, [{"id": "request-1", "text": "配送状況を確認したい"}])
assert result[0]["label"] == "配送"
```

| 機能 | Python の入口 |
| --- | --- |
| 仮定台帳 | `kakudo.ledger.effective_estimates` で、改訂・実測を反映した Decimal の範囲と出典を取得 |
| プロジェクト価値評価 | `kakudo.project_value.service.evaluate`、`improvements` に対象・評価軸・評価器を渡す |
| 異種システム連携 | `kakudo.integration` の `CandidateSynthesizer`、`optimize_mapping_cpsat`、`compile_integration_flow` で仕様と候補を評価 |
| テスト集合の最適化 | `kakudo.test_optimization.planning.plan_project` で対象プロジェクトと予算から計画を作る。TypeScript の構文解析には `KAKUDO_TYPESCRIPT_MODULE` で信頼できるコンパイラーを指定できる |
| 負荷推定の静的解析 | `kakudo.workload.inspect_python` でソース文字列を解析。フォルダーは `inspect_project` と `scan_project` を使用 |
| 工程の渋滞周期 | `kakudo.workflow_periodicity.analysis.detect_period` に連続する1分値を渡し、`diagnose_cycle` で原因を分析 |
| 工場間輸送・空容器回収 | `kakudo.manufacturing_logistics.planner.plan` に `models.Scenario` を渡し、`verification.verify_result` で検証 |
| 樹脂製造 | `kakudo.polymer` の `solve_sequence_cpsat`、`solve_blend_lp`、`solve_spool_mip` |
| 取引照合 | `kakudo.reconciliation.intake.prepare`・`prepare_api` と `report.preflight`・`reconcile`。ファイルのバイト列か構造化した入出庫データを渡す |
| 教室の冷房 | `kakudo.cooling.run_simulation(Scenario(...))`。外気温は15分刻みの97値、熱負荷は15分区間ごとの96値で指定可能。依存は NumPy、SciPy、PyTorch |
| 表データ予測 | `kakudo.tabular_prediction.evaluate.evaluate` に表と `PredictionSettings` を渡す。予測機能には `prediction` の追加依存が必要 |
| 問い合わせ分類 | `kakudo.classification.classify_inquiries` に教師例と問い合わせ、必要な場合は埋め込み関数を渡す |

#### 異種システムの連携項目を評価する

`kakudo.integration.select_review` に連携先の項目一覧、`CandidateSynthesizer` の候補、API ID別の仕様、`SelectionPolicy(mode="precision")` を順に渡すと、最適化結果と項目別のレビュー結果を返します。`preview=False` で自動選択と確認済みの項目だけを使います。校正実績を渡す場合は `calibration` と評価対象の系列名 `family` を指定します。同じ系列の実績は除外します。`review["fields"]` の候補ごとに評点、確信度、除外理由、式を確認できます。

[同梱の片方向設計](../examples/semantic-integration/artifacts/integration-design.json)をリポジトリのルートから再生する例です。JSONとYAMLに対応しています。仮想実行の成功と採用判定は別に確認します。

```python
from pathlib import Path
from kakudo.integration import VirtualSystemA, VirtualSystemB, load_and_execute_bundle

run = load_and_execute_bundle(
    Path("examples/semantic-integration/artifacts/integration-design.json"),
    VirtualSystemA(), VirtualSystemB(), "ORD-2026-0001",
    accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
)
assert run.success and run.transformed_payload["total_quantity_pcs"] == 48
print(run.design_id, run.run_id, run.field_trace)
```

複数接続では `optimize_topology_cpsat` に `policy` と `link_policies` を渡せます。中継構成を `MultiSystemOrchestrator(catalog, design=plan)` に指定して実行します。画面で保存した双方向・4システムの中継案は `execute_network_bundle(path, systems, catalog)` で再生します。`systems` はシステムID別の仕様で、双方向では `load_middleware_catalog(path, scope="bidirectional")` を使います。参照表や仕様が変わると再評価が必要です。[操作例と対象範囲](../examples/semantic-integration/README.md)

### JavaScript から使う

`kakudo/js/` 一式を `kakudo-js/` に置いた場合の例です。Node.js では CommonJS の `require` で呼べます。

```js
const { evaluateSlo } = require("./kakudo-js/performance/slo.js")
const result = evaluateSlo({ arrivalRps: 30, workers: 2, serviceMs: 40, targetMs: 300 })
console.log(result.status, result.p95Ms) // within, 177.336...
```

負荷プロファイルを使う場合は `evaluateProfile(profile, { workers, targetMs })` で、待ち行列モデルの結果と、計測範囲や欠測に基づく保留・条件付きを得られます。必要な負荷や処理時間がない場合、`status` は `pending`、`result` は `null` になります。

倉庫（`warehouse/`）と運転席の死角（`visibility/`）の JavaScript は、`kakudo/ts/` の同じ名前のフォルダーの TypeScript から生成しています。呼び出し方はほかの分野と同じで、使うときに Bun やビルドは要りません。公開した関数は読み取り専用で、別の関数に差し替えられません。倉庫の型は `types.ts` から読み込みます。死角の型は、計算と同じファイルから読み込みます。

```ts
import type { Scenario, SimulationResult, Trip } from "./kakudo-ts/warehouse/types"
```

型は、条件 `Scenario`、結果 `SimulationResult`、便 `Trip`、移動 `Move`、通路の1区間 `Leg`、通路待ち `Wait`、作業台の訪問 `Visit`、記録時点の状態 `Snapshot` などを公開しています。計算を直すときの作り直し方は [CONTRIBUTING.md](../CONTRIBUTING.md) にあります。

ブラウザーでは対応するファイルと依存先を通常の `script` で読み込みます。SLO の例では `statistics/probability.js`、`workload/evidence.js`、`workload/arrival-intervals.js`、`performance/empirical.js`、`performance/slo.js` の順です。読み込み後は `globalThis.Kakudo.performance.slo.evaluateSlo` を使います。

| 機能 | `kakudo/js/` からのパスと主な入力 |
| --- | --- |
| 確率・統計、ユニーク件数 | `statistics/probability.js` の `randomGenerator`、`quantile` と `statistics/hyperloglog.js` の `HyperLogLog`。`addHash` には符号なし64ビットの `bigint` を渡す |
| 品質分析・配分 | `quality/analysis.js` の `aggregate`・`compare`・`kitagawa`。`quality/planning.js` の `monthPlan`・`evaluate` は工場、製品、件数、能力を使用。`quality/optimizer.js` の `createOptimizer` は HiGHS の実行環境を受け取る |
| 倉庫ピッキング | `warehouse/engine.js` の `simulate(scenario, policy)` と `snapshotAt`。地点・接続、棚、在庫、注文、搬送機、秒単位の作業条件を指定 |
| 倉庫の再生 | `warehouse/replay.js` の `prepareReplay(scenario, result)` と `sceneAt(replay, time)`。`simulate` の結果と時刻から、搬送機と棚の場所（m）を返す |
| 運転席の死角（試作） | `visibility/` の `createSite`、`roadPose`、`createObserver`、`floorView`、`personView`。通路幅、棚の荷、座席の高さ、積荷の高さを指定し、運転席から見えない場所を返す |
| フェルミ推定 | `estimation/fermi.js` の `compile`・`evaluate` で、単位を持つ入力と計算式を評価 |
| 調査計画 | `information-value/plan.js` の `draftsFromComparison`、`analyze`、`recordObservation`、`measurementDraft`。費用単位を揃え、事前確率と調査候補を明示する |
| 開発見積もり | `effort/system-estimate.js` の `estimate`、`updateAnswer`、`compareInvestment`。`previewUsage(bundle, answers)` で[用途別の呼び出し数・費用](../examples/effort-estimation/README.md#開発aiのトークンを比較する)を比較する。`effort/system-record.js` の `verify`、`rebase`、`summary` で保存版の照合・再分解・円と人時とAI使用量の要約を行う。[入出力例](../examples/effort-estimation/README.md#sdkmcprfp提案)。従来の人日モデルは `effort/legacy-input.js` で案件・人員・台帳を渡し、`effort/simulation.js` で計算 |
| 負荷推定と実測 | `workload/simulation.js` の `simulate` と `workload/measurements.js`。解析結果、試算条件、計測記録を `kakudo.workload-profile.v1` にまとめる |
| クラウド構成・データ配置 | `cloud/engine.js` の `assessSizing` に負荷とカタログを渡す。`data-architecture/engine.js` の `evaluateCell` は `datasets`・`queries` と `PRICE_FIELDS` の単価を受け取る |
| バッチ計画 | `batch/analysis.js` の `evaluate`・`steps`。拠点、暦、ジョブ、共有容量と `{ catalog, ledger }` を指定。`steps` は途中経過を返す |
| 障害診断・復旧 | `incident/engine.js` の `evaluate`。構成、観測、評価時点を渡す。復旧時間の試算には時間の根拠、構成比較にはバッチ計画とカタログを指定 |
| 生産ライン・公差 | `production-line/engine.js` の `createProductionLine` に工程、炉、要員、時刻を渡す。`tolerance/engine.js` の `worstCase`・`rss`・`assemble` を使って公差を評価 |
| 集団検査 | `group-testing/config.js` の `normalizeSettings` で、検査条件・機材・作業の仮定を確認し、`group-testing/optimization.js` の `createStudy` で選定と検証を実行 |
| 実験計画 | `experiment/factors.js` で水準から候補を作り、`experiment/engine.js` の `createEngine` に観測・採点・制約判定を渡す。`experiment/measurements.js` で因子値と単位を照合し、実測を読み込める |
| 樹脂歩留まり・コンテナ積付け | `polymer/planner.js` の `evaluateIntegratedPlan` に設備、資材、需要を渡す。`shipping/planner.js` の `planShipment`・`verifyShipment` は貨物、在庫、輸送条件を使用 |
| 工場人員計画 | `staffing/model.js` の `evaluateModels` に勤務実績を渡し、`staffing/optimizer.js` の `optimizeSchedule` にシフト条件、処理能力と単価を指定 |
| ごみ収集 | `collection/routing.js` の `planCollection`。拠点と収集地点、地区、道路の所要時間・距離、車両容量、1世帯の排出量を指定 |
| 山岳捜索の合成シミュレーション | `search/planner.js` の `allocate`・`compare` と `search/simulation.js`。地形と観測条件を持つモデルを渡す |
| 災害時の資源配分の合成シミュレーション | `disaster/simulation.js` の `createSimulation` に工程と資源条件、制約検証と最適化の関数を渡す |
| 群集流動の合成シミュレーション | `crowd/ctm.js` の `simulate` に `geometry` または `customGraph` と流入条件を指定。同じ形状で施策を比べる場合は `crowd/optimizer.js` の `createOptimizer` |
| 質問による候補の絞り込み | `identification/engine.js` の `evaluate` に属性、候補、回答履歴を渡す |

### 表計算を単独で使う

`kakudo/ts/workbook/` に表計算の実装とビルド設定があります。独立した CommonJS のフォルダーにコピーし、TypeScript 5.9 で `tsc --project /path/to/workbook --outDir /path/to/output` を実行します。出力の `index.js` から `buildWorkbookState`、`updateWorkbookCell`、`getSheetRows` を呼べます。`PREDICT` は計算に必要な入力を返すため、アプリケーション側で予測を実行し、`applyPredictResult` で結果を渡します。

乱数や時刻を固定する場合は、ワークブックの作成時に `{ random, now }` を渡します。React と API 接続はデモのアプリケーションにあります。

実装の対応と検証手順は、各ドメインの実装計画に記載しています。 [ドメイン別 SDK 化の計画](../spec/domain-sdk-implementation-plan.md)
