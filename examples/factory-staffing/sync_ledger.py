"""Generate offline demo assumptions from the Kakudo ledger."""

import json
from pathlib import Path
import sys

from kakudo.ledger import load_ledger

DEMO = Path(__file__).resolve().parent
sys.path.insert(0, str(DEMO.parent / "shared"))
from ledger_sync import build_estimates, entry_summaries, generated_js, run_cli  # noqa: E402


def render_settings(path: Path) -> str:
    ledger = load_ledger(path)
    estimates = build_estimates(
        ledger.entries,
        fields=("revision", "statement", "basis", "unit", "low", "typical", "high", "provenance"),
    )
    entries = entry_summaries(ledger.entries)
    payload = json.dumps({"estimates": estimates, "entries": entries}, ensure_ascii=False, indent=2, allow_nan=False)
    return generated_js(payload, "factoryStaffingLedgerData", export="dual")


def main() -> None:
    run_cli(render_settings, DEMO, description=__doc__, english_exit=True)


if __name__ == "__main__":
    main()
