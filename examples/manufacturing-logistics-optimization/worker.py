"""Stdio adapter for the synthetic logistics scenarios in the local demo."""

import json
from pathlib import Path
import sys
from typing import Annotated, Literal

from pydantic import Field

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.manufacturing_logistics.models import Count, Id, Model, PlanPriority, Scenario
from kakudo.manufacturing_logistics.planner import plan
from kakudo.manufacturing_logistics.samples import sample, stamp


Time = Annotated[str, Field(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]


class Request(Model):
    case: Literal["nationwide", "cost-comparison", "delayed", "standard", "empty-short", "due-short"] = "delayed"
    ready: Time | None = None
    due: Time | None = None
    empty_boxes: Count | None = None
    change: Id | None = None
    priority: PlanPriority = "cost"


def handle(request: Request) -> dict:
    scenario = sample(request.case).model_dump(mode="json")
    focus = scenario["lots"][0]
    stock = next(row for row in scenario["stocks"] if row["site"] == focus["destination"] and row["container"] == focus["container"])
    for lot in scenario["lots"]:
        if (lot["origin"], lot["destination"]) == (focus["origin"], focus["destination"]):
            if request.ready is not None:
                lot["ready_at"] = stamp(request.ready)
            if request.due is not None:
                lot["due_at"] = stamp(request.due)
    if request.empty_boxes is not None:
        stock["initial"] = request.empty_boxes
    input_data = Scenario.model_validate(scenario)
    result = plan(input_data, requested_change=request.change, priority=request.priority)
    return {"input": input_data.model_dump(mode="json"), "result": result,
            "form": {"case": request.case, "priority": request.priority, "ready": focus["ready_at"][11:16], "due": focus["due_at"][11:16],
                     "empty_boxes": stock["initial"]}}


if __name__ == "__main__":
    try:
        payload = Request.model_validate_json(sys.stdin.read())
        print(json.dumps({"result": handle(payload)}, ensure_ascii=False, allow_nan=False))
    except (OSError, OverflowError, ValueError) as error:
        print(json.dumps({"error": str(error), "status": 422}, ensure_ascii=False))
