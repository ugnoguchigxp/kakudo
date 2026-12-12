"""Seeded estimates for serial execution, with explicit evidence for each duration."""

from statistics import median

import numpy as np


def estimate(ids, selected, samples, fallback, *, analysis_seconds: float = 0, budget=None, seed=2026, trials=400,
             explicitly_timed=()):
    # Share a single factor across unmeasured tests to avoid implying that thousands
    # of unknown durations become well determined when added together.
    selected = set(selected)
    rng = np.random.default_rng(seed)
    factor = rng.triangular(0.5, 1, 2, trials)
    all_times = np.zeros(trials)
    selected_times = np.zeros(trials)
    all_unknown = selected_unknown = 0
    selected_measured = 0
    for test in ids:
        history = samples.get(test, ())
        included = test in selected
        if not history:
            all_unknown += 1
            selected_unknown += included
            continue
        selected_measured += included
        draw = history[0] if len(history) == 1 else rng.choice(history, trials)
        all_times += draw
        if included:
            selected_times += draw
    all_times += all_unknown * fallback * factor
    selected_times += selected_unknown * fallback * factor

    def percentiles(draws):
        return dict(zip(("p50", "p80", "p90"), map(float, np.quantile(draws, (0.5, 0.8, 0.9))), strict=True))

    return {
        "serial": percentiles(selected_times), "all_serial": percentiles(all_times),
        "including_analysis": percentiles(selected_times + analysis_seconds),
        "within_budget": float((selected_times <= budget).mean()) if budget is not None else None,
        "predicted_reduction": float(1 - selected_times.mean() / all_times.mean()) if all_times.any() else None,
        "selected_with_history": selected_measured - len(explicitly_timed),
        "selected_with_explicit_duration": len(explicitly_timed), "selected_with_assumed_duration": selected_unknown,
        "all_with_assumed_duration": all_unknown, "assumed_seconds": fallback, "seed": seed, "trials": trials,
        "parallel_wall_seconds": "UNKNOWN",
    }


def typical(samples, fallback):
    return median(samples) if samples else fallback
