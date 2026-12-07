from collections import Counter, defaultdict
import csv
from dataclasses import dataclass, field
from datetime import datetime
import gzip
import hashlib
import io
from pathlib import Path
import re
from typing import Iterator

import yaml
from yaml.nodes import MappingNode

from .models import AnalysisConfig, Event, Issue, ObservedEvent, Order, SourceRow, utc


class ConfigLoader(yaml.SafeLoader):
    def construct_mapping(self, node: MappingNode, deep: bool = False) -> dict:
        self.flatten_mapping(node)
        mapping = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if not isinstance(key, str) or key in mapping:
                raise ValueError(f"invalid or repeated YAML key at line {key_node.start_mark.line + 1}")
            mapping[key] = self.construct_object(value_node, deep=deep)
        return mapping


@dataclass
class InputFile:
    name: str
    digest: str
    counts: Counter[str] = field(default_factory=Counter)


@dataclass
class Dataset:
    config: AnalysisConfig
    manifest: InputFile
    files: dict[str, InputFile] = field(default_factory=dict)
    orders: dict[str, Order] = field(default_factory=dict)
    order_rows: dict[str, SourceRow] = field(default_factory=dict)
    events: dict[str, list[ObservedEvent]] = field(default_factory=lambda: defaultdict(list))
    issues: list[Issue] = field(default_factory=list)
    uncertain_sources: set[str] = field(default_factory=set)
    uncertain_orders: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))

    def flag(self, code: str, row: SourceRow, order_id: str | None) -> None:
        self.files[row.source].counts[code] += 1
        self.issues.append(Issue(code, row, order_id))
        if row.source != "orders":
            if order_id is None:
                self.uncertain_sources.add(row.source)
            else:
                self.uncertain_orders[order_id].add(row.source)

    def trusted(self, source: str, order_id: str) -> bool:
        return source not in self.uncertain_sources and source not in self.uncertain_orders.get(order_id, ())

    def covers(self, source: str, order_id: str, start: datetime, end: datetime) -> bool:
        coverage = self.config.sources[source].coverage
        return self.trusted(source, order_id) and coverage is not None and coverage.covers(start, end)


def _file(path: Path) -> tuple[InputFile, str]:
    contents = path.read_bytes()
    if path.suffix == ".gz":
        try:
            contents = gzip.decompress(contents)
        except (OSError, EOFError) as error:
            raise ValueError(f"{path.name}: invalid gzip file") from error
    return InputFile(path.name, hashlib.sha256(contents).hexdigest()), contents.decode("utf-8-sig")


def _rows(dataset: Dataset, root: Path, source: str, file: str, fields: set[str]) -> Iterator:
    path = root / file
    info, text = _file(path)
    dataset.files[source] = info
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    try:
        names = next(reader, [])
        if len(names) != len(set(names)):
            raise ValueError(f"{path.name}: duplicate CSV column names")
        if missing := fields - set(names):
            raise ValueError(f"{path.name}: missing columns: {', '.join(sorted(missing))}")
        while True:
            line = reader.line_num + 1
            values = next(reader, None)
            if values is None:
                break
            if not values:
                continue
            info.counts["read"] += 1
            row = dict(zip(names, values))
            yield SourceRow(source, line), row, len(values) == len(names)
    except csv.Error as error:
        raise ValueError(f"{path.name}:{reader.line_num}: invalid CSV: {error}") from error


def _timestamp(value: str) -> datetime:
    time = datetime.fromisoformat(value)
    if time.utcoffset() is None:
        raise ValueError("timestamp must include a UTC offset")
    return utc(time)


def _natural(value: str) -> int | None:
    if not value:
        return None
    if not re.fullmatch(r"[0-9]+", value):
        raise ValueError("expected a nonnegative integer")
    number = int(value)
    if number > 9_007_199_254_740_991:
        raise ValueError("integer exceeds the supported range")
    return number


def _load_orders(dataset: Dataset, root: Path) -> None:
    spec = dataset.config.orders
    fields = {spec.order_id, spec.received_at, spec.promised_ship_at, spec.amount_jpy, spec.shipment_mode}
    seen: dict[str, list[tuple[Order | None, SourceRow]]] = defaultdict(list)
    for ref, row, correct_width in _rows(dataset, root, "orders", spec.file, fields):
        order_id = row.get(spec.order_id, "").strip()
        if not order_id:
            dataset.flag("invalid", ref, None)
            continue
        try:
            if not correct_width:
                raise ValueError("incorrect number of fields")
            mode = row[spec.shipment_mode].strip() or "unknown"
            if mode not in {"single", "split", "unknown"}:
                raise ValueError("unknown shipment mode")
            due = row[spec.promised_ship_at].strip()
            order = Order(
                order_id, _timestamp(row[spec.received_at].strip()), _timestamp(due) if due else None,
                _natural(row[spec.amount_jpy].strip()), mode,
            )
        except ValueError:
            order = None
        seen[order_id].append((order, ref))

    counts = dataset.files["orders"].counts
    for order_id, records in seen.items():
        order, ref = records[0]
        if any(candidate != order for candidate, _ in records):
            for _, row in records:
                dataset.flag("conflicting", row, order_id)
        elif order is None:
            for _, row in records:
                dataset.flag("invalid", row, order_id)
        elif not dataset.config.period.includes(order.received_at):
            counts["outside_window"] += len(records)
        else:
            dataset.orders[order_id] = order
            dataset.order_rows[order_id] = ref
            counts["accepted"] += 1
            counts["duplicate"] += len(records) - 1


def _load_events(dataset: Dataset, root: Path, source: str) -> None:
    spec = dataset.config.sources[source]
    columns = spec.columns
    fields = set(columns.model_dump(exclude_none=True).values())
    seen: dict[str, list[tuple[ObservedEvent | None, SourceRow, str | None]]] = defaultdict(list)
    for ref, row, correct_width in _rows(dataset, root, source, spec.file, fields):
        order_id = row.get(columns.order_id, "").strip() or None
        event_id = row.get(columns.event_id, "").strip()
        if not event_id:
            dataset.flag("invalid", ref, order_id)
            continue
        try:
            if not correct_width or order_id is None:
                raise ValueError("invalid event row")
            raw_activity = row[columns.activity]
            raw_time = row[columns.occurred_at]
            code = spec.activities[raw_activity.strip()]
            time = _timestamp(raw_time.strip())
            instance = row[columns.instance_id].strip() or None if columns.instance_id else None
            sequence = _natural(row[columns.sequence].strip()) if columns.sequence else None
            observed = ObservedEvent(Event(event_id, order_id, code, time, instance, sequence), ref, raw_activity, raw_time)
        except (KeyError, ValueError):
            observed = None
        seen[event_id].append((observed, ref, order_id))

    counts = dataset.files[source].counts
    for records in seen.values():
        first, _, order_id = records[0]
        if first is None and all(event is None for event, _, _ in records):
            for _, row, affected in records:
                dataset.flag("invalid", row, affected)
        elif first is None or any(event is None or event.event != first.event for event, _, _ in records):
            for _, row, affected in records:
                dataset.flag("conflicting", row, affected)
        elif not dataset.config.period.includes(first.event.occurred_at):
            counts["outside_window"] += len(records)
        elif order_id not in dataset.orders:
            counts["unmatched"] += len(records)
        else:
            dataset.events[first.event.order_id].append(first)
            counts["accepted"] += 1
            counts["duplicate"] += len(records) - 1


def load_dataset(path: Path) -> Dataset:
    manifest, text = _file(path)
    config = AnalysisConfig.model_validate(yaml.load(text, Loader=ConfigLoader))
    dataset = Dataset(config, manifest)
    _load_orders(dataset, path.parent)
    for source in config.sources:
        _load_events(dataset, path.parent, source)
    return dataset
