# RFP提案の対照試験

[合成RFPと採点条件](cases.json)には、Webサービス、製造・物流、データ移行の3件がある。各 RFP について、同じ Codex CLI に原文を渡し、汎用ツールのみの場合と Kakudo を使う場合を比較する。初回提案の完了後に追加回答を渡す。Kakudo の案件データ領域はケースごとに作り、初回と再評価で共有する。

起動する CLI と stdio MCP は、合成資料での試験に使う。実行には Codex CLI の認証、Node.js と Kakudo の MCP 依存関係が必要。案件や起動したプロセスを操作する場合は、ワークスペースの指示と利用者の許可に従う。

```sh
uv run --locked --extra mcp python benchmarks/rfp/pilot.py \
  --model gpt-6.1-sol --effort medium --output /tmp/kakudo-rfp-pilot
```

使用するモデルは実行環境で利用できるものを両条件に指定する。結果は指定ディレクトリの実行 ID ごとの `report.json` に保存する。報告には実装と入力の SHA-256、案の判定、行動の締切、根拠の足りない受入確約の有無、経過時間、利用量、ツール失敗件数が入る。Kakudo 側は保存した提案の判定と返答の一致、評価時刻、再評価で同じ案件を使ったことも照合する。

タイムアウトや回答欠落は実行失敗として記録する。CLI の経過時間にはモデルの処理とツール呼び出しが含まれる。担当者の作業時間、代表的な実案件での優位性、見積もりの精度を評価するには、それぞれに対応する資料と測定が必要になる。

## 確認順の対照試験

[入荷予約とデータ移行の合成案件](question-priority.json)で、従来の `important_inputs` の先頭と、`question_priority.next_action` の先頭を比べる。両条件で同じ原文、確認先、共通の受入測定値、回答待ち時間、損失を使う。先に選んだ質問への回答を同じ案件に登録し、その時点の案の成立を確認する。

```sh
uv run --locked --extra mcp --extra dev python -m pytest -q -s tests/test_rfp_questions.py -k holdout
```

既存のMCPリクエスト処理をプロセス内で呼ぶ。各案件について、重要確認の着手漏れ、不要な確認、重要案の失効、根拠のない成立判定、初回提案の経過時間と応答サイズ、確認順の評価回数を標準出力に記録する。 [実装と測定結果](../../spec/decision-timing-and-question-priority-implementation-plan.md#実装と検証の結果)
