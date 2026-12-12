"""Run Codex with bounded input and structured output in an empty directory."""

import asyncio
import json
import os
from pathlib import Path
import re
from shutil import which
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

from .contracts import Judge, JudgeSelection
from .service import JudgeError


MAX_EVENT_BYTES = 1024 * 1024
MAX_RESULT_BYTES = 1024 * 1024
DEFAULT_DEADLINE = 240


def _executable():
    executable = which(os.environ.get("KAKUDO_PROJECT_VALUE_CODEX") or "codex")
    return os.path.abspath(executable) if executable else None


def _default_model(executable):
    try:
        with TemporaryDirectory(prefix="kakudo-codex-catalog-") as directory:
            result = subprocess.run([executable, "debug", "models"], cwd=directory, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, timeout=8, check=True)
        catalog = json.loads(result.stdout)
        available = [item for item in catalog["models"] if item.get("visibility") == "list"]
        for item in sorted(available, key=lambda model: model.get("priority", 1000)):
            name = item.get("slug")
            if isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", name):
                return name
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return None
    return None


def select_judge(selection: JudgeSelection) -> Judge:
    executable = _executable()
    if not executable:
        raise JudgeError("Codex CLI が見つかりません。設定で接続を確認してください。")
    model = selection.model or _default_model(executable)
    if not model:
        raise JudgeError("利用可能なモデルを確認できませんでした。設定で使えるモデル名を指定してください。")
    return Judge(model=model, mode=selection.mode)


def status():
    executable = _executable()
    installed, authenticated, version = executable is not None, False, None
    if executable:
        try:
            result = subprocess.run([executable, "--version"], capture_output=True, timeout=4, check=False)
            if result.returncode == 0:
                version = re.search(rb"\b\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9]+)*\b", result.stdout)
            login = subprocess.run([executable, "login", "status"], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=6, check=False)
            authenticated = login.returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            pass
    return {"installed": installed, "authenticated": authenticated,
            "version": version.group().decode("ascii") if version else None,
            "default_model": _default_model(executable) if authenticated else None}


def _command(executable, judge, schema_path, result_path, instructions):
    context = ("-c", "developer_instructions=" + json.dumps(instructions, ensure_ascii=False)) if instructions else ()
    return (
        executable, "exec", "--json", "--output-schema", str(schema_path), "--output-last-message", str(result_path),
        "--model", judge.model, "--sandbox", "read-only", "--ignore-user-config", "--skip-git-repo-check",
        "--ephemeral", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "hooks",
        "--disable", "plugins", "-c", 'web_search="disabled"', "-c", 'approval_policy="never"', *context, "-",
    )


async def _run(command, directory, prompt, deadline, progress):
    try:
        process = await asyncio.create_subprocess_exec(*command, cwd=directory, stdin=asyncio.subprocess.PIPE,
                                                       stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                                                       limit=MAX_EVENT_BYTES)
    except OSError as error:
        raise JudgeError("Codex CLI を実行できませんでした。設定の接続状態を確認してください。") from error
    assert process.stdin is not None and process.stdout is not None  # both streams were requested as PIPE
    completed = False
    failure = None
    try:
        async with asyncio.timeout(deadline):
            process.stdin.write(prompt.encode("utf-8"))
            await process.stdin.drain()
            process.stdin.close()
            async for line in process.stdout:
                event = json.loads(line)
                if not isinstance(event, dict):
                    raise ValueError("Invalid Codex event")
                match event.get("type"):
                    case "turn.started":
                        progress("Codex が資料を評価しています。")
                    case "turn.completed":
                        completed = True
                        progress("Codex の応答を検証しています。")
                    case "turn.failed" | "error":
                        failure = _error_code(event)
            if await process.wait() != 0 or not completed:
                if failure == "model_not_found":
                    raise JudgeError("選択したモデルをこのアカウントで利用できません。設定でモデルを変更してください。")
                raise JudgeError("Codex の実行を完了できませんでした。認証状態と指定モデルを確認してください。")
    except TimeoutError as error:
        raise JudgeError("Codex の応答が時間内に完了しませんでした。もう一度実行してください。") from error
    except JudgeError:
        raise
    except (BrokenPipeError, ConnectionResetError, ValueError) as error:
        raise JudgeError("Codex の実行結果を読み取れませんでした。") from error
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.communicate()


def _error_code(event):
    detail = event.get("error") or event
    if not isinstance(detail, dict):
        return None
    message = detail.get("message")
    if isinstance(message, str):
        try:
            parsed = json.loads(message)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
                return parsed["error"].get("code")
        except ValueError:
            pass
    return detail.get("code")


class CodexRunner:
    def __init__(self, deadline=DEFAULT_DEADLINE):
        self.ends_at = monotonic() + deadline

    async def __call__(self, prompt, output, judge, progress, *, instructions=None):
        executable = _executable()
        if not executable:
            raise JudgeError("Codex CLI が見つかりません。設定で接続を確認してください。")
        with TemporaryDirectory(prefix="kakudo-project-value-") as directory:
            schema_path = Path(directory) / "schema.json"
            result_path = Path(directory) / "result.json"
            schema_path.write_text(json.dumps(output.model_json_schema(), ensure_ascii=False), encoding="utf-8")
            remaining = self.ends_at - monotonic()
            if remaining <= 0:
                raise JudgeError("Codex の応答が時間内に完了しませんでした。もう一度実行してください。")
            await _run(_command(executable, judge, schema_path, result_path, instructions),
                       directory, prompt, remaining, progress)
            try:
                with result_path.open("rb") as file:
                    raw = file.read(MAX_RESULT_BYTES + 1)
                if len(raw) > MAX_RESULT_BYTES:
                    raise ValueError("Result exceeds the output limit")
                return output.model_validate_json(raw)
            except (OSError, ValueError) as error:
                raise JudgeError("評価の応答が契約 JSON と一致しません。もう一度実行してください。") from error
