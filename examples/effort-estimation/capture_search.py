"""Capture a replayable Ruri retrieval snapshot for the eight synthetic scenarios."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

from kakudo.effort.intake import prepare
from kakudo.effort.search import RuriProvider, hybrid_search

DEMO = Path(__file__).resolve().parent
ROOT = DEMO.parents[1]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-download", action="store_true")
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--output", type=Path, default=DEMO / "retrieval-data.js")
    args = parser.parse_args()
    script = """
      const { projects } = require('./scenarios.js');
      const { records } = require('./history.js');
      const { queries } = require('../../src/kakudo/js/effort/wbs.js');
      const ledger = require('./ledger-data.js');
      const unique = projects.flatMap(project => {
        const byStage = new Map();
        for (const query of queries(project, ledger)) {
          const group = query.stage ?? 'project';
          if (!byStage.has(group)) byStage.set(group, { ...query, id: project.id + '/' + group, queryId: group });
        }
        return [...byStage.values()];
      });
      process.stdout.write(JSON.stringify({ queries: unique, records }));
    """
    source = json.loads(subprocess.check_output(["node", "-e", script], cwd=DEMO))
    provider = RuriProvider(local_files_only=not args.allow_download, cache_dir=args.cache)
    encoder_config = provider.encoder[0].auto_model.config
    provider.model_revision = getattr(encoder_config, "_commit_hash", None) or provider.model_revision
    provider.reranker_revision = getattr(provider.reranker.model.config, "_commit_hash", None) or provider.reranker_revision
    data = hybrid_search(source["queries"], source["records"], provider, limit=4)
    data["status"]["mode"] = "snapshot"
    for key in ("queries", "records"):
        payload = json.dumps(source[key], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        data["status"][key + "_sha256"] = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    sample = ROOT / "examples" / "order-shipping"
    data["integration"] = prepare(requirements=[], openapi=[sample / "orders.openapi.yaml"], design=sample / "design.json")
    content = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    args.output.write_text(
        "// Authentically scored by capture_search.py. Input history is synthetic.\n"
        f"const effortRetrieval = {content};\n"
        'if (typeof module === "object" && module.exports) module.exports = effortRetrieval;\n'
        'else globalThis.effortRetrieval = effortRetrieval;\n',
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
