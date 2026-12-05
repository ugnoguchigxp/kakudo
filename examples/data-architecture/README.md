# データ配置・処理分担最適化（合成データ）

Workload Profile（データセット/クエリ単位）を入力に、データ配置と処理の実行先を決定し、構成候補 A–F を概算比較する軽量ドメインです。実DB接続、CDC/ETL の実処理、SQL 書き換え、クラウドリソース作成は対象外です。ソースコードの再解析は Workload Analysis、製品・SKU 選定は Cloud Resource Matching、初期構築・移行工数は Effort Estimation の担当であり、本ドメインでは重複実装しません。

## 使い方

`index.html` をブラウザで開きます（サーバー不要、`file://` でも動作）。画面は5部構成です。

1. データ・クエリ分類: データセットと SQL 処理の分類、現在の配置、推奨配置、配置理由、鮮度要求、未確認事項。
2. 構成図: Live DB / Lake / DWH / Mart の関係、正本と複製の区別、同期経路・容量・転送量・クエリ実行先。
3. 負荷分離の効果: 分離前後の Live DB 負荷（CPU・クエリ数・読取量）、同期による追加負荷、モンテカルロ結果。
4. Data Mart の損益分岐: 直接集計と事前集計の費用曲線と損益分岐クエリ数。
5. 選定マップ: 容量×分析頻度、鮮度×分析頻度、保持期間×増加量。各セルで実際に全候補を評価します（固定の色分けではありません）。

入力は、現実的な課題を模したダミーサンプル（成長した販売管理システム: 履歴400GBの肥大化と分析処理による業務圧迫。初期表示）と検証用シナリオ A–F の切替、プロファイル JSON の読み込み/貼り付け、Live 保持期間（7/30/90/180/365日/全期間）、同期方式、Cache 追加、モンテカルロ試行数（初期値10,000）とシードです。構成図は推奨構成に採用された基盤だけを表示するため、小規模シナリオ A では Live DB のみになります（それが判定結果です）。

## 入力契約

既存 Kakudo にテーブル別 Workload Profile スキーマは無かったため、本ドメインで入力契約を定義しました（[scenarios.js](scenarios.js) の `profile` が例）。主な項目は `datasets[{id, table, meaning, kind, records, bytesPerRecord, currentGB, dailyGrowthGB, updatePerDay, retentionDays, replicable, archivable, sensitivity}]`、`queries[{id, purpose, tables, operation, joins, groupBy, scanRecords, readGBPerExec, cpuSecPerExec, execPerDay, freshnessSec, consistency, preAggregatable, granularity, transactionDependent}]`、`martCandidates[{id, name, type, queries, storageGB, refreshPerDay, refreshCpuSec}]`、`uncertainty`（三角分布の倍率）、`liveCapacityCpuSecPerDay`、`budgetMonthly`、`assumptions`、`unknowns` です。

Workload Profile が DB 全体の QPS しか持っていない場合、存在しないテーブル別・クエリ別実測値は生成しません。不足情報は `freshnessSec: null` などの UNKNOWN として残し、鮮度未確認のクエリは移動を確定せず Live DB に残します。

## 数理モデル

- 分類: SQL 種別だけで決めません。書込みと、トランザクション依存または強整合が必要な読み取り（例: 在庫引当）は SELECT でも Live DB の最新状態を参照します。正本は常に Live DB で、履歴の「移動」（Live から削除）と「複製」を区別します。アーカイブ不可のデータは移動しません。
- Hard Constraint: 整合性、鮮度（同期遅延 `I + L`）、保存期間、正本の明確化、粒度（明細が必要なクエリを集計 Mart へ移さない）、必要テーブルの存在、機密・複製禁止。違反した構成は不適合として除外し、適合がなければ「適合構成なし（判断不能）」とします。
- 負荷: `D_live = D_oltp + D_remaining_analytics + D_new_sync`。分析を移した削減量だけでなく、同期が Live DB に与える追加負荷 `D_new_sync` も計上します。クエリあたり CPU 係数は実測値または変更可能な仮定です。
- Hot/Warm/Cold: `Hot = 日次増加量 × Live保持日数`、`Cold = 日次増加量 × 残り保存日数`（現有量を上限に配分）。現在の業務状態やアーカイブ不可データは別途 Live に保持します。
- Data Mart: `Direct = Q×C_direct`、`Mart = Q×C_read + F×C_refresh + 保存 + 運用`。損益分岐 `Q = (F×C_refresh + 追加費用) ÷ (C_direct − C_read)` で、厳密に有利になる最小の整数クエリ数を返します。通常の View は事前計算ではないため削減効果を与えません。複数候補は候補数12以下で全探索、それ以上で貪欲法とし、同じクエリの削減効果を二重計上しません。
- 同期: CDC/イベント/1分/5分/15分/1時間/日次を比較し、鮮度要求を満たす最小費用を選びます。
- 費用: 計算・保存・同期・転送・バックアップ・運用を分離した月額。単価は全て合成単価で、実製品の価格ではありません。固定容量型 DB の契約費は負荷が下がっても直ちに減らない前提で、負荷削減と費用削減を区別します。プラットフォーム固有の課金単位（クレジット等）を根拠なく vCPU へ換算しません。
- モンテカルロ: 利用者数・クエリ頻度・増加量・CPU需要・圧縮率・集計後容量相当・キャッシュヒット率・同期遅延を三角分布の共通試行とし、全構成に同じ試行を適用します。費用・Live負荷・容量の P50/P80/P90、鮮度達成率、予算超過確率、同時充足率を出力します。各コンポーネントの P90 を加算して総 P90 にはしません。達成率は SLA・可用性ではありません。シードと入力条件は画面に表示され再現可能です。
- 目的関数: `Total Cost = Storage + Compute + Sync + Network + Operation`。制約を満たす候補から最小費用を提示し、目的別（費用最小 / Live負荷最小 / 鮮度重視 / 単純さ / 将来の増加に備える）も表示します。

## Cloud Resource Matching との接続

評価結果から `splitWorkloads` がコンポーネント別の Workload Profile（CPU需要、クエリ数、読取/書込量、保存容量、スキャン量、転送量、同期間隔、鮮度要求、永続性、分布、仮定、未確認事項）を生成し、画面下部に表示します。移動した分析クエリは Live DB 側から除き、同期負荷を加えるため、二重計上はありません。具体的な製品・SKU・台数の選定は Cloud Resource Matching に渡します。

## 仮定台帳

[ledger.yaml](ledger.yaml) に容量・鮮度・単価・配置決定などの根拠を記録します。ブラウザ用コピーは生成物です。

```sh
.venv/bin/python examples/data-architecture/sync_ledger.py          # ledger-data.js を再生成
.venv/bin/python examples/data-architecture/sync_ledger.py --check  # 乖離の検出
```

## テスト

```sh
node examples/data-architecture/engine.test.cjs
```

手計算ケースを含みます。Data Mart 損益分岐（直接5単位/回、Mart参照0.25単位/回、更新24回/日×100単位、クエリ1,000回/日 → 直接5,000、Mart 2,650、削減47%、損益分岐506回/日）と、容量（1日100万件×1,000バイト×365日 = 365GB、全店舗100×カテゴリ100の日別集計×200バイト = 0.73GB、比500対1）です。

## 既存ドメインとの関係

| 既存ドメイン | 関係 |
|---|---|
| Workload Analysis | テーブル/クエリ別プロファイルの供給元。本ドメインは再解析しない |
| Cloud Resource Matching | 分離後のコンポーネント別プロファイルの受け手。SKU選定は委譲 |
| Effort Estimation | 初期構築・移行工数の受け手。本ドメインでは見積もらない |
| Semantic Integration | 業務上の意味の分類が必要な場合の接続先（本実装はルールベース分類） |
| 仮定台帳 | ledger.yaml で根拠・未確認事項を管理 |
| モンテカルロ | 三角分布・シード再現・分位計算の方式を踏襲（共通乱数を全構成で共有） |
