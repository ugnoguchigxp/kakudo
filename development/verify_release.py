"""Build and test the Kakudo distributions in a clean environment."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from shutil import copy2
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import tomllib
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def command(*args, cwd=ROOT, env=None, capture=False):
    return subprocess.run(args, cwd=cwd, env=env, check=True, text=True, capture_output=capture).stdout


def verify_contents(wheel: Path, archive: Path) -> None:
    source = ROOT / "src" / "kakudo"
    sdk_files = {
        path.relative_to(source.parent).as_posix()
        for domain in ("js", "ts", "workload")
        for path in (source / domain).rglob("*")
        if path.is_file() and path.suffix in {".js", ".cjs", ".ts", ".json", ".py"}
        and not {"node_modules", "dist"} & set(path.parts)
    }
    sdk_files.update({
        "kakudo/__main__.py", "kakudo/sdk.py", "kakudo/py.typed", "kakudo/classification.py",
        "kakudo/cooling/thermal.py", "kakudo/polymer/solver.py",
        "kakudo/mcp/legacy-effort-settings.json", "kakudo/project_typescript.cjs",
    })

    def check_members(artifact: Path, names: list[str], required: set[str]) -> None:
        missing = required.difference(names)
        if missing:
            raise ValueError(f"{artifact.name}: missing {', '.join(sorted(missing))}")
        if any("node_modules" in Path(name).parts for name in names):
            raise ValueError(f"{artifact.name}: contains an installed node_modules directory")

    with zipfile.ZipFile(wheel) as contents:
        names = contents.namelist()
        if not any(name.endswith(".dist-info/licenses/LICENSE") for name in names):
            raise ValueError(f"{wheel.name}: wheel license is missing")
        check_members(wheel, names, sdk_files)
    with tarfile.open(archive) as contents:
        names = [name.partition("/")[2] for name in contents.getnames()]
        check_members(archive, names, {"LICENSE", "pyproject.toml", *("src/" + file for file in sdk_files)})


def verify_provenance() -> None:
    fixtures = ROOT / "benchmarks/synthetic"
    for row in (fixtures / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        expected, relative = row.split("  ", 1)
        if sha256((fixtures / relative).read_bytes()).hexdigest() != expected:
            raise ValueError(f"synthetic fixture checksum mismatch: {relative}")
    runtime = ROOT / "examples/disaster-response/highs-runtime.js"
    with runtime.open(encoding="utf-8") as stream:
        notice = "".join(stream.readline() for _ in range(32))
    if "highs 1.16.0 npm package" not in notice or "Permission is hereby granted" not in notice:
        raise ValueError("HiGHS runtime generation and license notice are missing")


def verify_installed_sdk(python: Path, cli: Path, directory: Path) -> None:
    inputs = ("comparison.json", "confirmed-addresses.schema.json", "shipment.schema.json", "ledger.yaml",
              "benefit-assumptions.json")
    for name in inputs:
        copy2(ROOT / "examples/order-shipping" / name, directory)
    copy2(ROOT / "examples/constraint-repair/if-throughput.yaml", directory)
    result = command(str(cli), "design", "comparison.json", "--compare", "--format", "shared-json",
                     cwd=directory, capture=True)
    (directory / "shared.json").write_text(result, encoding="utf-8")
    package = Path(command(str(python), "-I", "-c", "import kakudo; print(kakudo.__path__[0])",
                           cwd=directory, capture=True).strip())
    verify_installed_javascript(package, directory)
    verify_installed_workbook(package, directory)
    command(str(python), "-I", "-c", r"""
from pathlib import Path
from decimal import Decimal
import json
import numpy as np
from kakudo.classification import classify_inquiries
from kakudo.ledger import effective_estimates
from kakudo.sdk import (
    BenefitAssumptions, DesignInput, MeasurementDraft, calculate_benefit, diagnose_constraints,
    evaluate_design, load_constraint_problem, reassess, record_measurement,
)
from kakudo.workflow_periodicity.analysis import detect_period
from kakudo.workload import inspect_python

inputs = DesignInput.from_bytes(
    Path("comparison.json").read_bytes(),
    {name: Path(name).read_bytes() for name in ("ledger.yaml", "confirmed-addresses.schema.json", "shipment.schema.json")},
)
result = evaluate_design(inputs)
assert result.to_dict(shared=True) == json.loads(Path("shared.json").read_text(encoding="utf-8"))
assumptions = BenefitAssumptions.model_validate_json(Path("benefit-assumptions.json").read_bytes())
assert calculate_benefit(result.comparison, assumptions).scenarios["typical"].net == 2
measurement = MeasurementDraft.model_validate_json(Path("measurement.json").read_bytes())
ledger = record_measurement(inputs.ledger, measurement)
assert record_measurement(ledger, measurement) is ledger
assert next(item for item in effective_estimates(ledger.entries) if item.original.id == "E-007").typical == Decimal(8)
assert any(item.decision_id == "D-004" for item in reassess(ledger))
updated = evaluate_design(inputs.with_ledger(ledger))
assert calculate_benefit(updated.comparison, assumptions).scenarios["typical"].net == -1
assert diagnose_constraints(load_constraint_problem("if-throughput.yaml"))["repair"]
assert detect_period(10 + np.cos(2 * np.pi * np.arange(2880) / 72)).period_minutes == 72
assert inspect_python("def calculate_total(rows):\n    return sum(rows)\n")
labels = classify_inquiries([
    {"id": "a", "text": "invoice refund", "label": "billing"},
    {"id": "b", "text": "tracking number", "label": "shipping"},
], [{"id": "ticket", "text": "tracking number"}])
assert labels[0]["label"] == "shipping"
""", cwd=directory, env={**os.environ, "PATH": str(python.parent)})


def verify_installed_javascript(package: Path, directory: Path) -> None:
    js = package / "js"
    tests = sorted((ROOT / "tests" / "sdk").glob("*.test.cjs"))
    command("node", "--test", *map(str, tests), cwd=directory, env={**os.environ, "KAKUDO_JS_SDK_PATH": str(js)})
    command("node", "-e", """
const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { analyze, draftsFromComparison, measurementDraft, recordObservation } =
  require(join(process.argv[1], "information-value/plan.js"));
const report = JSON.parse(readFileSync("shared.json", "utf8"));
const draft = draftsFromComparison(report, "comparison.json").find(item => item.source.estimate?.id === "E-007");
assert.deepEqual(draft.source.estimate.boundaries, [7]);
assert.equal(analyze(draft).recommendation, null);
const plan = {
  ...draft, deadlineDays: 4, priorBasis: "試作前の合成分布",
  states: draft.states.map((state, i) => ({ ...state, probability: [0.20, 0.55, 0.25][i] })),
  studies: [{
    id: "prototype", title: "試作記録を照合", cost: 0.45, days: 1, waitCost: 0,
    group: "試作", basis: "合成の識別精度",
    outcomes: [{ id: "within", label: "見込み内" }, { id: "above", label: "見込み超過" }],
    likelihoods: [[0.97, 0.03], [0.97, 0.03], [0.03, 0.97]],
  }],
};
const observation = {
  studyId: "prototype", outcomeId: "above", days: 1, document: "試作記録", location: "行8",
  measurement: { value: 8, author: "設計担当", date: "2026-12-12" },
};
const updated = recordObservation(plan, observation);
assert.equal(analyze(plan).current.action, 0);
assert.equal(analyze(updated).current.action, 1);
writeFileSync("measurement.json", JSON.stringify(measurementDraft(updated, observation)));
""", str(js), cwd=directory)


def verify_installed_workbook(package: Path, directory: Path) -> None:
    compiler = ROOT / "src" / "kakudo" / "js" / "node_modules" / "typescript" / "bin" / "tsc"
    output = directory / "workbook"
    command("node", str(compiler), "--project", str(package / "ts" / "workbook"), "--outDir", str(output),
            cwd=directory)
    command("node", "-e", """
const assert = require("node:assert/strict");
const { buildWorkbookState, getSheetRows, updateWorkbookCell } = require("./workbook/index.js");
const workbook = buildWorkbookState("Orders", [{ count: 3, total: "=A1*4", sample: "=RAND()" }], { random: () => 0.25 });
assert.deepEqual(getSheetRows(workbook, "Orders"), [{ count: 3, total: 12, sample: 0.25 }]);
const updated = updateWorkbookCell(workbook, "Orders", 0, "count", 5);
assert.equal(getSheetRows(updated, "Orders")[0].total, 20);
""", cwd=directory)


def verify_release(output: Path, tag: str | None) -> dict:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    package, version = project["name"], project["version"]
    expected_tag = f"v{version}"
    commit = command("git", "rev-parse", "HEAD", capture=True).strip()
    dirty = bool(command("git", "status", "--porcelain", capture=True).strip())
    if tag is not None:
        if tag != expected_tag:
            raise ValueError(f"package version {version} expects tag {expected_tag}, got {tag}")
        tagged = command("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}", capture=True).strip()
        if tagged != commit or dirty:
            raise ValueError(f"{tag}: build from the clean tagged commit")
    verify_provenance()

    with TemporaryDirectory(prefix="kakudo-release-") as temporary:
        directory = Path(temporary)
        build = directory / "build"
        environment = directory / "venv"
        command("uv", "build", "--out-dir", str(build))
        wheel, = build.glob(f"{package}-{version}-*.whl")
        archive = build / f"{package}-{version}.tar.gz"
        verify_contents(wheel, archive)
        command("uv", "sync", "--locked", "--no-dev", "--no-install-project", "--python", sys.executable,
                env={**os.environ, "UV_PROJECT_ENVIRONMENT": str(environment)})
        bin_dir = environment / ("Scripts" if os.name == "nt" else "bin")
        python, cli = (bin_dir / "python.exe", bin_dir / "kakudo.exe") if os.name == "nt" else (bin_dir / "python", bin_dir / "kakudo")
        command("uv", "pip", "install", "--python", str(python), "--no-deps", str(wheel))
        command("uv", "pip", "check", "--python", str(python))
        if command(str(cli), "--version", cwd=directory, capture=True).strip() != f"{package} {version}":
            raise ValueError("installed CLI version differs from pyproject.toml")
        design = ROOT / "examples/order-shipping/design.json"
        result = json.loads(command(str(cli), "design", str(design), "--case", "missing-evidence",
                                    "--format", "json", cwd=directory, capture=True))
        if (result["solve"]["status"], result["adoption"], result["selected_candidate_ids"]) != (
            "optimal", "partial", ["M-002", "M-003"],
        ):
            raise ValueError("installed wheel changed the order-shipping decisions")
        verify_installed_sdk(python, cli, directory)
        manifest = {
            "package": package, "version": version, "expected_tag": expected_tag, "verified_tag": tag,
            "commit": commit, "working_tree_dirty": dirty, "requires_python": project["requires-python"],
            "verification_python": sys.version.split()[0],
            "files": {file.name: sha256(file.read_bytes()).hexdigest() for file in (wheel, archive)},
        }
        output.mkdir(parents=True, exist_ok=True)
        for file in (wheel, archive):
            copy2(file, output / file.name)
        (output / "release-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--tag", help="Verify an existing release tag against the clean checkout")
    args = parser.parse_args()
    try:
        manifest = verify_release(args.output, args.tag)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
