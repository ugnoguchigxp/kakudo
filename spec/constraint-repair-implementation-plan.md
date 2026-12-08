# 矛盾する要件の診断と最小修正 実装計画書

2026年12月7日時点の Kakudo（「Add transaction reconciliation demo page」）を基に、すべての条件を満たす解がない場合に、どの要件の組み合わせが矛盾しているか、どの要件をどこまで変えれば成立するか、その費用はいくらかを返す共通エンジンを追加する。初版は構造化した制約ファイルを入力とし、自然言語の要件定義書は扱わない。

## 目的と完了条件

- 制約ファイルを `kakudo constraint-repair check` に渡すと、判定（成立・矛盾・未判定）、矛盾集合と要件の原文・出典、費用最小の修正案、代替案、要件を1件だけ変える場合に必要な値をMarkdownとJSONで確認できる。
- 変更禁止（hard）の要件だけで矛盾する場合は、修正案を作らず、変更権限を持つ関係者への確認が必要だと出力する。時間切れや証明できない場合を「矛盾なし」と判定しない。
- CP-SAT で探索した結果を、別に組み立てた Z3 のモデルで検証する。修正後の値で全制約が成立すること、各矛盾集合が矛盾しており1件除くと成立すること（極小性）を確かめる。探索と検証が食い違う場合はエラーにする。
- `kakudo design` が `infeasible` を返すケースで、衝突しているモデル制約と台帳IDをレポートに表示する。受注・出荷の `insufficient-candidates` と `infeasible` の2ケースを回帰テストで固定する。

## 現行版で確認したこと

- マッピング探索は解がないと `SearchResult("infeasible", model_constraints=...)` を返すだけで、理由は保持しない。各制約には `ModelConstraint(kind, subjects)` のラベルが付いており、`ConstraintPlan.intended` で台帳IDに対応付けられる。 [探索](../src/kakudo/mapping/solver.py) · [台帳との対応](../src/kakudo/design_constraints.py)
- レポートは解がない場合、候補ごとに「すべての制約を満たす組み合わせがありません。」、未対応項目に「制約を満たす組み合わせがありません。」と表示するだけである。 [候補の行](../src/kakudo/design_report.py) · [Markdown](../src/kakudo/design_markdown.py)
- Z3 側の検証 `Encoding` は制約を `solver.add` で追加しており、ラベルを付けていない。仮定リテラル付きの `check(deadline, assumptions)` はすでにある。 [検証](../src/kakudo/mapping/verification.py)
- テスト集合の最適化は `assert_and_track` と `unsat_core()` で矛盾したルールを返しているが、core を極小化していない。 [組合せ網羅](../src/kakudo/test_optimization/covering.py)
- `ortools`、`z3-solver`、`pydantic`、`pyyaml` は依存に含まれており、追加の依存は要らない。 [依存](../pyproject.toml)

## 範囲

| 初版で扱う | 初版では扱わない |
| --- | --- |
| 整数変数の上下限要件と、変数の積を含む関係式 | 実数・日付・文字列の変数、単位の次元解析と換算 |
| hard / soft / relaxable / unconfirmed の4分類 | 条件付き制約（特定の構成を採用した場合だけ有効） |
| 費用最小の修正案1件と、変更集合が異なる代替案（既定で最大3件） | 費用と納期など複数指標のPareto解、全MUS・全MCSの列挙 |
| 矛盾集合の抽出（説明に必要な分だけ、上限付き） | 自然言語の要件書からの抽出、Ruriによる関連要件の探索 |
| CLI（Markdown・JSON）と `kakudo design` への矛盾の説明 | ブラウザデモ、MCPツール、プロジェクトストアへの保存 |
| 300件・3,000件の合成問題での計測 | 30,000件規模、拠点別の階層要件 |

## 実装順

| 段階 | 改修内容 | 完了条件 |
| --- | --- | --- |
| 1 | 制約ファイルの形式と検証 | 例題3件を読み込め、誤りを要件IDと理由つきで報告できる。 |
| 2 | 成立判定と矛盾集合の抽出 | 単一・重複・3件以上で成立する矛盾、hardのみの矛盾を正しく分類し、Z3で極小性を確認できる。 |
| 3 | 最小修正と代替案、1件だけ変える場合の必要値 | 2チーム例とIF性能例で、資料の値どおりの修正案と必要値を返す。 |
| 4 | CLIとレポート | Markdown・JSONの全文を正解ファイルと照合できる。 |
| 5 | `kakudo design` への矛盾の説明 | 受注・出荷の2ケースで、衝突した台帳IDが表示される。 |
| 6 | 規模の計測と文書 | 300件・3,000件の時間と結果の品質をREADMEに記録する。 |

## 1. 制約ファイルの形式と検証

`src/kakudo/constraint_repair/models.py` に Pydantic モデルを置き、YAML を読み込む。LLMが生成したコードは実行せず、この形式からソルバーのモデルを組み立てる。

```yaml
version: 1
cost_unit: 円
variables:
  - {id: records, label: 連携対象レコード数, unit: 件, min: 0, max: 1000000}
  - {id: deadline, label: 完了期限, unit: 分, min: 1, max: 1440}
  - {id: calls, label: API呼出上限, unit: 回/分, min: 0, max: 1000}
  - {id: batch, label: 1回の最大処理件数, unit: 件/回, min: 1, max: 10000}
requirements:
  - id: IF-001
    statement: 連携対象レコードは10,000件
    source: {document: 架空IF設計書, location: IF-12 行8}
    class: relaxable
    bound: {variable: records, operator: ">=", value: 10000}
    relax: {limit: 1000, fixed_cost: 300000, cost_per_unit: 0}
  - id: IF-002
    statement: 5分以内に完了する
    class: relaxable
    bound: {variable: deadline, operator: "<=", value: 5}
    relax: {limit: 60, fixed_cost: 0, cost_per_unit: 30000}
  - id: IF-003
    statement: API呼出は毎分10回まで
    class: unconfirmed
    ledger_id: H-001
    bound: {variable: calls, operator: "<=", value: 10}
    relax: {limit: 100, fixed_cost: 0, cost_per_unit: 10000}
  - id: IF-004
    statement: 1回のAPIで送れるのは100件まで
    class: hard
    bound: {variable: batch, operator: "<=", value: 100}
  - id: IF-900
    statement: 処理できる件数は期限×呼出上限×バッチ件数以下
    class: hard
    relation:
      left: [{coef: 1, vars: [records]}]
      operator: "<="
      right: [{coef: 1, vars: [deadline, calls, batch]}]
```

**要件の種類** `bound` は1変数の上下限（`<=`・`>=`・`==`）で、緩和は `<=`・`>=` だけに許す。`relation` は項（整数係数×変数の積）の和どうしの比較で、業務上の法則や容量の式を表す。どちらも要件IDを持ち、矛盾集合と修正案に現れる。

**分類と費用** 費用はすべて `cost_unit` の整数とする。

| 分類 | 扱い | 必須項目 |
| --- | --- | --- |
| `hard` | 変更しない。大きな重みのsoftとして代用しない。 | 費用を持たない |
| `soft` | 要件ごと外せる。外す費用を払う。 | `remove_cost` |
| `relaxable` | `relax.limit` まで値を動かせる。固定費用と1単位あたりの費用を払う。`remove_cost` があれば要件ごと外すこともできる。 | `bound` と `relax` |
| `unconfirmed` | 計算上は `soft` または `relaxable` と同じ。矛盾に含まれる場合は「変更の前に確認する候補」として台帳IDとともに示す。 | `ledger_id` と、緩和か削除の費用 |

**検証** IDの重複、未定義の変数、`bound` の値と `relax.limit` が変数の範囲外、緩和の向きの誤り（`<=` で limit が value より小さいなど）、hard に費用がある、unconfirmed に `ledger_id` がない、値・費用が ±10^15 を、式の各辺や許可された変更の費用の合計が 2^53 を超えるものを拒否する（CP-SAT の int64 の範囲と式・目的関数の溢れ検査に収めるため）。`bound` の値の単位は変数の単位とみなし、異なる単位の比較は扱わない。台帳を `--ledger` で渡した場合は、`ledger_id` が存在し、unconfirmed が有効な Hypothesis・Question を指すことも確認する。 [台帳](../src/kakudo/ledger.py)

**受け入れ** `examples/constraint-repair/` の3例（予算、2チーム、IF性能）を読み込める。上の各誤りを入れたファイルで、要件IDと理由を含むエラーになる。

## 2. 成立判定と矛盾集合の抽出

`src/kakudo/constraint_repair/` に、CP-SAT と Z3 で別々にモデルを組み立てる `cpsat.py` と `z3check.py`、汎用の極小化 `mus.py`、全体の流れを持つ `diagnose.py` を置く。

**成立判定** 各要件に仮定リテラルを付けた CP-SAT モデル（`only_enforce_if`）を解く。解が見つかれば、その値を Z3 側に代入し全要件が成り立つことを確認して「成立」とする。CP-SAT が `INFEASIBLE` を返した場合は、Z3 でも全要件が UNSAT になることを確認して「矛盾」とする。時間切れ、または Z3 が `unknown` を返した場合は「未判定」とし、理由を残す。CP-SAT と Z3 の結論が逆になった場合は、マッピングの `SolverInconsistency` と同じくエラーにする。

**hardのみの矛盾** 最初に hard の要件だけで判定する。矛盾する場合は、hard の要件の中から矛盾集合を求め、`escalation_required` として返す。修正案は作らない。

**矛盾集合** `mus.py` に「ラベル集合を受け取り、その部分集合が矛盾かを返す関数」と期限を引数とする削除法の極小化を実装する。開始点は CP-SAT の `sufficient_assumptions_for_infeasibility()` が返す core とする。hard の要件は常に有効なものとして扱い、矛盾集合には soft 系の要件と、関係する hard の要件を分けて示す。

複数の矛盾は、修正のヒッティング集合を使って順に探す。見つけた矛盾集合のすべてに1件以上含まれる費用最小の要件集合を外し、それでも矛盾すれば残りから次の矛盾集合を求める。成立した時点で止める。ヒッティング集合は、要件を共有しない矛盾集合のまとまりごとに解き、結果をキャッシュする。極小化は、核に含まれる要件と変数でつながる要件だけの小さなモデルで行う（極小な矛盾集合は必ず1つのまとまりに収まる）。この方法で見つかるのは「最小修正を説明するのに必要な矛盾集合」であり、全列挙ではないことをレポートに明記する。件数の上限（既定20件）か期限に達した場合は `complete: false` とする。

**Z3での確認** 各矛盾集合について、集合全体が UNSAT で、1件ずつ除いた集合が SAT であることを Z3 で確かめる。積を含む関係式で Z3 が `unknown` を返した場合は、その集合を「探索結果のみ・未証明」とする。

**受け入れ** 次のケースをテストする。矛盾なし。5件中R03・R04だけの矛盾。2チーム例で {A, B} と {A, C} の重なった矛盾。3件そろって初めて矛盾し、どの2件の組み合わせも成立する場合。hard のみの矛盾。期限0ミリ秒で「未判定」になり、「成立」にならないこと。

## 3. 最小修正、代替案、1件だけ変える場合の必要値

**最小修正** CP-SAT に、hard 以外の各要件の「変更した」を表すブール変数と、緩和量（0〜`relax.limit` までの差）を持たせる。`<=` は `value + 緩和量`、`>=` は `value − 緩和量` を新しい境界とする。緩和量が正なら「変更した」を真にする。要件ごと外す場合は、その要件を `only_enforce_if(not 外した)` で無効にする。目的関数は `Σ(固定費用×変更した + 1単位の費用×緩和量 + 削除費用×外した)` の最小化とする。要件は変数を共有しない限り互いに影響しないため、変数でつながる要件のまとまりごとに解き、費用と変更内容を合算する。

同じ費用の案が複数ある場合は、変更件数の少ない案、ファイルの前にある要件を変えずに済む案、外すより緩和する案、緩和量の小さい案の順に段階的に解いて1件に決める。正解ファイルが OR-Tools の版や探索順に依存しないようにするためである。

CP-SAT が `OPTIMAL` を返した後、Z3 で次の2点を確かめる。修正後の値で全要件が成立すること。同じ制約で、費用がより小さい案が UNSAT であること。後者が `unknown` の場合は、修正案の状態を `feasible`（成立は確認済み、最適性は未証明）とする。これはマッピングの `strict_improvement_unsat` と同じ扱いにする。 [マッピングの検証](../src/kakudo/mapping/verification.py)

**代替案** まとまりごとに、採用した案の変更集合Sについて `Σ_{r∈S} 変更した_r ≤ |S| − 1` を加えて解き直す。Sそのものと、Sを含む案を除くためである。1つのまとまりだけを入れ替えた全体の案を費用順に並べ、既定で最大3件を返す。`--hard IF-002` のように、指定した要件を一時的に hard として再計算できるようにする。顧客との交渉で変更できない要件が増えた場合を試すためである。

**1件だけ変える場合の必要値** 矛盾集合に含まれる relaxable の要件ごとに、その要件だけを変更可能にして、変数でつながる要件がすべて成立する最小の緩和量を求める。限度内で成立しなければ「単独では解消しない」とする。IF性能例では、期限 5→10分、呼出上限 10→20回/分、対象 10,000→5,000件となる。バッチ件数（hard）は対象外となる。

**受け入れ** 2チーム例（A: 100万円、B: 30万円、C: 40万円）で、変更件数が最小のAではなく、費用最小のB・C（70万円）を推奨し、代替案にAを含める。`--hard A` でも同じ推奨になり、`--hard B` ではAになる。IF性能例では、上の必要値に加え、費用最小の案として「呼出上限 10→20回/分（10万円、1件）」を返す。期限の延長（15万円）や、期限と呼出上限を組み合わせる案（例: 6分・17回/分で10万円、2件）より優先する。IF-003 は unconfirmed なので、変更の前に `H-001` を確認するよう表示する。緩和の限度が足りない要件は、削除か「単独では解消しない」になる。

## 4. CLI とレポート

`src/kakudo/constraint_repair/cli.py` に `configure` と `run` を置き、`__main__.py` に `constraint-repair` を登録する。既存の `reconcile` と同じ構成にする。 [CLI登録](../src/kakudo/__main__.py) · [同じ構成の例](../src/kakudo/reconciliation/cli.py)

```sh
uv run --locked kakudo constraint-repair check examples/constraint-repair/if-throughput.yaml
uv run --locked kakudo constraint-repair check examples/constraint-repair/two-teams.yaml --hard A --format json
```

オプションは `--format markdown|json`、`--time-limit-ms`（既定10000）、`--max-conflicts`、`--alternatives`、`--hard`（複数指定可）、`--ledger` とする。

**Markdown の構成** 冒頭に判定と「決めてほしいこと」を置く。修正案の採否と、unconfirmed の要件が関わる場合は確認先を書く。続いて、矛盾集合（要件ID、原文、出典、hard の要件を区別して表示）、推奨修正案（要件ごとの変更前→変更後と費用、合計）、代替案、1件だけ変える場合の必要値、検証の状態（Z3での証明、未証明の項目、打ち切り）の順に並べる。

**JSON の主な項目** `status`（`consistent`・`conflict`・`escalation_required`・`unknown`）、`conflicts[]`（要件ID、`proof`）、`conflicts_complete`、`repair`（`status`: `optimal`・`feasible`・`none`、変更内容、費用）、`alternatives[]`、`single_changes[]`、`limits`（使用時間、打ち切り理由）。レポートを出力できた場合の終了コードは 0 とする。入力の誤りは標準エラー出力に書き、0以外の終了コードで終える。

**受け入れ** 3つの例題について、Markdown と JSON の全文を `examples/constraint-repair/expected/` の正解と照合する。

## 5. `kakudo design` に矛盾の説明を加える

**実装** `mapping/verification.py` の `Encoding` に、`ModelConstraint` ごとのラベル付き仮定リテラルで制約を追加するモードを足す。既定の動作と出力は変えない。`mapping/solver.py` の `solve` が `infeasible` を確定した後に、このモードで2章の `mus.py` を呼び、矛盾した `ModelConstraint` の集合を `Solution.conflict` に入れる。時間上限は検証と同じ `verify_ms` とし、切れた場合は `conflict` を未判定とする。`design_report.py` で `ConstraintPlan.intended` と `audit_constraints` の対応を使って台帳IDに変換する。`design_markdown.py` に「成立しない理由」の節を加え、制約の種類・対象項目・台帳IDを並べる。 [探索](../src/kakudo/mapping/solver.py) · [レポート](../src/kakudo/design_report.py) · [Markdown](../src/kakudo/design_markdown.py)

マッピングの制約には hard や費用の分類がないため、ここでは修正案は出さず、矛盾の説明だけを加える。

**受け入れ** `examples/order-shipping` の `insufficient-candidates` と `infeasible` で、矛盾集合が出て台帳IDに対応付く。`expected.json` に矛盾集合のIDを追加し、他の3ケースの JSON と Markdown の出力は変わらない。 [正解表](../examples/order-shipping/expected.json) · [既存テスト](../tests/test_order_shipping.py)

## 6. 規模の計測と文書

**計測** `benchmarks/` に合成問題の生成器を置く。300件と3,000件の要件に、互いに独立した矛盾、重なった矛盾、3件以上で成立する矛盾を既知の数だけ埋め込む。乱数の種を固定する。判定、矛盾集合の抽出、最小修正それぞれの時間、見つけた矛盾集合の数、修正案の費用と、既知の最小費用との差、打ち切りの有無を記録する。結果と計測環境は `examples/constraint-repair/README.md` に記録する。

**文書** `examples/constraint-repair/README.md` に、制約ファイルの形式、分類の使い分け、出力の読み方、証明できる範囲を書く。証明できるのはモデル化した条件についてだけであり、通信遅延などを含まない理論容量モデルでの「成立」は実環境での達成を保証しない、という点も書く。ブラウザデモではないため、ルート README には独立した節と計測手順を加える。

## 実装結果（2026年12月8日）

- 1〜6章を実装した。`uv run --locked pytest` は全件（321件）成功。独立レビューの指摘4件（Z3補助変数名の衝突、int64の範囲検査、時間切れ時の判定、必要値の最小性）を修正し、回帰テストを追加した。3例題の Markdown・JSON 全文と、受注・出荷の5ケースを照合している。
- 300件は0.25秒、3,000件は6.4秒（Apple M4）で、どちらも修正費用が既知の最小値と一致し、Z3 で最適性を証明した。ピークメモリは193 MiB。詳細は [計測結果](../examples/constraint-repair/README.md#規模の計測)。
- 当初は全体モデルで解いていたため、3,000件で10分の上限に達した。ヒッティング集合、矛盾集合の極小化、修正案、必要値の計算を、変数でつながる要件のまとまりごとに分けて解決した。

## テスト

- `tests/test_constraint_repair.py`: 1〜4章の受け入れケース。CP-SAT と Z3 の結論が食い違うケースは、検証関数を差し替えて `SolverInconsistency` 相当のエラーを確認する。
- `tests/test_order_shipping.py`: 5章の2ケースと、既存ケースの出力が変わらないこと。
- 最後に `uv run --locked pytest` を全件実行する。ブラウザテストは対象の変更がないため実行しない。

## 次の段階の候補（初版後に判断）

1. ブラウザデモ：IF性能例と2チーム例で、hard の切替と費用の入力から修正案が変わる様子を見せる。
2. 費用と納期の2指標の Pareto 解（ε制約法で解き直す）。
3. unconfirmed の要件を含む矛盾を、調査計画の比較入力として書き出す。確認の費用と、要件を変える費用を比べるためである。 [調査計画](../examples/information-value-optimization/README.md)
4. テスト集合の最適化の `conflict()` を `mus.py` に置き換え、矛盾したルールを極小にする。
5. 自然言語の要件書から制約ファイルの候補を作り、人が承認する取り込み手順。
