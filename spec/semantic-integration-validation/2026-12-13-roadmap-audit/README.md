# IF連携の再レビューと監査修正

2026-12-13 ／ [ロードマップ](../../semantic-integration-roadmap.md) ／ [前回の追加検証](../2026-12-13-roadmap/README.md)

受入18・19の誤合格と、先行イベントの処理を試さずに順序制御を成功としていた問題を修正した。今回の検証データはすべて合成。独立した初見試験や実案件の評価記録は追加していない。

## 再現した問題と検査結果

| 変更前に確認した問題 | 変更後の確認 |
| --- | --- |
| 人事からID管理への片方向1接続を、双方向と4システムとして生成・保存できた | 片方向だけを認める。稼働する接続の取得・更新API、向き、接続先を照合する。中継と未接続の仕様は業務システム数に含めず、中継の入出力は同じステージング表を経由するときに接続する |
| 対象・候補・監査を固定したまま初見の正解だけを差し替えると、18が失敗から合格に変わった | 正解・禁止候補・重大誤りを別の正解表に固定する。評価データや正解表の差し替えを拒否し、重大誤りの記録を消しても正式判定を通さない |
| 入社例の採否証拠の実行IDを交換し、保留案を採用した。証拠を3案件で使い回し、回答が採否と矛盾しても19が合格した | 案ID、設計版、入力ハッシュ、案件ID、資料ハッシュを、担当者が保存した元のSDK結果と照合する。実行IDの交換、保留案の採用、別案件への流用、抜粋・元結果の変更、採否回答の矛盾を拒否する |
| `out_of_order_events` は下流を呼び出さずに保留の表示を記録した | 保存済みの下流要求を実際に処理し、必要な受領がそろうまで保留する。保留は試行回数に加えない。受領がそろってから受信側を1回更新し、SQLiteを開き直した再開では受信側を呼び直さない |

初見の合成正常系では、実際のSDKで片方向・双方向・4システムの108対象を3方針で生成した。採否は別々の案件ID・入力で入社例の仮想結果を3回保存して照合した。12・18・19・20はすべて証拠検査（`checked_gates`）を通過し、合成指定のため受入判定（`gates`）はすべて `blocked`。固定した入力設計や元のSDK結果がない旧形式は診断結果を参照できる。

### 先行イベントの記録

| 経路 | SQLite監査記録の順序 | 新規の下流更新 |
| --- | --- | ---: |
| 4システム | 仕訳保留 → 出庫受領 → 配車受領 → 仕訳受領 | 1件 |
| 双方向 | 出庫応答遅延 → ERP出荷実績保留 → 出庫受領 → ERP出荷実績受領 | 1件 |

両経路とも保留中の下流更新0件、同じDBでの再開時の下流更新0件。保留処理を無効にすると、実行テストは `PREMATURE_UPDATE` で失敗する。[監査イベントと回帰件数](evidence.json)

## 評価資料の作り方

### 受入18

1. `semantic_integration_study_runs --describe-inputs` で、元のOpenAPI、適用した補足定義、中継設定、接続・構成、コンパイル結果の識別子を出力する。候補を生成する前に `specification_digests` と `design_digest` を系列ごとに対象一覧へ登録する。
2. 評価者が `--held-out-key-schema` の形式で対象ごとの正解・禁止候補、重大誤りの区分を固定する。重大誤り候補は候補IDと区分の対応、方針固有の重大誤りは方針と区分の対応で記録する。該当がない欄は空にする。`--describe-held-out-key --held-out-key held-out-key.json` が出す検査値を対象一覧の `held_out_key_digest` に記録する。生成担当へ渡すのは対象一覧と校正資料。初見の正解表は採点用として保管する。
3. 採点時に3方針の元のSDK結果を `--policy-runs` に渡す。対象一覧と照合して候補・選択を再抽出する。`--capture` で保存した抽出結果も渡した場合は、再抽出結果と照合する。

### 受入19・20

1. 持込SDKの `--describe-case` で実行前に入力ハッシュと各案の設計ID・版を確認する。評価者が案件ID、案IDとの対応、資料ハッシュ、採否の正解と確認事項を固定する。回答欄で採用する案IDも答える質問は `adoption_questions` に列挙する。該当する質問がなければ空配列を記録する。
2. `case_id` と `material_digest` を含むJSONを `--review-case` に指定し、SDKの元の結果を `--out` で保存する。採否の証拠JSONは照合用の抜粋として使える。評価者が保存した元の結果の検査値を `--seal-case-results --case-results result.json` で取得し、監査資料の `case_runs` に記録する。
3. 評価時に元の結果を `--case-results` で渡す。採否の証拠の抜粋を渡した場合は元の結果と照合する。評価者が固定した資料と元の結果を保持し、評価提出物の変更から独立させる。

```sh
.venv/bin/python -m benchmarks.semantic_integration_study_runs study-designs.json --describe-inputs
.venv/bin/python -m benchmarks.semantic_integration_study_runs study-designs.json --inventory inventory.json --calibration labels.json > policy-runs.json
.venv/bin/python -m kakudo.integration.openapi_project integration.json --data input.json --describe-case
.venv/bin/python -m kakudo.integration.openapi_project integration.json --data input.json --review-case case.json --out result.json --review-out excerpt.json
.venv/bin/python -m benchmarks.semantic_integration_quality --seal-case-results --case-results result.json
.venv/bin/python -m benchmarks.semantic_integration_quality evaluation.json --audit audit.json --inventory inventory.json \
  --held-out-key held-out-key.json --policy-runs policy-runs.json --case-results case1.json case2.json case3.json
```

## 回帰の再現

対象のPython回帰251件、JavaScript 14件、Chromium 5件が合格。Ruff、Pyright、差分の空白検査も合格した。同梱例を別の場所に再生成し、既存25条件の判定がすべて前回と一致した。3構成の360試行も一致した。

```sh
.venv/bin/python -m pytest -q tests/test_{integration_review,semantic_integration,multi_system_middleware,integration_openapi,if_delivery,if_openapi_project,semantic_integration_evidence,poc,rfp_cases,rfp_questions,project_store}.py
kakudo_review_dir=$(mktemp -d)
.venv/bin/python examples/semantic-integration/run_simulation.py --use-snapshot --skip-benchmark --output-dir "$kakudo_review_dir"
node --test examples/semantic-integration/openapi.test.cjs
KAKUDO_DEMOS=semantic-integration node --test --test-name-pattern='Chromiumでデモの閲覧|Chromium (imports|compares|opens)' tests/browser/{openapi,demos}.test.cjs
```

前回の合成試験記録は保持した。受入点の前回値は60点。今回の修正と合成試験による加点は0点で、受入18・19・20の実証は資料待ち。

## 受入19の95%境界の再確認

一般の判定設問を19問、採用案の設問を1問とし、両方式とも19問正答した場合を再現した。修正前は採否の正解率が双方95%でも不合格だった。修正後は双方95%で合格し、一般設問の未回答も誤答1件と数える。95%未満、手作業の成績が上、採用案回答の矛盾・欠落、必須確認の欠落・誤答では不合格。複数の採用可能案がある場合も、事前に固定した採用案回答を照合する。[受入19の基準](../../semantic-integration-quality-implementation-plan.md#段階8実案件の設計レビューで判定する)

部分試験9件、元のSDK結果・証拠を照合する結合試験2件、受入12・18・19・20の合成通し試験1件が合格した。通し試験では双方95%の案件を含めて証拠検査を通過した。受入への加点は0点。[境界の判定結果と更新した根拠ハッシュ](evidence.json)

```sh
.venv/bin/python -m pytest -q tests/test_if_openapi_project.py -k 'test_case_decision_accuracy_boundary or test_adoption_answer_must_match_frozen_key'
.venv/bin/python -m pytest -q tests/test_if_openapi_project.py -k 'test_comparison_uses_sdk_proofs_and_includes_slow_cases or test_audit_cannot_use_counts'
.venv/bin/python -m pytest -q tests/test_if_openapi_project.py -k test_registered_study_passes_all_evidence_checks_without_acceptance_credit
```
