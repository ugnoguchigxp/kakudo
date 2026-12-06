from hashlib import sha256
from io import BytesIO
import tarfile
from types import SimpleNamespace
from zipfile import ZipFile

import pytest

from kakudo import demo_server


@pytest.mark.parametrize(
    ("system", "machine", "target", "node_file", "npm_file"),
    [
        ("darwin", "arm64", "darwin-arm64", "bin/node", "lib/node_modules/npm/bin/npm-cli.js"),
        ("win32", "AMD64", "win-x64", "node.exe", "node_modules/npm/bin/npm-cli.js"),
    ],
)
def test_node_download_verifies_and_reuses_the_runtime(tmp_path, monkeypatch, system, machine, target, node_file, npm_file):
    release = f"node-v{demo_server.NODE_VERSION}-{target}"
    files = {f"{release}/{node_file}": b"node", f"{release}/{npm_file}": b"npm"}
    archive = BytesIO()
    if system == "win32":
        suffix = ".zip"
        with ZipFile(archive, "w") as package:
            for path, content in files.items():
                package.writestr(path, content)
    else:
        suffix = ".tar.gz"
        with tarfile.open(fileobj=archive, mode="w:gz") as package:
            for path, content in files.items():
                info = tarfile.TarInfo(path)
                info.size = len(content)
                package.addfile(info, BytesIO(content))

    data = archive.getvalue()
    expected_url = f"https://nodejs.org/dist/v{demo_server.NODE_VERSION}/{release}{suffix}"
    requests = []

    def download(url, *, timeout):
        requests.append(url)
        return BytesIO(b"incomplete download" if len(requests) == 1 else data)

    monkeypatch.setattr(demo_server, "sys", SimpleNamespace(platform=system))
    monkeypatch.setattr(demo_server, "platform", SimpleNamespace(machine=lambda: machine))
    monkeypatch.setattr(demo_server, "NODE_CHECKSUMS", {target: sha256(data).hexdigest()})
    monkeypatch.setattr(demo_server, "urlopen", download)

    with pytest.raises(ValueError, match="チェックサム"):
        demo_server._prepare_node(tmp_path)
    assert not list(tmp_path.iterdir())

    node, npm = demo_server._prepare_node(tmp_path)
    assert node.read_bytes() == b"node"
    assert npm.read_bytes() == b"npm"
    assert demo_server._prepare_node(tmp_path) == (node, npm)
    assert requests == [expected_url, expected_url]

    npm.unlink()
    assert demo_server._prepare_node(tmp_path) == (node, npm)
    assert npm.read_bytes() == b"npm"
    assert requests == [expected_url, expected_url, expected_url]
