"""Run the polymer sequence solver for a JSON example."""

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.polymer import solve_sequence_cpsat


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Input JSON scenario file")
    args = parser.parse_args()
    data = json.loads(args.input.read_text(encoding="utf-8"))
    seq = solve_sequence_cpsat(
        data["jobs"],
        data["purgeMatrix"],
        data["timeMatrix"],
        data.get("initialState", "PLA:white"),
        data.get("endState"),
        bool(data.get("enforceDeadlines", False)),
    )
    print(json.dumps(seq.__dict__, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
