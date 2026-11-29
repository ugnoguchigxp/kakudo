import subprocess
import sys
from importlib.metadata import version

import yaml
import z3
from ortools.sat.python import cp_model
from pydantic import TypeAdapter


def test_runtime_dependencies() -> None:
    lower_bound = TypeAdapter(int).validate_python(yaml.safe_load("lower_bound: 1")["lower_bound"])

    model = cp_model.CpModel()
    value = model.new_int_var(0, 2, "value")
    model.add(value >= lower_bound)
    model.minimize(value)

    solver = cp_model.CpSolver()
    assert solver.solve(model) == cp_model.OPTIMAL
    assert solver.value(value) == 1

    verified_value = z3.Int("value")
    verifier = z3.Solver()
    verifier.add(verified_value >= lower_bound, verified_value <= 2)
    verifier.add(verified_value < solver.value(value))
    assert verifier.check() == z3.unsat


def test_module_reports_package_version() -> None:
    result = subprocess.run(
        [sys.executable, "-m", "kakudo", "--version"],
        capture_output=True,
        text=True,
        check=True,
    )

    assert result.stdout == f"kakudo {version('kakudo')}\n"
