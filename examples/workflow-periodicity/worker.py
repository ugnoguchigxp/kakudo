"""Prepare workflow periodicity results for the browser demo."""

import json
from math import isfinite
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.workflow_periodicity.analysis import MIN_DAILY_POWER_SHARE, detect_period, diagnose_cycle
from kakudo.workflow_periodicity.simulation import DAYS, DEFAULT_SEED, generate_logs


DISPLAY_MINUTES = 6 * 60


def analyze(seed: int) -> dict:
    cases = []
    for case, log in generate_logs(seed).items():
        spectrum = detect_period(log.waiting)
        period = spectrum.period_minutes
        result = {
            "id": case,
            "period_minutes": period,
            "daily_peaks": [float(peak) if isfinite(peak) else None for peak in spectrum.daily_peaks],
            "profile": None,
        }
        if case.startswith("stop_"):
            result["comparison"] = {
                "waiting": log.waiting[:DISPLAY_MINUTES].tolist(),
                "periods": spectrum.candidate_periods.tolist(),
                "daily_power_percent": (100 * spectrum.daily_power_shares).tolist(),
            }
        if period is not None:
            profile = diagnose_cycle(log, period)
            result["profile"] = {
                "arrivals": profile.arrivals.tolist(),
                "completed": profile.completed.tolist(),
                "growth_minute": profile.growth_minute,
                "arrival_excess": profile.arrival_excess,
                "completion_shortfall": profile.completion_shortfall,
                "cause": profile.cause,
            }
        cases.append(result)
    return {
        "seed": seed,
        "days": DAYS,
        "display_minutes": DISPLAY_MINUTES,
        "power_threshold_percent": 100 * MIN_DAILY_POWER_SHARE,
        "cases": cases,
    }


def main() -> None:
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise ValueError("乱数シードを含むJSONオブジェクトを指定してください。")
        response = {"result": analyze(request.get("seed", DEFAULT_SEED))}
    except ValueError as error:
        response = {"error": str(error), "status": 422}
    json.dump(response, sys.stdout, allow_nan=False)


if __name__ == "__main__":
    main()
