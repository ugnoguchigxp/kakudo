"""Run the inquiry benchmark from raw texts and report live stage timings."""

import json
from pathlib import Path
import platform
import sys
from time import perf_counter

import numpy as np

from kakudo.classification import METHODS, classify_inquiries
from kakudo.integration.retrieval import (
    DEFAULT_EMBEDDING_MODEL,
    _find_cached_snapshot,
    apply_ruri_prefix,
    ruri_encoder_files_ready,
)

DATASET = Path(__file__).with_name("dataset.json")
ANSWER_KEY = Path(__file__).with_name("answer-key.json")
CPU_THREADS = 4


def emit(kind, **payload):
    print(json.dumps({"type": kind, **payload}, ensure_ascii=False, allow_nan=False), flush=True)


def timed(timings, stage, task):
    emit("phase", id=stage)
    start = perf_counter()
    result = task()
    elapsed = (perf_counter() - start) * 1000
    timings[stage] = elapsed
    emit("timing", id=stage, milliseconds=elapsed)
    return result


def load_encoder(sentence_transformers):
    revision, snapshot = _find_cached_snapshot(DEFAULT_EMBEDDING_MODEL)
    if snapshot is None or not ruri_encoder_files_ready(snapshot):
        raise FileNotFoundError(f"{DEFAULT_EMBEDDING_MODEL} の必要なファイルがそろっていません。READMEのモデル取得手順を実行してください。")
    encoder = sentence_transformers.SentenceTransformer(
        str(snapshot), device="cpu", local_files_only=True, trust_remote_code=False,
        model_kwargs={"use_safetensors": True},
    )
    return encoder, revision


def ruri_dependencies():
    import sentence_transformers
    import torch

    torch.set_num_threads(CPU_THREADS)
    return sentence_transformers


def embed(encoder, texts, role):
    return encoder.encode(
        [apply_ruri_prefix(text, role=role, mode="sts") for text in texts],
        normalize_embeddings=True, batch_size=32, show_progress_bar=False,
    )


def grade(predictions, labels):
    # Load the expected labels only after predictions and references have been fixed.
    answer_key = json.loads(ANSWER_KEY.read_text(encoding="utf-8"))
    if set(answer_key) != {prediction["id"] for prediction in predictions} or not set(answer_key.values()) <= set(labels):
        raise ValueError("採点用の正解データが問い合わせ一覧と一致しません。")
    for prediction in predictions:
        prediction["expected"] = answer_key[prediction["id"]]
    return sum(prediction["expected"] == prediction["label"] for prediction in predictions)


def classify(data, method):
    stages = {}
    model = None
    embedder = None
    emit("start", id=method)
    if method != "lexical":
        dependencies = timed(stages, "ruri_import", ruri_dependencies)
        encoder, revision = timed(stages, "ruri_load", lambda: load_encoder(dependencies))
        model = {"name": DEFAULT_EMBEDDING_MODEL, "revision": revision, "device": platform.machine(), "threads": CPU_THREADS}

        def encode(texts, role):
            values = embed(encoder, texts, role)
            model["dimensions"] = values.shape[1]
            return values

        embedder = encode

    references = data["references"]
    inquiries = data["inquiries"]
    predictions = classify_inquiries(
        references, inquiries, method, embedder=embedder, run_stage=lambda stage, task: timed(stages, stage, task),
    )
    correct = grade(predictions, {row["label"] for row in references})
    rank_stage = {"lexical": "lexical", "ruri": "ruri_rank", "hybrid": "hybrid_predict"}[method]
    classify_ms = stages[rank_stage] + stages.get("inquiry_embedding", 0)
    emit("result", id=method, correct=correct, count=len(inquiries), model=model, predictions=predictions,
         timings={"total_ms": sum(stages.values()), "classify_ms": classify_ms, "stages": stages})


def compare_pair(data, payload):
    inquiry = next((row for row in data["inquiries"] if row["id"] == payload.get("inquiry")), None)
    reference = next((row for row in data["references"] if row["id"] == payload.get("reference")), None)
    if inquiry is None or reference is None:
        return {"error": "比較する問い合わせと教師例を確認してください。", "status": 404}
    start = perf_counter()
    encoder, _ = load_encoder(ruri_dependencies())
    a, b = embed(encoder, [inquiry["text"], reference["text"]], "query")
    return {"result": {
        "cosine_similarity": float(np.clip(a @ b, -1, 1)),
        "milliseconds": (perf_counter() - start) * 1000,
    }}


def report_error(action, message, status):
    if action == "pair":
        print(json.dumps({"error": message, "status": status}, ensure_ascii=False))
    else:
        emit("error", message=message)


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        data = json.loads(DATASET.read_text(encoding="utf-8"))
        if action in METHODS:
            classify(data, action)
        elif action == "pair":
            print(json.dumps(compare_pair(data, json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
        else:
            raise ValueError("方式は lexical、ruri、hybrid から選んでください。")
    except (ImportError, FileNotFoundError) as failure:
        report_error(action, str(failure) + " 準備手順はREADMEで確認できます。", 503)
        return 1
    except Exception as failure:
        print(f"{type(failure).__name__}: {failure}", file=sys.stderr)
        report_error(action, "処理を完了できませんでした。Pythonの実行ログを確認してください。", 502)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
