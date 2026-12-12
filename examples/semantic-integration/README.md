# 異種システム間の意味的マッピング・IF連携設計最適化シミュレーション

受注管理と倉庫管理の合成仕様から、項目の対応候補を作り、単位、タイムゾーン、コード体系、業務状態の違いを含めて連携案を比較するデモです。配送・請求を加えた例も収録しています。仮想実行はシミュレータ内の合成レコードを使い、意味検索は同梱のスナップショットで再現できます。[合成仕様](specs/) · [再現用スナップショット](benchmark/ruri-snapshot.json)

## 連携する項目を決める

[デモ](index.html)で「マッピング・類似度」を開きます。最初の受注→倉庫の例では、出庫数量の候補が81.14点と81.12点です。取得元、変換式、依存API、除外理由を比べられます。選択中の案で仮想実行すると、実際にその候補を使った送信値を表示します。

1. 「網羅性重視」「バランス」「精度重視」で、確信度の下限を90%、95%、99%に切り替えます。個別に変更できます。評点は候補生成時の評価です。確信度は別系列の正解例に基づき、同じ区分で5系列かつ100項目に満たない場合は未校正とします。同梱例では3方針とも自動選択は0件です。
2. 静的なHTMLでは事前計算結果を確認できます。ローカルアプリでは「この候補で再試算」で別の取得元を固定し、設計全体を再計算します。初期状態では確認待ちの仮置きを含みます。「自動選択・確認済みだけで計算」に切り替えると仮置きが外れます。
3. 保存後、回答者・回答・根拠を入力して選択中の候補を個別に承認します。同じ欄で取り消せます。承認で確信度は変わりません。「保存版を再読込」で前回の設計に戻れます。保存版の実行は案件・保存版・設計のIDと現行仕様を照合します。
4. 片方向のWMS v1を試す場合、倉庫の仮定に `WH-TOKYO-01` を指定すると2行の出庫数量は36個と12個です。WMS v2は仕様変更の影響確認用です。複数接続では中継構成の保存・仮想実行に対応し、直接・併用は比較のみです。
5. 質問票と対応表をCSV、提案書をMarkdown、保存版をJSONまたはYAMLで出力できます。「IF連携フロー・仮想実行」などの基準案と、項目比較欄の保存版は別々に表示します。

ローカルアプリの校正資料は環境変数 `KAKUDO_INTEGRATION_CALIBRATION` に指定したJSONファイルから読みます。形式は `kakudo.integration.Calibration.model_json_schema()` で確認できます。候補の `group` と生成器の版を合わせ、同じ連携先を重複集計しません。ファイルを指定しない場合は未校正です。中継構成では「方針と下限を全接続に適用」で案件の初期値を設定し、接続ごとに上書きできます。

「分納初回」では43個を出荷し、箱の端数7個と未出荷5個を区別します。「分納完了」では残り5個を別の伝票で出荷します。試験の対象範囲と未検証事項は[検証記録](../../spec/semantic-integration-validation/2026-12-13/README.md)を参照してください。

## アーキテクチャ構成

- **汎用エンジン (`src/kakudo/integration/`)**
  - `schema.py`: OpenAPI 3.1 / JSON Schema 2020-12 のローカル `$ref` 解決、ネスト・配列の JSON Path 平坦化、API/フィールド単位のセマンティックメタデータ管理
  - `retrieval.py`: 識別子正規化・編集距離・業務用語辞書・Okapi BM25・`cl-nagoya/ruri-v3-310m` / `ruri-v3-30m` Embedding・RRF統合・`cl-nagoya/ruri-v3-reranker-310m` Reranker によるハイブリッド検索（SQLiteキャッシュ付、未導入環境では擬似スコアを一切出力せず明示）
  - `dsl.py`: 型付き16演算（`Copy`, `Cast`, `Concat`, `Split`, `Arithmetic`, `Round`, `ConvertUnit`, `ConvertTimezone`, `EnumMap`, `Lookup`, `Conditional`, `Aggregate`, `ArrayMap`, `Default`, `Reject`, `Require`）の静的型推論と `Decimal` / `ZoneInfo` による決定論的実行器
  - `synthesis.py`: 14パターンの変換候補生成および構造化LLMプロポーザル連携（根拠のない固定値生成を禁止）
  - `optimizer.py`: OR-Tools `SimpleMinCostFlow` による1対1二部マッチング基準解と、CP-SAT による一般化制約最適化（必須充足・容量・API依存・排他・情報欠落・確認項目・安定性再最適化）
  - `review.py` で選択方針・校正・承認と差分を管理し、`contracts.py` で送受信する値を検査します。
  - `fitgap.py`: 9区分の Fit & Gap 分類、`kakudo.ledger.Ledger` 連携、および仮定変更時の部分再評価（incremental re-evaluation）
  - `planner.py`: API依存ハイパーグラフ上の後向き探索・A*/Dijkstra前向き探索・`graphlib` トポロジカルソート（循環検出付）、案A〜案E（直接連携／マスター参照／キャッシュ／事前同期／中間共通モデル）のパレート比較
  - `simulator.py`: 状態を持つ仮想ERP/WMS APIと12種類の異常系（必須欠落・未知商品・単位不明・タイムアウト・一時503リトライ・重複書込冪等性・陳腐化キャッシュ・仕様不一致等）および事後データ整合性検証
  - `verifier.py`: Z3 SMT ソルバーによる形式検証（単位保存・金額丸め許容・必須充足・境界・ゼロ除算不在・Enum閉包性・状態遷移安全性・可逆性）と反例出力（`PROVEN` / `COUNTEREXAMPLE` / `UNKNOWN` / `NOT_MODELED`）
  - `evolution.py`: API仕様変更（10種類の変更パターン）の影響分析と最小変更再最適化
  - `benchmark.py`: 10方式パイプライン比較とセマンティック文書テンプレートのアブレーション評価（正解データは探索から完全分離）
  - `exporter.py`: JSON / YAML / CSV / Markdown の成果物出力と、LLMなしでの決定論的再読込・再実行
  - `middleware.py`: 中間DB（Canonical Staging DB）・変換テーブル（IDクロスウォーク / コード変換 / 複合キールーティング / 単位・換算レート表）・Transactional Outbox カタログおよび候補生成
  - `topology.py`: 複数システム（A⇄B, C, D）横断の CP-SAT 同時最適化（API呼出 vs 既存/新設変換テーブル vs 中間DB共有の設備配置問題 + Z3最適性独立証明）および Direct Mesh / Canonical Hub+Outbox / Hybrid トポロジ比較
  - `hub_simulator.py`: SQLite 実テーブルを用いた中間DB・変換テーブル参照・Outbox ファンアウト・エコーループ抑止・DLQ退避と分散障害シナリオ実行器

OpenAPI の `allOf` では、同じ項目の必須指定、上下限や列挙値を共通して満たす条件を取り込みます。`oneOf`・`anyOf` など分岐条件を表現できない場合は、仕様ファイルと位置をエラーに表示します。対象操作の契約を具体的な分岐に絞ってから取り込んでください。

## シミュレーションシナリオ構成（大項目 × 小項目）

画面・データバンドルともに **3つの大項目シナリオ** × **6つの共通小項目タブ** で構成されています。

- **大項目シナリオ**:
  1. **① 片方向連携 (`unidirectional`: System A → System B)**: `ApexOrder ERP` → `NovaWMS` 単一IFのRuri検索・CP-SAT最適化・案A〜E比較・10方式ベンチマーク・12種仮想異常系
  2. **② 双方向連携 (`bidirectional`: System A ⇄ System B + 中間DB・変換表)**: 受注出庫指示(A→B)と出荷実績逆流(B→A)の往復連携。分納PCS端数保存・エコーループ抑止・共有変換表のZ3証明＋SQLite仮想実行
  3. **③ 4システム連携 (`four_system`: System A → B・C・D ファンアウト + 中間DB・変換表・Outbox)**: 受注情報(`System A ERP`)を `System B` (`NovaWMS`)・`System C` (`SwiftTMS` — 配送手配・`mw_tbl_carrier_service_map`・重量換算)・`System D` (`FinLedger BI & Billing` — `mw_tbl_gl_account_map` / `mw_tbl_tax_category_map`・売上仕訳計上) へ伝播する3系統ファンアウトについて、直接メッシュ(`A→B/C/D`)と正規化中間DB＋Outbox(`A→中間DB→B/C/D`)をCP-SATで対比最適化
- **共通小項目タブ**:
  `システム仕様・構成` / `マッピング・類似度` / `IF連携フロー・仮想実行` / `Z3検証・Fit & Gap` / `設計案・トポロジ比較` / `仕様変更・仮定台帳・出力`

## 実行方法

### 1. Ruri 実推論を含むシミュレーション・ベンチマーク・成果物生成

```sh
uv run --locked --extra ranking-eval python examples/semantic-integration/run_simulation.py \
  --ruri-embedding-model cl-nagoya/ruri-v3-30m --local-files-only
```

ローカルキャッシュにモデルがない場合は、`--local-files-only` を `--no-local-files-only` に替えて取得できます。

（Ruri スナップショットを再生して高速に実行する場合は `--use-snapshot` を指定します。）

### 2. 仮定台帳の検証・同期

```sh
.venv/bin/python -m kakudo ledger validate examples/semantic-integration/ledger.yaml
.venv/bin/python examples/semantic-integration/sync_ledger.py --check
```

### 3. ローカルブラウザデモの表示

画面で保存済みのシミュレーション結果を確認できます。ローカル版は他のデモと共通のコマンドで起動します。

```sh
uv run dev
```

再最適化と仮想実行の API も同じポートで使えます。`POST /api/reoptimize` と `POST /api/execute` に JSON を送る際は、`Origin` にサーバーと同じオリジン（既定は `http://127.0.0.1:4178`）を指定します。
