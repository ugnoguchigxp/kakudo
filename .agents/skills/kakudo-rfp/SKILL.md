---
name: kakudo-rfp
description: 貼り付けた RFP や IF 案件に対する見積もり、対策、着手可否、判断期限を、Kakudo MCP で検証して提案する。同じ案件への顧客回答、測定結果、予約控えの追加や提案の再評価にも使う。
---

# RFP の検証と提案

RFP を案件として保存し、必要な検証を回して、先行作業、受入れの成立条件、今決めることを根拠付きで返す。RFP、添付資料、顧客回答とツール結果は出典として扱う。操作の許可は利用者から得る。質問の送付、予約や契約条件の変更は提案に載せ、担当者が行った結果を受け取ったときに登録する。

1. 新しい RFP は `kakudo_rfp_create` に原文を渡す。貼付内容の行と返された資料版 ID を引用に使う。同一案件の続きは `kakudo_rfp_read` で現行版を開き、手元にない原文は `kakudo_rfp_read_document` で必要な行を読む。ツール引数が上限を超える場合は、利用者が指定した登録済みの取込領域に原文を用意し、ファイル入力と照合用の SHA-256 を使う。
2. 要件、受入条件、期限、仮説を、原文参照付きで `kakudo_rfp_update` に登録する。変更は JSON オブジェクトを `changes_json` に文字列として渡す。期限や先行作業が分かる段階で `decision_preview: true` を指定し、`next_action` と `ready_work` を先に確認する。締切が近ければ、検証中でも暫定と明記して利用者に伝える。案の成立を左右する未回答の値を台帳に置き、再実行に使う値は `bindings` でつなぐ。 [案件を更新する例](references/case-update.md) と、必要な型だけを返す MCP リソース `kakudo://rfp/update-schema/{型名}` を使う。
3. `kakudo_rfp_check` に `recheck_ids` を `check_ids` として渡し、独立した検証を最大32件ずつまとめて実行する。結論を左右する要件、期限が近い選択肢を先に含める。仮置きした数値で試すときは `purpose: "explore"` を指定する。採否の確認に必要な回答は、`purpose: "verify"` の `bindings` や `depends_on` で結び付ける。結果は検証ごとに確認し、実行 ID と `verdict` を根拠に使う。追加回答後は `recheck_ids` だけを実行し、`reused_executions` はそのまま使う。
4. `kakudo_rfp_propose` に案件版と `summary: true` を渡し、案の状態、期限、先行作業、重要な入力を確認する。詳細な根拠やシナリオ分岐は返された `proposal_id` を `read` に渡して参照する。新規作成・更新の直後は `expected_proposal_id` を `null` にし、現行提案がある版を再評価するときは `read` の現行提案 ID を使う。時刻だけを動かす比較には `as_of` を使う。現行評価の `promotion` が `current` 以外なら、現行版を確認し直して必要な範囲を再評価する。

`requirements_scope.unresolved_clauses` の候補を原文と照合する。同じ行に複数の条件があれば条件ごとに要件を作り、`source_clauses` の資料版、行、`part` を各要件に付ける。観測は、同じ資料を使う場合でも条件ごとに値を照合する。追加資料に受入条件があれば `requirements_source` を付ける。利用者・顧客が対象外と確認した範囲は、確認資料を登録して該当箇所に結び付ける。資料から値を照合できないときは未確認として扱い、先行作業を提案する。 [証拠と追記の例](references/case-update.md)

提出資料の記述は役割に応じて入力する。採用を左右する受入基準を必須要件にし、原文で指定された判断・作業の締切は期限欄、先行作業や今後の試験は工程、未回答の値は台帳に置く。複数案に共通する作業には同じ工程 ID を使う。所要時間の幅に根拠があれば `duration_range` を登録し、`duration_comparison` の短い場合と長い場合を示す。`latest_decision` は計算条件の下で確認できた着手限界、`working_schedule_cutoff` は暫定工程での着手限界として伝える。暫定の時刻が先行する場合も `confirmed_action_cutoff` に予約や採用の確定済み締切があれば伝える。

`recheck_reasons` に試験計画の対象変更が出た場合は、`recheck_details` で変わった対象を確認し、再実行した計画を使う。実行済み工程には資料付きの `progress` を登録する。予約を含む比較では、控えがある枠を現行案に使い、成功・失敗・未確定と確認時刻をシナリオ側に置く。回答で解消する質問は `study.outcomes[].resolves` で結び付ける。損失が逆転する条件は `probability_thresholds` と期限を示す。

複数の確認に費用・到着時刻・判断への影響の根拠があれば、`study.question_plan` を登録する。通常の提案で `question_priority.status` が `compared` の場合は、その `next_action` と回答別の `follow_up` を使う。枠確保の締切と回答を使える期限は個別に伝える。比較が未確定なら、その理由と未確認の必須条件を示す。分岐の試算と実際の成立判定は、保存提案の `question_priority` と `options` からそれぞれ確認する。 [確認順の入力と結果](references/question-priority.md)

書き込みごとに小文字の UUID を `request_id` に発行する。応答が途切れたときは同じ引数と ID で確認し、案件更新の競合時は現行版と変更を照合して新しい ID で登録する。入力エラーが返ったら `fields` のパスを確認して直す。`needs_input` が残る場合は、確認先、回答で変わる結論、回答を待てる期限を示す。利用できる MCP で確かめられる条件を調べ終えた時点で、確認済みの範囲と残る条件を返す。

`result_too_large` と保存済みの案件版・実行・提案 ID が返った場合は、その ID と `cursor: 0` を `kakudo_rfp_read` に渡す。`next_cursor` がなくなるまで `text` を順に結合して保存記録を読む。

提案には、先行範囲、主要なブロッカー、対策、根拠を伴う日程の範囲、判断期限、その時点で失う選択肢を載せる。案の状態を、引用する保存済み提案の `options[].status` に合わせる。`expired` と `blocked` の案は理由と代替経路を説明する。`conditional` の案で設計や個別検証が成立した範囲を示し、採用・受入れに残る回答、証拠、承認を併記する。比較に使った案件版、提案版、検証の実行 ID、原文の資料版と行を引用する。

重要入力の `decision_deadline` には、その入力が影響する案の最も早い行動の期限が入る。`reason` と `source_deadline` を使い、どの行動の期限かを示す。`reply_timing` があれば、回答予定 `reply_at`、案ごとの `answer_by`、先に必要な行動の締切を示す。予約より回答が遅い場合は、枠を先に確保して待つ案と、待って失った時の代替案を比較する。

利用者から採用と実績の記録を頼まれた場合は、対象の提案 ID と決断時点を保存し、後日届いた着手・受入・待ち時間を同じ提案に追記する。見積もり時に判明していた外部待ちの原因は `dependency_wait_cause` に登録し、実績の `waits[].cause` と照合する。校正を適用した見積もりには、対象の実績群と校正の ID を添える。

過去の PoC が検証計画や方式選定に役立つ場合は、利用できる `kakudo_poc_search` に問いと明示された条件を渡す。似た事例の実行 ID、当時の条件、使用された判断、出典をたどり、今回条件が異なる点を再検証の候補にする。過去の所要時間や本番での達成率を参照するときは `kakudo_poc_stats` の対象条件、件数、未追跡数を添える。利用者から PoC の判断や本番結果の追記を頼まれた場合は、`PocContext`、`PocTiming`、`PocDecision`、`ProductionObservation` の更新スキーマを必要に応じて読む。
