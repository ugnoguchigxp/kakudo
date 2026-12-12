"""Local file selection and stdio transport for workload analysis."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.workload.scan import inspect_project, inspect_zip, scan_project, stage_zip
from kakudo.workload.zip_project import ZipProjectError


def pick_path(zip_file=False):
    from tkinter import Tk, filedialog

    window = Tk()
    window.withdraw()
    try:
        if zip_file:
            return filedialog.askopenfilename(parent=window, title="Kakudoで解析するZIPを選択",
                                              filetypes=[("ZIP", "*.zip")]) or None
        return filedialog.askdirectory(parent=window, mustexist=True, title="Kakudoで解析するプロジェクトを選択") or None
    finally:
        window.destroy()


def emit(payload):
    print(json.dumps(payload, separators=(",", ":")), flush=True)


def main():
    command = sys.argv[1]
    try:
        if command in {"pick", "pick-zip"}:
            emit(pick_path(zip_file=command == "pick-zip"))
        elif command == "inspect":
            emit(inspect_project(json.load(sys.stdin)))
        elif command == "inspect-zip":
            body = json.load(sys.stdin)
            emit(inspect_zip(Path(body["archive"]), Path(body["staging"])))
        elif command == "scan":
            body = json.load(sys.stdin)
            project = body["project"]
            if "archive" in body:
                archive = Path(body["archive"])
                staging = Path(body["staging"])
                root = project["root"]  # Selected from the roots validated during import.
                digest, _ = stage_zip(archive, staging, body["sha256"])
                project = inspect_project(staging / root)
                project["name"] = body.get("name") or (archive.stem if root == "." else root)
                project["source_snapshot"] = {**body.get("snapshot", {"kind": "zip"}), "sha256": digest, "root": root}
            result = scan_project(project, body["source"], extra_sources=body.get("extra_sources", []),
                                  progress=lambda **values: emit({"progress": values}),
                                  checkpoint=lambda result: emit({"checkpoint": result}))
            emit({"result": result})
    except ZipProjectError as error:
        emit({"error": str(error)})
    except Exception:
        # Syntax errors and filesystem failures may contain source text or absolute paths.
        sys.exit(1)


if __name__ == "__main__":
    main()
