"""Launch the shared demo server from a Kakudo checkout."""

from argparse import ArgumentParser, Namespace
from collections.abc import Iterator
from contextlib import contextmanager
import errno
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import platform
from shutil import copyfileobj, which
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import BadZipFile, ZipFile


NODE_VERSION = "24.23.0"
# https://nodejs.org/dist/v24.23.0/SHASUMS256.txt
NODE_CHECKSUMS = {
    "darwin-arm64": "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
    "darwin-x64": "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
    "linux-arm64": "bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd",
    "linux-x64": "87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a",
    "win-arm64": "aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348",
    "win-x64": "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772",
}


def configure(parser: ArgumentParser) -> None:
    parser.add_argument("--port", type=int, help="Override the local port (default: 4178)")


def _demo_script() -> Path:
    relative = Path("examples/fermi-estimation/serve.cjs")
    cwd = Path.cwd()
    checkout = Path(__file__).resolve().parents[2]
    for root in (checkout, cwd, *cwd.parents):
        if (root / "pyproject.toml").is_file() and (root / relative).is_file():
            return root / relative
    raise FileNotFoundError("デモのファイルが見つかりません。Kakudo リポジトリのルートで実行してください。")


@contextmanager
def _setup_lock(state: Path, demo: str) -> Iterator[None]:
    state.mkdir(parents=True, exist_ok=True)
    with (state / f"{demo}.lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            while True:
                lock.seek(0)
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
                    break
                except OSError as error:
                    if error.errno not in {errno.EACCES, errno.EDEADLK}:
                        raise
        else:
            import fcntl

            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield


def _node_target() -> str:
    machine = platform.machine().lower()
    arch = {"aarch64": "arm64", "amd64": "x64", "x86_64": "x64"}.get(machine, machine)
    system = "win" if sys.platform == "win32" else sys.platform
    return f"{system}-{arch}"


def _bundled_node_paths(state: Path) -> tuple[Path, Path]:
    runtime = state / f"node-v{NODE_VERSION}-{_node_target()}"
    windows = sys.platform == "win32"
    node = runtime / ("node.exe" if windows else "bin/node")
    npm = runtime / ("node_modules" if windows else "lib/node_modules") / "npm/bin/npm-cli.js"
    return node, npm


def _prepare_node(state: Path) -> tuple[Path, Path]:
    target = _node_target()
    checksum = NODE_CHECKSUMS.get(target)
    if checksum is None:
        raise ValueError(f"この環境（{target}）では Node.js 22.12 以上と npm を PATH に用意してください。")

    windows = sys.platform == "win32"
    bundled_node, bundled_npm = _bundled_node_paths(state)
    runtime = state / f"node-v{NODE_VERSION}-{target}"
    release = runtime.name
    archive_name = release + (".zip" if windows else ".tar.gz")
    if bundled_node.is_file() and bundled_npm.is_file():
        return bundled_node, bundled_npm

    print(f"Kakudo デモ用に Node.js {NODE_VERSION} と npm を取得しています。", flush=True)
    url = f"https://nodejs.org/dist/v{NODE_VERSION}/{archive_name}"
    with TemporaryDirectory(dir=state, prefix="node-download-") as temporary:
        staging = Path(temporary)
        archive = staging / archive_name
        with urlopen(url, timeout=30) as response, archive.open("wb") as output:
            copyfileobj(response, output)
        with archive.open("rb") as downloaded:
            if file_digest(downloaded, "sha256").hexdigest() != checksum:
                raise ValueError(f"Node.js のチェックサムが一致しません。{archive_name}")

        if windows:
            with ZipFile(archive) as package:
                package.extractall(staging)
        else:
            with tarfile.open(archive, "r:gz") as package:
                # Early Python 3.11 releases can extract the verified archive without a filter.
                if hasattr(tarfile, "data_filter"):
                    package.extractall(staging, filter="data")
                else:
                    package.extractall(staging)

        extracted = staging / release
        if not (extracted / bundled_node.relative_to(runtime)).is_file() or not (extracted / bundled_npm.relative_to(runtime)).is_file():
            raise ValueError(f"Node.js または npm が配布ファイルに含まれていません。{archive_name}")
        if runtime.exists():
            runtime.rename(staging / "previous")
        extracted.rename(runtime)
    return bundled_node, bundled_npm


def _installed_node_commands(state: Path | None) -> tuple[Path, list[str]] | None:
    node, npm = which("node"), which("npm")
    if node and npm:
        try:
            version = subprocess.check_output([node, "--version"], text=True, timeout=3).strip()
        except (OSError, subprocess.SubprocessError):
            pass
        else:
            major, minor, *_ = (version.removeprefix("v") + ".0").split(".")
            if major.isdecimal() and minor.isdecimal() and (int(major), int(minor)) >= (22, 12):
                return Path(node).absolute(), [npm]
    if state is not None:
        node_cache, npm_cache = _bundled_node_paths(state)
        if node_cache.is_file() and npm_cache.is_file():
            return node_cache, [str(node_cache), str(npm_cache)]
    return None


def _node_commands(state: Path) -> tuple[Path, list[str]]:
    installed = _installed_node_commands(state)
    if installed is not None:
        return installed
    bundled_node, bundled_npm = _prepare_node(state)
    return bundled_node, [str(bundled_node), str(bundled_npm)]


def _prepare_npm(npm: list[str], directory: Path, env: dict[str, str]) -> None:
    modules = directory / "node_modules"
    stamp = modules / ".kakudo-install"
    manifest = (directory / "package.json").read_bytes()
    package_lock = (directory / "package-lock.json").read_bytes()
    fingerprint = sha256(manifest + package_lock).hexdigest()
    package = json.loads(manifest)
    dependencies = set(package.get("dependencies", {})) | set(package.get("optionalDependencies", {}))
    if (stamp.is_file() and stamp.read_text(encoding="ascii") == fingerprint
            and all((modules / name / "package.json").is_file() for name in dependencies)):
        return

    stamp.unlink(missing_ok=True)
    print("Kakudo デモの npm 依存関係を準備しています。", flush=True)
    subprocess.run([*npm, "ci", "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund"],
                   cwd=directory, env=env, check=True)
    stamp.write_text(fingerprint, encoding="ascii")


def _prepare_browser_demo(npm: list[str], directory: Path, env: dict[str, str]) -> None:
    inputs = [directory / name for name in ("package.json", "package-lock.json", "vite.config.mjs", "tsconfig.json")]
    web = directory / "web"
    inputs.append(web / "index.html")
    inputs.extend(sorted(file for name in ("src", "public") for file in (web / name).rglob("*") if file.is_file()))
    fingerprint = sha256()
    for file in inputs:
        fingerprint.update(file.relative_to(directory).as_posix().encode() + b"\0")
        with file.open("rb") as source:
            fingerprint.update(file_digest(source, "sha256").digest())
    dist = directory / "dist"
    stamp = dist / ".kakudo-build"
    if (dist / "index.html").is_file() and stamp.is_file() and stamp.read_text(encoding="ascii") == fingerprint.hexdigest():
        return

    _prepare_npm(npm, directory, env)
    with TemporaryDirectory(dir=directory / "node_modules", prefix=".kakudo-build-") as temporary:
        target = Path(temporary) / "dist"
        subprocess.run([*npm, "run", "build", "--", "--outDir", str(target)], cwd=directory, env=env, check=True)
        (target / stamp.name).write_text(fingerprint.hexdigest(), encoding="ascii")
        if dist.exists():
            dist.rename(Path(temporary) / "previous")
        target.rename(dist)


def run(args: Namespace) -> int:
    try:
        if args.port is not None and not 1 <= args.port <= 65535:
            raise ValueError("--port に 1〜65535 の整数を指定してください。")
        script = _demo_script()
        root = script.parents[2]
        state = root / "local" / "demo-server"
        env = os.environ.copy()
        env["KAKUDO_DEMO_PYTHON"] = sys.executable
        if args.port is not None:
            env["FERMI_PORT"] = str(args.port)
        with _setup_lock(state, script.parent.name):
            node, npm = _node_commands(state)
            if node.is_relative_to(state):
                env["PATH"] = os.pathsep.join((str(node.parent), env.get("PATH") or os.defpath))
            _prepare_npm(npm, script.parent, env)
            _prepare_npm(npm, root / "src" / "kakudo" / "js", env)
            for demo, label in (("project-value", "プロジェクト価値評価"), ("tabular-prediction", "TabuLens")):
                directory = root / "examples" / demo
                if (directory / "package.json").is_file():
                    try:
                        _prepare_browser_demo(npm, directory, env)
                    except (OSError, subprocess.CalledProcessError, ValueError):
                        print(f"{label}の画面を準備できませんでした。デモの入口で準備手順を確認してください。",
                              file=sys.stderr)

        command = [str(node), str(script)]
        if os.name != "nt":
            os.chdir(root)
            os.execve(node, command, env)
        return subprocess.run(command, cwd=root, env=env).returncode
    except (OSError, ValueError, subprocess.CalledProcessError, tarfile.TarError, BadZipFile) as error:
        print(f"dev: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


def main() -> int:
    parser = ArgumentParser(prog="dev", description="Start the local browser demos.")
    configure(parser)
    return run(parser.parse_args())
