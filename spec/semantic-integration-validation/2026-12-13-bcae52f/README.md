# 異種システムIF連携設計の再評価とOpenAPI入力の確認

2026-12-13　`bcae52f`　[改善計画書](../../semantic-integration-openapi-implementation-plan.md) · [前回の検証](../2026-12-13/README.md) · [追加試験の記録](evidence.json) · [採点基準](../../semantic-integration-quality-implementation-plan.md#評価と到達条件)

**ドメイン総合は暫定75/100点、受入は8項目合格で40/100点。** 対象のSDK、デモ、主要試験、初見評価器は前回の `57d91fc` と同じ。点差は追加試験で判明した問題と証拠の見直しによる。取引はすべて仮想。実案件の処理結果、精度、時間短縮は未測定。

## 評価の内訳

| 評価軸 | 前回 | 今回 | 今回の判断 |
| --- | ---: | ---: | --- |
| 業務モデル | 18 | 15 | 分納と残数を追える。混載の扱いと明細金額の整合に課題 |
| 意味的マッピング・変換 | 18 | 16 | 複数の取得元・式を比較可能。別受注や誤った優先度の検出が弱い |
| 数理最適化・構成比較 | 17 | 17 | 共通の必須項目で比較可能。同一負荷での3構成の測定が不足 |
| 実行・検証 | 17 | 12 | 正常例と過剰引当の防止は良好。異常を検出する前の更新と未処理の消失を重く評価 |
| 意思決定支援・実用性 | 16 | 15 | 承認・差分・出力を使える。持込案件を対象とする比較や正常案の採用経路に制限 |
| **計** | **86** | **75** | 18点以下の配分には評価者の判断を含む |

| 受入項目 | 件数 | 点 | 根拠 |
| --- | ---: | ---: | --- |
| 合格　03・05・06・08・10・11・13・14 | 8 | 40 | 案ごとの実行範囲、在庫引当、基準の分納、境界、方針、別候補、個別承認、保存と再生 |
| 不合格　01・04・07・09・17 | 5 | 0 | 明細と出力の由来、送受信契約、再送、金額・状態の検証、誤変換の採点 |
| 証拠不足　02・12・15・16 | 4 | 0 | 混載の業務規則、校正実績、構成別の実行と実測工数による逆転条件 |
| 未実施　18・19・20 | 3 | 0 | 初見3系列と実案件での手作業との比較資料が未入手 |

前回合格の01・04・07を不合格、02を証拠不足に変更し、60点から20点下がった。09・17は証拠不足から不合格に変わり、点数への影響はない。新たなOpenAPI入力の試験は既存20項目に加点していない。

## 同梱例の追加試験

[記録のJSON](evidence.json)は注文 `ORD-2026-0001` を使い、試行ごとに状態を初期化した結果。`success` は仮想実行の戻り値で、正しい処理を保証しない。再現時は実行ごとに変わる実行IDを除き、設計IDと結果を照合する。

| 記録 | 操作と観測結果 |
| --- | --- |
| `baseline` | 片方向13・双方向7・4システム5の25条件で成功・復旧11、想定した停止14。必須の仮置き125、自動選択・承認0。双方向の送信値 `shipment_version=2` を選択履歴で追えない |
| `trials` | 単価削除で双方向は在庫300→252の後に失敗、4システムは成功。単価を文字列化すると両方成功。1行目と合計を各1円増やすと4システムで84,001円を計上。混載の行を逆転すると便と科目が変化 |
| `pinned` | 明細取得を使う候補 `uom:lines_quantity_pcs:6e0d1faf` に固定。別注文と重複行で双方向・4システムとも成功し、欠落なら停止 |
| `outbox` | 分納2回目の5個を先に配信し、任意の未出荷数を省くと、初回43個が反映されず送信待ち0・隔離0。ほかの3条件は計48個 |
| `mutations` | 片方向の設計で1項目ずつ式を変更。優先度AとCの交換後もF1は0.9333で成功。状態10と20の交換はF1が0.8667に下がるが仮想実行は成功。数量・合計・住所の変更は各0.8667 |

## 持込仕様の部分試験

計画書に添付した [hr.yaml](../../assets/semantic-integration-openapi/hr.yaml)、[org.json](../../assets/semantic-integration-openapi/org.json)、[iam.yaml](../../assets/semantic-integration-openapi/iam.yaml) は独自拡張を含まない合成のOpenAPI 3.1。既存の3例とは別の試験資料である。

| 経路 | `bcae52f` で確認した結果 | 改善後に求める結果 |
| --- | --- | --- |
| `integration.schema.load_openapi_system` | 3仕様・6操作を読込。更新先の必須入力は3＋2、部署検索の必須クエリは1 | 役割を指定して5操作を選び、選択外の職種一覧を使わずに比較 |
| `mapping.intake` で操作を指定 | アカウント作成の応答と所属登録の要求は読込可。3つの配列応答では `items`、アカウント作成の要求では `format` が未対応 | 操作選択と出典の扱いを共用し、正規化で配列・書式の制約を維持 |
| `integration.contracts.validate_wire` | 部署検索の入力・アカウント作成の入出力・所属登録の入力は検査成功。ルートが配列の3応答を渡すと `MISSING_REQUIRED $.$` | 3応答を配列として検査し、必須を欠く要素だけを行番号と項目名で指摘。部署を1件に絞れなければ更新前に停止 |

以下はリポジトリのルートで実行できる最小の確認手順。配列を受け付けない現行の検査関数に一覧応答を渡し、持込仕様に対応する際の変更点を確かめる。実際のAPIは呼び出さない。

```sh
.venv/bin/python -B - <<'PY'
from pathlib import Path
from kakudo.integration.schema import load_openapi_system
from kakudo.integration.contracts import validate_wire
from kakudo.integration.dsl import DslError
from kakudo.mapping.intake import OperationSelector, intake

base = Path("spec/assets/semantic-integration-openapi")
files = [base / f for f in ("hr.yaml", "org.json", "iam.yaml")]
systems = [load_openapi_system(f) for f in files]
assert [len(s.apis) for s in systems] == [3, 1, 2]
assert [sum(f.required for f in a.request_fields) for a in systems[2].apis] == [3, 2]
cases = [
    (0, "listEmployees", "response", "200",
     [{"employeeId": "E1", "fullName": "テスト", "email": "e1@example.test"}]),
    (0, "listAssignments", "response", "200", [{"employeeId": "E1", "deptCode": "D1"}]),
    (1, "findDepartments", "param", None, {"deptCode": "D1"}),
    (1, "findDepartments", "response", "200", [{"departmentId": "D100"}]),
    (2, "createAccount", "request", None,
     {"externalId": "E1", "displayName": "テスト", "email": "e1@example.test"}),
    (2, "createAccount", "response", "201", {"accountId": "U1"}),
    (2, "createMembership", "request", None, {"accountId": "U1", "departmentId": "D100"}),
]
for idx, op, side, status, payload in cases:
    api = systems[idx].get_api(op)
    if side != "param":
        try:
            intake(files[idx], "openapi", OperationSelector(api.method, api.path, side, status))
            print(op, side, "読込成功")
        except ValueError as error:
            print(op, side, error)
    try:
        validate_wire(getattr(api, side + "_fields"), payload)
        print(op, side, "検査成功")
    except DslError as error:
        print(op, side, error)
PY
```
