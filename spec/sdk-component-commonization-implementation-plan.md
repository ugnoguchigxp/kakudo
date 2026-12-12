# SDK 共通部品化の実装計画書

2026年12月13日作成。実装は未着手。ドメイン別 SDK を導入したコミット `9e59816` のコードを基準にする。 [各ドメインの SDK 化](domain-sdk-implementation-plan.md) ／ [実装計画の一覧](README.md)

## 目的と範囲

SDK の6件の重複から、同じ規則を実行する処理を小さな部品にまとめる。各ドメインは入力の変換、既定値、採否、結果の組み立てを担当し、共通部品には計算に必要な値だけを渡す。既存の公開名、データ形式、計算結果、例外、出力順を移行前後で照合する。

変更範囲は表の SDK 実装と、その読み込み・配信・動作確認に必要なデモ、設定、テスト。部品の追加と呼び出し元の切り替えを同じ差分に入れ、各件を個別にレビューして検証できるようにする。先に対象の既存テストを実行し、同じ依存バージョン・入力・乱数条件で比較できる結果を採る。

## 実装順

共通部品のパスは `src/kakudo/` からの相対パス。

| 順 | 対象 | 共通部品 | 各ドメインが渡すもの |
| --- | --- | --- | --- |
| 1 | 乱数・分布 | 既存の `js/statistics/probability.js` | 変換済みのシード、分布の値、整列済みの標本 |
| 2 | コンテナ積付けの形状判定 | `js/shipping/geometry.js` | 座標と寸法、判定する荷物・固定具 |
| 3 | 群集流動の最短経路 | `js/crowd/routing.js` | 道路網、到着拠点、待ち時間、リンクの所要時間 |
| 4 | 表計算のセル範囲 | `ts/workbook/range-address.ts` | A1 形式の参照。依存セルと値の取得は既存の処理が担当 |
| 5 | 制約診断のグループ化 | `constraint_repair/components.py` | 項目の入力順と、項目ごとに共有するキー |
| 6 | HiGHS の初期化 | `js/optimization/highs.js` | 圧縮済みの WASM と初期化関数を用意する処理 |

段階1の正規乱数から着手する。既存部品を呼ぶだけで切り替えられ、シード `0`、`1`、`20261213` で各40回の出力が一致することを確認済み。次に、形状・経路・セル範囲・制約の処理を各ドメイン内で切り出す。最後に、ブラウザーと Node.js の Worker に影響する HiGHS を移す。

## 1　乱数・分布

共通の `randomGenerator`、`makeNormal`、`triangular`、`quantile` を使う。実験計画の `makeGaussian` を既存名で `makeNormal` に委譲したあと、6分野の Mulberry32 の本体を `randomGenerator` に寄せる。各入口は表の変換結果を渡す。 [確率計算](../src/kakudo/js/statistics/probability.js) ／ [実験計画の数値処理](../src/kakudo/js/experiment/math.js)

| 呼び出し元 | 共通部品に渡すシード | シード `0` の扱い |
| --- | --- | --- |
| クラウド構成・データ配置 | `(seed >>> 0) \|\| 1` | 1 で開始 |
| 実験計画・公差解析 | `seed >>> 0` | 0 で開始 |
| 群集流動・樹脂歩留まり | `(Number(seed) \|\| 1) >>> 0` | 1 で開始 |

クラウド構成とデータ配置の三角分布は、下限・代表値・上限と累積確率を `triangular` に渡す。スカラー値をそのまま返す処理と、データ配置が `null`・`undefined` を倍率1として扱う処理は各入口で行う。データ配置の分位点は `percentiles` が整列し、P50・P80・P90 を共通の `quantile` で求める。空配列は現行どおり3項目とも `null` とする。 [クラウド構成](../src/kakudo/js/cloud/engine.js) ／ [データ配置](../src/kakudo/js/data-architecture/engine.js)

- **変更箇所**　`experiment/math.js`、`cloud/engine.js`、`data-architecture/engine.js` と、公差解析・群集流動・樹脂歩留まりの乱数入口を切り替える。データ配置・群集流動・樹脂歩留まりの `index.html` では `probability.js` を先に読み込む。 [公差解析](../src/kakudo/js/tolerance/engine.js) ／ [群集流動](../src/kakudo/js/crowd/ctm.js) ／ [樹脂歩留まり](../src/kakudo/js/polymer/schema.js)
- **検証**　シード `0`、`2 ** 32`、負数、未指定などで乱数列を厳密に照合する。`0` で始めたときの第1値は `0.26642920868471265`、`1` では `0.6270739405881613`。正規乱数は予備値を返す回も比較し、三角分布の端点・一定値・欠測と、空の分位点を確認する。各分野の試行結果を同じシードと試行数で照合する。 [確率のテスト](../examples/shared/probability.test.cjs) ／ [SDK のテスト](../tests/sdk/domain-sdk.test.cjs)

## 2　コンテナ積付けの形状判定

`geometry.js` に `overlaps2d(a, b)`、`overlaps3d(a, b)`、`contains2d(outer, inner)` を置く。積付けの空き領域・荷物同士の検証、グループ固定の区画・ベルトの検証、個別固定の障害物判定を切り替える。ミリメートル単位の比較は現行の式を使い、辺・面の接触を重なりから外し、ぴったり収まる矩形は包含とする。積付け順、支持荷重、固定具の選定は各呼び出し元が担当する。 [積付け](../src/kakudo/js/shipping/packing.js) ／ [グループ固定](../src/kakudo/js/shipping/group-securing.js) ／ [個別固定](../src/kakudo/js/shipping/securing.js)

- **変更箇所**　SDK の上記3ファイルと新規の `geometry.js`、デモの読み込み順と静的配信のリスト。 [コンテナ積付けデモ](../examples/container-shipping/index.html)
- **検証**　ぴったり収まる荷物、辺や面での接触、平面上で交差して高さが離れる場合、3次元の干渉を照合する。既存シナリオで配置・支持・固定の成立、検証結果、積付けと固定具の位置が一致する。 [積付けのテスト](../examples/container-shipping/packing.test.cjs) ／ [固定具のテスト](../examples/container-shipping/securing.test.cjs) ／ [出荷計画のテスト](../examples/container-shipping/planner.test.cjs)

## 3　群集流動の最短経路

`routing.js` に、拠点から道路を逆向きにたどって各地点の最短所要時間を求める `distancesToHub(nodeList, nodes, hubId, initialCost, linkCost)` を置く。初期経路は拠点での待ち時間を0秒として自由流の所要時間を渡し、混雑時の再計算は拠点の待ち時間と混雑を反映した道路の所要時間を渡す。閉鎖リンクを除外し、到達不能を `Infinity` で表し、同じ所要時間なら地点一覧で先にある候補を処理する。次の道路を選ぶ条件、混雑時に所要時間が必ず減る方向へ進む条件、候補の並び順は各入口で適用する。 [初期経路](../src/kakudo/js/crowd/network.js) ／ [混雑時の再計算](../src/kakudo/js/crowd/ctm.js)

- **変更箇所**　`network.js`、`ctm.js`、新規の `routing.js`、デモの読み込み順と静的配信のリスト。 [群集流動デモ](../examples/crowd-flow/index.html)
- **検証**　小さな道路網で、所要時間が同じ経路が複数ある場合、閉鎖で到達不能になる場合、待ち時間の差が拠点別の所要時間に反映される場合を照合する。同じグラフとシードで経路候補・流量・完了状態を比較し、人数の収支と閉鎖道路への流入ゼロも確認する。 [群集流動のテスト](../examples/crowd-flow/crowd-flow.test.cjs)

## 4　表計算のセル範囲

`range-address.ts` に `parseA1Range(reference)` を置く。既存の `parseA1Address` で始点と終点を読み、単一セルも含めて0始まりの行・列の最小値と最大値を返す。読めない参照には `null` を返す。`expandReferenceToken` は存在する列から依存キーを作り、`resolveRange` は元の行列形状で値を返す。無効な参照、欠けた列・行の表現、別シートの扱いは各入口のテストで照合する。 [A1 変換](../src/kakudo/ts/workbook/address.ts) ／ [依存関係の解析](../src/kakudo/ts/workbook/parser-adapter.ts) ／ [範囲の値取得](../src/kakudo/ts/workbook/workbook-state.ts)

`A1` の値を2から10に変えても `=SUM(a1)` が2のままになることを確認済み。数式の評価と依存解析で参照を認識する条件が異なる。今回の差分は認識済みの参照の座標計算を共用するものとし、参照文字の認識条件をそろえる修正は、結果が変わる独立した差分として扱う。 [数式評価](../src/kakudo/ts/workbook/evaluator.ts)

- **変更箇所**　`parser-adapter.ts` と `workbook-state.ts` から新規の `range-address.ts` を呼ぶ。表計算の公開入口 `index.ts` は現行のエクスポートを使う。
- **検証**　単一セル、1行・複数行、逆順の `C3:A1`、別シート、欠けた列と行を含む範囲について、依存キーの集合と計算値の形状を照合する。`A1` 更新後の `SUM(A1:C1)` の再計算を確認し、既存の Vitest と独立した TypeScript ビルドを通す。 [依存解析のテスト](../examples/tabular-prediction/web/src/calc-engine/parser-adapter.test.ts) ／ [表計算のテスト](../examples/tabular-prediction/web/src/calc-engine/workbook-state.test.ts)

## 5　制約診断のグループ化

`components.py` に `components_by_overlap(keys_by_item)` を置く。2項目以上で同じキーが使われていれば連結し、間接的につながる項目も同じグループにまとめる。項目番号のグループを、先頭項目が現れた順で返す。CP-SAT 側は競合ごとの要件 ID を渡して項目番号を使い、診断側は要件ごとの変数 ID を渡して項目番号を要件 ID に戻す。修正案の費用・同点処理・Z3 の検証は既存の呼び出し元が担う。 [競合のグループ化](../src/kakudo/constraint_repair/cpsat.py) ／ [要件のグループ化](../src/kakudo/constraint_repair/diagnose.py)

- **変更箇所**　`cpsat.py`、`diagnose.py`、新規の `components.py`。変更を制約診断パッケージ内で完結させる。
- **検証**　共有キーがない項目、空のキー集合、複数の独立したグループ、別の項目を経由して連結する場合で出力順を照合する。既存の JSON・Markdown の期待値、独立した競合の修正案、同額時の選択と Z3 の証明結果を確認する。 [制約診断のテスト](../tests/test_constraint_repair.py)

## 6　HiGHS の初期化

`highs.js` に `loadHighs(gzip, getInitializer)` を置き、Base64 からバイト列に変換し、gzip を展開して `WebAssembly.compile` に渡す。コンパイル後に `getInitializer()` で初期化関数を取得し、インスタンス生成を渡す。品質最適化は `() => runtime.load()`、災害時の資源配分は `() => load` を渡すことで、両方の外部入口と初期化の順序を維持する。 [品質最適化](../src/kakudo/js/quality/optimizer.js) ／ [資源配分のソルバー](../src/kakudo/js/disaster/packing-solver.js)

初期化の Promise はソルバーごとに保持する。品質最適化は初期化に失敗したあと、次の呼び出しで再試行する。資源配分のソルバーは、成功・失敗のいずれでも同じ Promise を再利用する。Worker の開始失敗に対するインライン実行への切り替えは既存のアダプターが担当する。

- **変更箇所**　SDK の上記2ファイルと新規の `highs.js`、品質・災害の2デモの `index.html` とアダプター、静的配信のリスト。アダプターは Worker のソースを関数から組み立てるため、共通関数の定義を Worker 内に渡す。 [品質デモのアダプター](../examples/quality-decomposition/optimizer.js) ／ [災害デモのアダプター](../examples/disaster-response/joint-solver.js)
- **検証**　同一ソルバーへの複数の要求で初期化が一度で済むことと、初期化に失敗したあとの2種類の挙動を確認する。両ドメインで小規模な全列挙との照合を通し、選択・目的値・制約・求解結果の区分を比較する。ブラウザーの Worker とインライン実行、Node.js の実行経路を確認する。 [品質最適化のテスト](../examples/quality-decomposition/planning.test.cjs) ／ [災害時の配分テスト](../examples/disaster-response/simulation.test.cjs)

## 結合・通しの検証

1. 各差分で、部品の境界値、既存 SDK の入出力、デモの順に確認する。整数・判定・順序は一致を求める。乱数列は厳密一致とし、その他の浮動小数点結果は既存テストの許容差を使う。差が出たら同じ入力で発生箇所を特定し、該当する切り替えを修正してから次へ進む。
2. 新しい JavaScript のファイルは、利用する HTML と HTTP 配信の許可リストに登録する。HTML の直接読み込み、許可したファイルの GET・HEAD、Worker の依存の読み込みを確認する。 [配信の実装](../examples/shared/serve-demo.cjs) ／ [静的配信テスト](../examples/shared/serve-demo.test.cjs) ／ [ブラウザーテスト](../tests/browser/demos.test.cjs)
3. 全件の切り替え後は、Node.js のデモ・SDK テスト、Python のテスト、TabuLens の Vitest、33件のブラウザーテストを実行する。wheel・sdist を検査し、配布物から JavaScript の部品を読み込み、TypeScript の表計算を単独ビルドできることを確認する。 [CI の実行手順](../.github/workflows/ci.yml) ／ [配布物の検証](../development/verify_release.py)

検証コマンドは開発環境を準備してからリポジトリのルートで実行する。ブラウザーテストでは、HTML を直接開く経路と、テスト内でリクエストを配信処理に渡す経路を使う。 [開発環境とブラウザーの準備](../docs/guide.md#開発環境)

```sh
node --test examples/*/*.test.cjs tests/sdk/*.test.cjs
uv run --locked --extra mcp --extra prediction pytest
npm test --prefix examples/tabular-prediction
npm test --prefix tests/browser
uv run --locked python development/verify_release.py
```

## 完了条件

- [ ] 6件すべてで、重複箇所が表で定めた共通部品を呼んでいる。
- [ ] 入力・既定値・エラー・出力の形と順序、固定シードでの結果を移行前の記録と照合した。
- [ ] 部分・結合・通しの検証を順に終え、配布物からの実行を確認した。
- [ ] 差分全体を確認し、変更した箇所と各差分の検証結果を本計画書に記録した。
