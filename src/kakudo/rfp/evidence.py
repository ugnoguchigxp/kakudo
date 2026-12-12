"""Match acceptance evidence to immutable sources and report gaps in RFP coverage."""

from collections import defaultdict
from itertools import groupby
from math import isfinite
import re

from kakudo.mapping.jsonio import decode_json
from kakudo.project_store import canonical

from .contracts import CaseState, Citation

CLAUSE_SEPARATORS = frozenset("。！？!?；;、，,")
PAIRS = {"(": ")", "[": "]", "{": "}", "（": "）", "「": "」", "『": "』", "“": "”", '"': '"', "`": "`"}
QUOTED = frozenset(("」", "』", "”", '"', "`"))
LIST_MARKER = re.compile(r"^\s*\d+\.\s+")
CONJUNCTION = re.compile(r"\s+and\s+|かつ|および|及び|ならびに|並びに", re.IGNORECASE)


def contains(outer: Citation, inner: Citation) -> bool:
    return (outer.document_version_id == inner.document_version_id
            and outer.start_line <= inner.start_line <= inner.end_line <= outer.end_line)


def overlaps(left: Citation, right: Citation) -> bool:
    return (left.document_version_id == right.document_version_id
            and max(left.start_line, right.start_line) <= min(left.end_line, right.end_line))


def scope_sources(state: CaseState) -> list[str]:
    return sorted(doc.document_version_id for doc in state.documents.values()
                  if doc.requirements_source or doc.document_id == state.rfp_document_id)


def scope_basis(state: CaseState) -> str:
    return canonical({
        "documents": scope_sources(state),
        "requirements": {key: item.model_dump(mode="json") for key, item in state.requirements.items()},
        "review": state.scope_review.model_dump(mode="json") if state.scope_review else None,
    })[1]


def clause_spans(line: str) -> list[tuple[int, int]]:
    """Locate source clauses without deciding which statements are requirements."""
    spans = []
    start, end = 0, len(line)
    marker = LIST_MARKER.match(line)
    scan_start = marker.end() if marker else 0
    content = line[scan_start:].strip()
    if content and content[0] in ("「", "『", "“") and content.count(PAIRS[content[0]]) == 1:
        if content.endswith(PAIRS[content[0]]):
            start = scan_start = line.index(content, scan_start) + 1
            end = start + len(content) - 2
    conjunctions = {match.start(): match.end() for match in CONJUNCTION.finditer(line, scan_start, end)}
    stack = []
    escaped = False
    for index in range(scan_start, end):
        if index < start:
            continue
        char = line[index]
        if stack and stack[-1] in QUOTED:
            if char == stack[-1] and not escaped:
                stack.pop()
            escaped = char == "\\" and not escaped
            continue
        if stack and char == stack[-1]:
            stack.pop()
        elif char in PAIRS:
            stack.append(PAIRS[char])
        elif not stack:
            after = line[index + 1:index + 2]
            numeric_comma = char == "," and index > 0 and line[index - 1].isdigit() and after.isdigit()
            if (index in conjunctions or char in CLAUSE_SEPARATORS and not numeric_comma
                    or char == "." and after.isspace()):
                if line[start:index].strip():
                    spans.append((start, index))
                start = conjunctions.get(index, index + 1)
    if line[start:end].strip():
        spans.append((start, end))
    return spans or ([(0, len(line))] if line.strip() else [])


def clause_key(reference):
    return reference.document_version_id, reference.line, reference.part


def _coverage_gaps(document_id, text, requirements, exclusions, assigned):
    covered = iter(sorted(requirements))
    reviewed = iter(sorted(exclusions))
    claimed_start, claimed_end = next(covered, (0, 0))
    reviewed_start, reviewed_end = next(reviewed, (0, 0))
    for number, line in enumerate(text.split("\n"), 1):
        while number > claimed_end and claimed_start:
            claimed_start, claimed_end = next(covered, (0, 0))
        while number > reviewed_end and reviewed_start:
            reviewed_start, reviewed_end = next(reviewed, (0, 0))
        if reviewed_start <= number <= reviewed_end:
            continue
        parts = clause_spans(line)
        if len(parts) == 1 and claimed_start <= number <= claimed_end:
            continue
        for part, (start, end) in enumerate(parts, 1):
            if (document_id, number, part) not in assigned:
                fragment = line[start:end]
                yield {"document_version_id": document_id, "line": number, "part": part,
                       "start_column": start + len(fragment) - len(fragment.lstrip()) + 1,
                       "end_column": start + len(fragment.rstrip()), "text": fragment.strip()[:200]}


def scope_coverage(state: CaseState, fetch_document) -> dict:
    ranges = defaultdict(list)
    exclusions = defaultdict(list)
    assigned = set()
    for requirement in state.requirements.values():
        assigned.update(clause_key(item) for item in requirement.source_clauses)
        for cite in requirement.citations:
            ranges[cite.document_version_id].append((cite.start_line, cite.end_line))
    review = state.scope_review
    current_review = (review if review is not None and state.scope_review_basis == scope_basis(state)
                      and review.citation.document_version_id in {doc.document_version_id for doc in state.documents.values()}
                      else None)
    if current_review is not None:
        for exclusion in current_review.exclusions:
            if exclusion.source_clauses:
                assigned.update(clause_key(item) for item in exclusion.source_clauses)
            else:
                cite = exclusion.source
                exclusions[cite.document_version_id].append((cite.start_line, cite.end_line))

    gaps = []
    missing_clauses = []
    missing_lines, missing_count = 0, 0
    for document_id in scope_sources(state):
        text = fetch_document(document_id)["text"]
        parts = _coverage_gaps(document_id, text, ranges[document_id], exclusions[document_id], assigned)
        lines = []
        previous = None
        for part in parts:
            missing_count += 1
            if len(missing_clauses) < 32:
                missing_clauses.append(part)
            if part["line"] != previous:
                previous = part["line"]
                lines.append(previous)
        for _, group in groupby(enumerate(lines), key=lambda pair: pair[1] - pair[0]):
            run = [line for _, line in group]
            first, last = run[0], run[-1]
            missing_lines += last - first + 1
            if len(gaps) < 32:
                gaps.append({"document_version_id": document_id, "start_line": first, "end_line": last})
    return {"status": "covered" if not missing_count else "pending", "missing_line_count": missing_lines, "gaps": gaps,
            "missing_clause_count": missing_count, "unresolved_clauses": missing_clauses,
            "review": current_review.citation.model_dump(mode="json") if current_review is not None else None}


def _finite_float(value: str) -> float:
    number = float(value)
    if not isfinite(number):
        raise ValueError("invalid observation number")
    return number


def _cited_json(fetch_document, source: Citation):
    record = fetch_document(source.document_version_id)
    fragment = "\n".join(record["text"].split("\n")[source.start_line - 1:source.end_line])
    return decode_json(fragment, "observation source", parse_float=_finite_float)


def _pointer_value(value, pointer):
    for token in pointer.split("/")[1:]:
        key = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, list):
            index = int(key)
            if index < 0 or str(index) != key:
                raise ValueError("invalid observation array index")
            value = value[index]
        else:
            value = value[key]
    return value


def cited_value(fetch_document, source: Citation, pointer: str):
    return _pointer_value(_cited_json(fetch_document, source), pointer)


def measurement_number(value, unit):
    """Read a scalar or a measurement with an explicitly matching unit."""
    if isinstance(value, dict):
        if value.get("unit") != unit:
            return None
        value = value.get("value")
    return value if type(value) in (int, float) else None


def cited_measurement(fetch_document, source: Citation, pointer: str):
    """Preserve a sibling unit when a pointer selects the numeric field of a measurement."""
    document = _cited_json(fetch_document, source)
    if pointer.endswith("/value"):
        measurement = _pointer_value(document, pointer.rsplit("/", 1)[0])
        if isinstance(measurement, dict) and "value" in measurement and "unit" in measurement:
            return measurement
    return _pointer_value(document, pointer)
