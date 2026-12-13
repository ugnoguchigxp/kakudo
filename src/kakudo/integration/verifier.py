"""Z3 formal verification of DSL transformations, conservation laws, bounds, enums, state machines, and CP-SAT optimality."""

from __future__ import annotations

import time
from collections import defaultdict
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal
from typing import TYPE_CHECKING, Any, Literal, cast

import z3
from pydantic import Field

from .contracts import ORDER_CODES
from .dsl import DslNode
from .schema import ApiSpec, FieldSpec, IntegrationModel

if TYPE_CHECKING:
    from .middleware import ConversionTableSpec
    from .optimizer import OptimizationResult, OptimizationWeights
    from .synthesis import MappingCandidate

VerificationStatus = Literal["PROVEN", "COUNTEREXAMPLE", "UNKNOWN", "NOT_MODELED"]


class PropertyProof(IntegrationModel):
    property_name: str
    target_field_id: str | None = None
    status: VerificationStatus
    scope: str
    assumptions: list[str] = Field(default_factory=list)
    counterexample: dict[str, Any] | None = None
    violation_detail: str | None = None
    solver_time_ms: float = 0.0


class VerificationSuiteResult(IntegrationModel):
    proofs: list[PropertyProof]
    counts: dict[VerificationStatus, int]
    all_modeled_proven: bool


def _to_int_bounds(field: FieldSpec, scale: int = 0) -> tuple[int | None, int | None]:
    mul = 10**scale
    lo = (int((Decimal(str(field.minimum)) * mul).to_integral_value(rounding=ROUND_CEILING))
          if field.minimum is not None else None)
    hi = (int((Decimal(str(field.maximum)) * mul).to_integral_value(rounding=ROUND_FLOOR))
          if field.maximum is not None else None)
    return lo, hi


def _solve_counterexample(
    solver: z3.Solver, vars_map: dict[str, z3.ExprRef]
) -> tuple[VerificationStatus, dict[str, Any] | None, str | None]:
    res = solver.check()
    if res == z3.unsat:
        return "PROVEN", None, None
    if res == z3.sat:
        model = solver.model()
        ce = {name: str(model.eval(var, model_completion=True)) for name, var in vars_map.items()}
        return "COUNTEREXAMPLE", ce, None
    return "UNKNOWN", None, solver.reason_unknown()


class FormalVerifier:
    """SMT formal verifier using Z3 with explicit scope, assumptions, and counterexamples."""

    def __init__(self, timeout_ms: int = 1000):
        self.timeout_ms = timeout_ms

    def _new_solver(self) -> z3.Solver:
        s = z3.Solver()
        s.set(timeout=self.timeout_ms)
        return s

    def verify_unit_conservation(
        self,
        source_field: FieldSpec,
        target_field: FieldSpec,
        *,
        factor: int | None = None,
        factor_range: tuple[int, int] = (1, 10000),
        apply_conversion: bool = True,
        guard_bounds: bool = False,
    ) -> PropertyProof:
        """Verify physical quantity conservation: source_qty * factor == target_qty (in base PCS)."""
        t0 = time.perf_counter()
        s = self._new_solver()
        qty = z3.Int("source_qty")
        k = z3.Int("pieces_per_box")
        lo, hi = _to_int_bounds(source_field)
        s.add(qty >= (lo if lo is not None else 1))
        if hi is not None:
            s.add(qty <= hi)
        if factor is not None:
            s.add(k == factor)
        else:
            s.add(k >= factor_range[0], k <= factor_range[1])

        out_qty = cast(z3.ArithRef, qty * k) if apply_conversion else qty
        t_lo, t_hi = _to_int_bounds(target_field)
        violations = [cast(z3.BoolRef, out_qty != qty * k)]
        if t_lo is not None:
            violations.append(cast(z3.BoolRef, out_qty < t_lo))
        if t_hi is not None:
            violations.append(cast(z3.BoolRef, out_qty > t_hi))
        invalid = z3.Or(*violations[1:])
        if guard_bounds:
            # The write guard is evaluated on the DSL result. The reference uses physical units.
            reference = cast(z3.ArithRef, qty * k)
            safe = z3.And(
                reference >= t_lo if t_lo is not None else True, reference <= t_hi if t_hi is not None else True
            )
            s.add(z3.Or(safe != z3.Not(invalid), z3.And(safe, violations[0])))
        else:
            s.add(z3.Or(*violations))

        status, ce, reason = _solve_counterexample(s, {"source_qty": qty, "pieces_per_box": k})
        detail = None
        if status == "COUNTEREXAMPLE":
            assert ce is not None  # _solve_counterexample returns a model for COUNTEREXAMPLE
            detail = f"物理数量不整合または上限超過: source_qty={ce['source_qty']}, pieces_per_box={ce['pieces_per_box']}"
        elif status == "UNKNOWN":
            detail = reason
        return PropertyProof(
            property_name="guarded_unit_conservation" if guard_bounds else "unit_conservation",
            target_field_id=target_field.field_id,
            status=status,
            scope=f"{source_field.name} ({source_field.unit}) -> {target_field.name} ({target_field.unit})",
            assumptions=[
                f"入数範囲 {factor_range[0]}..{factor_range[1]}" if factor is None else f"固定換算係数 {factor}",
                "単位換算APIの入数は正整数である",
            ],
            counterexample=ce,
            violation_detail=detail,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    @staticmethod
    def _factor_bounds(node: DslNode, fields: dict[str, FieldSpec]) -> tuple[int, int] | None:
        if node.op != "ConvertUnit" or len(node.args) != 2 or node.factor is not None:
            return None
        qty, lookup = node.args
        if qty.op != "Copy" or lookup.op != "Lookup" or len(lookup.args) != 1 or lookup.args[0].op != "Copy":
            return None
        sf = fields.get(qty.field_id or "")
        key = fields.get(lookup.args[0].field_id or "")
        if (
            not key
            or not sf
            or key.api_id != sf.api_id
            or key.parent_array_path != sf.parent_array_path
            or key.name != lookup.lookup_key
            or sf.unit != node.from_unit
        ):
            return None
        result = next(
            (
                f
                for f in fields.values()
                if f.api_id == lookup.lookup_api_id
                and f.direction == "response"
                and f.name == lookup.lookup_result_field
                and f.data_type == "integer"
            ),
            None,
        )
        if result:
            low, high = _to_int_bounds(result)
            if low is not None and high is not None and 0 < low <= high:
                return low, high
        return None

    def verify_dsl_unit_ast(
        self,
        source_fields: dict[str, FieldSpec],
        target_field: FieldSpec,
        node: DslNode,
        *,
        factor_range: tuple[int, int] = (1, 10000),
        max_lines: int = 3,
    ) -> PropertyProof:
        """Translate ConvertUnit / Aggregate(sum, ConvertUnit) DSL ASTs into Z3 and verify bounded line conservation."""
        t0 = time.perf_counter()
        if node.op == "Aggregate" and node.agg_op == "sum" and node.args and node.args[0].op == "ConvertUnit":
            inner = node.args[0]
            qty_ref = inner.args[0].field_id if inner.args and inner.args[0].op == "Copy" else None
            sf = source_fields.get(qty_ref or "")
            bounds = self._factor_bounds(inner, source_fields)
            abstract = len(inner.args) == 1 and inner.factor is None
            if (
                not sf
                or max_lines < 1
                or (not abstract and not bounds)
                or inner.to_unit != target_field.unit
                or sf.unit != inner.from_unit
                or sf.semantic_role != target_field.semantic_role
                or len(node.args) != 1
                or node.array_path != sf.parent_array_path
            ):
                return PropertyProof(
                    property_name="aggregate_unit_conservation",
                    target_field_id=target_field.field_id,
                    status="NOT_MODELED",
                    scope=f"集約DSL AST検証 ({target_field.name})",
                    assumptions=["対象ソース項目が未解決"],
                )
            s = self._new_solver()
            lo, hi = _to_int_bounds(sf)
            factor_range = bounds or factor_range
            length = z3.Int("line_count")
            s.add(length >= 1, length <= max_lines)
            expected: z3.ArithRef = z3.IntVal(0)
            line_vars: dict[str, z3.ExprRef] = {"count": length}
            line_terms: list[z3.ArithRef] = []
            for idx in range(max_lines):
                q_i = z3.Int(f"line_{idx}_qty")
                k_i = z3.Int(f"line_{idx}_pack")
                s.add(q_i >= (lo if lo is not None else 1))
                if hi is not None:
                    s.add(q_i <= hi)
                s.add(k_i >= factor_range[0], k_i <= factor_range[1])
                line_vars[f"line_{idx}_qty"] = q_i
                line_vars[f"line_{idx}_pack"] = k_i
                # Reference balance accumulates all order lines. The AST must read this same array.
                expected = cast(z3.ArithRef, z3.If(idx < length, expected + cast(z3.ArithRef, q_i * k_i), expected))
                line_terms.append(cast(z3.ArithRef, z3.If(idx < length, q_i * k_i, 0)))
            total_expr = cast(z3.ArithRef, z3.Sum(line_terms))
            t_lo, t_hi = _to_int_bounds(target_field)
            conds = [total_expr != expected]
            if t_lo is not None:
                conds.append(total_expr < t_lo)
            if t_hi is not None:
                conds.append(total_expr > t_hi)
            s.add(z3.Or(*conds))
            status, ce, reason = _solve_counterexample(s, line_vars)
            return PropertyProof(
                property_name="aggregate_unit_conservation",
                target_field_id=target_field.field_id,
                status=status,
                scope=f"DSL AST 集約数量保存 (1..{max_lines}行合計 -> {target_field.name})",
                assumptions=[
                    "入数は仮定値" if abstract else "同一明細キーの参照API仕様",
                    f"各明細数量 [{lo}, {hi}], 入数 {factor_range[0]}..{factor_range[1]}",
                ],
                counterexample=ce,
                violation_detail=f"集約数量境界違反: {ce}" if ce else reason,
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        return PropertyProof(
            property_name="aggregate_unit_conservation",
            target_field_id=target_field.field_id,
            status="NOT_MODELED",
            scope=f"DSL AST ({node.op})",
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_monetary_conservation(
        self,
        *,
        target_field_id: str,
        scale: int = 2,
        fx_num: int = 1,
        fx_den: int = 1,
        tolerance_ticks: int = 1,
    ) -> PropertyProof:
        """Verify monetary rounding error remains within tolerance ticks."""
        t0 = time.perf_counter()
        s = self._new_solver()
        src_ticks = z3.Int("src_amount_ticks")
        tgt_ticks = z3.Int("tgt_amount_ticks")
        s.add(src_ticks >= 0, src_ticks <= 100_000_000)
        s.add(tgt_ticks == cast(z3.ArithRef, src_ticks * fx_num) / fx_den)
        diff = cast(z3.ArithRef, cast(z3.ArithRef, tgt_ticks * fx_den) - cast(z3.ArithRef, src_ticks * fx_num))
        s.add(z3.Or(diff > tolerance_ticks * fx_den, diff < -tolerance_ticks * fx_den))
        status, ce, reason = _solve_counterexample(s, {"src_amount_ticks": src_ticks, "tgt_amount_ticks": tgt_ticks})
        return PropertyProof(
            property_name="monetary_conservation",
            target_field_id=target_field_id,
            status=status,
            scope=f"金額丸め誤差検証 (scale={scale}, fx={fx_num}/{fx_den}, tol={tolerance_ticks} tick)",
            assumptions=["金額は非負かつ固定小数点スケール内で表現される"],
            counterexample=ce,
            violation_detail=f"丸め誤差許容超過: {ce}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_required_presence(
        self,
        target_field: FieldSpec,
        candidate: MappingCandidate | None,
        source_fields: dict[str, FieldSpec] | None = None,
    ) -> PropertyProof:
        """Encode source required/nullable domain and DSL guards (Default/Conditional) into Z3."""
        t0 = time.perf_counter()
        if candidate is None or candidate.dsl.op in {"Reject", "Require"}:
            return PropertyProof(
                property_name="required_field_presence",
                target_field_id=target_field.field_id,
                status="COUNTEREXAMPLE",
                scope=f"必須項目充足性 ({target_field.name})",
                assumptions=["必須フィールドは非NULLかつ非欠損でなければならない"],
                counterexample={"source_state": "missing_or_unconfirmed"},
                violation_detail=f"必須項目 {target_field.name} に確定可能なマッピングがありません",
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )

        s = self._new_solver()
        vars_map: dict[str, z3.ExprRef] = {}
        src_catalog = source_fields or {}

        def _node_valid(node: DslNode) -> z3.BoolRef:
            if node.op == "Copy":
                if node.field_id is None:
                    return z3.BoolVal(node.value is not None)
                sf = src_catalog.get(node.field_id)
                key = sf.name if sf else node.field_id.rsplit(":", 1)[-1]
                p = vars_map.setdefault(f"{key}_present", z3.Bool(f"{key}_present"))
                nn = vars_map.setdefault(f"{key}_non_null", z3.Bool(f"{key}_non_null"))
                if sf is not None:
                    if sf.required:
                        s.add(p == True)  # noqa: E712
                    if not sf.nullable:
                        s.add(nn == True)  # noqa: E712
                else:
                    s.add(p == True, nn == True)  # noqa: E712
                return cast(z3.BoolRef, z3.And(p, nn))
            if node.op == "Default":
                fallback_ok = z3.BoolVal(node.value is not None)
                if node.args:
                    return cast(z3.BoolRef, z3.Or(_node_valid(node.args[0]), fallback_ok))
                return fallback_ok
            if node.op == "Conditional" and len(node.args) == 3:
                cond_var = z3.Bool("branch_condition")
                vars_map["branch_condition"] = cond_var
                return cast(z3.BoolRef, z3.If(cond_var, _node_valid(node.args[1]), _node_valid(node.args[2])))
            if node.op == "Lookup":
                # Lookup preserves presence only if all input keys are valid AND master/table record exists
                key_ok = z3.And(*(_node_valid(a) for a in node.args)) if node.args else z3.BoolVal(True)
                master_found = z3.Bool(f"lookup_{node.lookup_api_id}_found")
                s.add(master_found == True)  # noqa: E712
                return cast(z3.BoolRef, z3.And(key_ok, master_found))
            if node.args:
                return cast(z3.BoolRef, z3.And(*(_node_valid(arg) for arg in node.args)))
            return z3.BoolVal(True)

        output_ok = _node_valid(candidate.dsl)
        if not target_field.nullable and target_field.required:
            s.add(z3.Not(output_ok))
        else:
            s.add(z3.BoolVal(False))

        status, ce, reason = _solve_counterexample(s, vars_map)
        detail = None
        if status == "COUNTEREXAMPLE":
            detail = f"連携元項目が任意またはNullableのため必須非NULL出力が保証されません: {ce}"
        elif status == "UNKNOWN":
            detail = reason
        return PropertyProof(
            property_name="required_field_presence",
            target_field_id=target_field.field_id,
            status=status,
            scope=f"必須項目非欠損 ({target_field.name})",
            assumptions=["連携元API仕様の required / nullable 契約およびマスター存在前提"],
            counterexample=ce,
            violation_detail=detail,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_numeric_bounds(
        self,
        source_field: FieldSpec,
        target_field: FieldSpec,
        *,
        factor: int = 1,
    ) -> PropertyProof:
        """Verify source domain mapped by linear scale stays inside target [min, max]."""
        t0 = time.perf_counter()
        s = self._new_solver()
        x = z3.Int("x")
        s_lo, s_hi = _to_int_bounds(source_field)
        t_lo, t_hi = _to_int_bounds(target_field)
        if s_lo is not None:
            s.add(x >= s_lo)
        if s_hi is not None:
            s.add(x <= s_hi)
        if s_lo is None and s_hi is None:
            return PropertyProof(
                property_name="numeric_bounds",
                target_field_id=target_field.field_id,
                status="NOT_MODELED",
                scope=f"{source_field.name} -> {target_field.name}",
                assumptions=["入力数値範囲がスキーマに未宣言のためモデル対象外"],
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        out = cast(z3.ArithRef, x * factor)
        conds: list[z3.BoolRef] = []
        if t_lo is not None:
            conds.append(cast(z3.BoolRef, out < t_lo))
        if t_hi is not None:
            conds.append(cast(z3.BoolRef, out > t_hi))
        if not conds:
            return PropertyProof(
                property_name="numeric_bounds",
                target_field_id=target_field.field_id,
                status="PROVEN",
                scope=f"{source_field.name} -> {target_field.name}",
                assumptions=["出力側に上下限なし"],
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        s.add(z3.Or(*conds))
        status, ce, reason = _solve_counterexample(s, {"x": x})
        return PropertyProof(
            property_name="numeric_bounds",
            target_field_id=target_field.field_id,
            status=status,
            scope=f"数値境界検証 ({source_field.name} * {factor} in [{t_lo}, {t_hi}])",
            assumptions=["入力値はOpenAPIスキーマの minimum/maximum を満たす"],
            counterexample=ce,
            violation_detail=f"出力境界超過: x={ce['x']}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_no_zero_division(self, divisor_field: FieldSpec | None, *, target_field_id: str) -> PropertyProof:
        """Verify division denominator cannot be zero."""
        t0 = time.perf_counter()
        s = self._new_solver()
        d = z3.Int("divisor")
        if divisor_field is not None:
            lo, hi = _to_int_bounds(divisor_field)
            if lo is not None:
                s.add(d >= lo)
            if hi is not None:
                s.add(d <= hi)
        s.add(d == 0)
        status, ce, reason = _solve_counterexample(s, {"divisor": d})
        return PropertyProof(
            property_name="no_zero_division",
            target_field_id=target_field_id,
            status=status,
            scope="ゼロ除算不在検証",
            assumptions=["分母の定義域はスキーマ境界に従う"],
            counterexample=ce,
            violation_detail="分母が0となる入力が存在します" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_enum_closure(
        self,
        source_field: FieldSpec,
        target_field: FieldSpec,
        mapping: dict[str, Any],
    ) -> PropertyProof:
        """Verify every source enum value maps into a valid target enum or bounded integer code set."""
        t0 = time.perf_counter()
        src_vals = [str(v) for v in (source_field.enum_values or [])]
        if target_field.enum_values:
            tgt_vals = {str(v) for v in target_field.enum_values}
        elif (
            target_field.code_system
            and target_field.data_type == "integer"
            and target_field.minimum is not None
            and target_field.maximum is not None
        ):
            tgt_vals = {str(i) for i in range(int(target_field.minimum), int(target_field.maximum) + 1)}
        else:
            tgt_vals = set()
        if not src_vals or not tgt_vals:
            return PropertyProof(
                property_name="enum_closure",
                target_field_id=target_field.field_id,
                status="NOT_MODELED",
                scope=f"{source_field.name} -> {target_field.name}",
                assumptions=["Enum定義が片側または両側に存在しない"],
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        s = self._new_solver()
        code_idx = z3.Int("source_enum_index")
        s.add(code_idx >= 0, code_idx < len(src_vals))
        invalid_indices = [
            i for i, sv in enumerate(src_vals)
            if sv not in mapping or str(mapping[sv]) not in tgt_vals
        ]
        if invalid_indices:
            s.add(z3.Or(*(code_idx == i for i in invalid_indices)))
        else:
            s.add(z3.BoolVal(False))
        status, ce, reason = _solve_counterexample(s, {"source_enum_index": code_idx})
        if ce is not None:
            bad_val = src_vals[int(ce["source_enum_index"])]
            ce["source_enum_value"] = bad_val
            ce["mapped_value"] = mapping.get(bad_val, "<UNMAPPED>")
        return PropertyProof(
            property_name="enum_closure",
            target_field_id=target_field.field_id,
            status=status,
            scope=f"Enum閉包性 ({source_field.name} -> {target_field.name})",
            assumptions=["入力Enumはスキーマ列挙値に限定される"],
            counterexample=ce,
            violation_detail=f"未定義Enum出力または欠落コード: {ce}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_state_transition_safety(self, *, allow_ship_after_cancel: bool = False) -> PropertyProof:
        """Verify forbidden order lifecycle transitions (CANCELLED -> SHIPPED) are unreachable."""
        t0 = time.perf_counter()
        s = self._new_solver()
        curr = z3.Int("current_state")
        nxt = z3.Int("next_state")
        s.add(curr >= 0, curr <= 3, nxt >= 0, nxt <= 3)
        if allow_ship_after_cancel:
            valid_trans = z3.Or(
                z3.And(curr == 0, nxt == 1),
                z3.And(curr == 1, nxt == 2),
                z3.And(curr == 1, nxt == 3),
                z3.And(curr == 3, nxt == 2),
            )
        else:
            valid_trans = z3.Or(
                z3.And(curr == 0, nxt == 1),
                z3.And(curr == 1, nxt == 2),
                z3.And(curr == 1, nxt == 3),
            )
        s.add(valid_trans)
        s.add(curr == 3, nxt == 2)
        status, ce, reason = _solve_counterexample(s, {"current_state": curr, "next_state": nxt})
        return PropertyProof(
            property_name="state_transition_safety",
            status=status,
            scope="業務状態遷移安全性 (CANCELLED -> SHIPPED 禁止)",
            assumptions=["API前処理条件ガードが状態遷移モデルどおり実装される"],
            counterexample=ce,
            violation_detail="取消済み受注からの出荷確定遷移が可能になっています" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_reversibility_and_loss(
        self,
        source_field: FieldSpec,
        target_field: FieldSpec,
        node: DslNode,
    ) -> PropertyProof:
        """Check whether a transformation is injective/reversible or exhibits information loss."""
        t0 = time.perf_counter()
        if (
            node.op == "Cast"
            and node.max_length is not None
            and (source_field.max_length is None or source_field.max_length > node.max_length)
        ):
            s = self._new_solver()
            len1 = z3.Int("len_x1")
            len2 = z3.Int("len_x2")
            s.add(len1 == node.max_length + 1)
            s.add(len2 == node.max_length)
            status, ce, reason = _solve_counterexample(s, {"len_x1": len1, "len_x2": len2})
            return PropertyProof(
                property_name="reversibility_no_loss",
                target_field_id=target_field.field_id,
                status=status,
                scope=f"可逆性・情報保存 ({source_field.name} -> {target_field.name})",
                assumptions=[f"maxLength {source_field.max_length} -> {node.max_length} の切り詰め"],
                counterexample=ce,
                violation_detail=f"{node.max_length}文字超過時に切り詰めによる情報欠落が発生します" if ce else reason,
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        if node.op == "Round" or (node.op == "Cast" and source_field.data_type == "decimal" and target_field.data_type == "integer"):
            s = self._new_solver()
            x1 = z3.Int("x1_cents")
            x2 = z3.Int("x2_cents")
            s.add(x1 >= 0, x2 >= 0, x1 != x2, x1 / 100 == x2 / 100)
            status, ce, reason = _solve_counterexample(s, {"x1_cents": x1, "x2_cents": x2})
            return PropertyProof(
                property_name="reversibility_no_loss",
                target_field_id=target_field.field_id,
                status=status,
                scope=f"可逆性・情報保存 ({source_field.name} -> {target_field.name})",
                assumptions=["小数第2位から整数への丸め変換"],
                counterexample=ce,
                violation_detail="異なる小数値が同一整数へ丸められ非可逆です" if ce else reason,
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        return PropertyProof(
            property_name="reversibility_no_loss",
            target_field_id=target_field.field_id,
            status="PROVEN",
            scope=f"可逆性 ({source_field.name} -> {target_field.name})",
            assumptions=["1対1写像・単射変換範囲内"],
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_cpsat_optimality(
        self,
        target_fields: list[FieldSpec],
        valid_candidates: list[MappingCandidate],
        api_index: dict[str, ApiSpec],
        result: OptimizationResult,
        *,
        weights: OptimizationWeights,
        source_capacities: dict[str, int] | None = None,
        requires: dict[str, list[str]] | None = None,
        excludes: list[tuple[str, str]] | None = None,
        previous_selection: set[str] | None = None,
        stability_bonus: int = 0,
        max_api_budget: int | None = None,
    ) -> Literal["PROVEN_OPTIMAL", "UNKNOWN"]:
        """Independently prove with Z3 that no strictly higher-scoring feasible selection exists."""
        if result.objective_value is None:
            return "UNKNOWN"
        from .optimizer import _candidate_utility

        s = self._new_solver()
        s.set(timeout=max(self.timeout_ms, 2000))
        x = {c.candidate_id: z3.Bool(f"zx_{i}") for i, c in enumerate(valid_candidates)}
        by_target: dict[str, list[MappingCandidate]] = defaultdict(list)
        for c in valid_candidates:
            by_target[c.target_field_id].append(c)

        all_apis = sorted({api_id for c in valid_candidates for api_id in c.required_apis})
        api_used = {api_id: z3.Bool(f"zapi_{i}") for i, api_id in enumerate(all_apis)}
        for c in valid_candidates:
            for api_id in c.required_apis:
                s.add(z3.Implies(x[c.candidate_id], api_used[api_id]))
        if max_api_budget is not None and api_used:
            s.add(cast(z3.ArithRef, z3.Sum([z3.If(v, 1, 0) for v in api_used.values()])) <= max_api_budget)

        uncovered: dict[str, z3.BoolRef] = {}
        for tf in target_fields:
            group = by_target.get(tf.field_id, [])
            if tf.required:
                if group:
                    u = z3.Bool(f"zunc_{tf.name}")
                    uncovered[tf.field_id] = u
                    s.add(z3.Sum([z3.If(u, 1, 0), *(z3.If(x[c.candidate_id], 1, 0) for c in group)]) == 1)
            else:
                if group:
                    s.add(cast(z3.ArithRef, z3.Sum([z3.If(x[c.candidate_id], 1, 0) for c in group])) <= 1)

        for src_id, cap in (source_capacities or {}).items():
            usages = [z3.If(x[c.candidate_id], 1, 0) for c in valid_candidates if src_id in c.source_field_ids]
            if usages:
                s.add(cast(z3.ArithRef, z3.Sum(usages)) <= cap)
        for cid, reqs in (requires or {}).items():
            if cid in x:
                for req in reqs:
                    if req in x:
                        s.add(z3.Implies(x[cid], x[req]))
                    else:
                        s.add(z3.Not(x[cid]))
        for left, right in (excludes or []):
            if left in x and right in x:
                s.add(z3.Not(z3.And(x[left], x[right])))

        prev_set = previous_selection or set()
        terms = []
        for c in valid_candidates:
            util = _candidate_utility(c, weights) + (stability_bonus if c.candidate_id in prev_set else 0)
            terms.append(z3.If(x[c.candidate_id], util, 0))
        for u in uncovered.values():
            terms.append(z3.If(u, -1_000_000, 0))
        for api_id, avar in api_used.items():
            api = api_index.get(api_id)
            lat = api.latency_ms if api else 40
            op_cost = round((api.cost_per_call if api else 0.001) * 1000)
            pen = weights.api_call + weights.latency_ms * lat + weights.operational_cost * op_cost
            terms.append(z3.If(avar, -pen, 0))

        obj = cast(z3.ArithRef, z3.Sum(terms) if terms else z3.IntVal(0))
        s.add(obj > result.objective_value)
        ans = s.check()
        if ans == z3.unsat:
            return "PROVEN_OPTIMAL"
        if ans == z3.sat:
            raise ValueError(
                f"SolverInconsistency: Z3 found a strictly better selection (> {result.objective_value})"
            )
        return "UNKNOWN"

    def verify_design(
        self,
        source_fields: dict[str, FieldSpec],
        target_fields: list[FieldSpec],
        optimization: OptimizationResult,
    ) -> VerificationSuiteResult:
        """Run all applicable formal verification checks on the optimized integration design."""
        proofs: list[PropertyProof] = []
        for tf in target_fields:
            cand = optimization.selected_mappings.get(tf.field_id)
            if tf.required:
                proofs.append(self.verify_required_presence(tf, cand, source_fields))
            if cand is None or cand.dsl.op in {"Reject", "Require"}:
                continue

            sf = source_fields.get(cand.source_field_ids[0]) if cand.source_field_ids else None
            if tf.api_id == "wms_create_outbound_order" and tf.name in ORDER_CODES:
                source = "status_cd" if tf.name == "order_status" else "priority_rank"
                expected_source = f"system_a_erp:erp_get_order:response:$.{source}"
                mapping = cand.dsl.mapping or {}
                # Exhaustively compare this finite domain, including values absent
                # from the current order. Enum closure alone cannot detect swaps.
                mismatch = next(
                    (
                        code
                        for code, value in ORDER_CODES[tf.name].items()
                        if cand.dsl.op != "EnumMap"
                        or len(cand.dsl.args) != 1
                        or cand.dsl.args[0].op != "Copy"
                        or cand.dsl.args[0].field_id != expected_source
                        or type(mapping.get(code)) is not type(value)
                        or mapping.get(code) != value
                    ),
                    None,
                )
                proofs.append(
                    PropertyProof(
                        property_name="order_code_correspondence",
                        target_field_id=tf.field_id,
                        status="COUNTEREXAMPLE" if mismatch else "PROVEN",
                        scope="同梱ERPとWMSの業務コード対応表の全入力",
                        counterexample={
                            "code": mismatch,
                            "expected": ORDER_CODES[tf.name][mismatch],
                            "actual": mapping.get(mismatch),
                        }
                        if mismatch
                        else None,
                    )
                )
            if cand.dsl.op == "ConvertUnit":
                bounds = self._factor_bounds(cand.dsl, source_fields)
                if (
                    not bounds
                    or not sf
                    or cand.dsl.args[0].field_id != sf.field_id
                    or cand.dsl.to_unit != tf.unit
                    or sf.semantic_role != tf.semantic_role
                ):
                    proofs.append(
                        PropertyProof(
                            property_name="unit_conservation",
                            target_field_id=tf.field_id,
                            status="NOT_MODELED",
                            scope="取得元・換算単位・入数の参照範囲が未解決",
                        )
                    )
                else:
                    for guarded in (False, True):
                        proofs.append(
                            self.verify_unit_conservation(sf, tf, factor_range=bounds, guard_bounds=guarded)
                        )
            elif sf and sf.unit and tf.unit and sf.unit != tf.unit and cand.dsl.op == "Copy":
                proofs.append(self.verify_unit_conservation(sf, tf, apply_conversion=False))
            elif cand.dsl.op == "Aggregate":
                proofs.append(self.verify_dsl_unit_ast(source_fields, tf, cand.dsl))
            elif cand.dsl.op == "EnumMap" and sf is not None and cand.dsl.mapping is not None:
                proofs.append(self.verify_enum_closure(sf, tf, cand.dsl.mapping))
            elif sf is not None and sf.is_numeric and tf.is_numeric:
                proofs.append(self.verify_numeric_bounds(sf, tf))

            if tf.currency == "JPY" and sf is not None and sf.currency == "JPY":
                if (
                    cand.dsl.op == "Copy"
                    and cand.dsl.field_id == sf.field_id
                    and sf.semantic_role == tf.semantic_role
                ):
                    proofs.append(self.verify_monetary_conservation(target_field_id=tf.field_id, tolerance_ticks=0))
                else:
                    proofs.append(
                        PropertyProof(
                            property_name="monetary_conservation",
                            target_field_id=tf.field_id,
                            status="NOT_MODELED",
                            scope="金額の取得元・計算式を確認してください",
                        )
                    )

            if sf is not None and cand.dsl.op in {"Cast", "Round"}:
                proofs.append(self.verify_reversibility_and_loss(sf, tf, cand.dsl))

        proofs.append(self.verify_state_transition_safety(allow_ship_after_cancel=False))
        proofs.append(
            PropertyProof(
                property_name="external_api_runtime_behavior",
                status="NOT_MODELED",
                scope="外部ベンダーAPIの実際のランタイム挙動・業務ルールの妥当性",
                assumptions=["OpenAPI仕様書および仮定台帳の宣言範囲のみを形式モデル化"],
            )
        )

        counts: dict[VerificationStatus, int] = {"PROVEN": 0, "COUNTEREXAMPLE": 0, "UNKNOWN": 0, "NOT_MODELED": 0}
        for p in proofs:
            counts[p.status] += 1
        return VerificationSuiteResult(
            proofs=proofs,
            counts=counts,
            all_modeled_proven=(counts["COUNTEREXAMPLE"] == 0 and counts["UNKNOWN"] == 0),
        )

    def verify_conversion_table(self, table: ConversionTableSpec) -> list[PropertyProof]:
        """Verify key-domain totality and (when bidirectional) bijective collision-freedom in Z3."""
        proofs: list[PropertyProof] = []
        t0 = time.perf_counter()
        s = self._new_solver()
        domain = list(table.key_domain) if table.key_domain else list(table.entries.keys())
        k_idx = z3.Int("domain_key_idx")
        if domain:
            s.add(k_idx >= 0, k_idx < len(domain))
            covered = [k_idx == i for i, key in enumerate(domain) if key in table.entries]
            if covered:
                s.add(z3.Not(z3.Or(*covered)))
            res = s.check()
            if res == z3.sat:
                bad_i = cast(z3.IntNumRef, s.model()[k_idx]).as_long()  # sat model assigns k_idx
                ce = {"table_id": table.table_id, "missing_key": domain[bad_i]}
                status: VerificationStatus = "COUNTEREXAMPLE"
                detail = f"変換テーブル {table.table_id} にキー '{domain[bad_i]}' の定義が欠落しています"
            elif res == z3.unsat:
                ce, status, detail = None, "PROVEN", None
            else:
                ce, status, detail = None, "UNKNOWN", "solver timeout"
        else:
            ce, status, detail = None, "NOT_MODELED", "key_domain 未定義"

        proofs.append(
            PropertyProof(
                property_name="conversion_table_totality",
                target_field_id=table.table_id,
                status=status,
                scope=f"変換テーブル網羅性 ({table.table_id}: {len(domain)}キー)",
                assumptions=[f"定義ドメイン {len(domain)} 件のすべてに写像先が定義されている"],
                counterexample=ce,
                violation_detail=detail,
                solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        )

        if table.bidirectional:
            t1 = time.perf_counter()
            sb = self._new_solver()
            entries_list = [(str(k), str(v)) for k, v in table.entries.items()]
            i1 = z3.Int("key_idx_1")
            i2 = z3.Int("key_idx_2")
            if len(entries_list) >= 2:
                sb.add(i1 >= 0, i1 < len(entries_list), i2 >= 0, i2 < len(entries_list), i1 < i2)
                val_ids = {v: idx for idx, v in enumerate(dict.fromkeys(v for _, v in entries_list))}
                out1 = z3.Int("out_1")
                out2 = z3.Int("out_2")
                for idx, (_, v) in enumerate(entries_list):
                    sb.add(z3.Implies(i1 == idx, out1 == val_ids[v]))
                    sb.add(z3.Implies(i2 == idx, out2 == val_ids[v]))
                sb.add(out1 == out2)
                res_b = sb.check()
                if res_b == z3.sat:
                    m = sb.model()
                    k1, v1 = entries_list[cast(z3.IntNumRef, m[i1]).as_long()]
                    k2, _ = entries_list[cast(z3.IntNumRef, m[i2]).as_long()]
                    b_ce = {"table_id": table.table_id, "key_1": k1, "key_2": k2, "shared_value": v1}
                    b_status: VerificationStatus = "COUNTEREXAMPLE"
                    b_detail = f"双方向変換衝突: {k1} と {k2} が同一値 '{v1}' に写像されます"
                elif res_b == z3.unsat:
                    b_ce, b_status, b_detail = None, "PROVEN", None
                else:
                    b_ce, b_status, b_detail = None, "UNKNOWN", "solver timeout"
            else:
                b_ce, b_status, b_detail = None, "PROVEN", None

            proofs.append(
                PropertyProof(
                    property_name="conversion_table_bijectivity",
                    target_field_id=table.table_id,
                    status=b_status,
                    scope=f"双方向クロスウォーク単射性 ({table.table_id})",
                    assumptions=["異なる元キーが同一の先IDに衝突しない"],
                    counterexample=b_ce,
                    violation_detail=b_detail,
                    solver_time_ms=round((time.perf_counter() - t1) * 1000.0, 3),
                )
            )
        return proofs

    def verify_roundtrip_conservation(
        self,
        *,
        box_range: tuple[int, int] = (1, 100),
        factor_range: tuple[int, int] = (2, 24),
        allow_pcs_return: bool = False,
    ) -> PropertyProof:
        """Verify A(BOX)->B(PCS)->A round-trip physical conservation under partial shipment."""
        t0 = time.perf_counter()
        s = self._new_solver()
        order_box = z3.Int("order_qty_box")
        pack = z3.Int("pieces_per_box")
        shipped_pcs = z3.Int("shipped_pcs")
        ret_box = z3.Int("returned_box")
        rem_pcs = z3.Int("remainder_pcs")

        s.add(order_box >= box_range[0], order_box <= box_range[1])
        s.add(pack >= factor_range[0], pack <= factor_range[1])
        s.add(shipped_pcs >= 1, shipped_pcs <= order_box * pack)

        if allow_pcs_return:
            # Canonical DB stores (returned_box, remainder_pcs) such that exact shipped_pcs is preserved
            s.add(ret_box == shipped_pcs / pack)
            s.add(rem_pcs == shipped_pcs % pack)
            s.add(z3.Or(ret_box * pack + rem_pcs != shipped_pcs, rem_pcs < 0, rem_pcs >= pack))
        else:
            # Naive integer BOX reverse-mapping truncates partial PCS quantities
            s.add(rem_pcs == 0)
            s.add(ret_box == shipped_pcs / pack)
            s.add(ret_box * pack != shipped_pcs)

        status, ce, reason = _solve_counterexample(
            s,
            {
                "order_qty_box": order_box,
                "pieces_per_box": pack,
                "shipped_pcs": shipped_pcs,
                "returned_box": ret_box,
                "remainder_pcs": rem_pcs,
            },
        )
        return PropertyProof(
            property_name="bidirectional_roundtrip_conservation",
            status=status,
            scope="双方向往復保存則 A(BOX)→DB/B(PCS)→A",
            assumptions=[
                "PCS粒度保持＋端数残余(remainder_pcs)保存あり"
                if allow_pcs_return
                else "BOX整数丸めのみで逆流（分納端数の消失リスクあり）"
            ],
            counterexample=ce,
            violation_detail=f"分納端数欠損: {ce}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_no_echo_loop(self, *, with_origin_guard: bool = True) -> PropertyProof:
        """Verify A<->Hub<->B bidirectional event sync cannot enter an infinite echo update cycle."""
        t0 = time.perf_counter()
        s = self._new_solver()
        # System IDs: 0=A(ERP), 1=Hub, 2=B(WMS)
        origin = z3.Int("origin_system")
        cur_holder = z3.Int("current_receiver")
        ver_in = z3.Int("event_version")
        last_seen = z3.Int("last_seen_version")
        would_echo_back = z3.Bool("would_echo_back_to_origin")

        s.add(origin == 0, cur_holder == 2)  # A -> Hub -> B
        s.add(ver_in >= 1, ver_in <= 100, last_seen >= 0, last_seen <= ver_in)

        if with_origin_guard:
            # Origin guard & monotonic version filter forbid re-publishing back to origin with same version
            republish_allowed = z3.And(origin != 0, ver_in > last_seen)
            s.add(would_echo_back == republish_allowed)
            s.add(would_echo_back == True)  # noqa: E712
        else:
            # Naive webhook trigger re-emits back to A upon receiving update from B
            s.add(would_echo_back == True)  # noqa: E712

        status, ce, reason = _solve_counterexample(
            s,
            {
                "origin_system": origin,
                "current_receiver": cur_holder,
                "event_version": ver_in,
                "last_seen_version": last_seen,
            },
        )
        return PropertyProof(
            property_name="bidirectional_no_echo_loop",
            status=status,
            scope="双方向A⇄DB⇄Bエコーループ（無限再帰更新）抑止",
            assumptions=["origin_system + 単調event_version ガード有効" if with_origin_guard else "originガードなし"],
            counterexample=ce,
            violation_detail=f"無限エコーループ反例: {ce}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    def verify_multi_system_causal_safety(
        self,
        *,
        allow_bill_on_cancelled: bool = False,
        idempotent_billing: bool = True,
    ) -> PropertyProof:
        """Verify 4-system causal ordering and Outbox redelivery idempotency (no double/cancelled billing)."""
        t0 = time.perf_counter()
        s = self._new_solver()
        # erp_status: 0=CONFIRMED, 1=SHIPPED, 2=CANCELLED
        erp_status = z3.Int("erp_status")
        wms_confirmed = z3.Bool("wms_confirmed")
        tms_dispatched = z3.Bool("tms_dispatched")
        outbox_attempts = z3.Int("outbox_delivery_attempts")
        billing_journals = z3.Int("fin_billing_journal_count")

        s.add(erp_status >= 0, erp_status <= 2)
        s.add(outbox_attempts >= 1, outbox_attempts <= 5)

        if not allow_bill_on_cancelled:
            s.add(z3.Implies(erp_status == 2, z3.And(z3.Not(wms_confirmed), z3.Not(tms_dispatched))))
            s.add(z3.Implies(z3.Not(wms_confirmed), billing_journals == 0))
        if idempotent_billing:
            s.add(z3.If(z3.And(wms_confirmed, tms_dispatched, erp_status != 2), billing_journals == 1, billing_journals == 0))
        else:
            s.add(billing_journals == z3.If(z3.Or(wms_confirmed, allow_bill_on_cancelled), outbox_attempts, 0))

        # Safety property violation: cancelled order billed/dispatched OR duplicate billing (>1)
        s.add(
            z3.Or(
                z3.And(erp_status == 2, z3.Or(tms_dispatched, billing_journals > 0)),
                billing_journals > 1,
            )
        )
        status, ce, reason = _solve_counterexample(
            s,
            {
                "erp_status": erp_status,
                "wms_confirmed": wms_confirmed,
                "tms_dispatched": tms_dispatched,
                "outbox_delivery_attempts": outbox_attempts,
                "fin_billing_journal_count": billing_journals,
            },
        )
        return PropertyProof(
            property_name="multi_system_causal_idempotency",
            status=status,
            scope="4システム因果整合性＆Outbox再送二重計上禁止 (A→DB→B/C/D)",
            assumptions=[
                "取消抑止ガード & source_event_id 冪等性あり"
                if (not allow_bill_on_cancelled and idempotent_billing)
                else "ガード欠落条件"
            ],
            counterexample=ce,
            violation_detail=f"因果・二重計上違反: {ce}" if ce else reason,
            solver_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )
