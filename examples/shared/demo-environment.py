"""Bridge the Python diagnostics to the browser demo router."""

import json

from kakudo.doctor import diagnose


if __name__ == "__main__":
    print(json.dumps({"result": diagnose()}, ensure_ascii=False))
