"""Measure the CLI's design stages on a repeatable synthetic workload."""

import argparse
import cProfile
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import platform
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

try:
    import resource
except ImportError:
    resource = None

from kakudo.comparison import compare
from kakudo.design import run_design
from kakudo.design_report import build_report

STAGES = {
    "ledger": ("ledger.py", "load_ledger"),
    "intake": ("intake.py", "intake"),
    "candidate_validation": ("problem.py", "build_problem"),
    "cp_sat": ("solver.py", "search"),
    "z3": ("verification.py", "verify"),
    "report": ("design_report.py", "build_report"),
}


def make_design(path: Path, fields: int, alternatives: int, conflicts: int, search_ms: int, verify_ms: int) -> int:
    common = {"author": "合成性能評価", "recorded_on": "2026-12-05"}
    ledger = [
        {**common, "id": id_, "kind": "fact", "statement": f"{file} の合成仕様。",
         "evidence": [{"document": file, "location": "#"}]}
        for id_, file in (("F-001", "source.json"), ("F-002", "target.json"))
    ]
    constraints = []
    source, target, proposals = {}, {}, {}
    related = []
    for field_index in range(fields):
        output = f"output_{field_index:04}"
        target[output] = {"type": "string", "minLength": 1}
        constraints.append(("F-002", {"type": "required_output", "output_field": output}))
        for alternative in range(alternatives):
            input_name = "shared" if alternative == 1 and field_index < conflicts else f"in_{field_index:04}_{alternative:02}"
            source[input_name] = {"type": "string", "minLength": 1}
            candidate = f"M-{len(proposals) + 1:03}"
            ledger.append({**common, "id": candidate, "kind": "candidate", "statement": f"{input_name} を {output} に渡す。",
                           "depends_on": ["F-001", "F-002"], "input_fields": [input_name], "output_fields": [output]})
            proposals[candidate] = {"basis": "F-001", "outputs": {output: {"op": "ref", "field": input_name}}}
        if field_index < conflicts and alternatives >= 3:
            current = (f"M-{field_index * alternatives + 1:03}", candidate)
            if related:
                primary, alternate = related[-1]
                constraints.extend([
                    ("F-001", {"type": "dependency", "candidate_id": current[1], "required_candidate_id": primary}),
                    ("F-001", {"type": "exclusion", "candidate_ids": [current[0], alternate]}),
                ])
            related.append(current)
    if "shared" in source:
        constraints.append(("F-001", {"type": "input_capacity", "input_field": "shared", "capacity": 1}))
    for index, (basis, rule) in enumerate(constraints, 1):
        ledger.append({**common, "id": f"C-{index:03}", "kind": "constraint", "statement": "合成制約。",
                       "depends_on": [basis], "rule": rule})
    for file, properties in (("source.json", source), ("target.json", target)):
        (path / file).write_text(json.dumps({"type": "object", "properties": properties, "required": list(properties)}), encoding="utf-8")
    (path / "ledger.yaml").write_text(json.dumps({"entries": ledger}), encoding="utf-8")
    design = {
        "id": "scale-test", "title": "合成の性能計測", "basis": "F-001", "ledger": "ledger.yaml",
        "sources": {"input": {"file": "source.json", "field_basis": dict.fromkeys(source, "F-001")}},
        "target": {"file": "target.json", "field_basis": dict.fromkeys(target, "F-002")},
        "candidates": proposals, "conditions": [], "default_case": "initial",
        "cases": {"initial": {"source": "input", "scope": "合成仕様", "decision": "合成計測", "candidates": list(proposals),
                              "search_ms": search_ms, "verify_ms": verify_ms}},
    }
    (path / "design.json").write_text(json.dumps(design), encoding="utf-8")
    return len(source)


def profile_case(path: Path) -> tuple:
    profiler = cProfile.Profile()
    start = perf_counter()
    with profiler:
        run = run_design(path)
        report = build_report(run)
    elapsed = perf_counter() - start
    timings = {}
    for stage, (file, function) in STAGES.items():
        timings[stage] = round(sum(
            item.totaltime for item in profiler.getstats()
            if not isinstance(item.code, str) and Path(item.code.co_filename).name == file
            and item.code.co_name == function
        ), 6)
    return run, report, round(elapsed, 6), timings


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fields", type=int, default=12)
    parser.add_argument("--alternatives", type=int, default=2)
    parser.add_argument("--conflicts", type=int, default=4, help="Outputs that share a capacity-limited candidate input")
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--search-ms", type=int, default=2000)
    parser.add_argument("--verify-ms", type=int, default=1000)
    parser.add_argument("--compare", action="store_true")
    args = parser.parse_args()
    # The fixture uses the ledger's three-digit candidate IDs.
    if not (1 <= args.fields * args.alternatives <= 999 and args.fields > 0 and args.alternatives > 0
            and 0 <= args.conflicts <= args.fields and args.repeat > 0 and min(args.search_ms, args.verify_ms) >= 0):
        parser.error("expected positive fields, alternatives and repeats, up to 999 candidates, and conflicts within fields")
    with TemporaryDirectory(prefix="kakudo-mapping-scale-") as place:
        directory = Path(place)
        source_count = make_design(directory, args.fields, args.alternatives, args.conflicts, args.search_ms, args.verify_ms)
        input_digest = sha256(b"".join(file.read_bytes() for file in sorted(directory.iterdir()))).hexdigest()
        measures = []
        for _ in range(args.repeat):
            run, report, elapsed, phases = profile_case(directory / "design.json")
            entry = {"elapsed_seconds": elapsed, "stage_seconds": phases, "status": report["solve"]["status"],
                     "candidates": len(run.problem.candidates), "score": report["solve"]["score"],
                     "adoption": report["adoption"], "proof": report["solve"]["proof"]["status"]}
            if args.compare:
                start = perf_counter()
                compared = compare(run, report)
                entry.update(comparison_seconds=round(perf_counter() - start, 6),
                             comparison_status=compared["status"], fixed_trials=len(compared["fixed_trials"]))
            measures.append(entry)
        divisor = 1024 ** (2 if sys.platform == "darwin" else 1)
        peak = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / divisor, 2) if resource else None
        print(json.dumps({
            "input_sha256": input_digest, "source_fields": source_count, "target_fields": args.fields,
            "alternatives_per_output": args.alternatives, "shared_capacity_conflicts": args.conflicts,
            "platform": platform.platform(), "python": platform.python_version(),
            "dependencies": {name: version(name) for name in ("ortools", "z3-solver", "pydantic", "pyyaml")},
            "search_ms": run.case.search_ms, "verify_ms": run.case.verify_ms,
            "peak_rss_mib": peak,
            "unknown_rate": sum(item["status"] == "unknown" for item in measures) / len(measures), "runs": measures,
        }, indent=2))


if __name__ == "__main__":
    main()
