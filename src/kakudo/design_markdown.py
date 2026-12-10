"""Render a connection design report for operations staff."""

from .comparison_cost import SCENARIOS

SOLVE_STATUS = {"optimal": "最適", "feasible": "実行可能", "infeasible": "実行不可能", "unknown": "未判定"}
ADOPTION = {
    "adoptable": "この対象範囲で採用可能です。",
    "partial": "部分案です。確認が済むまでは試作に限ります。",
    "review_required": "台帳と設計の根拠を確認するまで採用を保留してください。",
}
MODEL_RULE = {
    "required_output": "必須項目",
    "output_limit": "出力できる値の数",
    "input_capacity": "入力項目を使える回数",
    "dependency": "候補の前提",
    "exclusion": "同時に選べない候補",
    "fixed_candidate": "比較のため固定した候補",
}
COMPARISON_ADOPTION = {"adoptable": "採用可能", "partial": "部分案", "review_required": "根拠の再確認が必要"}
COST_LABELS = {"implementation": "実装", "confirmation": "確認", "rework": "手戻り見込み"}


def _ids(ids: list[str]) -> str:
    return "（" + "、".join(f"`{id_}`" for id_ in ids) + "）" if ids else ""


def _table(headers: list[str], rows: list[list[str]]) -> list[str]:
    def row(cells: list[str]) -> str:
        return "| " + " | ".join(" ".join(cell.splitlines()).replace("|", r"\|") for cell in cells) + " |"

    return [row(headers), row(["---"] * len(headers)), *(row(cells) for cells in rows)]


def _range(row: dict) -> str:
    return f"標準 {row['typical']} {row['unit']}（{row['low']}〜{row['high']} {row['unit']}）"


def _sample_errors(samples: list[dict]) -> list[str]:
    return [
        f"サンプル {index} の `{sample['result']['location']}` で変換に失敗しました（`{sample['result']['error']}`）。"
        for index, sample in enumerate(samples, 1) if "error" in sample["result"]
    ]


def _comparison(comparison: dict, candidates: list[dict]) -> tuple[list[str], list[str]]:
    if comparison["status"] == "base_not_optimal":
        return [], ["元の案の最適性を確認できていないため、費用の比較は保留です。"]

    names = {
        plan["id"]: "と".join(f"`{id_}`" for id_ in plan["selected_candidate_ids"])
        for plan in comparison["plans"]
    }
    statements = {row["id"]: row["statement"].removesuffix("。") for row in candidates}
    ranks = {scenario: {entry["plan_id"]: entry for entry in comparison["rankings"][scenario]} for scenario in SCENARIOS}
    standard_ranks = ranks["typical"]
    adoptable_count = sum(row["adoption_rank"] is not None for row in standard_ranks.values())
    leaders, rows, breakdown = [], [], []
    for plan in comparison["plans"]:
        id_ = plan["id"]
        name = names[id_]
        amounts = plan["cost"]["scenarios"]
        totals = []
        adoption_ranks = []
        for scenario in SCENARIOS:
            ranked = ranks[scenario].get(id_, {})
            amount = amounts[scenario]
            total = f"{amount['total']} {plan['cost']['unit']}" if amount is not None else "—"
            if ranked:
                total += f"（費用 {ranked['cost_rank']} 位）"
            totals.append(total)
            adoption_ranks.append(str(ranked.get("adoption_rank") or "—"))
        required_ids = sorted({row["candidate_id"] for row in plan["mapping"] if row["required"]})
        summary = "、".join(statements[candidate_id] for candidate_id in required_ids)
        label = f"{summary}（{name}）" if summary else name
        rows.append([label, COMPARISON_ADOPTION[plan["adoption"]], str(plan["solve"]["score"]),
                     *totals, "／".join(adoption_ranks)])
        typical = amounts["typical"]
        if typical is not None:
            if standard_ranks.get(id_, {}).get("adoption_rank") == 1:
                leaders.append(f"- {label} · {typical['total']} {plan['cost']['unit']}")
            parts = []
            for category, label in COST_LABELS.items():
                ids = [item["ledger_id"] for item in plan["cost"]["items"] if item["category"] == category]
                if ids:
                    parts.append(f"{label} {typical[category]} {plan['cost']['unit']}{_ids(ids)}")
            breakdown.append(f"- {name} の標準値は{'、'.join(parts)}です。")
        breakdown.extend(f"- {name} の費用は順位に含めていません。{issue}" for issue in plan["cost"]["issues"])
        breakdown.extend(f"- {name} の{error}" for error in _sample_errors(plan["samples"]))

    lines = [
        "得点で求めた元の案と、争点の候補を一度に1件ずつ固定して解き直した案を示します。"
        f"表に載るのは計 **{len(rows)} 案**です。",
        "",
        f"費用順位は同じ単位で見積もりがそろった **{len(standard_ranks)} 案の中で**、"
        f"採用順位はそのうち採用可能な **{adoptable_count} 案の中で**付けます。"
        "少なめ・標準・多めでは、すべての見積もりを一斉に動かします。",
        "",
    ]
    lines.extend(_table(["候補", "採否", "得点", "少なめ", "標準", "多め", "採用順位（少なめ／標準／多め）"], rows))
    if comparison["status"] == "insufficient_costs_or_plans":
        lines.extend(["", "同じ単位で費用を比べられる案が 2 件以上そろっていません。"])
    if breakdown:
        lines.extend(["", *breakdown])
    for trial in comparison["fixed_trials"]:
        if trial["plan_id"] is None:
            lines.append(f"- `{trial['fixed_candidate_id']}` を固定した結果は{SOLVE_STATUS[trial['status']]}です。")
    if comparison["next_measurements"]:
        lines.extend(["", "### 次に測る項目", "", "ほかの見積もりは標準のまま、一項目ずつ動かした結果です。", ""])
    for item in comparison["next_measurements"]:
        ids = _ids(item["review_decision_ids"])
        lines.append(f"- `{item['estimate_id']}` {item['statement']}見積もり幅は {item['low']}〜{item['high']} {item['unit']}です。")
        if ids:
            lines.append(f"  実測で置き換えたら、対応する判断を見直します{ids}。")
        for crossing in item["crossings"]:
            group = "採用順位" if crossing["affects_adoption_rank"] else "費用順位"
            below, above = names[crossing["below"]], names[crossing["above"]]
            lines.append(f"  - {group}は **{crossing['value']} {item['unit']}** が境目です。"
                         f"下回ると {below}、上回ると {above} の案が安く、境目では両案とも {crossing['equal_total']} {item['unit']}です。")
    return leaders, lines


def _conflict(conflict: dict, report: dict) -> list[str]:
    if conflict["status"] != "found":
        return ["時間上限までに、同時に満たせない制約の組み合わせを特定できませんでした。"]
    labels = {row["field"]: row["label"] for row in (*report["mapping"], *report["unmapped"])}

    def name(subject: str) -> str:
        subject = subject.removeprefix("template:")
        return f"{labels[subject]}（`{subject}`）" if subject in labels else f"`{subject}`"

    texts = {
        "required_output": lambda s, _: f"{name(s[0])}は必須のため、候補を1件選ぶ",
        "output_limit": lambda s, limit: f"{name(s[0])}を渡す候補は {limit} 件まで",
        "input_capacity": lambda s, limit: f"入力 {name(s[0])} を使える候補は {limit} 件まで",
        "dependency": lambda s, _: f"{name(s[0])} を選ぶには {name(s[1])} が必要",
        "exclusion": lambda s, _: f"{name(s[0])} と {name(s[1])} は同時に選べない",
        "fixed_candidate": lambda s, _: f"比較のため {name(s[0])} を選ぶ",
    }
    unusable = {row["id"] for row in report["candidates"] if row["state"] in ("rejected", "out_of_scope")}
    lines = ["次の制約は同時に満たせません。どれか1つを見直すと、この組み合わせによる矛盾は解消します。"
             if len(conflict["constraints"]) > 1 else "次の制約は、ほかの制約に関係なく満たせません。", ""]
    for item in conflict["constraints"]:
        subjects = item["subjects"]
        note = ""
        if item["kind"] == "required_output" and not any(
            subjects[0] in row["outputs"] and row["id"] not in unusable for row in report["candidates"]
        ):
            note = "（このケースで出力できる候補がありません）"
        elif item["kind"] == "dependency" and subjects[1].removeprefix("template:") in unusable:
            note = f"（`{subjects[1].removeprefix('template:')}` はこのケースで選べません）"
        lines.append(f"- {MODEL_RULE[item['kind']]}: {texts[item['kind']](subjects, item['limit'])}{note}{_ids(item['ledger_ids'])}")
    return lines


def render_markdown(report: dict) -> str:
    solve = report["solve"]
    adoption = ADOPTION.get(report["adoption"])
    sample_errors = _sample_errors(report["samples"])
    if adoption is None:
        adoption = "判定が出るまで採用を保留してください。" if solve["status"] == "unknown" else "この条件で採用できる案はありません。"
    elif sample_errors:
        adoption = "サンプルの変換失敗を確認するまで、採用を保留してください。"
    adoption = f"{adoption.removesuffix('。')}{_ids(report['selected_candidate_ids'])}。"
    lines = [f"# {report['title']}", "", f"**決めてほしいこと** {report['decision']}", ""]
    comparison_section = []
    if "comparison" in report:
        leaders, comparison_section = _comparison(report["comparison"], report["candidates"])
        if leaders:
            lines.extend(["**標準条件での採用順位1位**", "", *leaders, ""])
            adoption = f"**得点で選んだ基準案** {adoption}"
    lines.extend([adoption, "", f"**対象** {report['scope']}"])

    def section(title: str, items: list[str]) -> None:
        lines.extend(["", f"## {title}", "", *items])

    if sample_errors:
        section("サンプル変換のエラー", [f"- {error}" for error in sample_errors])

    if "conflict" in report:
        section("成立しない理由", _conflict(report["conflict"], report))

    questions = []
    for question in report["confirmations"]:
        if question["status"] == "active":
            text = question["question"].removesuffix("。")
            questions.append(f"- {question['contact']}に「{text}」を確認してください{_ids([question['id']])}。")
            questions.append(f"  回答が得られなければ、{question['fallback']}")
        else:
            questions.append(f"- {question['contact']}と確認結果を照合し、候補の根拠を更新してください。{_ids([question['id']])}")
    if questions:
        section("確認してほしいこと", questions)
    if comparison_section:
        section("推定の幅で比べる", comparison_section)
    if "ranking" in report:
        section("自動検索で見つかった候補", [
            f"- `{row['source']}` → `{row['target']}`（要確認）" for row in report["ranking"]["suggestions"]
        ] or ["項目の検査に通る候補がありませんでした。"])

    if report["mapping"]:
        section("出力する項目", _table(["出力項目", "元の項目", "候補と根拠"], [
            [row["label"], "、".join(item["label"] for item in row["inputs"]) or "固定値・計算値",
             f"`{row['candidate_id']}`{_ids(row['ledger_ids'])}"]
            for row in report["mapping"]
        ]))

    unmapped_labels = {
        "no_candidate": "条件に合う候補がありません。",
        "unsolved": "制約を満たす組み合わせがありません。" if solve["status"] == "infeasible" else "渡し方の組み合わせが未判定です。",
        "not_selected": "今回の案では渡しません。",
    }
    shortages = {row["field"] for row in report["candidate_shortages"]}
    section("未対応の項目", [
        f"- {row['label']}（{'必須' if row['required'] else '任意'}）。"
        f"{'候補不足。' if row['field'] in shortages else ''}{unmapped_labels[row['reason']]}{_ids(row['ledger_ids'])}"
        for row in report["unmapped"]
    ] or ["ありません。"])

    unresolved = []
    for row in report["meaning_unconfirmed"]:
        ids = sorted(set(row["question_ids"]) | {item["ledger_id"] for item in row["evidence"] if item["ledger_id"]})
        state = "部分案に含まれます。" if row["selected"] else "確認が必要な候補です。"
        unresolved.append(f"- `{row['candidate_id']}` {state}{_ids(ids)}")
        for item in row["evidence"]:
            if item["ledger_id"] not in row["question_ids"]:
                unresolved.append(f"  根拠は {item['document']} の {item['location']} です。")
    if unresolved:
        section("意味の確認が済んでいない候補", unresolved)

    decisions = [
        f"- `{row['id']}` {row['statement']}{row['reason']}{_ids(row['reason_ids'])}"
        for row in report["candidates"] if row["state"] != "selected"
    ]
    if decisions:
        section("見送り・保留の理由", decisions)

    if report["basis"]:
        section("変換の根拠", [
            f"- `{row['id']}` {row['statement']}"
            for row in report["basis"]
        ])

    cost = report.get("cost")
    if cost is not None and report["selected_candidate_ids"]:
        totals = [f"見積もった変換の実装工数は、{_range(total)}です。" for total in cost["totals"]]
        estimates = [f"- `{item['id']}` {item['statement']}{_range(item)}。" for item in cost["estimates"]]
        if cost["missing_candidate_ids"]:
            totals.append(f"見積もりがない作業があります。{_ids(cost['missing_candidate_ids'])}")
        section("概算コスト", totals + ([""] + estimates if estimates else []))

    section("判断を見直す条件", [
        f"- {row['statement']}{_ids(row['ledger_ids'])}" for row in report["change_conditions"]
    ])

    proof = solve["proof"]
    score = "—" if solve["score"] is None else str(solve["score"])
    result = [f"**求解状態** {SOLVE_STATUS[solve['status']]}。得点 {score}。"]
    if proof["status"] == "UNSAT":
        text = "より高い得点の案はありません" if proof["query"] == "strict_improvement" else "制約を満たす案はありません"
    elif proof["status"] == "SAT":
        text = "より高い得点の案があります"
    else:
        text = "独立した検証の結論は未判定です"
    result.extend(["", *_table(["検証結果", "確認できた得点の下限", "上限", "差"], [[
        f"{text}（{proof['status']}）",
        *(str(proof[key]) if proof[key] is not None else "—" for key in ("lower_bound", "upper_bound", "gap")),
    ]])])
    audit = report["constraint_audit"]
    result.extend(["", *[
        f"- `{row['id']}` {row['statement']}{row['detail']}"
        for row in audit["ledger"]
    ]])
    for row in audit["model"]:
        if row["status"] == "missing_ledger_basis":
            subject = "、".join(row["subjects"])
            result.append(f"- 台帳の根拠が見つかりません。{MODEL_RULE[row['kind']]}（{subject}）")
    if report["stale_basis_ids"]:
        result.append(f"- 設計に古い根拠が残っています。{_ids(report['stale_basis_ids'])}")
    for item in report.get("schema_versions", []):
        if item["status"] == "changed":
            result.append(f"- 仕様ファイルが更新されています。 `{item['document']}` の根拠を確認してください{_ids([item['fact_id']])}。")
    section("求解と制約の確認", result)
    return "\n".join(lines) + "\n"
