"""`kakudo projects`: inspect and maintain the local project records."""

import json
from pathlib import Path
import sqlite3
import sys

from kakudo.project_store import KINDS, MAX_PAYLOAD_BYTES, StoreError, open_store

KIND_LABELS = {
    "workload_scan": "負荷推定のスキャン", "workload_profile": "Workload Profile", "slo_evaluation": "SLO評価",
    "cloud_sizing": "クラウドサイジング", "test_plan": "テスト計画",
    "project_value_evaluation": "プロジェクト価値評価", "project_value_improvements": "改善案",
}


def configure(parser):
    parser.add_argument("--store", type=Path, help="Records file (default: $KAKUDO_DATA_DIR or XDG data directory)")
    actions = parser.add_subparsers(dest="action", required=True)
    listing = actions.add_parser("list", help="List projects and their latest results")
    listing.add_argument("--all", action="store_true", help="Include projects without saved results")
    listing.add_argument("--format", choices=("text", "json"), default="text")
    show = actions.add_parser("show", help="Show the results of a project and their inputs")
    show.add_argument("project")
    show.add_argument("--format", choices=("text", "json"), default="text")
    export = actions.add_parser("export", help="Write a saved result as its contract JSON")
    export.add_argument("artifact")
    export.add_argument("-o", "--output", type=Path)
    imported = actions.add_parser("import", help="Validate and save a contract JSON file")
    imported.add_argument("file", type=Path)
    target = imported.add_mutually_exclusive_group(required=True)
    target.add_argument("--project", help="Existing project ID")
    target.add_argument("--name", help="Create a project with this name")
    imported.add_argument("--kind", choices=sorted(KINDS))
    imported.add_argument("--label")
    for name in ("pin", "unpin"):
        actions.add_parser(name, help=f"{name.capitalize()} a saved result").add_argument("artifact")
    rename = actions.add_parser("rename", help="Rename a project")
    rename.add_argument("project")
    rename.add_argument("name")
    merge = actions.add_parser("merge", help="Move the sources and results of a project into another")
    merge.add_argument("source")
    merge.add_argument("into")
    forget = actions.add_parser("forget", help="Delete a project and its results")
    forget.add_argument("project")
    forget.add_argument("--yes", action="store_true", help="Confirm the deletion")


def infer_kind(payload):
    version = payload.get("schema_version") if isinstance(payload, dict) else None
    if version in KINDS["workload_profile"]:
        return "workload_scan" if payload.get("estimate_status") == "analysis_only" else "workload_profile"
    for kind, expected in KINDS.items():
        if version in expected:
            return kind
    raise StoreError("schema_version から成果物の種類を判定できません。--kind を指定してください。")


def describe(meta):
    summary = meta["summary"]
    title = meta["label"] or summary.get("name") or summary.get("profile_name") or ""
    pin = " [ピン留め]" if meta["pinned"] else ""
    revision = f" {meta['source_revision'][:16]}" if meta["source_revision"] else ""
    return f"{meta['id'][:8]}  {meta['created_at'][:19]}  {KIND_LABELS[meta['kind']]}  {title}{revision}{pin}"


def emit(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def run(args):
    try:
        with open_store(args.store) as store:
            return _run(store, args)
    except StoreError as error:
        print(f"projects: {error}", file=sys.stderr)
        return 1
    except (OSError, sqlite3.Error, json.JSONDecodeError, UnicodeDecodeError) as error:
        print(f"projects: {error}", file=sys.stderr)
        return 1


def _run(store, args):
    action = args.action
    if action == "list":
        projects = store.list_projects(include_empty=args.all)
        if args.format == "json":
            emit({"projects": projects})
            return 0
        if not projects:
            print("記録されたプロジェクトはありません。")
        for project in projects:
            print(f"{project['id'][:8]}  {project['name']}")
            for source in project["sources"]:
                print(f"    ソース  {source['kind']}  {source['display']}")
            for meta in project["latest"].values():
                print(f"    最新    {describe(meta)}")
        return 0
    if action == "show":
        project = store.project(store.find_project(args.project))
        artifacts = store.list_artifacts(project["id"], limit=500)
        if args.format == "json":
            emit({**project, "artifacts": artifacts})
            return 0
        print(f"{project['name']}  ({project['id']})")
        for source in project["sources"]:
            print(f"  ソース  {source['kind']}  {source['display']}")
        for meta in artifacts:
            print(f"  {describe(meta)}")
            for input_id in meta["inputs"]:
                print(f"      ← {input_id[:8]}")
        return 0
    if action == "export":
        payload = store.get_artifact(store.find_artifact(args.artifact))["payload"]
        text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        if args.output:
            args.output.write_text(text, encoding="utf-8")
        else:
            sys.stdout.write(text)
        return 0
    if action == "import":
        if args.file.stat().st_size > MAX_PAYLOAD_BYTES:
            raise StoreError("取り込むファイルは 64 MiB 以下にしてください。")
        try:
            text = args.file.read_text(encoding="utf-8")
        except UnicodeDecodeError as error:
            raise StoreError("取り込むファイルは UTF-8 の JSON にしてください。") from error
        payload = json.loads(text)
        kind = args.kind or infer_kind(payload)
        # With --name the project is created inside the save, so a refused file leaves no empty project.
        project_id = store.find_project(args.project) if args.project else None
        meta = store.save_artifact(project_id, kind, payload, producer="cli", label=args.label,
                                   new_project_name=args.name)
        print(("同じ内容の成果物があります: " if meta["duplicate"] else "取り込みました: ") + describe(meta))
        return 0
    if action in ("pin", "unpin"):
        print(describe(store.set_pinned(store.find_artifact(args.artifact), action == "pin")))
        return 0
    if action == "rename":
        project = store.rename_project(store.find_project(args.project), args.name)
        print(f"{project['id'][:8]}  {project['name']}")
        return 0
    if action == "merge":
        project = store.merge_projects(store.find_project(args.source), store.find_project(args.into))
        print(f"{project['name']} に統合しました。")
        return 0
    if action == "forget":
        project_id = store.find_project(args.project)
        if not args.yes:
            raise StoreError("削除するには --yes を指定してください。")
        store.forget_project(project_id)
        print("プロジェクトと成果物を削除しました。")
        return 0
    raise StoreError("操作を確認してください。")
