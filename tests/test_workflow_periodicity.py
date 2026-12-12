import numpy as np
import pytest

from kakudo.workflow_periodicity.analysis import detect_period, diagnose_cycle
from kakudo.workflow_periodicity.simulation import (
    DAYS,
    DEFAULT_SEED,
    MINUTES_PER_DAY,
    generate_logs,
    scenario_inputs,
    simulate_log,
)


def test_simulated_logs_keep_queue_balance_and_match_daily_stop_time():
    inputs = scenario_inputs()
    baseline_arrivals, regular_capacity = inputs["stop_60"]
    irregular_arrivals, irregular_capacity = inputs["stop_irregular"]
    shape = (DAYS, MINUTES_PER_DAY)

    np.testing.assert_array_equal(irregular_arrivals, baseline_arrivals)
    np.testing.assert_array_equal((regular_capacity.reshape(shape) == 0).sum(axis=1), [192] * DAYS)
    np.testing.assert_array_equal((irregular_capacity.reshape(shape) == 0).sum(axis=1), [192] * DAYS)

    for arrivals, capacity in inputs.values():
        log = simulate_log(arrivals, capacity)
        previous_waiting = np.r_[0, log.waiting[:-1]]
        np.testing.assert_array_equal(log.completed, np.minimum(previous_waiting + arrivals, capacity))
        np.testing.assert_array_equal(log.waiting, previous_waiting + arrivals - log.completed)
        np.testing.assert_array_equal(arrivals.reshape(shape).sum(axis=1), baseline_arrivals.reshape(shape).sum(axis=1))


def test_period_detection_checks_recurrence_across_days():
    minutes = np.arange(MINUTES_PER_DAY)
    wave = 10 + 5 * np.sin(2 * np.pi * minutes / 72)
    assert detect_period(np.tile(wave, DAYS)).period_minutes == pytest.approx(72)
    assert detect_period(np.full(DAYS * MINUTES_PER_DAY, 7)).period_minutes is None
    changing = np.concatenate([10 + 5 * np.sin(2 * np.pi * minutes / period) for period in (48, 60, 90)])
    assert detect_period(changing).period_minutes is None
    with pytest.raises(ValueError):
        detect_period(np.zeros(MINUTES_PER_DAY))


def test_planned_results_over_51_seeds():
    expected = {
        "stop_60": (60, "stoppage"),
        "stop_90": (90, "stoppage"),
        "stop_irregular": (None, None),
        "batch_60": (60, "batch_arrivals"),
        "batch_90": (90, "batch_arrivals"),
    }

    for seed in (DEFAULT_SEED, *range(100, 150)):
        for case, log in generate_logs(seed).items():
            period = detect_period(log.waiting).period_minutes
            expected_period, expected_cause = expected[case]
            if expected_period is None:
                assert period is None, (seed, case)
            else:
                assert period is not None and abs(period - expected_period) <= 5, (seed, case, period)
                assert diagnose_cycle(log, period).cause == expected_cause, (seed, case)
