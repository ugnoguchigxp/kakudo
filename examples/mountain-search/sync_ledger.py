"""Generate the offline demo's assumptions from the Kakudo ledger."""

import json
from pathlib import Path

from kakudo.ledger import load_ledger


DEMO = Path(__file__).resolve().parent

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from ledger_sync import estimate_ranges, generated_js, run_cli  # noqa: E402


def render_ledger(path: Path = DEMO / "ledger.yaml") -> str:
    entries = load_ledger(path).entries
    estimates = estimate_ranges(entries)
    # Keep the generated values one line per ledger entry for easy comparison.
    values = ",\n".join(f"  {json.dumps(key)}: {json.dumps(value)}" for key, value in estimates.items())
    return generated_js(f"{{\n{values}\n}}", "mountainLedger", export="module")

def main() -> None:
    run_cli(render_ledger, DEMO, description=__doc__)


if __name__ == "__main__":
    main()
