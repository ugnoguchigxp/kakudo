"""Evaluate browser-selected case documents and reports with the CLI domain."""

from base64 import b64decode
from fractions import Fraction
from pathlib import Path, PurePosixPath
from typing import Literal
from xml.etree.ElementTree import ParseError
import json
import sys

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.development_planning.forecast import forecast
from kakudo.development_planning.inputs import load_case, load_document
from kakudo.development_planning.models import Case, Instant, Model, RelativePath, Text
from kakudo.development_planning.observations import Observation, ObservationLog, Unit, ordered_observations, replay_observations
from kakudo.development_planning.quality import Reports
from kakudo.development_planning.report import json_value
from kakudo.test_optimization.evidence import python_path
from pydantic import ValidationError


HERE = Path(__file__).resolve().parent
SAMPLE_REPORTS = ("reports/shipping-coverage.json", "reports/shipping-unit.xml")
SAMPLE_INTEGRATION = {"pending": "reports/shipping-integration-pending.xml", "accepted": "reports/shipping-integration.xml"}


class Document(Model):
    name: Text
    data: str

    def input(self) -> tuple[Path, bytes]:
        path = Path(self.name)
        if path.suffix.lower() not in {".json", ".yaml", ".yml"}:
            raise ValueError(f"「{path.name}」はJSONまたはYAMLで指定してください。")
        return path, b64decode(self.data, validate=True)


class Attachment(Model):
    path: RelativePath
    data: str


class Evaluation(Model):
    case_file: Document | None = None
    case_files: tuple[Attachment, ...] = ()
    history: str | None = None
    logs: tuple[Document, ...] = ()
    evidence_files: tuple[Attachment, ...] = ()
    entries: tuple[Observation, ...] = ()
    project_root: str | None = None
    previous_project_root: str | None = None
    as_of: Instant | None = None
    advance: bool = False
    sample_log: Literal["pending", "accepted"] | None = None


def attachments(items: tuple[Attachment, ...], bundled: tuple[str, ...] = ()) -> dict[str, bytes]:
    files = {name: (HERE / name).read_bytes() for name in bundled}
    for item in items:
        content = b64decode(item.data, validate=True)
        if files.setdefault(item.path, content) != content:
            raise ValueError(f"参照ファイル「{item.path}」に異なる内容が指定されています。ログの版ごとに別の相対パスを使ってください。")
    return files


def sample_events(case, kind):
    path = HERE / "shipping-accepted.json"
    payload = load_document(path, path.read_bytes())
    if kind == "pending":
        for event in payload["events"]:
            if event.get("junit"):
                event["junit"]["file"] = SAMPLE_INTEGRATION[kind]
        replay = next(event for event in payload["events"] if event.get("check") == "external-replay")
        alternate = next(check for check in case.quality.checks if check.id == "external-large-input")
        payload["events"].append({**replay, "id": "sample-external-large-input", "check": alternate.id,
                                  "assertions": sorted(alternate.assertions),
                                  "junit": {**replay["junit"], "name": alternate.id}})
    return ObservationLog.model_validate(payload).events


def load_log(case: Case, path: Path, contents: bytes) -> ObservationLog:
    log = ObservationLog.model_validate(load_document(path, contents))
    if (case.id, case.revision) != (log.case_id, log.case_revision):
        raise ValueError(f"「{path.name}」の案件IDまたは版が一致しません。")
    return log


def project_path(value: str | None) -> PurePosixPath:
    root = PurePosixPath(value or "/")
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("計測時のプロジェクトルートを絶対パスで指定してください。")
    return root


def check_root_change(case: Case, history: ObservationLog, files: dict[str, bytes],
                      previous: PurePosixPath, current: PurePosixPath) -> None:
    if previous == current:
        return
    policy = case.quality
    references = {event.coverage_file for event in history.events if isinstance(event, Unit)
                  and event.coverage_file in files and event.commit == policy.target_commit
                  and event.catalog_revision == policy.catalog_revision and event.environment == policy.unit_environment}
    reports = Reports(HERE, previous, uploaded_files=files)
    for name in sorted(references):
        for original in reports.coverage_entries(name):
            path = python_path(original, previous)
            if path in policy.unit_files and python_path(original, current) != path:
                raise ValueError(f"既存の試験証拠「{name}」は計測ルート {previous} を参照しています。"
                                 "このルートを使うか、新しいレポートのソースパスを相対パスで出力してください。")


def evaluate(request: Evaluation) -> dict:
    is_sample = request.case_file is None
    if not is_sample and request.sample_log:
        raise ValueError("合成例の記録を使う場合は、合成案件を読み込んでください。")
    default_path = HERE / "shipping.json"
    path, contents = (default_path, default_path.read_bytes()) if is_sample else request.case_file.input()
    project_root = project_path(request.project_root)
    case_reports = Reports(HERE, project_root, uploaded_files=attachments(request.case_files))
    case, _ = load_case(path, contents, case_reports)

    bundled = (*SAMPLE_REPORTS, SAMPLE_INTEGRATION[request.sample_log]) if request.sample_log else ()
    files = attachments(request.evidence_files, bundled)
    history = load_log(case, Path("現在の観測ログ.json"), request.history.encode("utf-8")) if request.history is not None else None
    events = list(history.events) if history else []
    if history and request.previous_project_root is not None:
        check_root_change(case, history, files, project_path(request.previous_project_root), project_root)
    if history is None and request.sample_log:
        events.extend(sample_events(case, request.sample_log))
    for document in request.logs:
        events.extend(load_log(case, *document.input()).events)
    events.extend(request.entries)
    log = ObservationLog(schema_version=1, case_id=case.id, case_revision=case.revision, events=tuple(events))
    ordered = ordered_observations(case, log)
    as_of = request.as_of or case.start_at
    if request.advance and ordered:
        as_of = max(as_of, max(event.available_at for event in ordered))
    as_of = as_of.astimezone(case.start_at.tzinfo)
    known = replay_observations(case, ordered, as_of)
    reports = Reports(HERE, project_root, uploaded_files=files)
    report = forecast(case, known, as_of, reports)
    log = log.model_copy(update={"events": ordered})

    return {"case": case.model_dump(mode="json", exclude={"scenarios", "effect", "horizon", "resources"}),
            "source": path.name, "synthetic": is_sample, "as_of": as_of,
            "forecast": report, "observation_ids": [event.id for event in known.events],
            "latest_work": {key: records[-1].id for key, records in known.work.items()},
            "latest_booking": {key: state.latest.id for key, state in known.bookings.items()},
            "remaining_budget_yen": Fraction(case.budget_yen) - report["spent_yen"],
            "observation_log": log.model_dump_json(exclude_none=True),
            "report_sha256": reports.fingerprints}


def main():
    try:
        result = evaluate(Evaluation.model_validate(json.load(sys.stdin)))
        print(json.dumps({"result": result}, default=json_value, ensure_ascii=False, allow_nan=False))
    except ValidationError as error:
        issues = error.errors(include_input=False, include_context=False, include_url=False)
        messages = [f"{'.'.join(map(str, issue['loc']))}　{issue['msg']}".strip() for issue in issues[:3]]
        print(json.dumps({"error": "入力項目を確認してください。\n" + "\n".join(messages)}, ensure_ascii=False))
    except (OSError, OverflowError, ValueError, ParseError, RecursionError, yaml.YAMLError) as error:
        print(json.dumps({"error": str(error)[:1500]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
