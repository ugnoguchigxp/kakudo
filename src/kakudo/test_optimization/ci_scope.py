"""Identify test steps declared in local GitHub Actions workflows, without running them."""

import os
from pathlib import PurePosixPath
import re
import shlex

import yaml

from kakudo.project_files import SECRET_NAME, directory, read_file
from .javascript import safe_relative


WORKFLOWS = PurePosixPath(".github/workflows")
MAX_WORKFLOW_BYTES = 256 * 1024
_INVOCATIONS = (
    (("python", "-m", "pytest"), "pytest", "pytest"),
    (("python3", "-m", "pytest"), "pytest", "pytest"),
    (("pytest",), "pytest", "pytest"),
    (("node", "--test"), "node", "node --test"),
    (("bun", "test"), "bun", "bun test"),
    (("npm", "test"), "npm", "npm test"),
    (("npm", "run", "test"), "npm", "npm run test"),
    (("pnpm", "test"), "pnpm", "pnpm test"),
    (("yarn", "test"), "yarn", "yarn test"),
    (("npx", "playwright", "test"), "playwright", "npx playwright test"),
    (("playwright", "test"), "playwright", "playwright test"),
    (("python", "-m", "unittest"), "unittest", "python -m unittest"),
    (("go", "test"), "go", "go test"),
    (("cargo", "test"), "cargo", "cargo test"),
    (("dotnet", "test"), "dotnet", "dotnet test"),
    (("./gradlew", "test"), "gradle", "./gradlew test"),
    (("mvn", "test"), "maven", "mvn test"),
)


def _shell_commands(run):
    operators = ";&|()<>"
    commands = []
    simple = True
    for line in run.splitlines():
        lexer = shlex.shlex(line, posix=True, punctuation_chars=operators)
        lexer.whitespace_split = True
        try:
            words = list(lexer)
        except ValueError:
            simple = False
            continue
        part = []
        for word in words:
            if word and all(char in operators for char in word):
                if part:
                    commands.append(part)
                    part = []
                simple = False
            else:
                part.append(word)
        if part:
            commands.append(part)
    return commands, simple and len(commands) == 1


def _test_invocation(words):
    scoped = bool(words and re.match(r"[A-Za-z_][A-Za-z0-9_]*=", words[0]))
    while words and re.match(r"[A-Za-z_][A-Za-z0-9_]*=", words[0]):
        words.pop(0)
    if words[:2] == ["uv", "run"]:
        words = words[2:]
        while words:
            if words[0] in {"--locked", "--frozen", "--no-sync", "--"}:
                words.pop(0)
            elif len(words) > 1 and words[0] in {"--project", "--directory", "--extra", "--python", "--group"}:
                del words[:2]
                scoped = True
            else:
                break
    for prefix, runner, label in _INVOCATIONS:
        if tuple(words[:len(prefix)]) == prefix:
            return runner, label, not scoped and len(words) == len(prefix)
    return None


def _defaults(value):
    if isinstance(value, dict) and isinstance(run := value.get("run"), dict):
        return run.get("working-directory")
    return None


def workflow_paths(root):
    with directory(root, WORKFLOWS.parts) as folder:
        return sorted(WORKFLOWS / name for name in os.listdir(folder)
                      if PurePosixPath(name).suffix in {".yaml", ".yml"} and not SECRET_NAME.search(name))


def read_ci_scope(root, device):
    try:
        paths = workflow_paths(root)
    except FileNotFoundError:
        return {"status": "absent", "steps": []}
    except OSError:
        return {"status": "incomplete", "steps": []}

    steps = []
    complete = True
    for filename in paths:
        try:
            reason, raw = read_file(root, filename, device, MAX_WORKFLOW_BYTES, max_file_bytes=MAX_WORKFLOW_BYTES)
            workflow = yaml.safe_load(raw) if reason is None else None
        except (OSError, yaml.YAMLError, UnicodeError, RecursionError):
            workflow = None
        if not isinstance(workflow, dict) or not isinstance(jobs := workflow.get("jobs"), dict):
            complete = False
            continue
        for job, definition in jobs.items():
            if not isinstance(definition, dict) or not isinstance(job_steps := definition.get("steps"), list):
                complete = False
                continue
            directory_at_job = _defaults(definition.get("defaults")) or _defaults(workflow.get("defaults"))
            for index, step in enumerate(job_steps, 1):
                if not isinstance(step, dict) or not isinstance(run := step.get("run"), str):
                    continue
                working_dir = step.get("working-directory", directory_at_job) or "."
                commands, single_command = _shell_commands(run)
                # Statements in a shared shell can change its working directory, environment or collection.
                cwd = safe_relative(working_dir)
                if cwd and any(char in cwd for char in "$*?[]"):
                    cwd = None
                strategy = definition.get("strategy")
                matrix = isinstance(strategy, dict) and bool(strategy.get("matrix"))
                conditions = [item.get("if") for item in (definition, step) if item.get("if") is not None]
                simple = single_command and cwd is not None and not matrix and not conditions and not any(
                    item.get("env") for item in (workflow, definition, step)
                )
                for words in commands:
                    invocation = _test_invocation(list(words))
                    if invocation is None:
                        continue
                    runner, command, default_scope = invocation
                    steps.append({"workflow": filename.as_posix(), "job": str(job), "step": index,
                                  "runner": runner, "command": command, "argv": words, "cwd": cwd,
                                  "working_directory": working_dir if isinstance(working_dir, str) else None,
                                  "conditions": [str(condition) for condition in conditions], "matrix": matrix,
                                  "comparable": bool(simple and default_scope),
                                  "root_collection": bool(simple and default_scope and cwd == ".")})
    return {"status": "inspected" if complete else "incomplete", "steps": steps}


def compare_ci_scope(ci, targets):
    scopes = {(target["cwd"], target["runner"]): target for target in targets}
    steps = []
    for step in ci["steps"]:
        target = scopes.get((step["cwd"], step["runner"]))
        comparable = step["comparable"] and target is not None and not target["explicit_paths"]
        scope = target["scope"] if comparable and target is not None else "needs_review"
        steps.append({**step, "scope": scope, "collection_in_plan": scope == "full",
                      "needs_confirmation": scope == "needs_review"})
    return {**ci, "steps": steps}
