"""Export and deterministically reload & re-execute complete integration design bundles."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

import yaml
from pydantic import Field

from .contracts import fingerprint
from .evolution import EvolutionReport
from .fitgap import FitGapReport
from .hub_simulator import DistributedFaultScenario, MultiSystemOrchestrator
from .middleware import MiddlewareCatalog
from .optimizer import OptimizationResult
from .planner import ArchitecturePlan, IntegrationFlow
from .schema import IntegrationModel, SystemSpec
from .simulator import (
    ExecutionResult,
    IntegrationExecutor,
    VirtualSystemA,
    VirtualSystemB,
)
from .split_shipments import SplitShipmentBatch
from .topology import TopologyResult
from .verifier import VerificationSuiteResult


class DesignBundle(IntegrationModel):
    schema_version: int = 2
    design_id: str = ""
    review: dict[str, Any] = Field(default_factory=dict)
    history: list[dict[str, Any]] = Field(default_factory=list)
    assumptions: dict[str, Any] = Field(default_factory=dict)
    checksum: str = ""
    title: str
    source_system_id: str
    target_system_id: str
    source_api_id: str
    target_api_id: str
    api_correspondence: list[dict[str, Any]]
    optimization: OptimizationResult
    fit_gap: FitGapReport
    flow: IntegrationFlow
    verification: VerificationSuiteResult
    execution: ExecutionResult
    architecture_plans: list[ArchitecturePlan]
    ledger_entries: list[dict[str, Any]]
    questions: list[dict[str, Any]]
    test_samples: list[dict[str, Any]]
    evolution: EvolutionReport | None = None


def _render_markdown(bundle: DesignBundle) -> str:
    lines: list[str] = [
        f"# {bundle.title}",
        f"設計ID `{bundle.flow.design_id}` · 試作結果（採用保留）",
        "",
        f"- 連携元: `{bundle.source_system_id}` / `{bundle.source_api_id}`",
        f"- 連携先: `{bundle.target_system_id}` / `{bundle.target_api_id}`",
        f"- 最適化状態: `{bundle.optimization.status}` (ソルバー: `{bundle.optimization.solver_status}`)",
        f"- Z3形式検証: `PROVEN={bundle.verification.counts.get('PROVEN', 0)}` / "
        f"`COUNTEREXAMPLE={bundle.verification.counts.get('COUNTEREXAMPLE', 0)}` / "
        f"`NOT_MODELED={bundle.verification.counts.get('NOT_MODELED', 0)}`",
        f"- 仮想API実行検証: `{'成功' if bundle.execution.success else '失敗'}` (対象受注: `{bundle.execution.order_no}`)",
        "",
        "## 1. API対応表",
        "",
        "| 区分 | システム | API ID | メソッド / パス | 業務目的 |",
        "| --- | --- | --- | --- | --- |",
    ]
    for row in bundle.api_correspondence:
        lines.append(f"| {row['role']} | {row['system_id']} | `{row['api_id']}` | `{row['method']} {row['path']}` | {row['purpose']} |")

    lines.extend([
        "",
        "## 2. フィールドマッピング定義 & Fit & Gap",
        "",
        "| 連携先項目 | 必須 | Fit & Gap | DSL演算 | 連携元項目 | 根拠・確認事項 |",
        "| --- | --- | --- | --- | --- | --- |",
    ])
    for item in bundle.fit_gap.items:
        cand = bundle.optimization.selected_mappings.get(item.target_field_id)
        op = cand.dsl.op if cand else "-"
        srcs = ", ".join(s.rsplit(":", 1)[-1] for s in item.source_field_ids) or "-"
        note = "; ".join(item.missing_info) if item.missing_info else item.rationale
        lines.append(
            f"| `{item.field_name}` | {'必須' if item.required else '任意'} | {item.category} | `{op}` | `{srcs}` | {note} |"
        )

    lines.extend([
        "",
        "## 3. API実行フロー（トポロジカル順序）",
        "",
        "| 順序 | ステップID | API | 冪等性 | 依存ステップ |",
        "| --- | --- | --- | --- | --- |",
    ])
    for idx, step in enumerate(bundle.flow.steps, 1):
        deps = ", ".join(step.depends_on) or "-"
        lines.append(f"| {idx} | `{step.step_id}` | `{step.method} {step.path}` | {'冪等' if step.idempotent else '非冪等'} | {deps} |")

    lines.extend([
        "",
        "## 4. 未確認事項（仮定台帳より）",
        "",
    ])
    if not bundle.questions:
        lines.append("未確認事項はありません。")
    else:
        for q in bundle.questions:
            lines.append(f"- **{q['id']}** ({q['contact']}): {q['question']} — 未確認時: {q['fallback']}")

    lines.extend([
        "",
        "## 5. 設計候補比較（案A〜案E）",
        "",
        "| 設計案 | 完全性(%) | API呼出数 | 遅延(ms) | 保守工数(h) | 変更耐性 | パレート最適 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ])
    for plan in bundle.architecture_plans:
        m = plan.metrics
        lines.append(
            f"| {m.label} | {m.completeness:.1f} | {m.api_call_count} | {m.estimated_latency_ms} | "
            f"{m.impl_maintenance_cost_hours:.1f} | {m.change_resilience:.1f} | {'Yes' if m.pareto_optimal else 'No'} |"
        )

    lines.extend(["", "## 6. 選択した候補の評価", ""])
    for fid, item in bundle.review.get("fields", {}).items():
        row = next((r for r in item["candidates"] if r["candidate_id"] == item["selected_id"]), None)
        if row:
            pct = row["confidence"]["pct"]
            confidence = f"{pct:.2f}%" if pct is not None else "未校正"
            lines.append(f"- `{fid}` · {row['score']:.2f}点 · 確信度 {confidence} · {row['reason']}")
        else:
            lines.append(f"- `{fid}` · 未選択")
    return "\n".join(lines) + "\n"


def export_design_bundle(bundle: DesignBundle, output_dir: Path) -> dict[str, Path]:
    """Export JSON, YAML, CSV, and Markdown deliverables to output_dir."""
    output_dir.mkdir(parents=True, exist_ok=True)
    if (
        bundle.schema_version != 2
        or bundle.flow.design_id != bundle.flow.signature(bundle.optimization.selected_mappings)
        or bundle.execution.design_id != bundle.flow.design_id
    ):
        raise ValueError("設計と実行記録の版が一致しません")
    data = bundle.model_dump(mode="json", exclude={"checksum"})
    # The RFP input envelope has a 64 KiB limit. Omit only defaults restored by the v2 model.
    data["flow"] = bundle.flow.model_dump(mode="json", exclude_defaults=True)
    data["optimization"]["selected_mappings"] = {
        k: c.model_dump(mode="json", exclude_defaults=True) for k, c in bundle.optimization.selected_mappings.items()
    }
    data["design_id"] = bundle.flow.design_id
    data["checksum"] = fingerprint(data)

    json_path = output_dir / "integration-design.json"
    json_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    yaml_path = output_dir / "integration-design.yaml"
    yaml_path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")

    csv_path = output_dir / "field-mappings.csv"
    with csv_path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(
            [
                "target_field_id",
                "field_name",
                "required",
                "fit_gap_category",
                "dsl_op",
                "source_field_ids",
                "required_apis",
                "requires_confirmation",
                "rationale",
                "design_id",
                "candidate_id",
                "score",
                "confidence_pct",
                "status",
            ]
        )
        for item in bundle.fit_gap.items:
            cand = bundle.optimization.selected_mappings.get(item.target_field_id)
            field = bundle.review.get("fields", {}).get(item.target_field_id, {})
            row = next(
                (r for r in field.get("candidates", []) if cand and cand.candidate_id == r["candidate_id"]), {}
            )
            writer.writerow(
                [
                    item.target_field_id,
                    item.field_name,
                    item.required,
                    item.category,
                    cand.dsl.op if cand else "NONE",
                    "|".join(item.source_field_ids),
                    "|".join(item.required_apis),
                    cand.requires_confirmation if cand else True,
                    item.rationale,
                    bundle.flow.design_id,
                    cand.candidate_id if cand else "",
                    cand.semantic_score / 100 if cand else "",
                    row.get("confidence", {}).get("pct"),
                    field.get("status", ""),
                ]
            )

    md_path = output_dir / "integration-report.md"
    md_path.write_text(_render_markdown(bundle), encoding="utf-8")

    return {
        "json": json_path,
        "yaml": yaml_path,
        "csv": csv_path,
        "markdown": md_path,
    }


def _read_bundle(bundle_path: Path) -> dict:
    text = bundle_path.read_text(encoding="utf-8")
    if bundle_path.suffix.lower() in {".yaml", ".yml"}:
        raw = yaml.safe_load(text)
    else:
        raw = json.loads(text)
    if not isinstance(raw, dict):
        raise ValueError("設計ファイル形式が不正です")
    if raw.get("schema_version") not in (2, "kakudo.integration-design.v2"):
        raise ValueError("旧版は閲覧専用です。現行仕様から再計算してください")
    if raw.get("checksum") != fingerprint({k: v for k, v in raw.items() if k != "checksum"}):
        raise ValueError("設計の検査値が一致しません")
    return raw


def network_spec_id(systems: dict[str, SystemSpec], catalog: MiddlewareCatalog) -> str:
    """Hash the system and conversion specifications independently of dictionary insertion order."""
    specs = {**systems, catalog.hub_id: catalog.to_hub_system_spec()}
    return fingerprint([catalog.execution_spec(), {k: v.model_dump(mode="json") for k, v in specs.items()}])


def network_design_id(data: dict, plan: TopologyResult) -> str:
    return fingerprint(
        [
            data["spec_id"],
            plan.signature(),
            data["policies"],
            data["project_policy"],
            data["history"],
            {link.link_id: link.review for link in plan.links},
        ]
    )


def execute_network_bundle(
    bundle: Path | dict,
    systems: dict[str, SystemSpec],
    catalog: MiddlewareCatalog,
    order_no: str = "ORD-2026-0001",
    *,
    fault: DistributedFaultScenario = "none",
    db_path: str = ":memory:",
    split_shipments: SplitShipmentBatch | None = None,
) -> dict:
    """Replay a saved multi-system design against the matching catalog, without a solver or model."""
    data = _read_bundle(bundle) if isinstance(bundle, Path) else bundle
    if (
        data.get("schema_version") != "kakudo.integration-design.v2"
        or data.get("version") != "v1"
        or data.get("scenario") not in {"bidirectional", "four_system"}
        or data.get("checksum") != fingerprint({k: v for k, v in data.items() if k != "checksum"})
    ):
        raise ValueError("保存版の形式または検査値が一致しません")
    plan = TopologyResult.model_validate(data["network"])
    if network_spec_id(systems, catalog) != data["spec_id"] or network_design_id(data, plan) != data["design_id"]:
        raise ValueError("中継の設計・参照表の版が一致しません")
    from .adoption import network_decision

    orch = MultiSystemOrchestrator(catalog, design=plan, db_path=db_path)
    try:
        if data["scenario"] == "bidirectional":
            if split_shipments is not None:
                raise ValueError("分割出荷の反映には4システムの保存設計が必要です")
            result = orch.execute_bidirectional(order_no, scenario=fault)
        else:
            result = orch.execute_end_to_end(order_no, scenario=fault, split_shipments=split_shipments)
    finally:
        orch.close()
    return {
        **result.model_dump(mode="json"),
        "schema_version": "kakudo.integration-run.v2",
        "design_id": data["design_id"],
        "topology_id": result.design_id,
        **network_decision(plan, result.success, routing_source=result.routing_source),
        "preview": data["review"]["preview"],
    }


def load_and_execute_bundle(
    bundle_path: Path,
    sys_a: VirtualSystemA,
    sys_b: VirtualSystemB,
    order_no: str,
    *,
    accepted_assumptions: dict[str, Any] | None = None,
) -> ExecutionResult:
    """Reload an exported JSON or YAML bundle and execute deterministically without LLM."""
    raw = _read_bundle(bundle_path)
    if raw["schema_version"] == "kakudo.integration-design.v2":
        if raw.get("scenario") != "uni" or raw.get("version") != "v1":
            raise ValueError("この仮想APIは片方向のWMS v1用です")
        flow = IntegrationFlow.model_validate(raw["flow"])
        selection = OptimizationResult.model_validate({k: raw[k] for k in OptimizationResult.model_fields})
        if flow.signature(selection.selected_mappings) != raw["design_id"] or flow.design_id != raw["design_id"]:
            raise ValueError("設計IDと選択した変換が一致しません")
        return IntegrationExecutor(sys_a, sys_b).execute_order_to_outbound(
            flow, selection.selected_mappings, order_no, accepted_assumptions=accepted_assumptions
        )
    bundle = DesignBundle.model_validate(raw)
    if (
        bundle.design_id != bundle.flow.signature(bundle.optimization.selected_mappings)
        or bundle.execution.design_id != bundle.design_id
    ):
        raise ValueError("異なる設計の記録です")
    executor = IntegrationExecutor(sys_a, sys_b)
    return executor.execute_order_to_outbound(
        bundle.flow,
        bundle.optimization.selected_mappings,
        order_no,
        accepted_assumptions=accepted_assumptions,
    )
