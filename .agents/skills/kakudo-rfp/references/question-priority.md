# 追加確認の価値と順番

`kakudo_rfp_update` の `study` に `question_plan` を加えると、通常の `kakudo_rfp_propose` で確認なしの行動と、確認・予約を含む行動を比較できる。型の詳細は `kakudo://rfp/update-schema/QuestionPlan` を読む。

| 項目 | 入力と照合 |
| --- | --- |
| `questions` | `id` は未確認事項を表す台帳の `question` ID。`confirm_with`、`cost`、`wait_seconds`、費用と待ち時間の根拠になる `citation` を指定する。`source_group` が同じ確認は1回の方策で一つだけ試す。同じ回答で解消する別の台帳IDは `resolves` に指定する。 |
| `responses` | `Outcome` IDをキーに、各質問IDに対応する回答をすべて記述する。回答は `id`、`value`、数値なら `unit`、`available_at` または `available_after_seconds` を持つ。無回答は `null` で表す。`approvals`、`passed_requirements`、`failed_requirements` は、その回答が届いた枝で使う仮定。異なる質問の結果が依存する場合は、同じ `Outcome` に両方の結果を置く。 |
| `paths` と `outcomes` | 既存の `reserve_windows`、`reservation_costs`、`start_steps` を候補に使う。確認費は質問の `cost` に、先行準備や切替を伴わない採用経路の費用は該当する `paths[].cost` に計上する。固定費は経路か `outcomes` の案別損失のどちらかに計上する。予約の成否と確定までの時間、案ごとの損失、代替案の損失は `outcomes` に置く。確率に出典があれば `probability_basis` とともに記録する。 |

例えば、台帳の `Q-CAP` に対して、`enough` の結果は `{"id":"yes","value":true,"available_after_seconds":1800,"approvals":{"Q-CAP":true}}`、`slow` の結果は `null` とする。この二つの結果を別々の `Outcome` に置き、質問の `wait_seconds` に回答を待てる時間を指定する。回答の到着が上限を過ぎた場合、その枝は上限時刻までの無回答として評価される。

短い応答の `question_priority.next_action` から、今決める、質問する、先に予約するなどの最初の行動を読む。`baseline_loss` は追加確認を始めずに取れる経路の期待損失、`net_value` はそこから各経路の期待損失を引いた値。費用は評価した時点からの追加分を扱う。`follow_up` はその次の行動と分岐条件を示す。`deadline` は行動の期限、`answer_by` は回答が影響する案の期限、`wait_until` は無回答として扱う時刻。案ごとの `reply_windows` と根拠は `proposal_id` を指定して保存記録から読む。

回答後は、既存の `answer` で台帳と資料版を更新する。事実の型・値・単位が登録した回答と一致すると、確認済みのシナリオを反映して順位が更新される。`recheck_ids` の検証を実行し、保存提案の `options[].status` で現在の成立判定を読む。確率・資料・時間の根拠不足や探索の打切りで比較が確定しない場合は、`next_action` は空になることがある。
