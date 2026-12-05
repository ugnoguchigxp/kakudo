"""Export and deterministically reload & re-execute complete integration design bundles."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

import yaml

from .evolution import EvolutionReport
from .fitgap import FitGapReport
from .optimizer import OptimizationResult
from .planner import ArchitecturePlan, IntegrationFlow
from .schema import IntegrationModel
from .simulator import ExecutionResult, IntegrationExecutor, VirtualSystemA, VirtualSystemB
from .verifier import VerificationSuiteResult


class DesignBundle(IntegrationModel):
    schema_version: int = 1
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
    fg_by_id = {item.target_field_id: item for item in bundle.fit_gap.items}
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

    return "\n".join(lines) + "\n"


def export_design_bundle(bundle: DesignBundle, output_dir: Path) -> dict[str, Path]:
    """Export JSON, YAML, CSV, and Markdown deliverables to output_dir."""
    output_dir.mkdir(parents=True, exist_ok=True)
    data = bundle.model_dump(mode="json")

    json_path = output_dir / "integration-design.json"
    json_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    yaml_path = output_dir / "integration-design.yaml"
    yaml_path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")

    csv_path = output_dir / "field-mappings.csv"
    with csv_path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow([
            "target_field_id", "field_name", "required", "fit_gap_category",
            "dsl_op", "source_field_ids", "required_apis", "requires_confirmation", "rationale",
        ])
        for item in bundle.fit_gap.items:
            cand = bundle.optimization.selected_mappings.get(item.target_field_id)
            writer.writerow([
                item.target_field_id,
                item.field_name,
                item.required,
                item.category,
                cand.dsl.op if cand else "NONE",
                "|".join(item.source_field_ids),
                "|".join(item.required_apis),
                cand.requires_confirmation if cand else True,
                item.rationale,
            ])

    md_path = output_dir / "integration-report.md"
    md_path.write_text(_render_markdown(bundle), encoding="utf-8")

    return {
        "json": json_path,
        "yaml": yaml_path,
        "csv": csv_path,
        "markdown": md_path,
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
    text = bundle_path.read_text(encoding="utf-8")
    if bundle_path.suffix.lower() in {".yaml", ".yml"}:
        raw = yaml.safe_load(text)
    else:
        raw = json.loads(text)
    bundle = DesignBundle.model_validate(raw)
    executor = IntegrationExecutor(sys_a, sys_b)
    return executor.execute_order_to_outbound(
        bundle.flow,
        bundle.optimization.selected_mappings,
        order_no,
        accepted_assumptions=accepted_assumptions,
    )
