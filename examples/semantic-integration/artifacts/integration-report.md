# ApexOrder ERP (System A) -> NovaWMS (System B) IF連携設計レポート
設計ID `51b21a98eaf813b860e782343464e82d6242b3d68a36317176d6f2337dbc5686` · 試作結果（採用保留）

- 連携元: `system_a_erp` / `erp_get_order`
- 連携先: `system_b_wms` / `wms_create_outbound_order`
- 最適化状態: `NEEDS_CONFIRMATION` (ソルバー: `OPTIMAL`)
- Z3形式検証: `PROVEN=25` / `COUNTEREXAMPLE=2` / `NOT_MODELED=1`
- 仮想API実行検証: `成功` (対象受注: `ORD-2026-0001`)

## 1. API対応表

| 区分 | システム | API ID | メソッド / パス | 業務目的 |
| --- | --- | --- | --- | --- |
| 連携元主API | system_a_erp | `erp_get_order` | `GET /api/v1/orders/{order_no}` | 確定済み受注のヘッダーおよび明細（箱数単位・JST日時）を取得する |
| 補助単位換算API | system_a_erp | `erp_get_uom_conversion` | `GET /api/v1/products/{item_cd}/uom-conversions` | BOX->PCS入数取得 |
| 補助取引先照合API | system_b_wms | `wms_lookup_partner` | `GET /wms/v2/partners` | cust_no -> partner_id 照合 |
| 補助SKU照合API | system_b_wms | `wms_lookup_sku` | `GET /wms/v2/skus` | item_cd -> sku_id 照合 |
| 連携先書込API | system_b_wms | `wms_create_outbound_order` | `POST /wms/v2/outbound-orders` | 確定済み受注を倉庫の出庫指示として登録する |

## 2. フィールドマッピング定義 & Fit & Gap

| 連携先項目 | 必須 | Fit & Gap | DSL演算 | 連携元項目 | 根拠・確認事項 |
| --- | --- | --- | --- | --- | --- |
| `source_order_ref` | 必須 | Direct Fit | `Copy` | `$.order_no` | 直接対応 (order_no -> source_order_ref) |
| `partner_id` | 必須 | Lookup Fit | `Lookup` | `$.cust_no` | 仕様の識別子の役割と照合APIのキーが一致（検索外の固定評点50点） |
| `warehouse_id` | 必須 | Assumption Required | `Lookup` | `$.cust_no` | wms_lookup_partner の default_warehouse_id を warehouse_id の決定ルールとして常に使用してよいか。 |
| `requested_ship_at` | 必須 | Transform Fit | `ConvertTimezone` | `$.requested_ship_dt` | タイムゾーン変換 (Asia/Tokyo -> UTC) |
| `order_status` | 必須 | Transform Fit | `EnumMap` | `$.status_cd` | コード体系変換 (ERP_ORDER_STATUS -> WMS_ORDER_STATUS) |
| `priority_level` | 必須 | Transform Fit | `EnumMap` | `$.priority_rank` | コード体系変換 (ERP_PRIORITY -> WMS_PRIORITY) |
| `ship_to_postal_code` | 必須 | Direct Fit | `Copy` | `$.ship_to_postal_cd` | 直接対応 (ship_to_postal_cd -> ship_to_postal_code) |
| `ship_to_address` | 必須 | Transform Fit | `Concat` | `$.ship_to_prefecture, $.ship_to_city, $.ship_to_street` | 分割項目群 (ship_to_prefecture, ship_to_city, ship_to_street) を連結して ship_to_address を生成 |
| `full_name` | 必須 | Direct Fit | `Copy` | `$.ship_to_contact_name` | 直接対応 (ship_to_contact_name -> full_name) |
| `picking_note` | 任意 | Transform Fit | `Cast` | `$.order_memo` | 最大長 120 文字への切り詰め（情報欠落あり） |
| `declared_value_jpy` | 必須 | Direct Fit | `Copy` | `$.total_amount` | 直接対応 (total_amount -> declared_value_jpy) |
| `total_quantity_pcs` | 必須 | Composite Fit | `Aggregate` | `$.lines[*].order_qty, $.lines[*].item_cd, $.pieces_per_box` | 明細 order_qty × 単位換算API(erp_get_uom_conversion.pieces_per_box) を全明細で合算して total_quantity_pcs を算出 |
| `cold_chain_logger_serial` | 任意 | Gap | `-` | `-` | コールドチェーン温度ロガー個体番号（ERP側に存在しないWMS専用管理項目） を生成する連携元フィールドまたは業務ルール |
| `aux_tag_code` | 任意 | Confirmation Required | `-` | `-` | 補助タグコード（仕様書に業務上の用途・許容値記載なし） の業務仕様・決定条件 |
| `line_seq` | 必須 | Transform Fit | `Cast` | `$.items[*].line_no` | 型変換 (string -> integer) |
| `sku_id` | 必須 | Lookup Fit | `Lookup` | `$.lines[*].item_cd` | 異なるID体系間の照合: item_cd を wms_lookup_sku 経由で sku_id に変換 |
| `quantity_pcs` | 必須 | Composite Fit | `ConvertUnit` | `$.lines[*].order_qty, $.lines[*].item_cd, $.pieces_per_box` | 単位換算API(erp_get_uom_conversion)から入数(pieces_per_box)を取得し BOX->PCS 変換 |
| `line_value_jpy` | 必須 | Direct Fit | `Copy` | `$.lines[*].line_amount` | 直接対応 (line_amount -> line_value_jpy) |

## 3. API実行フロー（トポロジカル順序）

| 順序 | ステップID | API | 冪等性 | 依存ステップ |
| --- | --- | --- | --- | --- |
| 1 | `step_source_read` | `GET /api/v1/orders/{order_no}` | 冪等 | - |
| 2 | `step_lookup_1` | `GET /api/v1/orders/{order_no}/lines` | 冪等 | step_source_read |
| 3 | `step_lookup_2` | `GET /api/v1/products/{item_cd}/uom-conversions` | 冪等 | step_source_read |
| 4 | `step_lookup_3` | `GET /wms/v2/partners` | 冪等 | step_source_read |
| 5 | `step_lookup_4` | `GET /wms/v2/skus` | 冪等 | step_source_read |
| 6 | `step_target_write` | `POST /wms/v2/outbound-orders` | 冪等 | step_source_read, step_lookup_1, step_lookup_2, step_lookup_3, step_lookup_4 |

## 4. 未確認事項（仮定台帳より）

- **Q-001** (業務仕様責任者): wms_lookup_partner の default_warehouse_id を warehouse_id の決定ルールとして常に使用してよいか。 — 未確認時: 未確認の間は仮定案(Assumption Required)として扱い本番確定しない

## 5. 設計候補比較（案A〜案E）

| 設計案 | 完全性(%) | API呼出数 | 遅延(ms) | 保守工数(h) | 変更耐性 | パレート最適 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 案A：直接連携型 | 61.1 | 2 | 115 | 13.5 | 0.0 | Yes |
| 案B：マスター参照型（オンデマンド） | 88.9 | 6 | 225 | 31.6 | 11.1 | Yes |
| 案C：キャッシュ利用型 | 88.9 | 2 | 131 | 39.6 | 14.1 | Yes |
| 案D：事前マスター同期型 | 88.9 | 6 | 225 | 47.6 | 19.1 | Yes |
| 案E：中間データモデル型（共通セマンティックモデル） | 88.9 | 6 | 233 | 50.8 | 43.1 | Yes |

## 6. 選択した候補の評価

- `system_b_wms:wms_create_outbound_order:request:$.source_order_ref` · 69.50点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.partner_id` · 50.00点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.warehouse_id` · 42.00点 · 確信度 未校正 · 業務ルールの承認待ち
- `system_b_wms:wms_create_outbound_order:request:$.requested_ship_at` · 92.44点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.order_status` · 74.21点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.priority_level` · 61.38点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.ship_to_postal_code` · 100.00点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.ship_to_address` · 94.00点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.recipient.contact.full_name` · 76.41点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.picking_note` · 60.16点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.declared_value_jpy` · 57.84点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.total_quantity_pcs` · 93.00点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.cold_chain_logger_serial` · 未選択
- `system_b_wms:wms_create_outbound_order:request:$.aux_tag_code` · 未選択
- `system_b_wms:wms_create_outbound_order:request:$.lines[*].line_seq` · 47.91点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.lines[*].sku_id` · 70.14点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.lines[*].quantity_pcs` · 81.14点 · 確信度 未校正 · 未校正
- `system_b_wms:wms_create_outbound_order:request:$.lines[*].line_value_jpy` · 90.39点 · 確信度 未校正 · 未校正
