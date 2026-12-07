# 樹脂製造における材料歩留まり・生産計画最適化シミュレーター (`polymer-yield`)

> [!IMPORTANT]
> 本デモは教育・生産計画・設計検討用の数理モデルであり、実製品の材料適合性・構造強度・衛生安全性・機器安全仕様や品質保証を代替するものではありません。実機運用に先立ち、メーカー仕様書および実材料試験片による確認が必要です。

## 1. 概要と中心的な問い

本シミュレーターは、複数のFDM方式3Dプリンターからなる小規模樹脂製品工場を題材に、**「同じ量の原材料から、どれだけ多くの良品を製造できるか」** を中心的な問いとして、材料収支・バッチ構成・切替順序・パージ有効活用・スプール端材消化・再生材配合・実測校正を統合的に最適化します。

ブラウザ単体（`examples/polymer-yield/index.html` を直接開くだけ）で動作し、外部ライブラリ依存はありません。大規模な厳密求解には Python (`solver.py` + OR-Tools CP-SAT / GLOP) を併用できます。

## 2. 数学的定式化と評価指標のシステム境界

### 2.1 材料収支と質量保存則 (`material-balance.js`)

システム境界を「工場ゲート外部投入（新品在庫 + 外部再生在庫）」から「工場出口（良品 + 使用可能余剰在庫 + 最終廃棄量）」に設定しています。

$$
M_{\text{ext,alloc}} = M_{\text{virgin,alloc}} + M_{\text{ext\_recycled,alloc}}
$$

工程内部では、回収・粉砕・選別・再押出を経て得られる内部循環再生材 $M_{\text{reused}}$ が再び成形工程へ投入されます。

$$
M_{\text{process}} = M_{\text{virgin,cons}} + M_{\text{ext\_rec,cons}} + M_{\text{reused}} = M_{\text{good}} + M_{\text{defect}} + M_{\text{support}} + M_{\text{purge}} + M_{\text{tower/brim}} + M_{\text{residue}}
$$

このとき、**内部循環材を新規投入へ二重計上せず**、かつ **未使用スプールおよび未使用再生在庫（使用可能余剰在庫 $M_{\text{surplus}}$）を最終廃棄量 $M_{\text{disposal}}$ に含めない** ことで、次の厳密質量保存式が成立します。

$$
M_{\text{ext,alloc}} = M_{\text{good}} + M_{\text{surplus}} + M_{\text{disposal}}
$$

| 評価指標 | 計算式 | 分子 / 分母 | システム境界 |
| --- | --- | --- | --- |
| 総材料投入量 | $M_{\text{virgin,cons}} + M_{\text{ext\_rec,cons}}$ | 外部由来消費樹脂 (g) / — | 工場ゲート境界（内部循環非二重計上） |
| 新品樹脂消費量 | $M_{\text{virgin,cons}}$ | 新品実消費量 (g) / — | 工場ゲート境界（スプール余剰除外） |
| 正味材料歩留まり | $\dfrac{M_{\text{good}}}{M_{\text{good}} + M_{\text{disposal}}}$ | 良品重量 / (良品重量 + 最終廃棄量) | 工場＋社内リサイクル境界（余剰在庫除外） |
| 良品1個あたり消費量 | $\dfrac{M_{\text{ext,cons}}}{N_{\text{good}}}$ | 外部正味消費量 (g) / 良品数 (個) | 工場ゲート境界 |
| **新品1kgあたり良品数** | $\dfrac{1000 \cdot N_{\text{good}}}{M_{\text{virgin,cons}}}$ | $1000 \times N_{\text{good}}$ / 新品消費量 (g) | 工場ゲート境界（中心指標） |
| 最終廃棄率 | $\dfrac{M_{\text{disposal}}}{M_{\text{good}} + M_{\text{disposal}}}$ | 最終廃棄量 / (良品重量 + 最終廃棄量) | 工場＋社内リサイクル境界 |
| 再生材利用率 | $\dfrac{M_{\text{ext\_rec,cons}} + M_{\text{reused}}}{M_{\text{process}}}$ | 再生由来投入 / 工程総押出量 | 造形工程内部境界 |

### 2.2 バッチサイズ最適化 (`batch-optimizer.js`)

製品重量 $w_p$、サポート $w_s$、バッチ固定パージ $w_{\text{purge}}$、必要数 $Q$、バッチサイズ $b$ の基本決定論モデルは次式で表されます。

$$
K = \left\lceil \frac{Q}{b} \right\rceil, \qquad M(b) = Q(w_p + w_s) + K w_{\text{purge}}
$$

初期条件（$w_p = 30\text{g}, w_s = 5\text{g}, w_{\text{purge}} = 60\text{g}, Q = 20\text{個}$）では以下となります：
- 1個ずつ造形 ($K=20$): $20 \times 35 + 20 \times 60 = \mathbf{1,900\text{g}}$
- 5個ずつ造形 ($K=4$): $20 \times 35 + 4 \times 60 = \mathbf{940\text{g}}$
- 10個ずつ造形 ($K=2$): $20 \times 35 + 2 \times 60 = \mathbf{820\text{g}}$
- 20個同時造形 ($K=1$): $20 \times 35 + 1 \times 60 = \mathbf{760\text{g}}$

不確実性を含むモデルでは、交換可能な確率モデル（`constant`, `time_hazard`, `part_coupled`, `plate_edge`, `calibrated`）を選択でき、バッチ全体失敗（停止進捗 $u \in (0,1]$ に比例した樹脂消費）と個別製品失敗を区別して固定シードのモンテカルロ試行で評価します。

### 2.3 非対称切替順序と多色層別切替 (`sequence-optimizer.js`)

色・材質切替コスト $c(i \to j) \neq c(j \to i)$ の非対称巡回セールスマン型順序問題を、小規模では全探索 ($n \le 8$) および Held–Karp 動的計画法 ($n \le 14$, $O(n^2 2^n)$)、大規模では 2-opt/Or-opt 局所探索および Python CP-SAT で解きます。多色製品内部の層別切替では、スライサーから与えられる Z 積層順序を絶対に崩さず（物理的実行可能性を維持）、各層内の訪問順とバッチ集約によるパージ按分のみを最適化します。

### 2.4 パージ樹脂充填転用 (`purge-allocator.js`)

排出元パージイベントと既存需要製品の内部充填キャパシティの間で、同一樹脂互換性・安全適合・色透過（壁厚）・時間窓・スライサー機能（Flush into infill）をすべて満たすペアのみに有向辺を張り、SPFA による厳密最小費用最大流を解きます。ダミー造形品や需要 0 製品への転用は削減効果として計上しません。

### 2.5 樹脂回収・再生材配合 (`recycling-blend.js`)

回収率・粉砕選別損失・再押出歩留まりを経て得られる再生材について、世代 $g$ ごとのカスケード劣化（引張強さ・弾性率・衝撃強さ・寸法安定性・色差 $\Delta E$・流動性 MFI・吸湿状態）を追跡します。最大再利用世代数を超えた再生は禁止され、衛生・高強度用途の再生禁止製品では配合率 $0\%$ を強制します。線形混合モデルと実測区分線形モデルを切り替え可能です。

### 2.6 フィラメント在庫割当 (`spool-allocator.js`) と実測校正 (`calibration.js`)

途中交換不可機種には単一スプール残量制約を適用し、途中交換可能機種には交換ごとの追加パージ・作業時間・リスクを加算します。

校正ログは機種・樹脂・投入予定数ごとに集計します。バッチ停止率の分母は完走または途中停止を記録したバッチ数です。個別不良率の分母は完走バッチの検査済み個数です。それぞれのシナリオ基準率を事前平均とし、事前の有効標本数を50とするベータ二項モデルで更新します。校正結果には分子・分母・事前平均・事後平均を表示します。校正値は条件が一致するFDMの試算に適用し、観測のない項目はシナリオの仮定値で計算します。台帳への再評価理由は停止率（`E-004`）と個別不良率（`E-023`）を区別します。

### 校正ログの形式

実測校正タブから、見出し付きCSV、JSONの配列、または `records` に配列を持つJSONを取り込めます。取り込んだログがその試算の記録一式になります。同じ機種・バッチIDの同一記録は1件にまとめ、同じキーに異なる結果があると取り込みエラーを表示します。

| 項目 | 入力 |
| --- | --- |
| `batchId`, `printerModel`, `resin`, `plannedCount` | バッチID、機種名（例 `CoreXY-A`）、材料名（例 `PLA`）、1以上の投入予定数 |
| `batchStatus` | `completed`（完走）、`stopped`（途中停止）、`unknown`（結果不明） |
| `inspectedCount`, `defectCount` | 完走後に検査した個数と、そのうちの不良数。どちらも実際に記録した値を入力 |
| `measuredOn`, `slicerVersion`, `color`, `measurementConditions` | 測定日、スライサーの版、色、測定条件 |
| `slicerSupportG`, `supportWeightG` と `slicerPurgeG`, `purgeWeightG` | サポートの1個あたり、パージの1バッチあたりの予測値・実測値（g） |
| `estimatedTimeMin`, `actualTimeMin` | 1バッチの予測・実測造形時間（分） |
| `partWeightG`, `beforeWeightG`, `afterWeightG` | 重量比較図に使う部品1個の重量、造形前・後に量った重量（g） |

```json
[
  {"batchId":"B-01","printerModel":"CoreXY-A","resin":"PLA","plannedCount":10,"batchStatus":"stopped"},
  {"batchId":"B-02","printerModel":"CoreXY-A","resin":"PLA","plannedCount":10,"batchStatus":"completed","inspectedCount":10,"defectCount":0}
]
```

このログでの停止は1/2、完走後の不良は0/10です。両方が完走し20個を検査して10個が不良であれば、停止は0/2、完走後の不良は10/20です。

旧ログは `totalCount` を投入予定数、`id` をバッチIDとして扱い、造形結果の記載がなければ結果不明として読み込みます。重量・時間の係数は、同じ単位・測定範囲の予測値と実測値がそろった項目で、実測合計を予測合計で割って求めます。途中停止の記録は停止率の集計に使います。未記録の測定値は画面に「—」と表示します。

## 3. 操作方法・テスト・Python ソルバー

```sh
# ブラウザデモ: ローカルブラウザで直接開く
open examples/polymer-yield/index.html

# Node.js 検証テスト（材料収支、校正、制約、再現性）
node --test examples/polymer-yield/polymer-yield.test.cjs

# Kakudo 仮定台帳の検証と再評価確認
uv run --locked kakudo ledger validate examples/polymer-yield/ledger.yaml
uv run --locked python examples/polymer-yield/sync_ledger.py --check
uv run --locked pytest tests/test_polymer_yield.py tests/test_demo_ledgers.py

# Python OR-Tools 厳密ソルバーの実行例
uv run --locked python examples/polymer-yield/solver.py <input.json>
```

## 4. 適用条件と限界

- **合成データ**: 初期パラメータは小規模FDM工場を想定した合成値・スライサー推定値です。
- **光造形 (SLA)・射出成形への拡張**: `schema.js` の `PROCESS_TYPES` にデータ構造上の拡張ポイントを定義していますが、詳細な熱流動・金型ゲート圧損・UV硬化収縮モデルは初期実装の範囲外です。
- **G-code 非生成**: 本デモは製造意思決定と材料収支の検証を目的としており、実機制御用の G-code 生成・書き換えは行いません。

## 5. 参考資料

1. PrusaSlicer: Purging Volumes — https://help.prusa3d.com/article/purging-volumes-mmu_125097
2. PrusaSlicer: Wipe Tower — https://help.prusa3d.com/article/wipe-tower_125010
3. Mechanical Recycling of Waste PLA Generated From 3D Printing Activities — https://doi.org/10.1002/mame.202300276
4. Cascadic degradation of selected polyolefin grades in a simulated closed-loop recycling process — https://doi.org/10.1007/s10098-024-02818-x
5. Single batch processing machine scheduling with sequence-dependent setup times and multi-material parts in additive manufacturing — https://doi.org/10.1016/j.cirpj.2022.02.007
6. Material Flow Analysis and Occupational Exposure Assessment in Additive Manufacturing End-of-Life Material Management — https://pmc.ncbi.nlm.nih.gov/articles/PMC11462493/
