"""Stdio bridge between the local demo server and the project records."""

import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.project_store import NotFound, StoreError, open_store


def handle(store, action, request):
    if action == "resolve":
        return store.resolve_source(request["source"])
    if action == "list":
        return {"projects": store.list_projects()}
    if action == "artifacts":
        return {"project": store.project(request["project_id"]),
                "artifacts": store.list_artifacts(request["project_id"], request.get("kind"))}
    if action == "get":
        artifact = store.get_artifact(request["artifact_id"])
        return {**artifact, "revision_status": store.revision_status(artifact["id"])}
    if action == "save":
        return store.save_artifact(request["project_id"], request["kind"], request["payload"], producer=request["producer"],
                                   label=request.get("label"), inputs=request.get("inputs") or ())
    if action == "pin":
        return store.set_pinned(request["artifact_id"], request["pinned"])
    if action == "merge":
        return store.merge_projects(request["project_id"], request["into"])
    raise StoreError("操作を確認してください。")


def main():
    action = sys.argv[1]
    try:
        request = json.load(sys.stdin)
        with open_store() as store:
            result = handle(store, action, request)
        print(json.dumps({"result": result}, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
    except NotFound as error:
        print(json.dumps({"error": str(error), "status": 404}, ensure_ascii=False))
    except (StoreError, KeyError, TypeError) as error:
        message = str(error) if isinstance(error, StoreError) else "入力を確認してください。"
        print(json.dumps({"error": message, "status": 400}, ensure_ascii=False))
    except (OSError, sqlite3.Error, ValueError):
        # Database errors can carry local paths; keep them out of the browser.
        print(json.dumps({"error": "プロジェクトの記録を読み書きできませんでした。", "status": 503}, ensure_ascii=False))


if __name__ == "__main__":
    main()
