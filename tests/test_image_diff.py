import base64
from pathlib import Path

import pytest

pytest.importorskip("cv2")

from kakudo.image_diff import engine  # noqa: E402

SAMPLES = Path(__file__).resolve().parents[1] / "examples" / "image-diff"


def _url(name: str) -> str:
    return "data:image/png;base64," + base64.b64encode((SAMPLES / name).read_bytes()).decode()


def _diff(aligned: dict, **options) -> dict:
    settings = {"thresh": 14, "blur": 1.5, "min_area": 55, "tol": 2, "thick": 3, "dilate": 6} | options
    return engine.find_differences(aligned["aligned"], aligned["base"], **settings)


def test_retouch_recovers_scale_and_finds_face_edits():
    aligned = engine.align_pair(_url("sample-retouch-a.png"), _url("sample-retouch-b.png"))
    assert aligned["scale"] == pytest.approx(0.75, abs=0.02)
    assert abs(aligned["rotation"]) == pytest.approx(0.0, abs=0.3)
    assert not aligned["low_confidence"]
    boxes = _diff(aligned, thresh=8, blur=1.5, min_area=90, tol=1, thick=3, dilate=6)["boxes"]
    assert 3 <= len(boxes) <= 10


def test_drawing_recovers_scale_and_rotation_and_finds_edits():
    aligned = engine.align_pair(_url("sample-drawing-a.png"), _url("sample-drawing-b.png"))
    assert aligned["scale"] == pytest.approx(0.8, abs=0.02)
    assert abs(aligned["rotation"]) == pytest.approx(2.0, abs=0.3)
    assert not aligned["low_confidence"]
    boxes = _diff(aligned, thresh=22, blur=1.0, min_area=30, tol=2, thick=1, dilate=4)["boxes"]
    assert 5 <= len(boxes) <= 10


def test_spot_the_difference_and_identical_images():
    aligned = engine.align_pair(_url("sample-spot-a.png"), _url("sample-spot-b.png"))
    assert aligned["scale"] == pytest.approx(0.9, abs=0.02)
    assert abs(aligned["rotation"]) == pytest.approx(1.5, abs=0.3)
    assert not aligned["low_confidence"]
    boxes = _diff(aligned)["boxes"]
    assert 5 <= len(boxes) <= 10
    same = engine.align_pair(_url("sample-spot-a.png"), _url("sample-spot-a.png"))
    assert _diff(same, blur=0)["boxes"] == []


def test_rejects_non_image_and_unknown_model():
    with pytest.raises(ValueError):
        engine.align_pair("data:text/plain;base64,AAAA", _url("sample-spot-a.png"))
    with pytest.raises(ValueError):
        engine.align_pair(_url("sample-spot-a.png"), _url("sample-spot-b.png"), "bogus")
