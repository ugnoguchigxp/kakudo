"""Verify the union of required business cases and generated combination cases."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.test_optimization.covering import CoveringSpec, generate, verify_rows


def cover(request):
    model = request["model"]
    spec = CoveringSpec.from_dict(model)
    mandatory = request.get("mandatory", [])
    if not isinstance(mandatory, list) or len(mandatory) > 400:
        raise ValueError("必須ケースは400件以内で指定してください。")
    explicit = {}
    for item in mandatory:
        assignment = item.get("assignment")
        if assignment:
            enc = spec.encode_row(assignment)
            if not spec.valid(enc):
                raise ValueError("必須ケースの組み合わせが条件表の禁止条件に該当します。")
            explicit[enc] = assignment
    generated = generate(spec, seconds=15, seed=request.get("seed", 2026), max_rows=1600)
    complement = [row for row in generated["cases"] if spec.encode_row(row) not in explicit]
    rows = [*explicit.values(), *complement]
    verification = verify_rows(spec, rows, seconds=8)
    return {
        "model": model,
        "cases": rows,
        "mandatory": mandatory,
        "mandatoryCases": len(mandatory),
        "uniqueCases": len(mandatory) + len(complement),
        "verification": verification,
        "generationStatus": generated["generation_status"],
        "seed": generated["seed"],
    }


if __name__ == "__main__":
    try:
        print(json.dumps({"result": cover(json.load(sys.stdin))}, ensure_ascii=False, allow_nan=False))
    except (KeyError, ValueError, AttributeError, TypeError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
