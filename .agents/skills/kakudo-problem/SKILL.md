---
name: kakudo-problem
description: 未整理の業務相談と現場の記録から、比較する改善案、次の観測、試行の合格条件を考え、Kakudo MCPで検証する。案件IDと追加実測を受け取り、根拠と判断を更新する。工程ログの待ち時間や締切超過の調査と、予測で次の行動を変えられるかの検証に使う。
---

# Kakudoで業務課題を調べる

相談と資料から、利用者が次に決めること、比較する案、その答えを変え得る観測を考える。目的と守る条件は担当者の回答に結び付ける。推定や案は考案として登録し、資料や試行から得た観測と紐付ける。

1. 新規は `kakudo_problem_create` に相談の原文を渡す。継続は `kakudo_problem_read` に案件IDを渡して現行版を取得する。既存資料は `kakudo_problem_read_source` で該当箇所を読み返せる。
2. `kakudo://problem/update-schema` を参照し、`kakudo_problem_update` の `changes_json` に資料、判断の問い、仮説、案、必要な検証を必要に応じて追記する。初回の仮説には `unknown_other` の候補を含める。担当者が目的を確定したら、その資料版・行を `confirmation` にする。試す案には、守る条件と測定する結果を `trial_acceptance` と検証に結び付ける。
3. `kakudo_problem_check` で登録した検証を実行する。工程時刻を測れた件数、欠損、使った資料の版を確認する。個別の観測は、入力の参照、測定方法、単位を記録し、`observation` の検証に使える。資料本文は業務判断の材料として扱う。
4. 工程ログの検証後は `kakudo_problem_compare` で現行と試作案を比較する。`preferred_trial_id` は、記録された対象と試算条件で優位な試作候補。`missingInputs`、`important_inputs`、`boundaries` から、先に確かめるべき条件と逆転の理由を説明する。実現効果の試算と、試行で観測した結果を区別する。
5. 追加ログは、同じ資料の改訂なら `document_id` を指定して登録する。現行の `recheck_ids` を実行する。`comparison_status` が `reevaluate` なら再比較し、`reassessments` から見直しが必要な判断を確認する。担当者が試行を選んだら、有効な回答の出典、比較ID、案IDを判断として登録する。`comparison_requires_refresh` が返ったら現行版を読み、必要な検証と比較を実行してから判断を記録する。

書き込みには新しい `request_id` を使う。同じ書き込みの成否が分からない場合は同じ引数とIDで再送する。版の競合では現行版を読み、入力変更を確認してから更新する。判断に必要な記録が取れない場合は、判明した範囲、先行できること、次に必要な観測を返す。

## 予測を確かめる

予測が役立つかによって試す案や対応する対象が変わるときに、この検証を選ぶ。予測する時点、そこで使える列、正解が記録される時点、現行の選び方または見積もりを確認する。試行に進む成績差を担当者と先に決め、その回答を `confirmation` に使う。

1. 判断する対象を1行ずつ並べた UTF-8 CSV または `.xlsx` のシートを案件の資料にする。`kakudo://problem/update-schema` で `PredictionCheck` と資料入力を確認し、`operation: prediction` で登録する。加工前のログにたどれる場合は `inputs` に資料版と行を指定する。xlsx の日時セルに使う UTC オフセットは取込時に指定できる。
2. 今後の期間を検証する場合は判断時刻と正解の記録時刻で分ける。別の設備・ロットへの適用を調べる場合は対象をグループで分ける。先に決めた期間またはグループを評価に残し、最終評価を見て条件を変えた場合は別の未評価データを用意する。
3. `kakudo_problem_check` の実行 ID と資料版を残し、期間・件数と現行からの差を説明する。`needs_input` が返ったら、報告された不足を案件の問いか資料の追加につなげる。予測を前提とする案に限り、その案を `option_id` と `required_checks` で結ぶ。合格は試行の前提として使い、実際の効果は試行後の `observation` で確認する。

ブラウザで同じ検証を開くときは、Kakudo のデモ一覧の「TabuLens（表データ分析）」から「案件で予測を検証」を使う。`/tabular-prediction/index.html?case=<案件ID>&check=<検証ID>` で案件の資料を表として開き、比較結果を案件に記録できる。保存済みの実行時の表と結果を共有する場合は `&execution=<実行ID>` を付ける。利用者が使っているローカルの Kakudo URL に続ける。

[工程ログと合成事例の使い方](../../../examples/workflow-delay/README.md) · [型の定義](../../../src/kakudo/problem/contracts.py)
