# 案件を更新する例

`kakudo_rfp_update` の引数は `case_id`、`base_case_version_id`、`request_id`、`changes_json`。次のような JSON オブジェクトを文字列にして `changes_json` に入れる。同じ更新で案・要件・仮説・検証を登録できる。例の資料版 ID は、案件で登録された ID に置き換える。

```json
{
  "decision_preview": true,
  "requirements": [{
    "id": "R-001",
    "statement": "資料の受入条件を満たす",
    "evidence": "constraint",
    "citations": [{"document_version_id": "444ba8af-ab04-4931-bf17-8b8a04444440", "start_line": 2, "end_line": 2}]
  }],
  "ledger": [
    {"id": "Q-001", "kind": "question", "statement": "API上限は何件か"},
    {"id": "H-001", "kind": "hypothesis", "statement": "既存APIで必須条件が成立する"}
  ],
  "options": [{"id": "existing", "label": "既存APIを利用"}],
  "checks": [{
    "id": "capacity",
    "hypothesis_id": "H-001",
    "option_id": "existing",
    "requirement_ids": ["R-001"],
    "bindings": [{"field": "problem.requirements.1.bound.value", "ledger_id": "Q-001", "unit": "件"}],
    "engine": {
      "operation": "constraint",
      "problem": {
        "version": 1,
        "cost_unit": "円",
        "variables": [{"id": "records", "unit": "件", "min": 0, "max": 20000}],
        "requirements": [
          {"id": "R-001", "statement": "1万件を処理する", "class": "hard", "bound": {"variable": "records", "operator": ">=", "value": 10000}},
          {"id": "CAP", "statement": "現在のAPI上限", "class": "unconfirmed", "bound": {"variable": "records", "operator": "<=", "value": 5000}, "ledger_id": "Q-001", "remove_cost": 1}
        ]
      }
    }
  }]
}
```

確かめたい条件に応じて `engine` を選ぶ。`effort`、`slo`、`test_plan` は `{"operation": "effort", "input": {...}}` のように既存エンジンの入力を渡す。実行時は `kakudo_rfp_check` に `check_ids`、案件 ID、案件版 ID、新しい要求 ID を渡す。`check_ids` は `recheck_ids` から選び、空なら実行を省略する。失敗した検証の理由は結果の各項目にあり、完了した検証は案件に保存される。一時的な失敗から復帰したら新しい要求 ID で該当項目を実行する。単独で再実行する場合は `check_id` を使う。

変換試験の `expectations` では、正常な業務データを期待するときに `outcome: "output"` とデータを指定する。異常入力を拒否することを確かめるときは `outcome: "error"` と、`error`・`location` を含む `expected` を指定する。

顧客回答を得たら、`changes_json` に `answer` を入れて同じ案件を更新する。`resolves` で元の質問を指し、当時の原文が残るように回答は資料として登録する。値の単位は `bindings` の単位とそろえる。

```json
{
  "answer": {
    "document": {"kind": "text", "label": "顧客回答", "text": "現行APIの最大処理件数は5,000件です。"},
    "observed_at": "2026-12-10T15:00:00+09:00",
    "resolves": ["Q-001"],
    "fact": {"id": "F-001", "value": 5000, "unit": "件"},
    "citation": {"start_line": 1, "end_line": 1}
  }
}
```

期限は `options[].decide_by`、`steps[].complete_by`、`windows[].book_by`、`windows[].use_by` に置ける。それぞれ `at`（オフセット付きの時刻）、`inclusive`（その時刻を含めるか）、`citation` が必要になる。その他の変更項目の型は MCP リソース `kakudo://rfp/update-schema` で取得できる。

## 原文と検証の照合

必須条件を含む添付には `documents[].requirements_source: true` を付ける。原文の条項と表行を要件の引用に結び付ける。適用外の理由が確認された範囲は、確認資料を登録してから `scope_review.citation` と `scope_review.exclusions[].source`・`reason` を渡す。原文や要件の差替えで確認条件が変わった場合は、変更箇所を照合する。

1行が「試験の失敗は0件、履歴は30日保管する。」の場合、試験結果と保管期間は別々の要件にする。両方が同じ行を `citations` で引用し、`source_clauses` に `requirements_scope.unresolved_clauses` の `document_version_id`、`line`、`part` を付ける。例えば1行目の前半は `[{"document_version_id":"444ba8af-ab04-4931-bf17-8b8a04444440","line":1,"part":1}]`。同じ行の後半は `part` を2にする。確認済みの対象外が行の一部だけなら、`scope_review.exclusions[].source_clauses` で位置を指定する。

観測検証の `citation` は実測を含む JSON の行、`expected_source` は対象要件が引用する受入条件の JSON の行を指定する。必要なら `observed_pointer` と `expected_pointer` に JSON Pointer を指定する。同じ行の複数条件を同じ資料で照合する場合も、それぞれに対応する観測項目を指定する。値と単位を合わせて比較する場合は、双方に `{"value": 30, "unit": "日"}` のような同形の値を置く。自由記述を構造化して記録する場合は、利用者・顧客の確認済み資料を出典として保存する。

`observation` には、観測時刻の `observed_at` も必要。受入基準が同じ原文内の別の行にある場合は、同じ資料版の別々の行を引用できる。

`constraint.problem.variables` の最小・最大には、比較する両方の境界を含む範囲を置く。そのうえで、個別の上限・下限を `requirements` に登録すると、上下限が両立しない理由を検証結果から確認できる。

MCP リソース `kakudo://rfp/update-schema/fields` で更新項目を取得できる。型の詳細は `kakudo://rfp/update-schema/ObservationCheck`、`kakudo://rfp/update-schema/StepProgress` のように指定する。断片に含まれる参照先も同じ方法で読む。

## 実績とシナリオ

- `progress` に `step_id`、`started_at`、`observed_at`、資料の `citation` を入れる。完了時は `completed_at`、進行中の残りを測定した時は `remaining_seconds` を添える。所要時間に幅があれば `steps[].duration_range` や `progress[].remaining_range` に同じ単位の `low` と `high` を指定する。例えば20〜45分の残り時間は `{"low": 1200, "high": 2700}`。中心の値はこの範囲に含める。
- `study.outcomes[].reservations` は枠 ID に `status` で `secured`、`failed`、`pending` のいずれかを指定し、判明までの追加秒を `confirmation_seconds` に置く。全分岐にかかる費用は `paths[].cost`、予約の試行にかかる料金は `reservation_costs` に置く。即決後の切替を許す案は `switch_costs` と必要に応じて `switch_by` を渡す。
- `study.probability_axis` を使う場合は、軸の事象が起きる場合と起きない場合の条件付き分布を `when_true` と `when_false` に指定する。それぞれの合計を1にし、確率の幅を `low`・`high` で、根拠のある点推定を `estimate`・`citation` で示す。
- 回答時刻は `study.outcomes[].available_at` または `available_after_seconds`、その回答で解消する台帳の質問 ID は `study.outcomes[].resolves` で指定する。例えば `{"available_at":"2026-12-11T11:00:00+09:00","resolves":["Q-001"]}` を分岐に加える。`reply_at` と案の `answer_by` を比較し、予約などを先に始める限界は経路の `decision_deadline` で確認する。
- 準備工程の所要時間で回答後の選択肢が変わる経路は `conditional` になる。`preparation_timing` で短い場合と長い場合の準備完了時刻、選べる案、分岐の損失を確認する。回答後の工程が間に合うかで損失の順位が変わる分岐は `timing_unconfirmed` になる。予約を確保できても利用期限までに確認が届かなかった場合は、回答時刻、予約の確認時刻、利用期限をそれぞれ示す。
- `adoptions` は、採用案と当時の保存提案を結び付ける。`actuals` は同じ提案 ID に、着手・受入・未完了と外部待ちを追記する。`effort.input.cohort` は実績を比較できる開発方式・対象領域に付け、`calibration` には評価に使う過去案件版と評価条件を指定する。
- 見積もりの `effort.input.dependency_wait_cause` と、実績の `actuals[].waits[].cause` には、同じ種類の待ちに同じ ID を使う。`calibration.wait_evaluation` の原因別の誤差・偏りと、`missing` の計測漏れを確認する。合成実績は `kind: "synthetic"` で登録する。

## PoCの記録

- `checks[].poc` に、アプローチ、方式を表す `method`、判断したい問い、データの種類、観測環境、条件を入れる。条件は名前、値、数値の単位を持つ。観測を本番と比較する場合は、指標、単位、比較演算子、閾値を `criterion` に入れ、測定の開始と終了を記録する。照合した測定値は数値、`{"value": 0, "unit": "件"}`、または指標名をキーとしてそれらを含むオブジェクトで記録できる。
- `poc_timings` は実行 ID と所要時間を結び付ける。出典となる JSON の値に `work_seconds` または `wait_seconds` を置く。
- `poc_decisions` は提案 ID、案、採否、使った実行 ID と出典、理由を持つ。採用時は同じ案と時刻の `adoptions` を登録する。
- `production_observations` は採用済み提案と、その案で使った検証実行を参照する。測定期間、条件、指標と照合した値を保存する。出典に `{"value": 0, "unit": "件"}` の形で単位がある場合は、`criterion.unit` と同じ単位を指定する。追跡できない場合は理由を、記録を撤回する場合は該当する観測 ID と理由を渡す。

入力の型は `kakudo://rfp/update-schema/PocContext`、`kakudo://rfp/update-schema/PocTiming`、`kakudo://rfp/update-schema/PocDecision`、`kakudo://rfp/update-schema/ProductionObservation` で読める。
