"""Build rows against t-way requirements, then measure coverage from the rows."""

from bisect import bisect_right
from dataclasses import dataclass
from itertools import combinations, product
import json
import math
import time
from typing import cast

import numpy as np
import z3


STRENGTHS = (2, 3, 4)
PRESETS = {
    "general": 2, "api": 3, "persistence": 3, "concurrency": 4, "critical": 4,
}
MAX_INTERACTIONS = 160_000
MAX_ROWS = 2_000
MAX_REPORTED_MISSING = 100


class TimeLimit(Exception):
    pass


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeLimit
    return seconds


def value_key(value):
    if type(value) not in (type(None), bool, int, float, str):
        raise ValueError("Levels must be JSON scalars")
    if isinstance(value, str) and len(value) > 200:
        raise ValueError("A level must be at most 200 characters")
    return json.dumps(value, allow_nan=False, ensure_ascii=True)


@dataclass(frozen=True)
class CoveringSpec:
    names: tuple
    levels: tuple
    strength: int
    groups: tuple
    forbidden: tuple

    @property
    def sizes(self):
        return tuple(map(len, self.levels))

    @classmethod
    def from_dict(cls, data):
        if not isinstance(data, dict):
            raise ValueError("Expected a combinatorial model object")
        parameters = data.get("parameters")
        if not isinstance(parameters, dict) or not 2 <= len(parameters) <= 64:
            raise ValueError("Specify 2 to 64 parameters")
        names = tuple(parameters)
        ids = {}
        for name, values in parameters.items():
            if not isinstance(name, str) or not name.strip() or len(name) > 80:
                raise ValueError("Invalid parameter name")
            if not isinstance(values, list) or not 1 <= len(values) <= 32:
                raise ValueError(f"Specify 1 to 32 levels for {name}")
            keys = tuple(map(value_key, values))
            if len(set(keys)) != len(keys):
                raise ValueError(f"Duplicate levels for {name}")
            ids[name] = {key: i for i, key in enumerate(keys)}

        strength = data.get("strength", 2)
        if type(strength) is not int or strength not in STRENGTHS or strength > len(names):
            raise ValueError("Global strength must be 2, 3 or 4 and fit the parameter count")
        positions = {name: i for i, name in enumerate(names)}
        groups = []
        raw_groups = data.get("groups", [])
        if not isinstance(raw_groups, list) or len(raw_groups) > 32:
            raise ValueError("Specify at most 32 groups")
        for group in raw_groups:
            if not isinstance(group, dict) or not isinstance(group.get("parameters"), list):
                raise ValueError("Each group needs a parameter list")
            columns = group["parameters"]
            if any(not isinstance(name, str) or name not in positions for name in columns):
                raise ValueError("Unknown group parameter")
            if len(set(columns)) != len(columns):
                raise ValueError("Duplicate group parameter")
            preset = group.get("preset", "general")
            if not isinstance(preset, str) or preset not in PRESETS:
                raise ValueError("Unknown strength preset")
            degree = group.get("strength", PRESETS[preset])
            if (type(degree) is not int or degree not in (*STRENGTHS, 6)
                    or not degree <= len(columns) or (degree == 6 and len(columns) > 8)):
                raise ValueError("Group strength must fit the group; 6-way requires 6 to 8 parameters")
            groups.append((degree, tuple(sorted(positions[name] for name in columns))))

        forbidden = []
        constraints = data.get("forbidden", [])
        if not isinstance(constraints, list) or len(constraints) > 256:
            raise ValueError("Specify at most 256 forbidden tuples")
        for rule in constraints:
            if not isinstance(rule, dict) or not rule:
                raise ValueError("Each forbidden tuple must name at least one parameter and level")
            try:
                forbidden.append(tuple(sorted((positions[name], ids[name][value_key(value)])
                                              for name, value in rule.items())))
            except KeyError as error:
                raise ValueError("Forbidden tuple refers to an unknown parameter or level") from error
        return cls(names, tuple(tuple(values) for values in parameters.values()), strength, tuple(groups), tuple(forbidden))

    def decode(self, partial):
        return {self.names[i]: self.levels[i][value] for i, value in partial}

    def encode_row(self, row):
        if not isinstance(row, dict) or row.keys() != set(self.names):
            raise ValueError("Each case must assign all parameters")
        indices = []
        for name, levels in zip(self.names, self.levels, strict=True):
            by_value = {value_key(value): i for i, value in enumerate(levels)}
            try:
                indices.append(by_value[value_key(row[name])])
            except KeyError as error:
                raise ValueError(f"Invalid level for {name}") from error
        return tuple(indices)

    def valid(self, row):
        return not any(all(row[i] == value for i, value in rule) for rule in self.forbidden)


@dataclass(frozen=True)
class Requirement:
    columns: tuple
    sizes: tuple
    strides: tuple
    start: int

    @property
    def stop(self):
        return self.start + self.sizes[0] * self.strides[0]

    def assignments(self):
        return product(*(range(size) for size in self.sizes))

    def assignment_at(self, index):
        offset = index - self.start
        return tuple(zip(self.columns, ((offset // stride) % size
                                        for stride, size in zip(self.strides, self.sizes, strict=True)),
                          strict=True))


def requirements(spec):
    """Index only the projections named by the strengths."""
    groups = [(spec.strength, tuple(range(len(spec.names)))), *spec.groups]
    sizes = spec.sizes
    seen = set()
    offset = 0
    result = []
    for strength, columns in sorted(groups):
        for indices in combinations(columns, strength):
            if indices in seen:
                continue
            seen.add(indices)
            levels = tuple(sizes[i] for i in indices)
            strides = tuple(math.prod(levels[i + 1:]) for i in range(strength))
            requirement = Requirement(indices, levels, strides, offset)
            offset = requirement.stop
            if offset > MAX_INTERACTIONS:
                raise ValueError(f"The model exceeds the {MAX_INTERACTIONS:,} interaction limit")
            result.append(requirement)
    return result


class Feasibility:
    """Memoize satisfiable projections of just the constrained parameters."""

    def __init__(self, spec, deadline):
        self.deadline = deadline
        self.columns = sorted({i for rule in spec.forbidden for i, _ in rule})
        self.memo = {}
        self.solver = None
        if not self.columns:
            return
        context = z3.Context()
        self.solver = z3.Solver(ctx=context)
        self.variables = {i: z3.Int(f"p{i}", ctx=context) for i in self.columns}
        self.equal = {i: [var == value for value in range(spec.sizes[i])] for i, var in self.variables.items()}
        for i, var in self.variables.items():
            self.solver.add(var >= 0, var < spec.sizes[i])
        for i, rule in enumerate(spec.forbidden, 1):
            self.solver.assert_and_track(z3.Not(z3.And(*(self.equal[col][value] for col, value in rule))), f"rule_{i}")

    def extend(self, assignment):
        if self.solver is None:
            return ()
        key = tuple((i, value) for i, value in assignment if i in self.variables)
        if key not in self.memo:
            self.solver.set(timeout=max(1, int(remaining(self.deadline) * 1000)))
            check = self.solver.check(*(self.equal[i][value] for i, value in key))
            if check == z3.unknown:
                raise TimeLimit
            model = self.solver.model() if check == z3.sat else None
            self.memo[key] = None if model is None else tuple((i, cast(z3.IntNumRef, model[self.variables[i]]).as_long()) for i in self.columns)
        return self.memo[key]

    def conflict(self):
        # Callers ask for the core only after extend() reported unsat, which needs a solver.
        assert self.solver is not None
        return sorted(int(str(label).split("_")[1]) for label in self.solver.unsat_core())


def binary_pairwise(width):
    """An even-row binary array using distinct equal-size columns that contain row zero."""
    # Pyright cannot see that the loop below always binds `rows`: width >= 2 because
    # CoveringSpec.from_dict requires at least two parameters, so range() is never empty.
    for rows in range(4, 2 * width + 1, 2):
        if math.comb(rows - 1, rows // 2 - 1) >= width:
            break
    columns = list(combinations(range(1, rows), rows // 2 - 1))[:width]  # pyright: ignore[reportPossiblyUnboundVariable]
    return [tuple(int(r == 0 or r in column) for column in columns) for r in range(rows)]  # pyright: ignore[reportPossiblyUnboundVariable]


def build_rows(spec, layout, *, max_rows, seed, deadline):
    rows = []
    try:
        solver = Feasibility(spec, deadline)
        if solver.extend(()) is None:
            return rows, "unsatisfiable"
        if not spec.forbidden and not spec.groups and spec.strength == 2 and set(spec.sizes) == {2}:
            rows = binary_pairwise(len(spec.names))[:max_rows]
            return rows, "generated"

        missing = np.ones(layout[-1].stop, dtype=np.bool_)
        if spec.forbidden:
            for requirement in layout:
                remaining(deadline)
                for index, values in enumerate(requirement.assignments(), requirement.start):
                    if index % 256 == 0:
                        remaining(deadline)
                    if solver.extend(zip(requirement.columns, values, strict=True)) is None:
                        missing[index] = False

        blocks = []
        for strength in (*STRENGTHS, 6):
            groups = [group for group in layout if len(group.columns) == strength]
            if groups:
                blocks.append((
                    np.asarray([group.columns for group in groups]).T,
                    np.asarray([group.strides for group in groups], dtype=np.int32).T,
                    np.asarray([group.start for group in groups], dtype=np.int32),
                ))
        stops = [group.stop for group in layout]
        rng = np.random.default_rng(seed)
        sizes = np.asarray(spec.sizes)
        while len(rows) < max_rows:
            remaining(deadline)
            uncovered = np.flatnonzero(missing)
            if not uncovered.size:
                return rows, "generated"
            seeds = rng.choice(uncovered, size=min(24, len(uncovered)), replace=False)
            batch = rng.integers(0, sizes, size=(len(seeds), len(sizes)), dtype=np.int32)
            for row, anchor in zip(batch, seeds, strict=True):
                partial = layout[bisect_right(stops, anchor)].assignment_at(int(anchor))
                if spec.forbidden:
                    for i, value in solver.extend(partial):
                        row[i] = value
                for i, value in partial:
                    row[i] = value

            aligned = []
            for columns, strides, offsets in blocks:
                indices = offsets + batch[:, columns[0]] * strides[0]
                for column, stride in zip(columns[1:], strides[1:], strict=True):
                    indices += batch[:, column] * stride
                aligned.append(indices)
            scores = sum(missing[indices].sum(axis=1) for indices in aligned)
            chosen = int(np.argmax(scores))
            rows.append(tuple(map(int, batch[chosen])))
            for indices in aligned:
                missing[indices[chosen]] = False
    except TimeLimit:
        return rows, "time_limit"
    return rows, "row_limit" if missing.any() else "generated"


def verify_rows(spec, rows, *, seconds: float = 10):
    """Recompute validity and coverage from submitted rows and the original model."""
    if len(rows) > MAX_ROWS:
        raise ValueError(f"Specify at most {MAX_ROWS} cases")
    deadline = time.monotonic() + seconds
    layout = requirements(spec)
    total = layout[-1].stop
    counts = {degree: {"covered": 0, "required": 0, "excluded": 0}
              for degree in sorted({len(group.columns) for group in layout})}
    missing = []
    checked = 0
    invalid_rows = []
    status = "complete"
    conflict = []
    try:
        solver = Feasibility(spec, deadline)
        if solver.extend(()) is None:
            status = "unsatisfiable"
            invalid_rows = list(range(1, len(rows) + 1))
            conflict = solver.conflict()
        else:
            valid_rows = []
            for i, row in enumerate(rows, 1):
                remaining(deadline)
                try:
                    encoded = spec.encode_row(row)
                    if spec.valid(encoded):
                        valid_rows.append(encoded)
                        continue
                except ValueError:
                    pass
                invalid_rows.append(i)
            for requirement in layout:
                remaining(deadline)
                columns = requirement.columns
                tally = counts[len(columns)]
                seen = {tuple(row[i] for i in columns) for row in valid_rows}
                for values in requirement.assignments():
                    if checked % 256 == 0:
                        remaining(deadline)
                    if values in seen:
                        tally["covered"] += 1
                        tally["required"] += 1
                    elif solver.extend(zip(columns, values, strict=True)) is None:
                        tally["excluded"] += 1
                    else:
                        tally["required"] += 1
                        if len(missing) < MAX_REPORTED_MISSING:
                            missing.append(spec.decode(zip(columns, values, strict=True)))
                    checked += 1
    except TimeLimit:
        status = "time_limit"

    required = sum(tally["required"] for tally in counts.values())
    covered = sum(tally["covered"] for tally in counts.values())
    if invalid_rows and status == "complete":
        status = "invalid_rows"
    elif required != covered and status == "complete":
        status = "uncovered"
    return {
        "status": status, "candidates": total, "checked": total if status == "unsatisfiable" else checked,
        "required": required if status != "time_limit" else None, "covered": covered,
        "fraction": covered / required if status in {"complete", "uncovered"} and required else None,
        "uncovered_count": required - covered if status != "time_limit" else None,
        "uncovered": missing, "by_strength": counts if status != "unsatisfiable" else {},
        "invalid_rows": invalid_rows, "conflict_rules": conflict,
    }


def count_valid(spec, *, seconds=0.35):
    """Count assignments of the constrained columns if that projection is small."""
    sizes = spec.sizes
    total = math.prod(sizes)
    if not spec.forbidden:
        return {"kind": "exact", "count": str(total)}
    columns = sorted({i for rule in spec.forbidden for i, _ in rule})
    combinations_to_count = math.prod(sizes[i] for i in columns)
    if combinations_to_count > 65_536:
        return {"kind": "upper_bound", "count": str(total)}
    deadline = time.monotonic() + seconds
    valid = 0
    for i, row in enumerate(product(*(range(sizes[i]) for i in columns))):
        if i % 256 == 0 and time.monotonic() >= deadline:
            return {"kind": "upper_bound", "count": str(total)}
        valid += spec.valid(dict(zip(columns, row, strict=True)))
    return {"kind": "exact", "count": str(valid * (total // combinations_to_count))}


def generate(spec, *, seconds=20, seed=2026, max_rows=MAX_ROWS):
    if not math.isfinite(seconds) or not 0 < seconds <= 120:
        raise ValueError("Time limit must be in (0, 120] seconds")
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("Seed must be a 32-bit unsigned integer")
    if type(max_rows) is not int or not 1 <= max_rows <= MAX_ROWS:
        raise ValueError(f"Row limit must be between 1 and {MAX_ROWS}")
    started = time.monotonic()
    layout = requirements(spec)
    rows, generation_status = build_rows(spec, layout, max_rows=max_rows, seed=seed, deadline=started + seconds * 0.72)
    cases = [spec.decode(enumerate(row)) for row in rows]
    verification = verify_rows(spec, cases, seconds=max(0, seconds - (time.monotonic() - started)))
    total = math.prod(spec.sizes)
    valid = ({"kind": "exact", "count": "0"} if verification["status"] == "unsatisfiable"
             else count_valid(spec, seconds=max(0, min(0.35, seconds - (time.monotonic() - started)))))
    valid_count = int(valid["count"])
    return {
        "parameters": dict(zip(spec.names, spec.levels, strict=True)), "strength": spec.strength,
        "groups": [{"strength": degree, "parameters": [spec.names[i] for i in columns]}
                   for degree, columns in spec.groups],
        "cases": cases, "full_combinations": str(total), "valid_combinations": valid,
        "reduction_of_full": 1 - len(cases) / total,
        "reduction_of_valid": 1 - len(cases) / valid_count if valid["kind"] == "exact" and valid_count else None,
        "generation_status": generation_status, "verification": verification,
        "elapsed_seconds": round(time.monotonic() - started, 6), "seed": seed,
    }
