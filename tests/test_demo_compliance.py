"""Static compliance checks for shared demo standards."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
EXAMPLES = ROOT / "examples"
NAV_JS = EXAMPLES / "shared" / "demo-navigation.js"

# Uncommitted work-in-progress demos excluded from refactoring in this pass.
EXCLUDED_WIP_DEMOS = {
    "constraint-repair",
    "factory-staffing",
    "information-value-optimization",
    "test-optimization",
    "transaction-reconciliation",
    "warehouse-picking",
}

# Intentional non-download ObjectURL uses (Web Workers and inline link rendering).
ALLOWED_OBJECT_URL_FILES = {
    "examples/disaster-response/joint-solver.js",
    "examples/quality-decomposition/optimizer.js",
    "examples/incident-recovery/app.js",
}


def _registered_demo_ids() -> list[str]:
    # Load the module itself so the list matches what the browser renders.
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is needed to read the demo list")
    script = "process.stdout.write(JSON.stringify(require(process.argv[1]).demos.map(({ id }) => id)))"
    output = subprocess.run([node, "-e", script, str(NAV_JS)], capture_output=True, text=True, check=True).stdout
    return json.loads(output)


def _clean_demo_dirs() -> list[Path]:
    return [
        EXAMPLES / demo_id
        for demo_id in _registered_demo_ids()
        if demo_id not in EXCLUDED_WIP_DEMOS
    ]


def test_registered_demos_have_html_and_css() -> None:
    demo_ids = _registered_demo_ids()
    assert len(demo_ids) == len(set(demo_ids)), "Duplicate demo IDs in demo-navigation.js"
    for demo_id in demo_ids:
        demo_dir = EXAMPLES / demo_id
        assert (demo_dir / "index.html").is_file(), f"Missing index.html for {demo_id}"
        assert (demo_dir / "styles.css").is_file(), f"Missing styles.css for {demo_id}"


def test_clean_demos_load_shared_stylesheets_in_order() -> None:
    for demo_dir in _clean_demo_dirs():
        html = (demo_dir / "index.html").read_text(encoding="utf-8")
        links = re.findall(r'<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"', html)
        assert "../shared/demo-layout.css" in links, f"{demo_dir.name} missing demo-layout.css"
        assert "../shared/demo-components.css" in links, f"{demo_dir.name} missing demo-components.css"
        assert "styles.css" in links, f"{demo_dir.name} missing styles.css"
        i_layout = links.index("../shared/demo-layout.css")
        i_comp = links.index("../shared/demo-components.css")
        i_local = links.index("styles.css")
        assert i_layout < i_comp < i_local, f"{demo_dir.name} stylesheet order mismatch: {links}"


def test_clean_demos_do_not_duplicate_download_or_escape_helpers() -> None:
    for demo_dir in _clean_demo_dirs():
        for js_file in sorted(demo_dir.glob("*.js")):
            rel = js_file.relative_to(ROOT).as_posix()
            text = js_file.read_text(encoding="utf-8")
            if rel not in ALLOWED_OBJECT_URL_FILES:
                assert "URL.createObjectURL" not in text, f"{rel} should use KakudoDom.download"
            assert not re.search(
                r"\bfunction\s+escapeHtml\b|\bconst\s+(?:escaped|escapeHtml)\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>",
                text,
            ), f"{rel} should use KakudoTable.escapeHtml"
