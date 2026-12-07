"""Receipt histories and identifier-based matches for production postings."""

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, replace

from .intake import quantity_ticks
from .matching import Group
from .models import Issue, Key, Posting, Profile, Row, Trace


def index_traces(rows: list[Row], traces: list[Trace], profile: Profile) -> tuple[dict[Key, list[Trace]], list[Issue]]:
    by_id = defaultdict(list)
    event_keys = defaultdict(set)
    owners = defaultdict(set)
    mes_events = defaultdict(set)
    for row in rows:
        if row.reversal_of:
            continue
        by_id[row.side, row.record_id].append(row)
        if row.event_id:
            event_keys[row.event_id].add(row.key)
            if row.side == "mes":
                owners[row.event_id].add(row.record_id)
                mes_events[row.record_id].add(row.event_id)
    reviewable = []
    for trace in traces:
        mes = by_id.get(("mes", trace.mes_record_id), ())
        erp = by_id.get(("erp", trace.erp_record_id), ()) if trace.kind == "posted" else ()
        if mes or erp:
            reviewable.append((trace, mes, erp))
            owners[trace.event_id].add(trace.mes_record_id)
            mes_events[trace.mes_record_id].add(trace.event_id)
            event_keys[trace.event_id].update(row.key for row in (*mes, *erp))
    indexed = defaultdict(list)
    issues = [Issue(row.side, row.file, row.line, "event_identity",
                    "同じイベントIDが複数の拠点・指図・品目を参照しています。", row.key)
              for row in rows if not row.reversal_of and row.event_id and len(event_keys[row.event_id]) > 1]
    for trace, mes, erp in reviewable:
        message = None
        if len(owners[trace.event_id]) != 1 or len(mes) != 1 or (trace.kind == "posted" and len(erp) != 1):
            message = "ログが参照するイベント・元明細・登録先を一意に確認できません。"
        elif len(mes_events[trace.mes_record_id]) != 1:
            message = "同じMES明細に異なるイベントIDの履歴があります。"
        elif len(event_keys[trace.event_id]) != 1:
            message = "ログのイベントIDが複数の拠点・指図・品目にまたがっています。"
        else:
            source = mes[0]
            wrong_target = erp and (erp[0].key != source.key or erp[0].posted_at > trace.at
                                    or (erp[0].event_id and erp[0].event_id != trace.event_id))
            if source.occurred_at > trace.at or wrong_target:
                message = "ログのイベントID・時刻・拠点・指図・品目が元明細と整合しません。"
            elif trace.allocated_quantity:
                try:
                    ticks, rounded = quantity_ticks(trace.allocated_quantity, trace.allocation_unit,
                                                    profile.unit(source.key.item), reversal=False)
                    trace = replace(trace, allocated_ticks=ticks, allocation_rounded=rounded)
                except ValueError as error:
                    message = str(error)
        if message:
            for key in sorted({row.key for row in (*mes, *erp)}):
                issues.append(Issue("trace", trace.file, trace.line, "trace_reference", message, key))
        else:
            indexed[mes[0].key].append(trace)
    return indexed, issues


@dataclass(frozen=True)
class Receipts:
    linked: tuple[Group, ...]
    duplicates: dict[str, tuple[Posting, ...]]
    redundant: dict[str, tuple[str, ...]]
    allocation_conflicts: tuple[Posting, ...]
    allocation_differences: tuple[tuple[Posting, tuple[Posting, ...], int], ...]


def trace_groups(erp: Sequence[Posting], mes: Sequence[Posting], traces: Sequence[Trace]) -> Receipts:
    target = {posting.row.record_id: posting for posting in erp}
    source = {posting.row.record_id: posting for posting in mes}
    to_source, to_target, allocations = defaultdict(set), defaultdict(set), defaultdict(set)
    rounded_targets = {name for name, posting in target.items() if posting.row.rounded}
    for trace in traces:
        if trace.kind == "posted" and trace.erp_record_id in target and trace.mes_record_id in source:
            to_source[trace.erp_record_id].add(trace.mes_record_id)
            to_target[trace.mes_record_id].add(trace.erp_record_id)
            if trace.allocated_ticks is not None:
                allocations[trace.erp_record_id, trace.mes_record_id].add(trace.allocated_ticks)
            if trace.allocation_rounded:
                rounded_targets.add(trace.erp_record_id)

    complete, conflicts = set(), []
    for erp_id, mes_ids in to_source.items():
        quantities = [allocations[erp_id, mes_id] for mes_id in mes_ids]
        if any(len(values) > 1 for values in quantities):
            conflicts.append(target[erp_id])
        # Rounded equality cannot prove that a receipt contains the full quantity of an event.
        elif erp_id not in rounded_targets and all(len(values) == 1 for values in quantities):
            if sum(value for values in quantities for value in values) == target[erp_id].row.ticks:
                complete.add(erp_id)
            else:
                conflicts.append(target[erp_id])

    duplicates, primary = {}, {}
    for mes_id, erp_ids in sorted(to_target.items()):
        expected = source[mes_id]
        if expected.ticks <= 0 or expected.reversals or expected.row.rounded:
            continue
        active = sorted(
            (target[name] for name in erp_ids if name in complete and target[name].ticks > 0
             and not target[name].reversals and allocations[name, mes_id] == {expected.ticks}),
            key=lambda posting: (posting.row.posted_at, posting.ref),
        )
        if len(active) >= 2:
            duplicates[mes_id] = tuple(active)
            if active[0].row.posted_at < active[1].row.posted_at:
                primary[mes_id] = active[0].row.record_id

    redundant = {
        erp_id: tuple(sorted(mes_ids))
        for erp_id, mes_ids in to_source.items()
        if erp_id in complete and target[erp_id].ticks > 0 and not target[erp_id].reversals
        and all(mes_id in primary and primary[mes_id] != erp_id for mes_id in mes_ids)
        and all(allocations[erp_id, mes_id] == {source[mes_id].ticks} for mes_id in mes_ids)
        and target[erp_id].ticks == sum(source[mes_id].ticks for mes_id in mes_ids)
    }

    differences = []
    for mes_id, erp_ids in sorted(to_target.items()):
        expected = source[mes_id]
        active = tuple(target[name] for name in sorted(erp_ids) if name not in redundant and target[name].ticks > 0)
        if not expected.row.rounded and expected.ticks == expected.row.ticks and active and all(
            row.row.record_id in complete and row.ticks == row.row.ticks for row in active
        ):
            actual = sum(value for row in active for value in allocations[row.row.record_id, mes_id])
            if actual != expected.ticks:
                differences.append((expected, active, actual - expected.ticks))

    groups, seen = [], set()
    for erp_id in sorted(to_source):
        if erp_id in redundant or erp_id in seen:
            continue
        pending, mes_ids, erp_ids = [erp_id], set(), set()
        seen.add(erp_id)
        while pending:
            target_id = pending.pop()
            erp_ids.add(target_id)
            for mes_id in to_source[target_id]:
                if mes_id in mes_ids:
                    continue
                mes_ids.add(mes_id)
                for other in to_target[mes_id]:
                    if other not in redundant and other not in seen:
                        seen.add(other)
                        pending.append(other)
        groups.append(Group(tuple(target[name] for name in sorted(erp_ids)),
                            tuple(source[name] for name in sorted(mes_ids)), "receipt"))
    return Receipts(tuple(groups), duplicates, redundant, tuple(conflicts), tuple(differences))


def fixed_groups(erp: Sequence[Posting], mes: Sequence[Posting], receipts: Receipts) -> tuple[Group, ...]:
    used = {ref for group in receipts.linked for ref in group.refs}
    used.update(item.ref for item in erp if item.row.record_id in receipts.redundant)
    by_event = defaultdict(list)
    for posting in (*erp, *mes):
        if posting.row.event_id:
            by_event[posting.row.event_id].append(posting)
    pairs = []
    for postings in by_event.values():
        if len(postings) != 2:
            continue
        left, right = postings
        if left.row.side == "erp" and right.row.side == "mes" and not used.intersection((left.ref, right.ref)):
            pairs.append(Group((left,), (right,), "event_id"))
    return (*receipts.linked, *pairs)
