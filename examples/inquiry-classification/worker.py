"""Run the inquiry benchmark from raw texts and report live stage timings."""

import json
from pathlib import Path
import platform
import sys
from time import perf_counter
import unicodedata

import numpy as np

from kakudo.integration.retrieval import (
    DEFAULT_EMBEDDING_MODEL,
    _find_cached_snapshot,
    apply_ruri_prefix,
    levenshtein_similarity,
    ruri_encoder_files_ready,
)

DATASET = Path(__file__).with_name("dataset.json")
ANSWER_KEY = Path(__file__).with_name("answer-key.json")
CPU_THREADS = 4
METHODS = {"lexical", "ruri", "hybrid"}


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


def edit_scores(inquiries, references):
    return np.array([
        [levenshtein_similarity(inquiry, reference) for reference in references]
        for inquiry in inquiries
    ])


def nearest(scores, indices_by_class):
    # Keep the best reference for each category so the runner-up is a different category.
    best_refs = np.column_stack([
        indices[scores[:, indices].argmax(axis=1)]
        for indices in indices_by_class
    ])
    return np.take_along_axis(scores, best_refs, axis=1), best_refs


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


class HybridClassifier:
    """Predict from character TF-IDF and centered Ruri vectors with logistic regression."""

    def __init__(self, texts, vectors, labels):
        from scipy.sparse import csr_matrix, hstack
        from sklearn.feature_extraction.text import TfidfVectorizer
        from sklearn.linear_model import LogisticRegression
        from sklearn.preprocessing import normalize

        self.center = vectors.mean(axis=0)
        self.tfidf = TfidfVectorizer(
            analyzer="char", ngram_range=(2, 3),
            preprocessor=lambda text: unicodedata.normalize("NFKC", text).casefold(),
        )
        lexical = self.tfidf.fit_transform(texts)
        semantic = csr_matrix(normalize(vectors - self.center))
        self.model = LogisticRegression(C=3.0, max_iter=500)
        self.model.fit(hstack((lexical, semantic), format="csr"), labels)

    def predict(self, texts, vectors):
        from scipy.sparse import csr_matrix, hstack
        from sklearn.preprocessing import normalize

        lexical = self.tfidf.transform(texts)
        semantic = csr_matrix(normalize(vectors - self.center))
        scores = self.model.predict_proba(hstack((lexical, semantic), format="csr"))
        return scores, lexical, semantic

    def margins(self, lexical, semantic, ranking):
        split = lexical.shape[1]
        for index, (winner, runner_up) in enumerate(ranking):
            weights = self.model.coef_[winner] - self.model.coef_[runner_up]
            yield {
                "text": float((lexical[index] @ weights[:split])[0]),
                "vector": float((semantic[index] @ weights[split:])[0]),
                "intercept": float(self.model.intercept_[winner] - self.model.intercept_[runner_up]),
            }


def top_two(category_scores):
    return np.argsort(-category_scores, axis=1, kind="stable")[:, :2]


def describe_predictions(inquiries, references, labels, matches, vector_scores=None, margins=None):
    scores, chosen_refs, ranks = matches
    predictions = []
    for index, (winner, runner_up) in enumerate(ranks):
        inquiry = inquiries[index]
        reference_index = chosen_refs[index, winner]
        reference = references[reference_index]
        predictions.append({
            "id": inquiry["id"],
            "label": labels[winner],
            "reference": {"id": reference["id"], "text": reference["text"]},
            "character_similarity": levenshtein_similarity(inquiry["text"], reference["text"]),
            "cosine_similarity": None if vector_scores is None else float(vector_scores[index, reference_index]),
            "score": float(scores[index, winner]),
            "runner_up": {"label": labels[runner_up], "score": float(scores[index, runner_up])},
            **({"margin": margins[index]} if margins is not None else {}),
        })
    return predictions


def grade(predictions, labels):
    # Load the expected labels only after predictions and references have been fixed.
    answer_key = json.loads(ANSWER_KEY.read_text(encoding="utf-8"))
    if set(answer_key) != {prediction["id"] for prediction in predictions} or not set(answer_key.values()) <= set(labels):
        raise ValueError("採点用の正解データが問い合わせ一覧と一致しません。")
    for prediction in predictions:
        prediction["expected"] = answer_key[prediction["id"]]
    return sum(prediction["expected"] == prediction["label"] for prediction in predictions)


def classify(data, method):
    references = data["references"]
    inquiries = data["inquiries"]
    train_texts = [record["text"] for record in references]
    test_texts = [record["text"] for record in inquiries]
    train_labels = [record["label"] for record in references]
    labels = np.unique(train_labels).tolist()
    ids_by_class = [np.flatnonzero(np.array(train_labels) == label) for label in labels]
    stages = {}
    vector_scores = None
    margins = None
    model = None
    emit("start", id=method)

    if method == "lexical":
        matches = timed(stages, "lexical", lambda: rank_from_similarity(
            edit_scores(test_texts, train_texts), ids_by_class,
        ))
        classify_ms = stages["lexical"]
    else:
        dependencies = timed(stages, "ruri_import", ruri_dependencies)
        encoder, revision = timed(stages, "ruri_load", lambda: load_encoder(dependencies))
        train_vectors = timed(stages, "reference_embedding", lambda: embed(encoder, train_texts, "document"))
        test_vectors = timed(stages, "inquiry_embedding", lambda: embed(encoder, test_texts, "query"))
        model = {"name": DEFAULT_EMBEDDING_MODEL, "revision": revision, "device": platform.machine(),
                 "threads": CPU_THREADS, "dimensions": test_vectors.shape[1]}

        if method == "ruri":
            def match_vectors():
                similarities = cosine_matrix(test_vectors, train_vectors)
                return similarities, rank_from_similarity(similarities, ids_by_class)

            vector_scores, matches = timed(stages, "ruri_rank", match_vectors)
            classify_ms = stages["inquiry_embedding"] + stages["ruri_rank"]
        else:
            hybrid = timed(stages, "hybrid_fit", lambda: HybridClassifier(train_texts, train_vectors, train_labels))
            scores, lexical, semantic, ranking = timed(
                stages, "hybrid_predict", lambda: hybrid_prediction(hybrid, test_texts, test_vectors),
            )
            classify_ms = stages["inquiry_embedding"] + stages["hybrid_predict"]
            # Pick the closest example in the predicted category for the evidence view.
            vector_scores = cosine_matrix(test_vectors, train_vectors)
            _, best_refs = nearest(vector_scores, ids_by_class)
            matches = scores, best_refs, ranking
            margins = list(hybrid.margins(lexical, semantic, ranking))

    predictions = describe_predictions(inquiries, references, labels, matches, vector_scores, margins)
    correct = grade(predictions, labels)
    emit("result", id=method, correct=correct, count=len(inquiries), model=model, predictions=predictions,
         timings={"total_ms": sum(stages.values()), "classify_ms": classify_ms, "stages": stages})


def cosine_matrix(queries, references):
    return np.clip(queries @ references.T, -1, 1)


def rank_from_similarity(matrix, class_refs):
    scores, references = nearest(matrix, class_refs)
    return scores, references, top_two(scores)


def hybrid_prediction(classifier, texts, vectors):
    scores, lexical, semantic = classifier.predict(texts, vectors)
    return scores, lexical, semantic, top_two(scores)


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
