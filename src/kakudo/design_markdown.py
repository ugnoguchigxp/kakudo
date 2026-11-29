"""Render a connection design report for operations staff."""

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
}


def _ids(ids: list[str]) -> str:
    return "（" + "、".join(f"`{id_}`" for id_ in ids) + "）" if ids else ""


def _table(headers: list[str], rows: list[list[str]]) -> list[str]:
    def row(cells: list[str]) -> str:
        return "| " + " | ".join(" ".join(cell.splitlines()).replace("|", r"\|") for cell in cells) + " |"

    return [row(headers), row(["---"] * len(headers)), *(row(cells) for cells in rows)]


def _range(row: dict) -> str:
    return f"標準 {row['typical']} {row['unit']}（{row['low']}〜{row['high']} {row['unit']}）"


def render_markdown(report: dict) -> str:
    solve = report["solve"]
    adoption = ADOPTION.get(report["adoption"])
    if adoption is None:
        adoption = "判定が出るまで採用を保留してください。" if solve["status"] == "unknown" else "この条件で採用できる案はありません。"
    lines = [
        f"# {report['title']}", "", f"**決めてほしいこと** {report['decision']}", "",
        f"{adoption.removesuffix('。')}{_ids(report['selected_candidate_ids'])}。", "", f"**対象** {report['scope']}",
    ]

    def section(title: str, items: list[str]) -> None:
        lines.extend(["", f"## {title}", "", *items])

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

    if report["mapping"]:
        section("出荷に渡す項目", _table(["出荷項目", "元の項目", "候補と根拠"], [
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

    cost = report["cost"]
    if report["selected_candidate_ids"]:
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
        result.append(f"- 選ばれた候補に古い根拠が残っています。{_ids(report['stale_basis_ids'])}")
    section("求解と制約の確認", result)
    return "\n".join(lines) + "\n"
