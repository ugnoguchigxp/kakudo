"""Build a blind worksheet and independently score source mappings from registered OpenAPI contracts.

Generate the worksheet before asking an evaluator for labels. The candidate generator
receives only the registered contracts, never the answer book or the held-out set.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
from collections import Counter
from pathlib import Path

from pydantic import TypeAdapter

from benchmarks.semantic_integration_quality import Inventory, Record
from benchmarks.semantic_integration_study_runs import (
    StudyDesign,
    load_study_inputs,
    policy_run,
)
from kakudo.integration.contracts import dependencies, fingerprint
from kakudo.integration.dsl import DslNode
from kakudo.integration.review import GENERATOR, REVIEW_RULES, Calibration, Observation

COLUMNS = ["split", "family", "link", "target", "source", "meaning", "type"]
Key = tuple[str, str, str]


class Answer(Record):
    sources: list[str]
    apis: list[str]
    formula: DslNode

    def signature(self):
        return fingerprint(self.model_dump(mode="json", exclude_none=True))


def prepare(designs: list[StudyDesign], inventory: Inventory, base: Path):
    """Resolve inputs and target IDs without retrieving or ranking candidates."""
    registered = {s.family: s for s in inventory.series if s.split == "calibration"}
    if not designs or len(designs) != len(registered) or {d.family for d in designs} != registered.keys():
        raise ValueError("校正用に事前登録した系列と入力が一致しません")
    prepared = []
    targets = {}
    for design in designs:
        inputs, systems, catalog = load_study_inputs(design, base)
        series = registered[design.family]
        if not series.design_digest:
            raise ValueError(f"{design.family}: 入力設計の事前登録が必要です")
        series.validate_inputs(inputs)
        prepared.append((design, systems, catalog, inputs))
        for link in design.links:
            fields = systems[link.target_system_id].get_api(link.target_api_id).request_fields
            available = {
                f.field_id: api.api_id
                for sid in link.source_system_ids
                for api in systems[sid].apis
                if api.access_mode == "read"
                for f in api.response_fields
            }
            for field in fields:
                key = (design.family, link.link_id, field.field_id)
                if key in targets:
                    raise ValueError(f"重複した対象 {key}")
                targets[key] = (field, available)
    return prepared, targets


def _cell(value: str) -> str:
    # Keep identifiers reversible, including ones that already begin with an apostrophe.
    return "'" + value if value.lstrip().startswith(("=", "+", "-", "@", "'")) else value


def _identifier(value: str) -> str:
    return value[1:] if value.startswith("'") and _cell(value[1:]) == value else value


def worksheet(targets, stream):
    rows = csv.writer(stream, lineterminator="\n")
    rows.writerow(COLUMNS)
    for key, (field, _) in targets.items():
        meaning = field.ja_definition or field.en_definition or field.name
        rows.writerow(["calibration", *map(_cell, key), "", _cell(meaning), field.data_type])


def parse_answer(source: str, available: dict[str, str]) -> set[str]:
    if source == "HOLD":
        return set()
    if source in available:
        terms = [
            Answer(
                sources=[source],
                apis=[available[source]],
                formula=DslNode(op="Copy", field_id=source),
            )
        ]
    elif source.startswith("["):
        terms = TypeAdapter(list[Answer]).validate_json(source)
    else:
        raise ValueError("取得元が未記入または未定義です。転記不可の場合は HOLD を明記してください")
    if not terms:
        raise ValueError("許容する変換式を指定してください")
    for term in terms:
        if (
            set(term.sources) != set(dependencies(term.formula))
            or not set(term.sources) <= available.keys()
            or not {available[f] for f in term.sources} <= set(term.apis)
            or not set(term.apis) <= set(available.values())
        ):
            raise ValueError("変換式の取得元・使用APIが校正資料と一致しません")
    return {term.signature() for term in terms}


def read_labels(raw: bytes, seal: str, inventory: Inventory, targets) -> dict[Key, set[str]]:
    if hashlib.sha256(raw).hexdigest() != seal:
        raise ValueError("校正正解表のSHA-256が事前記録と異なります")
    reader = csv.DictReader(io.StringIO(raw.decode("utf-8-sig"), newline=""), strict=True)
    if not reader.fieldnames or sorted(reader.fieldnames) != sorted(COLUMNS):
        raise ValueError("校正正解表の列名を確認してください")
    registered = {s.family: s.split for s in inventory.series}
    labels = {}
    for row in reader:
        if None in row or None in row.values():
            raise ValueError(f"校正正解表の列数が不正です {reader.line_num}行目")
        key = (
            _identifier(row["family"]),
            _identifier(row["link"]),
            _identifier(row["target"]),
        )
        if registered.get(key[0]) != row["split"]:
            raise ValueError(f"系列の割当または列数が不正です {key}")
        # Mixed historical dictionaries include held-out rows. Never import their answers.
        if row["split"] != "calibration":
            continue
        if key in labels or key not in targets:
            raise ValueError(f"校正対象の重複または未登録項目 {key}")
        try:
            labels[key] = parse_answer(row["source"], targets[key][1])
        except ValueError as exc:
            raise ValueError(f"校正表 {reader.line_num}行目 {key}: {exc}") from exc
    if labels.keys() != targets.keys():
        raise ValueError(f"未提出の校正対象があります {sorted(targets.keys() - labels.keys())[:3]}")
    return labels


def collect(prepared, labels: dict[Key, set[str]], inventory: Inventory):
    observations = {}
    checked = set()
    trace = []
    for design, systems, catalog, inputs in prepared:
        run = policy_run(design, systems, catalog, inputs, "balanced", None)
        for link in run["network"]["links"]:
            for target, field in link["review"]["fields"].items():
                key = (design.family, link["link_id"], target)
                if key in checked or key not in labels:
                    raise ValueError(f"生成結果の対象が不正です {key}")
                checked.add(key)
                active = [c for c in field["candidates"] if c["status"] != "excluded"]
                hits = 0
                for candidate in active:
                    actual = Answer(**{k: candidate[k] for k in ("sources", "apis", "formula")})
                    correct = actual.signature() in labels[key]
                    hits += correct
                    # Repeated links to one destination cannot inflate the count.
                    sample = (design.family, target, candidate["group"])
                    if observations.setdefault(sample, correct) != correct:
                        raise ValueError(f"同じ系列・対象・校正区分で正誤が競合しています {sample}")
                trace.append(
                    dict(
                        family=key[0],
                        link=key[1],
                        target=target,
                        candidates=len(active),
                        hits=hits,
                        confirmation=sum(c["confirmation"] for c in active),
                        questions=[
                            dict(sources=c["sources"], formula=c["formula"], question=c["question"])
                            for c in active
                            if c["confirmation"]
                        ],
                        expected_hold=not labels[key],
                    )
                )
    if checked != labels.keys():
        raise ValueError("生成結果に校正対象の欠落があります")
    data = Calibration(
        version=inventory.version,
        generator=GENERATOR,
        observations=[
            Observation(family=f, target=t, group=g, correct=result)
            for (f, t, g), result in sorted(observations.items())
        ],
    )
    return data, trace


def coverage(inventory: Inventory, data: Calibration, trace: list[dict], seal: str):
    counts = Counter(o.group for o in data.observations)
    groups = []
    for group in sorted(inventory.groups | counts.keys()):
        estimate = data.estimate(group, generator=GENERATOR, family="")
        groups.append(dict(group=group, registered=group in inventory.groups, **estimate))
    return dict(
        kind=inventory.kind,
        inventory_digest=inventory.digest(),
        labels_sha256=seal,
        generator=GENERATOR,
        rules=REVIEW_RULES,
        version=data.version,
        targets=len(trace),
        expected_holds=sum(t["expected_hold"] for t in trace),
        candidates_requiring_confirmation=sum(t["confirmation"] for t in trace),
        active_candidates=sum(t["candidates"] for t in trace),
        no_candidates=sum(not t["candidates"] for t in trace),
        missing_correct=sum(not t["expected_hold"] and not t["hits"] for t in trace),
        observations=len(data.observations),
        correct=sum(o.correct for o in data.observations),
        registered_groups=len(inventory.groups),
        observed_groups=len(counts),
        total_groups=len(groups),
        unregistered_groups=sorted(counts.keys() - inventory.groups),
        sufficient=sum(g["registered"] and g["pct"] is not None for g in groups),
        registered_missing=sum(g["targets_missing"] for g in groups if g["registered"]),
        missing=sum(g["targets_missing"] for g in groups),
        groups=groups,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("designs", type=Path)
    parser.add_argument("--inventory", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--worksheet", type=Path, help="候補を生成せず、校正対象だけのCSVを新規作成")
    mode.add_argument("--labels", type=Path, help="事前に固定した正解CSV")
    parser.add_argument("--labels-sha256", help="候補を見る前に記録した正解CSVのSHA-256")
    parser.add_argument("--out", type=Path, help="新しい結果ディレクトリ")
    args = parser.parse_args()
    if args.labels and not (args.labels_sha256 and args.out):
        parser.error("--labels には --labels-sha256 と --out が必要です")
    try:
        designs = TypeAdapter(list[StudyDesign]).validate_json(args.designs.read_bytes())
        inventory = Inventory.model_validate_json(args.inventory.read_bytes())
        prepared, targets = prepare(designs, inventory, args.designs.parent)
        if args.worksheet:
            with args.worksheet.open("x", encoding="utf-8-sig", newline="") as stream:
                worksheet(targets, stream)
            return
        labels = read_labels(args.labels.read_bytes(), args.labels_sha256, inventory, targets)
        data, trace = collect(prepared, labels, inventory)
        report = coverage(inventory, data, trace, args.labels_sha256)
        args.out.mkdir(parents=True, exist_ok=False)
        for name, content in [
            ("calibration", data.model_dump(mode="json")),
            ("coverage", report),
            ("targets", trace),
        ]:
            (args.out / f"{name}.json").write_text(
                json.dumps(content, ensure_ascii=False, allow_nan=False, indent=2) + "\n",
                encoding="utf-8",
            )
        print(json.dumps({k: v for k, v in report.items() if k != "groups"}, ensure_ascii=False))
    except (ValueError, OSError, csv.Error) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
