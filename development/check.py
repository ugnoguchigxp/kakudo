"""Run the checks CI runs, with and without the optional extras.

Some tests skip or import differently when the mcp or prediction extra is missing,
so a change can pass in a full development environment and still fail in CI.
This script runs lint, the type check, and the Python tests in both environments.

    uv run --locked python development/check.py            # everything
    uv run --locked python development/check.py --quick    # skip the environment without extras
    uv run --locked python development/check.py -- -k ledger   # extra arguments go to pytest
"""

import argparse
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
MINIMAL_ENV = ROOT / ".venv-minimal"
EXTRAS = ("--extra", "mcp", "--extra", "prediction")


def run(title: str, *args: str, env: dict[str, str] | None = None) -> bool:
    print(f"\n== {title}\n$ {' '.join(args)}", flush=True)
    return subprocess.run(args, cwd=ROOT, env=env).returncode == 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--quick", action="store_true", help="skip the tests in the environment without extras")
    parser.add_argument("pytest_args", nargs="*", help="arguments passed to pytest (put them after --)")
    args = parser.parse_args()

    results = {
        "ruff": run("Lint", "uv", "run", "--locked", *EXTRAS, "ruff", "check", "."),
        "pyright": run("Type check", "uv", "run", "--locked", *EXTRAS, "pyright"),
        "pytest (all extras)": run("Tests with the mcp and prediction extras",
                                   "uv", "run", "--locked", *EXTRAS, "pytest", "-q", "-n", "auto", *args.pytest_args),
    }
    if not args.quick:
        # A separate environment, so the development .venv keeps its extras.
        minimal = {**os.environ, "UV_PROJECT_ENVIRONMENT": str(MINIMAL_ENV)}
        results["pytest (no extras)"] = (
            run("Prepare an environment without extras", "uv", "sync", "--locked", env=minimal)
            and run("Tests without extras", "uv", "run", "--locked", "pytest", "-q", "-n", "auto", *args.pytest_args, env=minimal)
        )

    print("\n== Summary")
    for name, passed in results.items():
        print(f"{'ok  ' if passed else 'FAIL'} {name}")
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
