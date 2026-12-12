"""Resolve coefficient estimates from the existing Kakudo ledger format."""

from datetime import datetime
import json
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "shared"))

from kakudo.ledger import Estimate, load_ledger, replacement_index
from ledger_sync import build_estimates


def resolve(request):
    ledger = load_ledger(request["file"])
    day = datetime.fromisoformat(request["asOf"]).astimezone(ZoneInfo("Asia/Tokyo")).date()
    visible = [entry for entry in ledger.entries if entry.recorded_on < day]
    successors = replacement_index(visible)
    visible = [entry.model_copy(update={"status": "active"})
               if entry.status == "replaced" and entry.id not in successors else entry for entry in visible]
    by_id = {entry.id: entry for entry in visible}
    estimates = build_estimates(visible, fields=("low", "base", "high", "unit", "revision", "source", "basis"), adjust_basis=True)
    result = {}
    for entry_id in request["ids"]:
        entry = by_id.get(entry_id)
        if not isinstance(entry, Estimate) or entry.unit not in ("1", "倍") or entry.status == "withdrawn":
            raise ValueError(f"見積基準日より前に利用可能な台帳の係数 {entry_id} が見つかりません。")
        row = estimates[entry_id]
        revision = by_id[row["revision"]]
        if revision.status == "withdrawn":
            raise ValueError(f"台帳の係数 {entry_id} は撤回されています。")
        result[entry_id] = {**row, "date": revision.recorded_on.isoformat(),
                            "evidence": [item.model_dump(mode="json", exclude_none=True)
                                         for item in getattr(revision, "evidence", ())]}
    return result


if __name__ == "__main__":
    try:
        print(json.dumps({"result": resolve(json.load(sys.stdin))}, ensure_ascii=False, allow_nan=False))
    except (KeyError, ValueError, TypeError, OSError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
