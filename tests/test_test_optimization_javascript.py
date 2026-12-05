"""Regression coverage for planning file-level Bun and Node.js test runs."""

from contextlib import contextmanager
from pathlib import Path
import json
import os
import shutil
import subprocess

import pytest

from kakudo.test_optimization import project as project_module
from kakudo.test_optimization.javascript import open_parser
from kakudo.test_optimization.planning import plan_project
from kakudo.test_optimization.reports import plan_markdown


pytestmark = pytest.mark.skipif(os.name != "posix", reason="The project scanner uses POSIX directory handles")


def put(root, name, text):
    file = root / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding="utf-8")
    return file


def git(root, *args):
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)


@pytest.fixture
def compiler():
    with open_parser(True) as parser:
        if parser is None:
            pytest.skip("Kakudo's TypeScript dependency is not installed")


def bun_project(root):
    put(root, "package.json", json.dumps({
        "name": "fixture",
        "type": "module",
        "packageManager": "bun@1.4.4",
        "exports": {".": "./src/index.ts", "./other": {"import": "./src/other.ts"}},
        "scripts": {"verify": "bun fmt --check src && bun test ./test"},
    }))
    put(root, "src/index.ts", "export { total } from './total.js';\n")
    put(root, "src/total.ts", "export function total(x: number) { return x * 2; }\n")
    put(root, "src/other.ts", "export const other = true;\n")
    put(root, "test/total.test.ts", """import { test, expect } from "bun:test";
import { total } from "fixture";
test.each([1, 2])("doubles %i", (x) => expect(total(x)).toBe(x * 2));
""")
    put(root, "test/other.test.ts", """import { test, expect } from "bun:test";
import { other } from "fixture/other";
test("other", () => expect(other).toBe(true));
""")
    git(root, "init", "-q")
    git(root, "add", ".")
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "-qm", "Fixture")
    return root


def test_bun_file_planning_follows_reexports_and_reuses_hashes(compiler, tmp_path):
    root = bun_project(tmp_path / "app")
    cache = tmp_path / "cache"
    original = plan_project(root, cache_dir=cache, mode="standard")
    assert original["selection"]["all_count"] == 2
    assert original["execution"]["commands"] == []
    changed = put(root, "src/total.ts", "export function total(x: number) { return x * 2 + 0; }\n")
    result = plan_project(root, cache_dir=cache)
    node = "test/total.test.ts"
    assert result["schema_version"] == "kakudo.test-plan.v1"
    assert result["execution"]["runners"] == [{"id": "bun", "label": "Bun", "count": 2, "unit": "test_file"}]
    assert result["selection"]["ordered_tests"] == [node]
    assert result["execution"]["commands"][0]["argv"] == ["bun", "test", "./" + node]
    assert result["tests"][node]["evidence"]["static_dependency"] == ["src/index.ts"]
    assert result["tests"][node]["evidence"]["transitive_dependency"] == ["src/total.ts"]
    assert result["tests"][node]["test_declarations"] == [{"name": "doubles %i", "line": 3, "parameterized": True}]
    assert result["changes"][0]["symbols"][0]["symbol"] == "total"
    assert result["changes"][0]["selected_links"][0]["transitive"]
    assert result["scan"]["javascript_parsed"] == 1
    assert result["scan"]["cache_hits"] == original["scan"]["analyzed_files"] - 1
    assert changed.read_text() == "export function total(x: number) { return x * 2 + 0; }\n"
    assert "bun test ./test/total.test.ts" in plan_markdown(result)
    assert plan_project(root, cache_dir=cache, mode="full")["execution"]["commands"][0]["argv"] == ["bun", "test", "./test"]


def test_node_file_plan_and_tsconfig_paths(compiler, tmp_path):
    root = tmp_path / "app"
    put(root, "package.json", '{"type":"module","scripts":{"test":"node --test"}}')
    put(root, "tsconfig.json", '{ // Alias only for static planning.\n "compilerOptions": {"paths": {"@app/*":["./src/*"]}},\n }\n')
    put(root, "src/math.ts", "export const value = 9;\n")
    put(root, "test/math.test.mjs", """import test from "node:test";
import { equal } from "node:assert/strict";
import { value } from "@app/math";
test("value", () => equal(value, 9));
""")
    result = plan_project(root, use_cache=False)
    assert result["execution"]["commands"][0]["argv"] == ["node", "--test", "./test/math.test.mjs"]
    assert result["tests"]["test/math.test.mjs"]["evidence"]["static_dependency"] == ["src/math.ts"]
    assert result["tests"]["test/math.test.mjs"]["evidence"]["unknown_dependency"] is False


def test_bun_metadata_fallback_and_existing_junit(monkeypatch, tmp_path):
    root = bun_project(tmp_path / "app")
    put(root, "bun.xml", """
        <testsuites name="bun test">
          <testsuite file="test/total.test.ts" time="0.25" failures="1">
            <testsuite file="test/total.test.ts" time="0.1">
              <testcase name="a" time="0.06"><failure /></testcase>
            </testsuite>
          </testsuite>
        </testsuites>""")

    @contextmanager
    def unavailable(_enabled):
        yield None

    monkeypatch.setattr(project_module, "open_parser", unavailable)
    result = plan_project(root, use_cache=False)
    assert result["execution"]["missing_javascript_parser"]
    assert result["selection"]["selected_count"] == 2
    test = result["tests"]["test/total.test.ts"]
    assert test["duration_source"] == "history"
    assert test["expected_seconds"] == 0.25
    assert test["history"]["latest_outcome"] == "failed"
    assert "unknown_dependency" in test["mandatory_reasons"]


@pytest.mark.skipif(shutil.which("bun") is None, reason="Bun is not installed")
def test_generated_bun_argv_runs_only_selected_fixture(compiler, tmp_path):
    root = bun_project(tmp_path / "app")
    put(root, "src/total.ts", "export function total(x: number) { return x + x; }\n")
    plan = plan_project(root, use_cache=False)
    command = plan["execution"]["commands"][0]["argv"]
    assert command == ["bun", "test", "./test/total.test.ts"]
    run = subprocess.run(command, cwd=root, capture_output=True, check=True, text=True)
    assert "2 pass" in run.stderr
    assert "0 fail" in run.stderr
    assert "other.test.ts" not in run.stderr


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is not installed")
def test_generated_node_argv_runs_small_fixture(compiler, tmp_path):
    root = tmp_path / "app"
    put(root, "src/math.mjs", "export const value = 9;\n")
    put(root, "test/math.test.mjs", """import { test } from "node:test";
import { equal } from "node:assert/strict";
import { value } from "../src/math.mjs";
test("value", () => equal(value, 9));
""")
    plan = plan_project(root, use_cache=False)
    command = plan["execution"]["commands"][0]["argv"]
    run = subprocess.run(command, cwd=root, capture_output=True, check=True, text=True)
    assert "pass 1" in run.stdout
