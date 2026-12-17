"""Local review controls. All substitutions run in memory or in a temporary directory.

The old study is now a development sample. None of these diagnostics is acceptance evidence.
Run at the repository root with the two replay output directories documented in README.md.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import subprocess
from collections import Counter
from copy import deepcopy
from itertools import combinations
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import yaml
from ortools.sat.python import cp_model
from pydantic import ValidationError

from benchmarks import semantic_integration_calibration as cal
from benchmarks import semantic_integration_operations as operations
from benchmarks import semantic_integration_quality as quality
from benchmarks import semantic_integration_routes as routes
from benchmarks.semantic_integration_study_runs import StudyDesign, load_study_inputs, policy_run
from kakudo.integration import review
from kakudo.integration.contracts import fingerprint
from kakudo.integration.openapi_project import compile_project, evaluate
from kakudo.integration.virtual_project import approved

BASE = Path("spec/semantic-integration-validation")
OLD = BASE / "2026-12-13-fictional-materials"
STUDY = OLD / "assessment"
NEW = BASE / "2026-12-13-source-policy"


def read(path):
    return json.loads(path.read_bytes())


def lineage(raw, expanded):
    old = read(raw / "audit.json")
    new = read(expanded / "coverage.json")
    assert new == read(NEW / "coverage.json")
    old_revisions, new_revisions = set(), set()
    for case in ("P1", "P2", "P3"):
        old_revisions.update(p["revision"] for p in read(raw / f"original-{case}.json")["plans"])
        new_revisions.update(p["revision"] for p in read(NEW / case / "result.json")["plans"])
    checked = read(raw / "checked.json")
    return dict(
        replay_version=old["version"],
        calibration_version=new["version"],
        prior_passes=old["prior_passes"],
        checked_gates=checked["checked_gates"],
        final_gates=checked["gates"],
        replay_revisions=len(old_revisions),
        protected_revisions=len(new_revisions),
        shared_revisions=len(old_revisions & new_revisions),
        groups=new["total_groups"],
        sufficient=new["sufficient"],
        missing=new["missing"],
        empty_groups=sum(g["n"] == 0 for g in new["groups"]),
    )


def approval_control():
    model = compile_project(NEW / "project.json")
    data = read(OLD / "controls/input.json")
    baseline = evaluate(model, data)["plans"][0]
    edited = deepcopy(model)
    primary, alternative = edited["plans"][:2]
    target = primary["sourcePolicy"]["rules"][0]["target"]

    def match(plan):
        return next(row for row in plan["rows"] if row["target"] == target)

    match(primary)["sources"] = list(match(alternative)["sources"])
    changed = evaluate(edited, data)["plans"][0]

    def field(plan):
        fields = next(c for c in plan["calls"] if c["method"] == "POST")["fields"]
        return json.loads(next(f for f in fields if f["target"] == "$.refund")["sources"][0])[-1]

    return dict(
        approved_after_edit=approved(primary),
        original_field=field(baseline),
        original_decision=baseline["adoption"],
        design_id_same=changed["designId"] == baseline["designId"],
        revision_same=changed["revision"] == baseline["revision"],
        new_field=field(changed) if changed["writes"] else None,
        changed_decision=changed["adoption"],
        virtual_writes=changed["writes"],
    )


def route_control():
    # Preserve all non-normal trials. Change only the posted journal after simulator success.
    original = routes.MultiSystemOrchestrator.execute_end_to_end
    trial = routes.trial
    amounts = []

    def off_by_one(self, *args, **kwargs):
        result = original(self, *args, **kwargs)
        assert result.success and len(self.sys_d.journals) == 1
        for journal in self.sys_d.journals.values():
            amounts.append(journal["merchandise_amount_jpy"])
            journal["merchandise_amount_jpy"] += 1
        return result

    def perturbed(plan, catalog, case):
        if case != "normal":
            return trial(plan, catalog, case)
        with patch.object(routes.MultiSystemOrchestrator, "execute_end_to_end", off_by_one):
            return trial(plan, catalog, case)

    with patch.object(routes, "trial", perturbed):
        output = routes.measure(1)
    sample = [r for v in output["routes"].values() for r in v["raw"] if r["case"] == "normal"]
    data = operations.Operations.model_validate(read(OLD / "operations/measurements.json"))
    check = operations.Recalculation.model_validate(read(OLD / "operations/recalc.json"))
    report = operations.compare_operations(data, check)
    try:
        operations.Operations.model_validate(output)
        missing = []
    except ValidationError as exc:
        missing = sorted({f["loc"][0] for f in exc.errors() if f["type"] == "missing"})
    return dict(
        before=amounts,
        after=[r["journal_amount_jpy"] for r in sample],
        accepted=[r["pass"] for r in sample],
        equivalent=output["equivalent"],
        freshness_equals_runtime_ms=all(
            round(r["freshness_ms"], 3) == r["ms"]
            for v in output["routes"].values()
            for r in v["raw"]
            if r["freshness_ms"] is not None
        ),
        missing_operation_keys=missing,
        operating_record_kind=data.kind,
        operation_status={k: report[k] for k in ("15", "16", "independent_check")},
    )


def strip_roles(value):
    if isinstance(value, dict):
        return {k: strip_roles(v) for k, v in value.items() if k != "x-semantic-role"}
    if isinstance(value, list):
        return [strip_roles(i) for i in value]
    return value


def editor(designs, root):
    # Structural suggestion without a per-field warning. This is not a confirmed or executed choice.
    command = """
    const fs=require('node:fs'), p=require('./src/kakudo/js/integration/project.js'), path=require('node:path');
    (async()=>{
      const result = {};
      for(const [family,paths] of Object.entries(JSON.parse(fs.readFileSync(0,'utf8')))){
        const {project,errors}=await p.add(p.newProject(),paths.map(f=>({name:path.basename(f),text:fs.readFileSync(f,'utf8')})));
        if(errors.length)throw new Error(errors.join(','));
        const r=p.results(project)[0];
        const id=(field,side)=>{
           const op=r.byId.get(field.op);
           const doc=project.files.find(f=>f.id===op.file).doc;
           return [doc['x-system-id'],op.operationId,side,field.path].join(':');
        };
        result[family]=r.rows.filter(row=>r.byId.get(row.target.op).role==='target').map(row=>({
          target:id(row.target,'request'),sources:row.sources.map(f=>id(f,'response')),
          pending:Boolean(row.problem || row.check || !row.sources.length),options:row.options.length
        }));
      }
      process.stdout.write(JSON.stringify(result));
    })().catch(err=>{ console.error(err);process.exitCode=1;});
    """
    files = {d.family: [str(root / s.openapi) for s in d.specs] for d in designs}
    web = json.loads(subprocess.check_output(["node", "-e", command], input=json.dumps(files).encode()))
    return {(family, r["target"]): r for family, rows in web.items() for r in rows}


def rubric(split):
    with (STUDY / "dictionary.csv").open(encoding="utf-8-sig") as stream:
        return {(r["family"], r["target"]): r["source"] for r in csv.DictReader(stream) if r["split"] == split}


def displayed_first(candidates):
    """A presentation-only diagnostic. Keep the solver choices and calibration groups untouched."""
    tied = [i for i, c in enumerate(candidates) if c["score"] == candidates[0]["score"]]
    if len(tied) < 2 or any(candidates[i]["base_score"] is None for i in tied):
        return 0
    if len({(candidates[i]["operation"], candidates[i]["origin"]) for i in tied}) != 1:
        return 0
    return max(tied, key=lambda i: candidates[i]["base_score"])


def run_tests(designs, root, calibration, mode="balanced"):
    # Deliberate development comparison across versions, never submitted to the registered study.
    ref = rubric("held_out")
    assert len(ref) == 126
    stats = Counter()
    groups = set()
    missing = Counter()
    examples = []
    seen = set()
    for design in designs:
        inputs, systems, catalog = load_study_inputs(design, root)
        run = policy_run(design, systems, catalog, inputs, mode, calibration)
        for link in run["network"]["links"]:
            for target, row in link["review"]["fields"].items():
                key = (design.family, target)
                assert key not in seen
                seen.add(key)
                candidates = [c for c in row["candidates"] if c["status"] != "excluded"]
                groups.update(c["group"] for c in candidates)
                expected = ref[key]
                matches = [c["operation"] == "Copy" and c["sources"] == [expected] for c in candidates]
                stats["competing"] += int(len(candidates) > 1)
                stats["candidates"] += len(candidates)
                stats["no_candidate"] += int(not candidates)
                stats["correct_first"] += int(any(matches[:1]))
                stats["tied_first"] += int(
                    len(candidates) > 1 and candidates[0]["score"] == candidates[1]["score"]
                )
                stats["correct_first_using_base_tiebreak"] += int(
                    bool(matches) and matches[displayed_first(candidates)]
                )
                stats["correct_in_top3"] += int(any(matches[:3]))
                stats["automatic"] += int(row["status"] == "automatic")
                stats["correct"] += sum(
                    hit and row.get("selected_id") == c["candidate_id"]
                    for hit, c in zip(matches, candidates, strict=True)
                )
                if candidates and not matches[0]:
                    examples.append(
                        dict(
                            target=target,
                            first=candidates[0]["sources"],
                            first_two=[
                                {k: c[k] for k in ("base_score", "score", "candidate_id", "sources")}
                                for c in candidates[:2]
                            ],
                            expected=expected,
                            status=row["status"],
                        )
                    )
                gaps = frozenset(c["group"] for c in candidates if c["confidence"]["pct"] is None)
                if gaps:
                    missing[gaps] += 1
    assert seen == ref.keys()
    return (
        dict(stats, groups=len(groups), targets_missing=sum(missing.values()), nonmatching_first=examples),
        groups,
        missing,
    )


def lower_bounds(gaps, required, need):
    """Minimum sample coverage assuming every newly eligible target is correctly selected."""
    model = cp_model.CpModel()
    funded = {g: model.new_bool_var(g) for g in required}
    available = []
    for missing, count in gaps.items():
        if missing:
            eligible = model.new_bool_var("")
            model.add_min_equality(eligible, [funded[g] for g in sorted(missing)])
            available.append(count * eligible)
    model.add(sum(available) >= need)
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    result = {"additional_correct_needed": need}
    for name, objective in [
        ("minimum_groups", sum(funded.values())),
        (
            "minimum_observations",
            sum(
                v * max(required[g]["targets_missing"], required[g]["families_missing"])
                for g, v in funded.items()
            ),
        ),
    ]:
        model.minimize(objective)
        status = solver.solve(model)
        if status == cp_model.INFEASIBLE:
            return {**result, "infeasible": True}
        if status != cp_model.OPTIMAL:
            raise RuntimeError(solver.status_name(status))
        result[name] = solver.value(objective)
    return result


def missing_sets(gaps, calibration, correct):
    # Count targets for which the sample-size gate alone might be resolved. No precision assumption.
    pool = sorted(set().union(*gaps))
    required = {g: calibration.estimate(g, generator=review.GENERATOR, family="") for g in pool}

    def freed(keys):
        return sum(n for needed, n in gaps.items() if needed.issubset(keys))

    pairs = list(combinations(pool, 2))
    best = max(pairs, key=freed, default=())
    possible = sum(v != "HOLD" for v in rubric("held_out").values())
    need = max(0, math.ceil(possible * quality.TARGETS["coverage"][1] / 100) - correct)
    return dict(
        uncalibrated_groups=len(pool),
        largest_single_reach=max((sum(n for keys, n in gaps.items() if g in keys) for g in pool), default=0),
        target_counts_by_missing_groups={
            str(i): sum(n for keys, n in gaps.items() if len(keys) == i)
            for i in sorted({len(keys) for keys in gaps})
        },
        best_one=max((freed({g}) for g in pool), default=0),
        best_pair=freed(best),
        coverage_lower_bounds=lower_bounds(gaps, required, need),
        example_pair=[dict(group=g, n=required[g]["n"], families=required[g]["families"]) for g in best],
    )


def pilot(training, tests, root):
    # Replace the 230 input fields with the same fields stripped of the role annotation.
    # Do not add another copy of those fields to the observation pool.
    ref = rubric("calibration")
    prepared = []
    labels = {}
    for design in training:
        inputs, systems, catalog = load_study_inputs(design, root)
        prepared.append((design, systems, catalog, inputs))
        for link in design.links:
            available = {
                f.field_id: api.api_id
                for sid in link.source_system_ids
                for api in systems[sid].apis
                if api.access_mode == "read"
                for f in api.response_fields
            }
            for field in systems[link.target_system_id].get_api(link.target_api_id).request_fields:
                key = (design.family, link.link_id, field.field_id)
                labels[key] = cal.parse_answer(ref[design.family, field.field_id], available)
    assert len(labels) == len(ref) == 230
    # collect uses the inventory only for the label on the output. Supply a distinct development version.
    dev = cal.Inventory.model_validate_json((OLD / "inventory.json").read_bytes()).model_copy(
        update={"version": "development-only"}
    )

    def by_rank(c, rank, gap):
        return fingerprint([c.proposed_by, c.pattern, c.dsl.op, min(rank, 2), gap is None])

    def by_score(c, rank, gap):
        return fingerprint(
            [c.proposed_by, c.pattern, c.dsl.op, c.semantic_score // 1000, min(rank, 2), gap is None]
        )

    results = {}
    for name, fn in [("current", review.calibration_group), ("rank", by_rank), ("rank_and_score", by_score)]:
        with patch.object(review, "calibration_group", fn):
            fitted, _ = cal.collect(prepared, labels, dev)
            pool = {o.group for o in fitted.observations}
            measured = run_tests(tests, root, fitted)[0]
            source = run_tests(tests, STUDY, fitted)[0]
            results[name] = dict(
                training_groups=len(pool),
                sufficient=sum(
                    fitted.estimate(g, generator=review.GENERATOR, family="")["pct"] is not None for g in pool
                ),
                automatic=measured["automatic"],
                correct=measured["correct"],
                annotated_automatic=source["automatic"],
            )
    return results


def channels(raw, expanded):
    old = review.Calibration.model_validate_json((raw / "calibration.json").read_bytes())
    extra = review.Calibration.model_validate_json((expanded / "calibration.json").read_bytes())
    train = [StudyDesign.model_validate(d) for d in read(STUDY / "training.json")]
    tests = [StudyDesign.model_validate(d) for d in read(STUDY / "designs.json")]
    prior = {o.family for o in old.observations}
    added = [o for o in extra.observations if o.family not in prior]
    added_groups = {o.group for o in added}
    known = {g["group"] for g in read(expanded / "coverage.json")["groups"]}
    out = dict(added_observations=len(added), added_groups=len(added_groups))
    ref = rubric("held_out")
    with TemporaryDirectory() as tmp:
        for design in train + tests:
            for spec in design.specs:
                dest = Path(tmp) / spec.openapi
                dest.parent.mkdir(exist_ok=True, parents=True)
                doc = yaml.safe_load((STUDY / spec.openapi).read_bytes())
                dest.write_text(json.dumps(strip_roles(doc), ensure_ascii=False), encoding="utf-8")
        for variant, root in [("original", STUDY), ("no_role", Path(tmp))]:
            web = editor(tests, root)
            assert web.keys() == ref.keys()
            out[variant] = dict(
                editor=dict(
                    targets=len(web),
                    competing=sum(v["options"] > 1 for v in web.values()),
                    unflagged=sum(not v["pending"] for v in web.values()),
                    matching_unflagged=sum(
                        not v["pending"] and v["sources"] == [ref[k]] for k, v in web.items()
                    ),
                )
            )
            for name, fitted in [("old230", old), ("expanded335", extra)]:
                measured, groups, gaps = run_tests(tests, root, fitted)
                out[variant][name] = dict(
                    measured, added_group_overlap=len(groups & added_groups), outside_84=len(groups - known)
                )
                if name == "expanded335" and variant == "no_role":
                    out[variant]["policy_counts"] = {}
                    for mode in review.THRESHOLDS:
                        m = measured if mode == "balanced" else run_tests(tests, root, extra, mode)[0]
                        out[variant]["policy_counts"][mode] = dict(
                            automatic=m["automatic"], correct=m["correct"]
                        )
                    out[variant]["joint_shortage"] = missing_sets(
                        gaps, extra, out[variant]["policy_counts"]["coverage"]["correct"]
                    )
        out["shadow_calibration"] = pilot(train, tests, Path(tmp))
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("expanded", type=Path)
    args = parser.parse_args()
    raw = args.baseline / "raw"
    data = dict(
        kind="synthetic-development-only",
        versions=lineage(raw, args.expanded),
        sdk_approval=approval_control(),
        route_control=route_control(),
        selection=channels(raw, args.expanded),
    )
    print(json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
