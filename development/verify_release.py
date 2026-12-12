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
    with zipfile.ZipFile(wheel) as contents:
        names = contents.namelist()
        if not any(name.endswith(".dist-info/licenses/LICENSE") for name in names):
            raise ValueError(f"{wheel.name}: wheel license is missing")
        for required in ("kakudo/__main__.py", "kakudo/sdk.py", "kakudo/py.typed"):
            if required not in names:
                raise ValueError(f"{wheel.name}: {required} is missing")
    with tarfile.open(archive) as contents:
        names = contents.getnames()
        for required in ("LICENSE", "pyproject.toml", "src/kakudo/__main__.py", "src/kakudo/sdk.py", "src/kakudo/py.typed"):
            if not any(name.partition("/")[2] == required for name in names):
                raise ValueError(f"{archive.name}: {required} is missing")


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
    command(str(python), "-I", "-c", """
from pathlib import Path
import json
from kakudo.sdk import (
    BenefitAssumptions, DesignInput, MeasurementDraft, calculate_benefit, diagnose_constraints,
    evaluate_design, load_constraint_problem, reassess, record_measurement,
)

inputs = DesignInput.from_bytes(
    Path("comparison.json").read_bytes(),
    {name: Path(name).read_bytes() for name in ("ledger.yaml", "confirmed-addresses.schema.json", "shipment.schema.json")},
)
result = evaluate_design(inputs)
assert result.to_dict(shared=True) == json.loads(Path("shared.json").read_text(encoding="utf-8"))
assumptions = BenefitAssumptions.model_validate_json(Path("benefit-assumptions.json").read_bytes())
assert calculate_benefit(result.comparison, assumptions).scenarios["typical"].net == 2
estimate = next(item for item in inputs.ledger.entries if item.id == "E-007")
measurement = MeasurementDraft.model_validate({
    "schema_version": "kakudo.ledger-measurement.v1", "estimate_id": "E-007",
    "expected": estimate.model_dump(mode="json", include={"low", "typical", "high", "unit", "statement", "basis"}),
    "measurement": {"value": 8, "unit": "時間"}, "author": "設計担当", "recorded_on": "2026-12-12",
    "evidence": [{"document": "試作記録", "location": "行8"}],
})
ledger = record_measurement(inputs.ledger, measurement)
assert any(item.decision_id == "D-004" for item in reassess(ledger))
updated = evaluate_design(inputs.with_ledger(ledger))
assert calculate_benefit(updated.comparison, assumptions).scenarios["typical"].net == -1
assert diagnose_constraints(load_constraint_problem("if-throughput.yaml"))["repair"]
""", cwd=directory, env={**os.environ, "PATH": str(python.parent)})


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
