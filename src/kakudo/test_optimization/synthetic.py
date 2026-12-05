"""Repeatable examples. Defect observations are held out from test selection."""

import time

from .planning import planning_assumptions
from .runtime import estimate
from .selection import MODES, Candidate, Selection


SCENARIOS = ("set-cover", "overlap", "module", "shared", "slow", "assertions", "missed")
BINARY_NAMES = ("認証方式", "ユーザー権限", "キャッシュ", "非同期", "リトライ", "DB", "トランザクション", "タイムアウト",
                "入力形式", "ネットワーク", "機能フラグ", "ロケール", "タイムゾーン", "エラー注入", "データ量",
                "監査ログ", "圧縮", "暗号化", "レプリカ", "読み取り専用")


def scenario_data(scenario):
    if scenario == "set-cover":
        return [(f"Test {i}", float(seconds), tuple(checks), "order", False)
                for i, (seconds, checks) in enumerate(((30, "AB"), (45, "BC"), (15, "AC"), (5, "B"), (90, "ABC")), 1)]
    if scenario == "assertions":
        return [
            ("test_total_equals_amount", 10, ("合計金額の一致",), "order", False),
            ("test_negative_amount_is_rejected", 14, ("負額の拒否",), "order", False),
        ]
    if scenario == "missed":
        return [
            ("test_price_for_single_item", 6, ("合計金額",), "order", False),
            ("test_price_for_multiple_items", 25, ("合計金額",), "order", False),
        ]
    if scenario == "slow":
        return [
            ("test_recover_from_backup", 720, ("復元後の整合性",), "db", True),
            ("test_payment_refund", 150, ("二重返金の防止",), "payment", True),
            ("test_checkout_smoke", 20, ("購入導線",), "order", True),
            ("test_search_fast", 3, ("検索結果",), "catalog", False),
            ("test_export_full", 240, ("監査CSVの完全性",), "order", False),
        ]

    modules = ("order", "catalog", "payment", "account", "db", "notifications")
    services = []
    for i in range(24_000):
        module = modules[i // 4 % len(modules)]
        check = f"{module}:検証-{i % 110:03}"
        additional = f"{module}:検証-{(i * 7 + i // 20) % 110:03}"
        seconds = (1 + (i * 17 % 550) / 25) * (15 if i % 83 == 0 else 1)
        checks = (check, additional, f"固有条件-{i}") if i % 103 == 0 else (check, additional)
        services.append((f"test_{module}_{i:05}", seconds, checks, module, i % 997 == 0))
    return services


def demo(scenario="set-cover", *, mode="optimized", budget_seconds=None, seed=2026):
    if scenario not in SCENARIOS or mode not in MODES:
        raise ValueError("Choose a known synthetic scenario and mode")
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("Seed must be a 32-bit unsigned integer")
    start = time.monotonic()
    rows = scenario_data(scenario)
    tests = [Candidate(id, seconds, frozenset(checks), mandatory, priority=(10 if module == "order" else 0))
             for id, seconds, checks, module, mandatory in rows]
    samples = {id: [seconds] if scenario == "set-cover" else [seconds * 0.8, seconds, seconds * 1.4]
               for id, seconds, _, _, _ in rows}
    weights = {"二重返金の防止": 8, "復元後の整合性": 10}
    pool = Selection(tests, weights)
    impacted = {id for id, _, _, module, required in rows if required or scenario != "module" or module == "order"}
    if mode == "optimized":
        problem = pool if len(impacted) == len(tests) else Selection([test for test in tests if test.id in impacted], weights)
        solution = problem.optimize(budget_seconds)
        ids = solution["ordered_tests"]
    else:
        solution = {"greedy": None, "exact": None}
        ids = set(pool.tests) if mode in {"deep", "full"} else impacted
    selection = pool.summary(ids, budget_seconds=budget_seconds, impacted=impacted)
    selection.update(greedy=solution["greedy"], exact=solution["exact"])
    selected = set(selection["ordered_tests"])
    overlap = "covered_checks_overlap" if budget_seconds is None else "budget_or_overlap"
    omitted = {test.id: overlap if test.id in impacted else "outside_mode_scope"
               for test in tests if test.id not in selected}
    models = {
        id: {"file": f"{module}.py", "type": "Unit Test", "expected_seconds": seconds,
             "mandatory_reasons": ["synthetic_required"] if mandatory else [],
             "evidence": {"explicit_checks": list(checks), "static_dependency": [f"{module}.py"], "runtime_coverage": {}}}
        for id, seconds, checks, module, mandatory in rows
    }
    if scenario in {"assertions", "missed"}:
        for test in models.values():
            test["evidence"]["runtime_coverage"] = {"order.py": [8, 9, 10]}
    selection_seconds = time.monotonic() - start
    predicted = estimate(pool.tests, selected, samples, 5, analysis_seconds=selection_seconds, budget=budget_seconds, seed=seed)
    # This regression drops the quantity multiplier. The single-item scenario still passes.
    checks = {"test_price_for_single_item": (1, 10), "test_price_for_multiple_items": (3, 30)}
    detected = [case for case, (_, expected) in checks.items() if 10 != expected] if scenario == "missed" else []
    return {
        "schema_version": "kakudo.pytest-plan.v1", "data_kind": "synthetic", "scenario": scenario,
        "mode": mode, "project": {"name": "合成データ"}, "analysis_seconds": 0, "selection_seconds": selection_seconds,
        "selection": selection, "prediction": predicted,
        "impact": {"affected_tests": len(impacted), "expanded_for": ["shared.py"] if scenario == "shared" else []},
        "changes": [{"file": "shared.py" if scenario == "shared" else "order.py", "status": "modified"}],
        "omitted": omitted, "tests": models, "unverified_files": [],
        "held_out_defect": {"detected_by_full": detected, "detected_by_selected": sorted(selected.intersection(detected))}
        if scenario == "missed" else None,
        "assumptions": planning_assumptions(),
    }
