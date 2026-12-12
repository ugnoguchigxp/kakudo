"""Handle one TabuLens API request in the Python worker without a listener."""

import asyncio
from base64 import b64decode, b64encode
import csv
import json
import os
from pathlib import Path
import signal
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))


async def handle(request):
    import httpx

    from kakudo.project_store import MAX_PAYLOAD_BYTES
    from kakudo.tabulens.api import create_app

    if request["path"].partition("?")[0] == "/api/workbooks/record-case-comparison":
        csv.field_size_limit(MAX_PAYLOAD_BYTES)
        if os.name != "nt":
            asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)

    app = create_app(ROOT / "examples" / "workflow-delay" / "prediction-approval.csv")
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://kakudo.local") as client:
        response = await client.request(request["method"], request["path"],
                                        content=b64decode(request["body"]), headers=request["headers"])

    content = response.content
    if len(content) > MAX_PAYLOAD_BYTES:
        return {"error": "TabuLens の結果が 64 MiB を超えました。対象のデータを絞ってください。", "status": 413}
    if response.status_code >= 500:
        return {"error": "TabuLens で処理を完了できませんでした。表と設定を確認してください。",
                "status": response.status_code}
    headers = {name: response.headers[name] for name in ("content-type", "content-disposition")
               if name in response.headers}
    return {"result": {"status": response.status_code, "headers": headers, "body": b64encode(content).decode("ascii")}}


if __name__ == "__main__":
    try:
        result = asyncio.run(handle(json.load(sys.stdin.buffer)))
    except ModuleNotFoundError:
        result = {"error": "TabuLens を使うには Kakudo の追加機能 prediction が必要です。", "status": 503}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8"))
