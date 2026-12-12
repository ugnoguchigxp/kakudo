"""Estimate recurring periods from the FFT of each day's waiting counts."""

from dataclasses import dataclass
from typing import Literal

import numpy as np
from numpy.typing import ArrayLike

from .simulation import MINUTES_PER_DAY, QueueLog


MIN_PERIOD, MAX_PERIOD = 30, 180
MIN_DAILY_POWER_SHARE = 0.30
CAUSE_MARGIN = 2.0
Cause = Literal["batch_arrivals", "stoppage", "inconclusive"]


@dataclass(frozen=True)
class PeriodSpectrum:
    period_minutes: float | None
    candidate_periods: np.ndarray
    daily_power_shares: np.ndarray
    daily_peaks: np.ndarray


@dataclass(frozen=True)
class CycleProfile:
    arrivals: np.ndarray
    completed: np.ndarray
    growth_minute: int
    arrival_excess: float
    completion_shortfall: float
    cause: Cause


def detect_period(waiting_counts: ArrayLike) -> PeriodSpectrum:
    counts = np.asarray(waiting_counts, dtype=float)
    if (
        counts.ndim != 1
        or counts.size < 2 * MINUTES_PER_DAY
        or counts.size % MINUTES_PER_DAY != 0
        or not np.isfinite(counts).all()
    ):
        raise ValueError("待ち件数は連続する1分値を欠測なしで2日分以上指定してください。")

    by_day = counts.reshape(-1, MINUTES_PER_DAY)
    centered = by_day - by_day.mean(axis=1, keepdims=True)
    frequency = np.fft.rfftfreq(MINUTES_PER_DAY, d=1)
    band = (frequency >= 1 / MAX_PERIOD) & (frequency <= 1 / MIN_PERIOD)
    candidate_periods = 1 / frequency[band]

    power = np.abs(np.fft.rfft(centered, axis=1)[:, band]) ** 2
    band_power = power.sum(axis=1, keepdims=True)
    shares = np.divide(power, band_power, out=np.zeros_like(power), where=band_power > 0)

    strongest = shares.argmax(axis=1)
    peak_shares = shares[np.arange(len(by_day)), strongest]
    daily_peaks = np.where(peak_shares > 0, candidate_periods[strongest], np.nan)
    agree = np.all(strongest == strongest[0])
    strong_enough = np.all(peak_shares >= MIN_DAILY_POWER_SHARE)
    period_minutes = float(candidate_periods[strongest[0]]) if agree and strong_enough else None
    return PeriodSpectrum(period_minutes, candidate_periods, shares, daily_peaks)


def diagnose_cycle(log: QueueLog, period_minutes: float) -> CycleProfile:
    if not 1 <= period_minutes <= log.waiting.size:
        raise ValueError("周期は1分以上、観測時間以下で指定してください。")

    cycle_minutes = np.arange(log.waiting.size) % round(period_minutes)
    counts = np.bincount(cycle_minutes)
    arrivals = np.bincount(cycle_minutes, weights=log.arrivals) / counts
    completed = np.bincount(cycle_minutes, weights=log.completed) / counts
    growth_minute = int(np.argmax(arrivals - completed))

    arrival_excess = float(max(0, arrivals[growth_minute] - np.median(arrivals)))
    completion_shortfall = float(max(0, np.median(completed) - completed[growth_minute]))
    difference = arrival_excess - completion_shortfall
    cause: Cause = "inconclusive"
    if difference >= CAUSE_MARGIN:
        cause = "batch_arrivals"
    elif difference <= -CAUSE_MARGIN:
        cause = "stoppage"
    return CycleProfile(arrivals, completed, growth_minute, arrival_excess, completion_shortfall, cause)
