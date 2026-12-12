"""Classify inquiries against caller-provided reference texts and embeddings."""

import unicodedata

import numpy as np

from .integration.retrieval import levenshtein_similarity

METHODS = frozenset({"lexical", "ruri", "hybrid"})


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
        coefficients = np.asarray(self.model.coef_)
        intercepts = np.asarray(self.model.intercept_)
        for index, (winner, runner_up) in enumerate(ranking):
            if len(self.model.classes_) == 2:
                direction = 1 if winner == 1 else -1
                weights = direction * coefficients[0]
                intercept = direction * intercepts[0]
            else:
                weights = coefficients[winner] - coefficients[runner_up]
                intercept = intercepts[winner] - intercepts[runner_up]
            yield {
                "text": float((lexical[index] @ weights[:split])[0]),
                "vector": float((semantic[index] @ weights[split:])[0]),
                "intercept": float(intercept),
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


def cosine_matrix(queries, references):
    return np.clip(queries @ references.T, -1, 1)


def rank_from_similarity(matrix, class_refs):
    scores, references = nearest(matrix, class_refs)
    return scores, references, top_two(scores)


def hybrid_prediction(classifier, texts, vectors):
    scores, lexical, semantic = classifier.predict(texts, vectors)
    return scores, lexical, semantic, top_two(scores)


def _run_stage(_stage, task):
    return task()


def classify_inquiries(references, inquiries, method="lexical", *, embedder=None, run_stage=_run_stage):
    """Classify records with text and ID, using labeled references from at least two categories.

    An optional embedder receives a list of texts and the role "document" or "query".
    It returns a matrix of normalized embeddings. A stage callback can measure or report
    progress around a calculation by calling the supplied task once and returning its result.
    """
    if method not in METHODS:
        raise ValueError("方式は lexical、ruri、hybrid から選んでください。")
    train_texts = [record["text"] for record in references]
    train_labels = [record["label"] for record in references]
    labels = np.unique(train_labels).tolist()
    if len(labels) < 2:
        raise ValueError("教師例は2種類以上の分類を指定してください。")
    if not inquiries:
        return []
    test_texts = [record["text"] for record in inquiries]
    ids_by_class = [np.flatnonzero(np.array(train_labels) == label) for label in labels]
    if method == "lexical":
        matches = run_stage("lexical", lambda: rank_from_similarity(
            edit_scores(test_texts, train_texts), ids_by_class,
        ))
        return describe_predictions(inquiries, references, labels, matches)
    if embedder is None:
        raise ValueError("埋め込みを使う方式では embedder を指定してください。")
    train_vectors = np.asarray(run_stage("reference_embedding", lambda: embedder(train_texts, "document")))
    test_vectors = np.asarray(run_stage("inquiry_embedding", lambda: embedder(test_texts, "query")))
    if (train_vectors.ndim != 2 or test_vectors.ndim != 2 or not train_vectors.shape[1]
            or train_vectors.shape != (len(train_texts), test_vectors.shape[1])
            or test_vectors.shape[0] != len(test_texts)
            or not np.isfinite(train_vectors).all() or not np.isfinite(test_vectors).all()):
        raise ValueError("埋め込みの件数、次元、値を確認してください。")

    if method == "ruri":
        def match_vectors():
            similarities = cosine_matrix(test_vectors, train_vectors)
            return similarities, rank_from_similarity(similarities, ids_by_class)

        vector_scores, matches = run_stage("ruri_rank", match_vectors)
        return describe_predictions(inquiries, references, labels, matches, vector_scores)

    hybrid = run_stage("hybrid_fit", lambda: HybridClassifier(train_texts, train_vectors, train_labels))
    scores, lexical, semantic, ranking = run_stage(
        "hybrid_predict", lambda: hybrid_prediction(hybrid, test_texts, test_vectors),
    )
    vector_scores = cosine_matrix(test_vectors, train_vectors)
    _, best_refs = nearest(vector_scores, ids_by_class)
    margins = list(hybrid.margins(lexical, semantic, ranking))
    return describe_predictions(inquiries, references, labels, (scores, best_refs, ranking), vector_scores, margins)
