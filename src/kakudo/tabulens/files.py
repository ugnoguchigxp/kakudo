import json
from pathlib import Path
from tempfile import NamedTemporaryFile


def save_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with NamedTemporaryFile(dir=path.parent, delete=False) as file:
        staged = Path(file.name)
    try:
        with staged.open("w", encoding="utf-8") as file:
            json.dump(payload, file, ensure_ascii=False, allow_nan=False, default=str)
        staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)
