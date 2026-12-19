# Kakudo MCP 契約互換性ポリシー

2026-12-19。Eumenes などの MCP クライアントと共有するバージョン管理・互換性ルールおよびエラーフォーマットを定義する。

## 1. バージョン管理（`schemaVersion`）と後方互換ルール

| 変更種別 | 同一 `schemaVersion` での許容 | ルール・前提 |
| --- | --- | --- |
| 新規ツールの追加 | 許容（非破壊） | クライアントは `tools/list` から自身がバインドするツール名のみを照合し、未知ツールは無視する。 |
| 入力への任意フィールド追加（既定値あり） | 許容（非破壊） | 既存呼び出しが新フィールドを省略したとき、結果・挙動が完全一致すること。 |
| 既存 `*.v1` 計算ツールの出力変更 | **凍結** | `kakudo.mcp.test-plan.v1`、`kakudo.mcp.effort-estimate.v1`、`kakudo.mcp.slo-evaluate.v1` の必須・既存出力キー、型、単位、意味はクライアント合意なしに変更しない。 |
| 新ツールの出力への任意フィールド追加 | 許容（非破壊） | 新ツール（`fermi-estimate.v1`、`information-value.v1` 等）はクライアント側で未知出力キーを許容する前提とする。 |
| 破壊的変更 | **禁止（新 `schemaVersion` 必須）** | ツール名変更・削除、入力の必須化・範囲厳格化・既定値変更、出力フィールド削除・型/単位/意味変更、非 null → nullable 変更、エラー形式変更、同一入力・同一シードでの数値仕様変更。 |

### 既存の `TestPlanData.artifactId` について

`kakudo.mcp.test-plan.v1` の `TestPlanData` には `artifactId: str | None = None` が追加済みである。クライアント側（Eumenes）で `domain:kakudo.test-plan@1` の出力検証に `artifactId` を許容（または未知出力キー許容）して同期する。

## 2. エラー返却フォーマット

### 既存 v1 計算 3 ツール（後方互換維持）

- `kakudo_test_plan`
- `kakudo_estimate_effort`
- `kakudo_evaluate_slo`

`isError: true` のとき、`content[0].text` は従来どおり素の理由コード（`"invalid_input"` / `"execution_failed"` / `"result_too_large"`）を返す。

### 新規計算ツールおよび `kakudo_estimate_system_v2`

- `kakudo_fermi_estimate` (`kakudo.mcp.fermi-estimate.v1`)
- `kakudo_evaluate_information_value` (`kakudo.mcp.information-value.v1`)
- `kakudo_check_constraints` (`kakudo.mcp.constraint-check.v1`)
- `kakudo_evaluate_slo_scenarios` (`kakudo.mcp.slo-scenarios.v1`)
- `kakudo_estimate_workload` (`kakudo.mcp.workload-estimate.v1`)
- `kakudo_describe_schema` (`kakudo.mcp.schema-describe.v1`)
- `kakudo_estimate_system_v2` (`kakudo.mcp.system-estimate.v2`)

`isError: true` のとき、`content[0].text` に以下の構造化 JSON 文字列を返す（`fields` は該当がない場合空配列）。

```json
{
  "reason": "invalid_input",
  "message": "エラーの要約メッセージ",
  "fields": [
    {
      "path": "methods.0.steps.1.unit",
      "code": "unit_mismatch",
      "message": "式から得られる単位は「円/月」です。指定された「円/年」に必要な換算を式に含めてください。",
      "expected": "円/月",
      "actual": "円/年",
      "hint": "単位換算ステップを式に追加するか、unit を「円/月」に修正してください。"
    }
  ]
}
```

Pydantic スキーマ検証エラーの場合は `fields` 各要素に `{ "path", "type", "message" }` が入る。

## 3. 契約テストとドリフト防止

- `tests/fixtures/mcp-contracts/v1-frozen.json` に v1 凍結不変条件（ツール名、`schemaVersion.const`、必須出力キー、エラー形式）および新ツールの代表入出力サンプルを記録する。
- `tests/test_mcp_contracts.py` で以下を継続検証する：
  - 既存 v1 ツールの契約・数値・プレーンエラー形式が不変であること。
  - 全公開ツールが `outputSchema.properties.schemaVersion.const` と適切な `annotations` を持つこと。
  - 新規計算ツールが既存 JS 計算エンジンと同一入力・同一シードで一致し、異常系で構造化 JSON エラーを返すこと。
- クライアント（Eumenes）側のテストは同一 fixture を参照して起動時照合と入出力検証を行う。
