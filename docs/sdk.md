# Kakudo の Python SDK

仮定台帳、設計比較、制約診断、費用対効果の計算を Python から呼び出せます。Python 3.11 以上で、Kakudo の wheel またはチェックアウトをインストールします。

```sh
python -m pip install /path/to/kakudo-0.1.0-py3-none-any.whl
```

## 案を比べる

[注文と出荷の入力](../examples/order-shipping)から `comparison.json`、`ledger.yaml`、`confirmed-addresses.schema.json`、`shipment.schema.json` を同じフォルダに置きます。

```python
from kakudo.sdk import evaluate_design, load_design

inputs = load_design("comparison.json")
result = evaluate_design(inputs)
print(result.adoption, result.solve_status)
assert result.comparison is not None
print(result.comparison.comparison.rankings["typical"])
shared_report = result.to_dict(shared=True)
```

入力をすでにメモリに持つ場合は `DesignInput.from_bytes(design, files, case_id=None)` を使います。`design` は設計 JSON のバイト列、`files` は設計から参照する論理ファイル名と台帳・仕様ファイルのバイト列の対応です。SDKは参照する名前をこの対応から解決します。

```python
from pathlib import Path
from kakudo.sdk import DesignInput, evaluate_design

files = {
    name: Path(name).read_bytes()
    for name in ("ledger.yaml", "confirmed-addresses.schema.json", "shipment.schema.json")
}
inputs = DesignInput.from_bytes(Path("comparison.json").read_bytes(), files)
report = evaluate_design(inputs).to_dict()
```

## 実測を反映する

調査結果のファイルを `MeasurementDraft.model_validate_json` で検証し、`record_measurement` に渡します。既存の見積と単位が一致することを確認した上で、新しい台帳を返します。

```python
from pathlib import Path
from kakudo.sdk import MeasurementDraft, evaluate_design, reassess, record_measurement

draft = MeasurementDraft.model_validate_json(Path("E-007-measurement.json").read_bytes())
updated = record_measurement(inputs.ledger, draft)
print([review.decision_id for review in reassess(updated)])
updated_result = evaluate_design(inputs.with_ledger(updated))
```

[YAML の台帳](guide.md#仮定台帳)は `load_ledger(path)` または `parse_ledger(text)` で読めます。制約は `load_constraint_problem(path)` で読み、`diagnose_constraints(problem, ledger=ledger)` で衝突と修正候補を確認します。`ledger` は参照を検証する場合に指定します。

## 費用対効果を計算する

```python
from pathlib import Path
from kakudo.sdk import BenefitAssumptions, calculate_benefit

assumptions = BenefitAssumptions.model_validate_json(Path("benefit-assumptions.json").read_bytes())
assert result.comparison is not None
benefit = calculate_benefit(result.comparison, assumptions)
print(benefit.status, benefit.scenarios.get("typical"))
```

[CLI とブラウザの手順](guide.md#意思決定の費用対効果)に、基準案と追加費用を指定する例があります。

## API の契約

公開名は `kakudo.sdk` から読み込みます。`DesignResult.to_dict()` は CLI の JSON と同じ形式で、`shared=True` を指定するとサンプルの値を検査件数に置き換えます。呼出側でファイル出力、記録への保存および利用者への表示を行います。

- ファイル読込には `OSError`、設計や台帳の検証には `ValueError`（Pydantic の `ValidationError` を含む）や `yaml.YAMLError` が発生します。
- 解なし・時間切れ・採用保留はレポートの状態で確認できます。制約診断でソルバーの判定が食い違った場合は `SolverDisagreement` が発生します。
- 初版で設計比較、台帳、制約診断、費用対効果を公開しました。公開 API の破壊的変更には移行例と廃止予定を案内します。
