# 案件を更新する例

`kakudo_rfp_update` の引数は `case_id`、`base_case_version_id`、`request_id`、`changes_json`。次のような JSON オブジェクトを文字列にして `changes_json` に入れる。同じ更新で案・要件・仮説・検証を登録できる。例の資料版 ID は、案件で登録された ID に置き換える。

```json
{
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

確かめたい条件に応じて `engine` を選ぶ。`effort`、`slo`、`test_plan` は `{"operation": "effort", "input": {...}}` のように既存エンジンの入力を渡す。実行時は `kakudo_rfp_check` に `check_id`、案件 ID、案件版 ID、新しい要求 ID を渡す。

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
