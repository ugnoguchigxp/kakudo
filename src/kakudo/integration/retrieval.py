"""Hybrid semantic retrieval (BM25 + lexical + glossary + Ruri Embedding + Ruri Reranker)."""

from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

import numpy as np
from pydantic import Field

from .schema import ApiSpec, FieldSpec, IntegrationModel

DEFAULT_EMBEDDING_MODEL = "cl-nagoya/ruri-v3-310m"
DEFAULT_RERANKER_MODEL = "cl-nagoya/ruri-v3-reranker-310m"
FALLBACK_CACHED_EMBEDDING_MODEL = "cl-nagoya/ruri-v3-30m"

DocumentTemplate = Literal["name_only", "name_and_desc", "full_context"]
PrefixMode = Literal["retrieval", "sts"]

ABBREVIATION_MAP: dict[str, tuple[str, ...]] = {
    "qty": ("quantity", "数量"),
    "dt": ("datetime", "date", "日時"),
    "ts": ("timestamp", "日時"),
    "cd": ("code", "コード"),
    "no": ("number", "番号", "コード"),
    "num": ("number", "番号"),
    "id": ("identifier", "識別子", "id"),
    "addr": ("address", "住所"),
    "cust": ("customer", "顧客", "得意先"),
    "partner": ("customer", "取引先", "顧客"),
    "custno": ("customer", "取引先", "顧客"),
    "amt": ("amount", "金額"),
    "wt": ("weight", "重量"),
    "uom": ("unit", "単位"),
    "pcs": ("pieces", "個", "個数"),
    "pkg": ("package", "梱包", "箱"),
    "wh": ("warehouse", "倉庫"),
    "loc": ("location", "ロケーション", "保管場所"),
    "ship": ("shipment", "shipping", "出荷", "配送"),
    "deliv": ("delivery", "納品", "配送"),
    "ord": ("order", "受注", "注文"),
    "outbound": ("shipping", "出庫", "出荷"),
    "req": ("requested", "希望", "指定"),
    "conf": ("confirmed", "確定"),
    "alloc": ("allocated", "引当"),
    "inv": ("inventory", "invoice", "在庫", "請求"),
    "sku": ("item", "product", "商品", "品目"),
    "itm": ("item", "product", "商品"),
    "mat": ("material", "item", "品目", "商品"),
    "tel": ("phone", "telephone", "電話番号"),
    "zip": ("postal", "郵便番号"),
    "postal": ("zip", "郵便番号"),
    "wb": ("waybill", "tracking", "送り状"),
    "trk": ("tracking", "追跡番号", "送り状番号"),
}

BUSINESS_SYNONYM_GROUPS: tuple[tuple[str, ...], ...] = (
    ("顧客", "得意先", "取引先", "customer", "partner", "client", "buyer"),
    ("商品", "品目", "sku", "item", "product", "material"),
    ("受注", "注文", "order", "sales_order"),
    ("出庫", "出荷", "outbound", "shipment", "dispatch"),
    ("納品", "配送", "delivery", "shipping"),
    ("住所", "配送先", "届け先", "address", "destination", "ship_to"),
    ("請求", "請求先", "billing", "invoice"),
    ("倉庫", "拠点", "warehouse", "depot", "wh"),
    ("数量", "点数", "個数", "qty", "quantity", "pcs"),
    ("入数", "換算", "pieces_per_box", "pack_qty", "uom"),
    ("重量", "重さ", "weight", "wt", "gross_weight", "net_weight"),
    ("追跡番号", "送り状番号", "tracking", "waybill", "awb"),
    ("確定", "実績", "confirmed", "actual", "shipped"),
    ("予定", "希望", "planned", "requested", "scheduled"),
    ("在庫", "残数", "inventory", "stock", "on_hand"),
    ("引当", "予約", "allocated", "reserved"),
    ("金額", "合計金額", "価額", "申告価額", "amount", "value", "price", "total_amount"),
    ("ステータス", "状態", "status", "state"),
    ("通貨", "貨幣", "currency", "ccy"),
    ("単価", "価格", "unit_price", "price"),
    ("作成日時", "受注日時", "order_date", "created_at", "ordered_at"),
    ("メモ", "備考", "連絡", "特記事項", "memo", "note", "remark", "comment"),
)

_SYNONYM_LOOKUP: dict[str, set[str]] = {}
for _group in BUSINESS_SYNONYM_GROUPS:
    _norm_group = {unicodedata.normalize("NFKC", term).casefold() for term in _group}
    for _term in _norm_group:
        _SYNONYM_LOOKUP.setdefault(_term, set()).update(_norm_group)


def _stable_digest(payload: object) -> str:
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def normalize_identifier(identifier: str) -> list[str]:
    """Split snake_case, camelCase, PascalCase, dots, and brackets into lowercase tokens."""
    cleaned = unicodedata.normalize("NFKC", identifier)
    cleaned = re.sub(r"\[\*\]|\$", " ", cleaned)
    cleaned = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", cleaned)
    cleaned = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", cleaned)
    tokens = [tok.casefold() for tok in re.findall(r"[A-Za-z0-9]+|[\u3040-\u30ff\u4e00-\u9fff]+", cleaned)]
    return [tok for tok in tokens if tok]


def expand_tokens(tokens: list[str]) -> list[str]:
    """Expand abbreviations and domain synonyms for lexical/BM25 matching."""
    expanded: list[str] = []
    for tok in tokens:
        expanded.append(tok)
        if tok in ABBREVIATION_MAP:
            expanded.extend(ABBREVIATION_MAP[tok])
        if tok in _SYNONYM_LOOKUP:
            expanded.extend(sorted(_SYNONYM_LOOKUP[tok]))
    return list(dict.fromkeys(expanded))


def tokenize_for_bm25(text: str) -> list[str]:
    """Tokenize bilingual Japanese/English text into word + CJK bigram tokens."""
    norm = unicodedata.normalize("NFKC", text).casefold()
    latin = re.findall(r"[a-z0-9]+", norm)
    cjk_runs = re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]+", norm)
    tokens: list[str] = []
    for word in latin:
        tokens.extend(expand_tokens([word]))
    for run in cjk_runs:
        tokens.extend(expand_tokens([run]))
        if len(run) >= 2:
            tokens.extend(run[i : i + 2] for i in range(len(run) - 1))
    return tokens


def levenshtein_similarity(a: str, b: str) -> float:
    """Normalized edit similarity in [0.0, 1.0]."""
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    la, lb = len(a), len(b)
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, 1):
        curr = [i]
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return 1.0 - (prev[-1] / max(la, lb))


def build_semantic_document(
    field: FieldSpec,
    api: ApiSpec | None = None,
    template: DocumentTemplate = "full_context",
) -> str:
    """Construct a contextualized semantic document for embedding & reranking (field-first)."""
    norm_name = " ".join(normalize_identifier(field.name))
    if template == "name_only":
        return unicodedata.normalize("NFKC", f"{field.name} ({norm_name})")
    if template == "name_and_desc":
        parts = [
            f"項目: {field.name} ({norm_name})",
            f"説明: {field.ja_definition or field.en_definition}",
        ]
        return unicodedata.normalize("NFKC", "\n".join(parts))
    lines = [
        f"項目: {field.name} ({norm_name})",
        f"日本語定義: {field.ja_definition}" if field.ja_definition else "",
        f"英語定義: {field.en_definition}" if field.en_definition else "",
        f"属性: 型={field.data_type}"
        + (f", 単位={field.unit}" if field.unit else "")
        + (f", 通貨={field.currency}" if field.currency else "")
        + (f", TZ={field.timezone}" if field.timezone else "")
        + (f", コード={field.code_system}" if field.code_system else "")
        + (f", 役割={field.semantic_role}" if field.semantic_role else ""),
        f"関連項目: {', '.join(field.related_fields)}" if field.related_fields else "",
        f"文脈: {field.entity} | {field.granularity} | {field.lifecycle_stage} | {api.api_id if api else field.api_id}",
    ]
    return unicodedata.normalize("NFKC", "\n".join(line for line in lines if line))


def build_rerank_document(field: FieldSpec, api: ApiSpec | None = None) -> str:
    """Concise field-focused text for Cross-Encoder reranking without shared API boilerplate."""
    norm_name = " ".join(normalize_identifier(field.name))
    attrs = [field.data_type]
    if field.unit:
        attrs.append(field.unit)
    if field.timezone:
        attrs.append(field.timezone)
    if field.semantic_role:
        attrs.append(field.semantic_role)
    parts = [
        f"{field.name} ({norm_name})",
        field.ja_definition or field.en_definition,
        f"[{' / '.join(attrs)} | {field.lifecycle_stage}]",
    ]
    return unicodedata.normalize("NFKC", " — ".join(p for p in parts if p))


def apply_ruri_prefix(text: str, *, role: Literal["query", "document"], mode: PrefixMode = "retrieval") -> str:
    """Apply the official Ruri v3 1+3 prefix scheme."""
    if mode == "sts":
        return text
    return f"検索クエリ: {text}" if role == "query" else f"検索文書: {text}"


class BM25Index:
    """Pure-Python Okapi BM25 index over bilingual semantic documents."""

    def __init__(self, doc_ids: list[str], documents: list[str], k1: float = 1.5, b: float = 0.75):
        self.doc_ids = doc_ids
        self.k1 = k1
        self.b = b
        self.tokenized = [tokenize_for_bm25(doc) for doc in documents]
        self.doc_lens = [len(tokens) for tokens in self.tokenized]
        self.avgdl = sum(self.doc_lens) / max(1, len(self.doc_lens))
        self.df: dict[str, int] = {}
        self.tf: list[dict[str, int]] = []
        for tokens in self.tokenized:
            counts: dict[str, int] = {}
            for tok in tokens:
                counts[tok] = counts.get(tok, 0) + 1
            self.tf.append(counts)
            for tok in counts:
                self.df[tok] = self.df.get(tok, 0) + 1
        self.n_docs = len(doc_ids)

    def score_all(self, query_text: str) -> dict[str, float]:
        q_tokens = tokenize_for_bm25(query_text)
        scores: dict[str, float] = {}
        for idx, doc_id in enumerate(self.doc_ids):
            dl = self.doc_lens[idx]
            tf_map = self.tf[idx]
            total = 0.0
            for tok in q_tokens:
                tf = tf_map.get(tok, 0)
                if tf == 0:
                    continue
                df = self.df.get(tok, 0)
                idf = math.log(1.0 + (self.n_docs - df + 0.5) / (df + 0.5))
                denom = tf + self.k1 * (1.0 - self.b + self.b * (dl / max(1.0, self.avgdl)))
                total += idf * ((tf * (self.k1 + 1.0)) / max(1e-9, denom))
            scores[doc_id] = round(total, 6)
        return scores


@runtime_checkable
class EmbeddingProvider(Protocol):
    model_name: str
    model_revision: str
    mode: Literal["live", "snapshot", "unavailable"]

    def encode(self, texts: list[str], *, role: Literal["query", "document"], prefix_mode: PrefixMode) -> np.ndarray:
        ...


@runtime_checkable
class RerankerProvider(Protocol):
    model_name: str
    model_revision: str
    mode: Literal["live", "snapshot", "unavailable"]

    def predict(self, pairs: list[tuple[str, str]]) -> list[float]:
        ...


class ModelUnavailableError(RuntimeError):
    """Raised when Ruri models or runtime dependencies are unavailable."""


def _resolve_hf_hub_dirs() -> list[Path]:
    import os

    dirs: list[Path] = []
    if os.environ.get("HF_HUB_CACHE"):
        dirs.append(Path(os.environ["HF_HUB_CACHE"]))
    if os.environ.get("HF_HOME"):
        dirs.append(Path(os.environ["HF_HOME"]) / "hub")
    dirs.append(Path.home() / ".cache" / "huggingface" / "hub")
    return dirs


def _find_cached_snapshot(model_id: str) -> tuple[str | None, Path | None]:
    slug = f"models--{model_id.replace('/', '--')}"
    for hub_cache in _resolve_hf_hub_dirs():
        model_dir = hub_cache / slug
        ref_file = model_dir / "refs" / "main"
        if ref_file.is_file():
            rev = ref_file.read_text(encoding="utf-8").strip()
            snap = model_dir / "snapshots" / rev
            if snap.is_dir():
                return rev, snap
        snaps_dir = model_dir / "snapshots"
        if snaps_dir.is_dir():
            candidates = sorted(p for p in snaps_dir.iterdir() if p.is_dir())
            if candidates:
                return candidates[0].name, candidates[0]
    return None, None


def ruri_encoder_files_ready(snapshot: Path) -> bool:
    """Check the files used for local classification with the default Ruri encoder."""
    def present(name: str) -> bool:
        path = snapshot / name
        return path.is_file() and path.stat().st_size > 0

    return (present("config.json") and present("model.safetensors")
            and (present("tokenizer.json") or present("tokenizer.model")))


def check_ruri_availability(
    embedding_model: str = DEFAULT_EMBEDDING_MODEL,
    reranker_model: str = DEFAULT_RERANKER_MODEL,
    *,
    local_files_only: bool = True,
) -> dict[str, Any]:
    """Inspect whether PyTorch, SentenceTransformers, and local Ruri weights are available."""
    status: dict[str, Any] = {
        "sentence_transformers": False,
        "torch": False,
        "embedding_model": embedding_model,
        "reranker_model": reranker_model,
        "embedding_cached": False,
        "reranker_cached": False,
        "available": False,
        "reason": "",
    }
    try:
        import sentence_transformers  # noqa: F401 # pyright: ignore[reportMissingImports]
        import torch  # noqa: F401 # pyright: ignore[reportMissingImports]

        status["sentence_transformers"] = True
        status["torch"] = True
    except ImportError as exc:
        status["reason"] = f"Missing Python runtime dependency: {exc}"
        return status

    if local_files_only:
        emb_rev, emb_snap = _find_cached_snapshot(embedding_model)
        rer_rev, rer_snap = _find_cached_snapshot(reranker_model)
        status["embedding_cached"] = emb_snap is not None
        status["reranker_cached"] = rer_snap is not None
        status["embedding_revision"] = emb_rev
        status["reranker_revision"] = rer_rev
        if not (status["embedding_cached"] and status["reranker_cached"]):
            status["reason"] = (
                f"Local HF cache missing required models (embedding_cached={status['embedding_cached']}, "
                f"reranker_cached={status['reranker_cached']})"
            )
            return status

    status["available"] = True
    return status


class RuriProvider:
    """Local PyTorch / SentenceTransformers Ruri Embedding + Reranker with SQLite cache."""

    def __init__(
        self,
        embedding_model: str = DEFAULT_EMBEDDING_MODEL,
        reranker_model: str = DEFAULT_RERANKER_MODEL,
        *,
        cache_dir: Path | None = None,
        local_files_only: bool = True,
        max_seq_length: int = 256,
        device: str = "cpu",
    ):
        self.model_name = embedding_model
        self.reranker_model_name = reranker_model
        self.local_files_only = local_files_only
        self.max_seq_length = max_seq_length
        self.device = device
        self.mode: Literal["live", "snapshot", "unavailable"] = "live"

        try:
            from sentence_transformers import CrossEncoder, SentenceTransformer  # pyright: ignore[reportMissingImports]
            from torch import set_num_threads  # pyright: ignore[reportMissingImports]
        except ImportError as exc:
            raise ModelUnavailableError(
                f"Ruri requires sentence-transformers and torch ({exc}). Never emit fake Ruri scores."
            ) from exc

        set_num_threads(4)
        emb_rev, emb_snap = _find_cached_snapshot(embedding_model)
        rer_rev, rer_snap = _find_cached_snapshot(reranker_model)
        kwargs: dict[str, Any] = {
            "device": device,
            "local_files_only": local_files_only,
            "trust_remote_code": False,
            "model_kwargs": {"use_safetensors": True},
        }
        emb_target = str(emb_snap) if (local_files_only and emb_snap is not None) else embedding_model
        rer_target = str(rer_snap) if (local_files_only and rer_snap is not None) else reranker_model
        try:
            self.encoder = SentenceTransformer(emb_target, **kwargs)
            self.reranker = CrossEncoder(rer_target, **kwargs)
        except Exception as exc:  # pragma: no cover - environment dependent
            raise ModelUnavailableError(
                f"Failed to load Ruri models ({embedding_model}, {reranker_model}): {exc}"
            ) from exc

        self.reranker.max_seq_length = max_seq_length
        self.model_revision = emb_rev or "local-unspecified"
        self.reranker_revision = rer_rev or "local-unspecified"
        self.cache_dir = cache_dir
        if self.cache_dir is not None:
            self.cache_dir.mkdir(parents=True, exist_ok=True)

    def metadata(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "embedding_model": self.model_name,
            "embedding_revision": self.model_revision,
            "reranker_model": self.reranker_model_name,
            "reranker_revision": self.reranker_revision,
            "max_seq_length": self.max_seq_length,
            "device": self.device,
        }

    def encode(
        self,
        texts: list[str],
        *,
        role: Literal["query", "document"],
        prefix_mode: PrefixMode = "retrieval",
    ) -> np.ndarray:
        if not texts:
            return np.zeros((0, 0), dtype=np.float32)
        prefixed = [apply_ruri_prefix(t, role=role, mode=prefix_mode) for t in texts]
        if self.cache_dir is None:
            vecs = self.encoder.encode(prefixed, normalize_embeddings=True, batch_size=32, show_progress_bar=False)
            return np.asarray(vecs, dtype=np.float32)

        db_path = self.cache_dir / "embeddings.sqlite3"
        cached: dict[str, np.ndarray] = {}
        missing_idx: list[int] = []
        missing_texts: list[str] = []
        missing_keys: list[str] = []
        with sqlite3.connect(db_path) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS embeddings (key TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL)")
            for idx, item in enumerate(prefixed):
                key = _stable_digest([self.model_name, self.model_revision, prefix_mode, item])
                row = conn.execute("SELECT dim, vec FROM embeddings WHERE key = ?", (key,)).fetchone()
                if row is not None:
                    cached[key] = np.frombuffer(row[1], dtype=np.float32).copy()
                else:
                    missing_idx.append(idx)
                    missing_texts.append(item)
                    missing_keys.append(key)
            if missing_texts:
                computed = np.asarray(
                    self.encoder.encode(missing_texts, normalize_embeddings=True, batch_size=32, show_progress_bar=False),
                    dtype=np.float32,
                )
                rows_to_insert = []
                for key, vec in zip(missing_keys, computed, strict=True):
                    cached[key] = vec
                    rows_to_insert.append((key, int(vec.shape[0]), vec.tobytes()))
                conn.executemany("INSERT OR REPLACE INTO embeddings (key, dim, vec) VALUES (?, ?, ?)", rows_to_insert)
                conn.commit()
        keys = [_stable_digest([self.model_name, self.model_revision, prefix_mode, item]) for item in prefixed]
        return np.stack([cached[k] for k in keys])

    def predict(self, pairs: list[tuple[str, str]]) -> list[float]:
        if not pairs:
            return []
        if self.cache_dir is None:
            preds = self.reranker.predict(pairs, batch_size=32, show_progress_bar=False)
            return [round(float(x), 6) for x in preds]

        db_path = self.cache_dir / "reranker.sqlite3"
        scores: dict[tuple[str, str], float] = {}
        missing: list[tuple[tuple[str, str], str]] = []
        with sqlite3.connect(db_path) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS rerank_scores (key TEXT PRIMARY KEY, value REAL NOT NULL)")
            for pair in sorted(set(pairs)):
                key = _stable_digest([self.reranker_model_name, self.reranker_revision, self.max_seq_length, pair[0], pair[1]])
                row = conn.execute("SELECT value FROM rerank_scores WHERE key = ?", (key,)).fetchone()
                if row is not None:
                    scores[pair] = float(row[0])
                else:
                    missing.append((pair, key))
            if missing:
                preds = self.reranker.predict([p for p, _ in missing], batch_size=32, show_progress_bar=False)
                inserts = []
                for (pair, key), val in zip(missing, preds, strict=True):
                    fval = round(float(val), 6)
                    if not math.isfinite(fval):
                        raise ValueError("Non-finite reranker output")
                    scores[pair] = fval
                    inserts.append((key, fval))
                conn.executemany("INSERT OR REPLACE INTO rerank_scores (key, value) VALUES (?, ?)", inserts)
                conn.commit()
        return [scores[p] for p in pairs]


class RuriSnapshotProvider:
    """Replay pre-captured authentic Ruri scores when PyTorch is absent."""

    def __init__(self, snapshot_path: Path):
        data = json.loads(snapshot_path.read_text(encoding="utf-8"))
        self.model_name: str = data["embedding_model"]
        self.model_revision: str = data["embedding_revision"]
        self.reranker_model_name: str = data["reranker_model"]
        self.reranker_revision: str = data["reranker_revision"]
        self.prefix_mode: PrefixMode = data.get("prefix_mode", "retrieval")
        self.mode: Literal["live", "snapshot", "unavailable"] = "snapshot"
        self.embedding_cosines: dict[str, dict[str, float]] = data["embedding_cosines"]
        self.reranker_scores: dict[str, dict[str, float]] = data["reranker_scores"]
        self.recorded_on: str = data.get("recorded_on", "")
        self.input_hashes: dict[str, dict[str, str]] = data.get("input_hashes", {})

    def matches(self, fid: str, text: str, kind: str) -> bool:
        return self.input_hashes.get(kind, {}).get(fid) == _stable_digest(text)

    def metadata(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "embedding_model": self.model_name,
            "embedding_revision": self.model_revision,
            "reranker_model": self.reranker_model_name,
            "reranker_revision": self.reranker_revision,
            "prefix_mode": self.prefix_mode,
            "recorded_on": self.recorded_on,
        }


class RetrievalCandidate(IntegrationModel):
    target_field_id: str
    source_field_id: str
    source_api_id: str
    exact_match: bool
    normalized_match: bool
    edit_similarity: float
    glossary_overlap: float
    bm25_score: float
    bm25_rank: int | None = None
    embedding_score: float | None = None
    embedding_rank: int | None = None
    rrf_score: float
    reranker_score: float | None = None
    reranker_rank: int | None = None
    type_compatibility: Literal["exact", "convertible", "incompatible"]
    unit_compatibility: Literal["exact", "convertible", "missing_conversion", "incompatible"]
    business_context_match: Literal["aligned", "caution", "mismatch"]
    decision_status: Literal["shortlisted", "adopted", "excluded"]
    reasons: list[str] = Field(default_factory=list)


class RetrievalReport(IntegrationModel):
    template: DocumentTemplate
    prefix_mode: PrefixMode
    ruri_status: dict[str, Any]
    embedding_ms: float
    reranker_ms: float
    candidates_by_target: dict[str, list[RetrievalCandidate]]


_COMPATIBLE_TYPE_PAIRS: set[tuple[str, str]] = {
    ("string", "string"),
    ("integer", "integer"),
    ("decimal", "decimal"),
    ("boolean", "boolean"),
    ("date", "date"),
    ("datetime", "datetime"),
    ("enum", "enum"),
    ("integer", "decimal"),
    ("string", "integer"),
    ("integer", "string"),
    ("decimal", "string"),
    ("string", "decimal"),
    ("string", "enum"),
    ("enum", "string"),
    ("integer", "enum"),
    ("enum", "integer"),
    ("date", "datetime"),
    ("datetime", "date"),
}


def assess_compatibility(
    source: FieldSpec,
    target: FieldSpec,
    known_conversions: set[tuple[str, str]] | None = None,
) -> tuple[
    Literal["exact", "convertible", "incompatible"],
    Literal["exact", "convertible", "missing_conversion", "incompatible"],
    Literal["aligned", "caution", "mismatch"],
    list[str],
]:
    reasons: list[str] = []
    if source.data_type == target.data_type:
        type_c: Literal["exact", "convertible", "incompatible"] = "exact"
    elif (source.data_type, target.data_type) in _COMPATIBLE_TYPE_PAIRS:
        type_c = "convertible"
        reasons.append(f"型変換が必要 ({source.data_type} -> {target.data_type})")
    else:
        type_c = "incompatible"
        reasons.append(f"型不適合 ({source.data_type} -> {target.data_type})")

    if source.unit == target.unit:
        unit_c: Literal["exact", "convertible", "missing_conversion", "incompatible"] = "exact"
    elif source.unit is not None and target.unit is not None:
        pair = (source.unit, target.unit)
        static_pairs = {("kg", "g"), ("g", "kg"), ("cm", "mm"), ("mm", "cm"), ("JPY", "JPY")}
        if pair in static_pairs or (known_conversions and pair in known_conversions):
            unit_c = "convertible"
            reasons.append(f"単位変換が必要 ({source.unit} -> {target.unit})")
        else:
            unit_c = "missing_conversion"
            reasons.append(f"単位換算ルール未確認 ({source.unit} -> {target.unit})")
    else:
        unit_c = "incompatible"
        reasons.append(f"単位欠落/不一致 ({source.unit} vs {target.unit})")

    ctx_c: Literal["aligned", "caution", "mismatch"] = "aligned"
    if source.lifecycle_stage != target.lifecycle_stage:
        # Order confirmed -> outbound instruction is normal cross-stage handoff, but shipped_confirmed / billed / cancelled differ.
        allowed_handoff = {
            ("order_confirmed", "allocated"),
            ("order_confirmed", "planned_delivery"),
            ("master", "allocated"),
            ("master", "master"),
            ("shipped_confirmed", "shipped_confirmed"),
            ("inventory", "inventory"),
        }
        if (source.lifecycle_stage, target.lifecycle_stage) not in allowed_handoff:
            ctx_c = "mismatch"
            reasons.append(f"業務ライフサイクル不一致 ({source.lifecycle_stage} -> {target.lifecycle_stage})")
    if source.granularity != target.granularity:
        if {source.granularity, target.granularity} == {"header", "line"}:
            if ctx_c == "aligned":
                ctx_c = "caution"
            reasons.append(f"粒度差異 ({source.granularity} -> {target.granularity})")
        elif "master" not in {source.granularity, target.granularity}:
            ctx_c = "mismatch"
            reasons.append(f"粒度不適合 ({source.granularity} -> {target.granularity})")
    if source.currency and target.currency and source.currency != target.currency:
        reasons.append(f"通貨差異 ({source.currency} -> {target.currency})")
        if ctx_c == "aligned":
            ctx_c = "caution"
    if source.timezone and target.timezone and source.timezone != target.timezone:
        reasons.append(f"タイムゾーン変換が必要 ({source.timezone} -> {target.timezone})")

    return type_c, unit_c, ctx_c, reasons


@dataclass
class HybridRetriever:
    """Fuses exact/lexical/glossary/BM25/Ruri Embedding via RRF and re-ranks with Ruri Reranker."""

    shortlist_k: int = 25
    top_k: int = 8
    rrf_k: int = 60
    template: DocumentTemplate = "full_context"
    prefix_mode: PrefixMode = "retrieval"
    ruri: RuriProvider | RuriSnapshotProvider | None = None

    def retrieve(
        self,
        source_fields: list[FieldSpec],
        target_fields: list[FieldSpec],
        api_index: dict[str, ApiSpec],
        *,
        known_conversions: set[tuple[str, str]] | None = None,
        use_bm25: bool = True,
        use_lexical: bool = True,
        use_embedding: bool = True,
        use_reranker: bool = True,
    ) -> RetrievalReport:
        source_docs = [build_semantic_document(f, api_index.get(f.api_id), self.template) for f in source_fields]
        target_docs = [build_semantic_document(f, api_index.get(f.api_id), self.template) for f in target_fields]
        source_rerank_docs = [
            build_semantic_document(f, api_index.get(f.api_id), self.template)
            if self.template != "full_context"
            else build_rerank_document(f, api_index.get(f.api_id))
            for f in source_fields
        ]
        target_rerank_docs = [
            build_semantic_document(f, api_index.get(f.api_id), self.template)
            if self.template != "full_context"
            else build_rerank_document(f, api_index.get(f.api_id))
            for f in target_fields
        ]

        bm25 = BM25Index([f.field_id for f in source_fields], source_docs) if use_bm25 and source_fields else None

        emb_t0 = time.perf_counter()
        emb_matrix: np.ndarray | None = None
        ruri_status: dict[str, Any] = {"mode": "unavailable", "reason": "Ruri provider not supplied"}

        snapshot_matches = {}
        if self.ruri is not None:
            ruri_status = self.ruri.metadata()
            if isinstance(self.ruri, RuriSnapshotProvider):
                for spec, doc, rer in zip(
                    source_fields + target_fields,
                    source_docs + target_docs,
                    source_rerank_docs + target_rerank_docs,
                    strict=True,
                ):
                    fid = spec.field_id
                    snapshot_matches[fid] = (
                        self.prefix_mode == self.ruri.prefix_mode and self.ruri.matches(fid, doc, "embedding"),
                        self.ruri.matches(fid, rer, "reranker"),
                    )
                ruri_status["unmatched_embedding_inputs"] = sum(not m[0] for m in snapshot_matches.values())
                ruri_status["unmatched_rerank_inputs"] = sum(not m[1] for m in snapshot_matches.values())
            if use_embedding:
                if isinstance(self.ruri, RuriProvider):
                    src_vecs = self.ruri.encode(source_docs, role="document", prefix_mode=self.prefix_mode)
                    tgt_vecs = self.ruri.encode(target_docs, role="query", prefix_mode=self.prefix_mode)
                    emb_matrix = tgt_vecs @ src_vecs.T if len(source_fields) and len(target_fields) else np.zeros((len(target_fields), len(source_fields)))
                elif isinstance(self.ruri, RuriSnapshotProvider):
                    emb_matrix = np.full((len(target_fields), len(source_fields)), np.nan, dtype=np.float32)
                    for i, tf in enumerate(target_fields):
                        row_map = self.ruri.embedding_cosines.get(tf.field_id, {})
                        for j, sf in enumerate(source_fields):
                            if (
                                snapshot_matches[tf.field_id][0]
                                and snapshot_matches[sf.field_id][0]
                                and sf.field_id in row_map
                            ):
                                emb_matrix[i, j] = float(row_map[sf.field_id])
        embedding_ms = round((time.perf_counter() - emb_t0) * 1000.0, 3)

        source_norm_tokens = [set(expand_tokens(normalize_identifier(sf.name))) for sf in source_fields]
        source_norm_names = ["_".join(normalize_identifier(sf.name)) for sf in source_fields]

        rerank_t0 = time.perf_counter()
        rerank_pairs: list[tuple[str, str]] = []
        rerank_pair_keys: list[tuple[int, int]] = []
        per_target_stage: list[list[dict[str, Any]]] = []

        for t_idx, tf in enumerate(target_fields):
            t_doc = target_docs[t_idx]
            t_tokens = set(expand_tokens(normalize_identifier(tf.name)))
            t_norm = "_".join(normalize_identifier(tf.name))
            bm25_scores = bm25.score_all(t_doc) if bm25 is not None else {}
            bm25_ordered = sorted(bm25_scores, key=lambda fid: (-bm25_scores[fid], fid))
            bm25_ranks = {fid: r for r, fid in enumerate(bm25_ordered, 1) if bm25_scores[fid] > 0}

            emb_ranks: dict[str, int] = {}
            if emb_matrix is not None and len(source_fields):
                emb_ordered = sorted(
                    np.flatnonzero(np.isfinite(emb_matrix[t_idx])).tolist(),
                    key=lambda j: (-float(emb_matrix[t_idx, j]), source_fields[j].field_id),
                )
                emb_ranks = {source_fields[j].field_id: r for r, j in enumerate(emb_ordered, 1)}

            lex_scores: list[tuple[int, float]] = []
            for s_idx, sf in enumerate(source_fields):
                exact = tf.name == sf.name
                norm_eq = t_norm == source_norm_names[s_idx]
                edit_sim = levenshtein_similarity(t_norm, source_norm_names[s_idx])
                union_sz = len(t_tokens | source_norm_tokens[s_idx])
                glossary_ov = len(t_tokens & source_norm_tokens[s_idx]) / max(1, union_sz)
                lex_score = (2.0 if exact else 0.0) + (1.2 if norm_eq else 0.0) + edit_sim + glossary_ov
                lex_scores.append((s_idx, lex_score))

            lex_ordered = sorted(lex_scores, key=lambda x: (-x[1], source_fields[x[0]].field_id))
            lex_ranks = {source_fields[s_idx].field_id: r for r, (s_idx, sc) in enumerate(lex_ordered, 1) if sc > 0.35}

            rows: list[dict[str, Any]] = []
            for s_idx, lex_sc in lex_scores:
                sf = source_fields[s_idx]
                fid = sf.field_id
                rrf = 0.0
                if use_lexical and fid in lex_ranks:
                    rrf += 1.0 / (self.rrf_k + lex_ranks[fid])
                if use_bm25 and fid in bm25_ranks:
                    rrf += 1.0 / (self.rrf_k + bm25_ranks[fid])
                if use_embedding and fid in emb_ranks:
                    rrf += 1.2 / (self.rrf_k + emb_ranks[fid])
                edit_sim = round(levenshtein_similarity(t_norm, source_norm_names[s_idx]), 4)
                glossary_ov = round(
                    len(t_tokens & source_norm_tokens[s_idx]) / max(1, len(t_tokens | source_norm_tokens[s_idx])),
                    4,
                )
                emb_sc = (
                    round(float(emb_matrix[t_idx, s_idx]), 6) if emb_matrix is not None and fid in emb_ranks else None
                )
                rows.append(
                    {
                        "s_idx": s_idx,
                        "sf": sf,
                        "exact_match": tf.name == sf.name,
                        "normalized_match": t_norm == source_norm_names[s_idx],
                        "edit_similarity": edit_sim,
                        "glossary_overlap": glossary_ov,
                        "bm25_score": bm25_scores.get(fid, 0.0),
                        "bm25_rank": bm25_ranks.get(fid),
                        "embedding_score": emb_sc,
                        "embedding_rank": emb_ranks.get(fid),
                        "rrf_score": round(rrf, 6),
                        "lex_score": lex_sc,
                    }
                )

            rows.sort(key=lambda r: (-r["rrf_score"], -(r["embedding_score"] or -1.0), -r["lex_score"], r["sf"].field_id))
            shortlist = rows[: self.shortlist_k]
            per_target_stage.append(shortlist)
            if use_reranker and self.ruri is not None:
                for row in shortlist:
                    if isinstance(self.ruri, RuriProvider):
                        rerank_pairs.append((target_rerank_docs[t_idx], source_rerank_docs[row["s_idx"]]))
                        rerank_pair_keys.append((t_idx, row["s_idx"]))

        live_rerank_map: dict[tuple[int, int], float] = {}
        if use_reranker and isinstance(self.ruri, RuriProvider) and rerank_pairs:
            preds = self.ruri.predict(rerank_pairs)
            for key, score in zip(rerank_pair_keys, preds, strict=True):
                live_rerank_map[key] = score
        reranker_ms = round((time.perf_counter() - rerank_t0) * 1000.0, 3)

        candidates_by_target: dict[str, list[RetrievalCandidate]] = {}
        for t_idx, tf in enumerate(target_fields):
            shortlist = per_target_stage[t_idx]
            for row in shortlist:
                sf = row["sf"]
                if use_reranker and isinstance(self.ruri, RuriProvider):
                    row["reranker_score"] = live_rerank_map.get((t_idx, row["s_idx"]))
                elif (
                    use_reranker
                    and isinstance(self.ruri, RuriSnapshotProvider)
                    and snapshot_matches[tf.field_id][1]
                    and snapshot_matches[sf.field_id][1]
                ):
                    row["reranker_score"] = self.ruri.reranker_scores.get(tf.field_id, {}).get(sf.field_id)
                else:
                    row["reranker_score"] = None

            if use_reranker and any(r["reranker_score"] is not None for r in shortlist):
                max_rrf = max((r["rrf_score"] for r in shortlist), default=1e-9) or 1e-9
                if use_bm25 or use_lexical:
                    # Give declared roles a separate vote even if a changed input has no cached score.
                    # Preserve the raw model scores for inspection and calibration.
                    for row in shortlist:
                        source = row["sf"]
                        row["role_match"] = bool(
                            tf.semantic_role
                            and source.semantic_role == tf.semantic_role
                            and bool(tf.parent_array_path) == bool(source.parent_array_path)
                            and (tf.key_role == "none" or source.key_role != "none")
                        )
                    shortlist.sort(
                        key=lambda r: (
                            -(
                                0.55 * (r["reranker_score"] if r["reranker_score"] is not None else 0.0)
                                + 0.45 * (r["rrf_score"] / max_rrf)
                                + 0.25 * r["role_match"]
                            ),
                            -r["rrf_score"],
                            r["sf"].field_id,
                        )
                    )
                else:
                    shortlist.sort(
                        key=lambda r: (
                            -(r["reranker_score"] if r["reranker_score"] is not None else -1e9),
                            -r["rrf_score"],
                            r["sf"].field_id,
                        )
                    )
            else:
                shortlist.sort(key=lambda r: (-r["rrf_score"], r["sf"].field_id))

            rerank_rank = 0
            out: list[RetrievalCandidate] = []
            for rank_pos, row in enumerate(shortlist[: max(self.top_k, self.shortlist_k)], 1):
                sf = row["sf"]
                if row["reranker_score"] is not None:
                    rerank_rank += 1
                type_c, unit_c, ctx_c, reasons = assess_compatibility(sf, tf, known_conversions)
                if type_c == "incompatible" or ctx_c == "mismatch":
                    status: Literal["shortlisted", "adopted", "excluded"] = "excluded"
                elif rank_pos <= self.top_k:
                    status = "shortlisted"
                else:
                    status = "excluded"
                    reasons.append("上位候補件数上限外")
                out.append(
                    RetrievalCandidate(
                        target_field_id=tf.field_id,
                        source_field_id=sf.field_id,
                        source_api_id=sf.api_id,
                        exact_match=row["exact_match"],
                        normalized_match=row["normalized_match"],
                        edit_similarity=row["edit_similarity"],
                        glossary_overlap=row["glossary_overlap"],
                        bm25_score=row["bm25_score"],
                        bm25_rank=row["bm25_rank"],
                        embedding_score=row["embedding_score"],
                        embedding_rank=row["embedding_rank"],
                        rrf_score=row["rrf_score"],
                        reranker_score=row["reranker_score"],
                        reranker_rank=rerank_rank if row["reranker_score"] is not None else None,
                        type_compatibility=type_c,
                        unit_compatibility=unit_c,
                        business_context_match=ctx_c,
                        decision_status=status,
                        reasons=reasons,
                    )
                )
            candidates_by_target[tf.field_id] = out

        return RetrievalReport(
            template=self.template,
            prefix_mode=self.prefix_mode,
            ruri_status=ruri_status,
            embedding_ms=embedding_ms,
            reranker_ms=reranker_ms,
            candidates_by_target=candidates_by_target,
        )
