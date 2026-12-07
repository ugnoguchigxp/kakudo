"""Classify differences and recalculate eligible corrections on a copy of a case."""

from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import timedelta
from hashlib import sha256

from .evidence import Receipts, fixed_groups, trace_groups
from .matching import Component, Group, suggest
from .models import Key, Posting, Profile, Trace


@dataclass(frozen=True)
class Scope:
    key: Key
    erp: tuple[Posting, ...]
    mes: tuple[Posting, ...]
    traces: tuple[Trace, ...]
    blocked: bool = False

    @property
    def total(self) -> tuple[int, int]:
        return tuple(sum(row.ticks for row in records) for records in (self.erp, self.mes))


@dataclass(frozen=True)
class Finding:
    code: str
    message: str
    refs: tuple[str, ...] = ()
    evidence: tuple[int, ...] = ()
    next: str = ""
    deadline: str | None = None


@dataclass(frozen=True)
class Analysis:
    status: str
    confirmed: tuple[Group, ...] = ()
    components: tuple[Component, ...] = ()
    findings: tuple[Finding, ...] = ()
    unmatched: tuple[str, ...] = ()
    receipts: Receipts | None = None
    retryable: tuple[tuple[Posting, Trace], ...] = ()


def trace_by_source(scope: Scope) -> dict[str, list[Trace]]:
    by_source = defaultdict(list)
    for log in scope.traces:
        by_source[log.mes_record_id].append(log)
    return by_source


def latest_attempt(logs: list[Trace]) -> Trace | None:
    pending = [log for log in logs if log.kind != "posted"]
    if not pending:
        return None
    latest = max(log.at for log in pending)
    choices = [log for log in pending if log.at == latest]
    if len({(log.kind, log.event_id, log.retryable) for log in choices}) == 1:
        return choices[0]
    return None


def unmatched_findings(rows: list[Posting], logs_by_source: dict[str, list[Trace]], profile: Profile,
                       complete: bool, may_replay: bool):
    findings, retryable = [], []
    for row in rows:
        if row.row.side == "mes":
            logs = logs_by_source[row.row.record_id]
            attempt = latest_attempt(logs)
            ever_posted = any(log.kind == "posted" for log in logs)
            if attempt and not ever_posted:
                first = min((log for log in logs if log.kind == "sent"), key=lambda log: log.at, default=attempt)
                delay = timedelta(minutes=profile.delay_minutes)
                evidence = tuple(sorted({first.line, attempt.line}))
                if attempt.kind == "sent" and profile.as_of - first.at < delay:
                    findings.append(Finding("waiting", "ERPへの反映期限内です。", (row.ref,), evidence,
                                            "期限以降の収録を確認した明細で再照合します。", (first.at + delay).isoformat()))
                    continue
                if complete:
                    if attempt.kind == "rejected" and attempt.retryable and may_replay and not row.reversals:
                        retryable.append((row, attempt))
                    findings.append(Finding("missing", "ERPに対応する登録を確認できません。", (row.ref,),
                                            evidence, "ERPの受信結果と対象イベントの登録履歴を確認します。"))
                    continue
        findings.append(Finding("unmatched", "比較できる対応明細の証跡が不足しています。", (row.ref,),
                                next="伝票参照、送受信履歴、比較条件を確認します。"))
    return findings, retryable


STATUS_ORDER = ("duplicate", "difference", "missing", "limited", "ambiguous", "unmatched", "suggested", "waiting")


def analyze(scope: Scope, profile: Profile, deadline: float) -> Analysis:
    if scope.blocked:
        return Analysis("input_issue", unmatched=tuple(item.ref for item in (*scope.erp, *scope.mes) if item.ticks > 0))
    complete = profile.complete("erp") and profile.complete("mes")
    unit = profile.unit(scope.key.item)
    receipts = trace_groups(scope.erp, scope.mes, scope.traces)
    confirmed = fixed_groups(scope.erp, scope.mes, receipts)
    used = {ref for group in confirmed for ref in group.refs}
    redundant = {row.ref for row in scope.erp if row.row.record_id in receipts.redundant}
    settled_erp = used | redundant
    remaining_erp = [row for row in scope.erp if row.ticks > 0 and row.ref not in settled_erp]
    remaining_mes = [row for row in scope.mes if row.ticks > 0 and row.ref not in used]
    components = suggest(remaining_erp, remaining_mes, unit.tolerance_ticks, profile.search, deadline)
    offered = {ref for component in components for ref in component.refs}
    unmatched = [item for item in (*remaining_erp, *remaining_mes) if item.ref not in offered]
    logs_by_source = trace_by_source(scope)
    lines_by_target = defaultdict(list)
    for log in scope.traces:
        if log.erp_record_id:
            lines_by_target[log.erp_record_id].append(log.line)
    mes_by_id = {row.row.record_id: row for row in scope.mes}
    findings = []
    for mes_id, documents in receipts.duplicates.items():
        source = mes_by_id[mes_id]
        document_ids = {row.row.record_id for row in documents}
        lines = tuple(log.line for log in logs_by_source[mes_id] if log.erp_record_id in document_ids)
        findings.append(Finding("duplicate", "同じMESイベントの全数量が複数のERP明細に計上されています。",
                                (source.ref, *(row.ref for row in documents)), lines,
                                "先に計上された明細と追加計上の履歴を確認します。"))
    for group in confirmed:
        if abs(group.delta) > unit.tolerance_ticks:
            findings.append(Finding("difference", "履歴で対応する組の数量差が許容差を超えています。", group.refs,
                                    next="換算、丸め、取消、入力値を確認します。"))
    for target in receipts.allocation_conflicts:
        lines = tuple(lines_by_target[target.row.record_id])
        findings.append(Finding("difference", "登録履歴の数量とERP明細の数量の整合を確認できません。",
                                (target.ref,), lines, "登録先明細に対するイベント別の登録数量を確認します。"))
    for source, targets, delta in receipts.allocation_differences:
        if abs(delta) > unit.tolerance_ticks:
            lines = tuple(log.line for log in logs_by_source[source.row.record_id] if log.erp_record_id)
            findings.append(Finding("difference", f"イベントの登録数量差は {unit.display(delta)} {unit.base} です。",
                                    (source.ref, *(target.ref for target in targets)), lines,
                                    "イベントとERP明細への配分数量を確認します。"))
    for component in components:
        note = {
            "ambiguous": "同じ数量を説明できる別の組が残っています。",
            "suggested": "数量の合う組があります。明細の対応には確認が必要です。",
            "limited": "設定された探索範囲または時間内で判定を完了できませんでした。",
        }[component.status]
        findings.append(Finding(component.status, note, component.refs,
                                next="指図内の参照IDや送受信履歴を確認します。"))
    unknown, retryable = unmatched_findings(unmatched, logs_by_source, profile, complete,
                                            profile.repair.idempotent_replay and not remaining_erp)
    findings.extend(unknown)

    if not complete:
        status = "scope_incomplete"
        findings.insert(0, Finding(status, "両システムの収録範囲を基準時点まで確認できていません。",
                                   next="両システムの収録範囲を確認して再照合します。"))
    elif not findings and abs(scope.total[0] - scope.total[1]) > unit.tolerance_ticks:
        status = "difference"
        findings.append(Finding(status, "指図・品目の合計差が許容差を超えています。"))
    else:
        codes = {finding.code for finding in findings}
        status = next((kind for kind in STATUS_ORDER if kind in codes), "matched")
    return Analysis(status, confirmed, tuple(components), tuple(findings),
                    tuple(sorted({item.ref for item in unmatched} | redundant)), receipts, tuple(retryable))


@dataclass(frozen=True)
class Operation:
    kind: str
    posting: Posting
    impact: int
    minutes: int
    trace: Trace | None = None

    @property
    def note(self) -> str:
        if self.kind == "reverse":
            return "ERPの訂正可否と後続伝票を確認し、対象明細を取消します。"
        return "同一イベントIDで再処理し、ERPでの登録結果を確認します。"


def eligible_operations(scope: Scope, result: Analysis, profile: Profile) -> list[Operation]:
    if (scope.blocked or not profile.complete("erp") or not profile.complete("mes")
            or not result.receipts):
        return []
    policy = profile.repair
    reverse = [Operation("reverse", record, policy.reverse_impact, policy.reverse_minutes)
               for record in scope.erp if record.row.reversible and record.row.record_id in result.receipts.redundant]
    replay = [Operation("replay", record, policy.replay_impact, policy.replay_minutes, trace)
              for record, trace in result.retryable]
    return [*reverse, *replay]


def simulate(scope: Scope, operations: tuple[Operation, ...], profile: Profile) -> Scope:
    removed = {operation.posting.ref for operation in operations if operation.kind == "reverse"}
    erp = [replace(record, ticks=0) if record.ref in removed else record for record in scope.erp]
    traces = list(scope.traces)
    for operation in operations:
        if operation.kind == "replay" and operation.trace:
            posting = operation.posting
            used_ids = {record.row.record_id for record in erp}
            record_id = f"試算:{posting.row.record_id}"
            while record_id in used_ids:
                record_id = "_" + record_id
            row = replace(posting.row, side="erp", line=-posting.row.line, record_id=record_id,
                          event_id=operation.trace.event_id, posted_at=profile.as_of, ticks=posting.ticks)
            erp.append(Posting(row, posting.ticks))
            traces.append(replace(operation.trace, kind="posted", erp_record_id=row.record_id,
                                  at=profile.as_of, allocated_ticks=posting.ticks))
    return replace(scope, erp=tuple(erp), traces=tuple(traces))


def plans(scope: Scope, operations: list[Operation], profile: Profile, deadline: float) -> list[dict]:
    # Show the complete supported correction and representative single actions separately.
    first = sorted(operations, key=lambda item: (item.impact, item.minutes, item.posting.ref))[:5]
    options = [tuple(operations)] if len(operations) > 1 else []
    options.extend((operation,) for operation in first)
    unit = profile.unit(scope.key.item)
    response = []
    for option in options:
        simulated = simulate(scope, option, profile)
        after = analyze(simulated, profile, deadline)
        before_erp, before_mes = scope.total
        after_erp, after_mes = simulated.total
        actions = [{"kind": op.kind, "ref": op.posting.ref, "record_id": op.posting.row.record_id,
                    "note": op.note, "event_id": op.trace.event_id if op.trace else None,
                    "erp_change": unit.display(-op.posting.ticks if op.kind == "reverse" else op.posting.ticks)}
                   for op in option]
        identity = "|".join(f"{op.kind}:{op.posting.ref}" for op in option)
        response.append({
            "id": sha256(identity.encode()).hexdigest()[:16],
            "actions": actions,
            "impact": sum(op.impact for op in option),
            "minutes": sum(op.minutes for op in option),
            "before": unit.display(before_erp - before_mes),
            "after": unit.display(after_erp - after_mes),
            "after_erp": unit.display(after_erp),
            "after_status": after.status,
            "remaining_findings": sorted({finding.code for finding in after.findings}),
        })
    return sorted(response, key=lambda plan: (-len(plan["actions"]), plan["impact"], plan["minutes"]))
