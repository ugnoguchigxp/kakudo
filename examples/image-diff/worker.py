"""Align two images and find their differences for the browser demo."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))


def _number(request: dict, key: str, low: float, high: float) -> float:
    value = request.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise ValueError(f"{key} は {low} 以上 {high} 以下の数値で指定してください。")
    return float(value)


def run(action: str, request: dict) -> dict:
    try:
        from kakudo.image_diff import engine
    except ImportError as error:
        raise ValueError("画像の比較には OpenCV が必要です。`uv sync --extra image-diff` を実行してください。") from error
    if action == "align":
        return engine.align_pair(request.get("a"), request.get("b"), request.get("model", "similarity"))
    if action == "diff":
        return engine.find_differences(
            request.get("aligned"), request.get("base"),
            thresh=_number(request, "thresh", 2, 80), blur=_number(request, "blur", 0, 6),
            min_area=int(_number(request, "min_area", 1, 100_000)), tol=int(_number(request, "tol", 0, 8)),
            thick=int(_number(request, "thick", 1, 15)), dilate=int(_number(request, "dilate", 0, 15)),
        )
    raise ValueError("未対応の操作です。")


def main() -> None:
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise ValueError("JSONオブジェクトを指定してください。")
        response = {"result": run(sys.argv[1] if len(sys.argv) > 1 else "", request)}
    except ValueError as error:
        response = {"error": str(error), "status": 422}
    json.dump(response, sys.stdout, allow_nan=False)


if __name__ == "__main__":
    main()
