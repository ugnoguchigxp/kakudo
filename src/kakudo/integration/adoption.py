"""One scoped decision for saved designs, executions and exports."""

from __future__ import annotations

from typing import Iterable


# Do not project submitted bodies, keys or personally identifying examples
# into RFP summaries or PoC search results.
VIRTUAL_RESULT_FIELDS = (
    "design_id",
    "run_id",
    "scenario",
    "success",
    "error",
    "state_assertions",
    "adoption",
    "reasons",
    "scope",
)


def decision(
    blockers: Iterable[str],
    *,
    run: bool | None,
    preview: bool = False,
    required_proofs: Iterable[tuple[str, str]] = (),
) -> dict:
    reasons = list(blockers)
    reasons.extend(f"{name} · {status}" for name, status in required_proofs if status != "PROVEN")
    if preview:
        reasons.append("試作条件を含みます")
    if run is False:
        reasons.append("仮想実行が未完了です")
    return {
        "adoption": "HOLD" if reasons else ("READY" if run else "AWAITING_RUN"),
        "reasons": list(dict.fromkeys(reasons)),
        "scope": "入力仕様・提示された仮想データの範囲。実APIの挙動と本番稼働は未検証",
    }


def network_decision(plan, run=None, *, routing_source=None) -> dict:
    reasons = []
    if plan.solver_status != "OPTIMAL" or plan.optimality_proof != "PROVEN_OPTIMAL":
        reasons.append("最適性未確認")
    if not plan.read_contracts or not plan.links:
        reasons.append("入力契約が未登録です。再設計してください")
    for link in plan.links:
        counts = link.review.get("counts", {})
        if link.missing_required_fields or link.covered_required != link.total_required:
            reasons.append(f"{link.link_id} 必須不足")
        if (
            not counts
            or counts.get("review")
            or link.confirmation_required_fields
            or counts.get("automatic", 0) + counts.get("confirmed", 0) < link.covered_required
        ):
            reasons.append(f"{link.link_id} 確認待ち")
    if any(not t.approved for t in plan.selected_tables):
        reasons.append("未承認の変換表")
    if routing_source == "synthetic":
        reasons.append("合成試験用の分割規則")
    return decision(reasons, run=run, preview=any(link.review.get("preview", True) for link in plan.links))
