"""Generate comparable minute-by-minute arrivals, completions and waiting counts."""

from dataclasses import dataclass

import numpy as np


DEFAULT_SEED = 42
DAYS = 3
MINUTES_PER_DAY = 24 * 60
ARRIVALS_PER_MINUTE = 9
CAPACITY_PER_MINUTE = 13
STOP_MINUTES = 8
FIRST_EVENT_MINUTE = 37
BATCH_HOLD_MINUTES = 18


@dataclass(frozen=True)
class QueueLog:
    arrivals: np.ndarray
    completed: np.ndarray
    waiting: np.ndarray


def _with_stoppages(capacity: np.ndarray, start_minutes: np.ndarray) -> np.ndarray:
    capacity = capacity.copy()
    for start in start_minutes:
        capacity[start : start + STOP_MINUTES] = 0
    return capacity


def _with_batch_arrivals(arrivals: np.ndarray, start_minutes: np.ndarray) -> np.ndarray:
    arrivals = arrivals.copy()
    for start in start_minutes:
        holding_window = slice(start - BATCH_HOLD_MINUTES, start)
        held_arrivals = arrivals[holding_window] // 2
        arrivals[holding_window] -= held_arrivals
        arrivals[start] += held_arrivals.sum()
    return arrivals


def scenario_inputs(seed: int = DEFAULT_SEED) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    if isinstance(seed, bool) or not isinstance(seed, (int, np.integer)) or seed < 0:
        raise ValueError("乱数シードは0以上の整数で指定してください。")

    rng = np.random.default_rng(seed)
    minutes = DAYS * MINUTES_PER_DAY
    arrivals = rng.poisson(ARRIVALS_PER_MINUTE, size=minutes)
    capacity = np.full_like(arrivals, CAPACITY_PER_MINUTE)
    starts_60 = np.arange(FIRST_EVENT_MINUTE, minutes, 60)
    starts_90 = np.arange(FIRST_EVENT_MINUTE, minutes, 90)

    # Draw 24 distinct start times per day, leaving room for each eight-minute stop.
    eligible_minutes = np.arange(0, MINUTES_PER_DAY, 15)
    starts_irregular = np.concatenate([
        day * MINUTES_PER_DAY
        + rng.choice(eligible_minutes, size=MINUTES_PER_DAY // 60, replace=False)
        for day in range(DAYS)
    ])

    return {
        "stop_60": (arrivals, _with_stoppages(capacity, starts_60)),
        "stop_90": (arrivals, _with_stoppages(capacity, starts_90)),
        "stop_irregular": (arrivals, _with_stoppages(capacity, starts_irregular)),
        "batch_60": (_with_batch_arrivals(arrivals, starts_60), capacity),
        "batch_90": (_with_batch_arrivals(arrivals, starts_90), capacity),
    }


def simulate_log(arrivals: np.ndarray, capacity: np.ndarray) -> QueueLog:
    completed = np.empty_like(arrivals)
    waiting = np.empty_like(arrivals)
    backlog = 0

    for minute, (incoming, limit) in enumerate(zip(arrivals, capacity, strict=True)):
        available_work = backlog + incoming
        completed[minute] = min(available_work, limit)
        backlog = available_work - completed[minute]
        waiting[minute] = backlog

    return QueueLog(arrivals, completed, waiting)


def generate_logs(seed: int = DEFAULT_SEED) -> dict[str, QueueLog]:
    return {case: simulate_log(*inputs) for case, inputs in scenario_inputs(seed).items()}
