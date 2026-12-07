"""Receipt histories and identifier-based matches for production postings."""

from collections import defaultdict
from dataclasses import dataclass, replace

from .intake import quantity_ticks
from .matching import Group
from .models import Issue, Key, Posting, Profile, Row, Trace


def index_traces(rows: list[Row], traces: list[Trace], profile: Profile) -> tuple[dict[Key, list[Trace]], list[Issue]]:
    by_id = defaultdict(list)
    for row in rows:
        if not row.reversal_of:
            by_id[row.side, row.record_id].append(row)
    owners = defaultdict(set)
    reviewable = []
    for trace in traces:
        mes = by_id["mes", trace.mes_record_id]
        erp = by_id["erp", trace.erp_record_id] if trace.kind == "posted" else []
        if mes or erp:
            reviewable.append((trace, mes, erp))
            owners[trace.event_id].add(trace.mes_record_id)
    indexed = defaultdict(list)
    issues = []
    for trace, mes, erp in reviewable:
        message = None
        if len(owners[trace.event_id]) != 1 or len(mes) != 1 or (trace.kind == "posted" and len(erp) != 1):
            message = "ログが参照するイベント・元明細・登録先を一意に確認できません。"
        else:
            source = mes[0]
            wrong_target = erp and (erp[0].key != source.key or erp[0].posted_at > trace.at
                                    or (erp[0].event_id and erp[0].event_id != trace.event_id))
            if (source.event_id and source.event_id != trace.event_id) or source.occurred_at > trace.at or wrong_target:
                message = "ログのイベントID・時刻・拠点・指図・品目が元明細と整合しません。"
            elif trace.allocated_quantity:
                try:
                    ticks, _ = quantity_ticks(trace.allocated_quantity, trace.allocation_unit,
                                              profile.unit(source.key.item), reversal=False)
                    trace = replace(trace, allocated_ticks=ticks)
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


def trace_groups(erp: list[Posting], mes: list[Posting], traces: list[Trace]) -> Receipts:
    target = {posting.row.record_id: posting for posting in erp}
    source = {posting.row.record_id: posting for posting in mes}
    to_source, to_target, allocations = defaultdict(set), defaultdict(set), defaultdict(set)
    for trace in traces:
        if trace.kind == "posted" and trace.erp_record_id in target and trace.mes_record_id in source:
            to_source[trace.erp_record_id].add(trace.mes_record_id)
            to_target[trace.mes_record_id].add(trace.erp_record_id)
            if trace.allocated_ticks is not None:
                allocations[trace.erp_record_id, trace.mes_record_id].add(trace.allocated_ticks)

    complete = set()
    for erp_id, mes_ids in to_source.items():
        quantities = [allocations[erp_id, mes_id] for mes_id in mes_ids]
        if all(len(values) == 1 for values in quantities):
            if sum(value for values in quantities for value in values) == target[erp_id].row.ticks:
                complete.add(erp_id)

    duplicates, primary = {}, {}
    for mes_id, erp_ids in sorted(to_target.items()):
        expected = source[mes_id]
        if expected.ticks <= 0 or expected.reversals:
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
    return Receipts(tuple(groups), duplicates, redundant)


def fixed_groups(erp: list[Posting], mes: list[Posting], receipts: Receipts) -> tuple[Group, ...]:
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

