from __future__ import annotations

from typing import Any, cast

import numpy as np
import pandas as pd
from sklearn.decomposition import PCA

from kakudo.tabulens.errors import AnalysisInputError
from kakudo.tabulens.models.schemas import BoundaryAxisRange, BoundaryGridCell, BoundaryPoint, BoundarySnapshot, JobRequest, ModelWorkflowRequest
from kakudo.tabulens.services.frames import column, columns, to_numeric_series
from kakudo.tabulens.services.ml.classifier import _build_model


def build_boundary_snapshot(
    *,
    job_id: str,
    source_df: pd.DataFrame,
    result_df: pd.DataFrame,
    request: JobRequest | ModelWorkflowRequest,
    grid_resolution: int = 40,
) -> BoundarySnapshot:
    use_case = str(getattr(getattr(request, "use_case", None), "value", "classification"))
    if use_case == "clustering":
        return _build_clustering_snapshot(
            job_id=job_id,
            source_df=source_df,
            result_df=result_df,
            request=request,
            grid_resolution=grid_resolution,
        )

    feature_cols = [col for col in request.mapping.feature_columns if col in source_df.columns]
    label_col = request.mapping.label_column if request.mapping.label_column in source_df.columns else None

    if not feature_cols:
        raise AnalysisInputError("境界グラフには説明変数が必要です。")
    if not label_col:
        raise AnalysisInputError("境界グラフを表示するには目的列を指定してください。")
    run_ml = getattr(request, "run_ml", True)
    if run_ml is False:
        raise AnalysisInputError("境界グラフを表示するにはモデル学習を実行してください。")

    run_cleansing = getattr(request, "run_cleansing", True)
    working_df, x_model, numeric_cols = _prepare_analysis_inputs(
        source_df,
        feature_cols,
        request.preprocessing.model_dump() if hasattr(request.preprocessing, "model_dump") else request.preprocessing.dict(),
        run_cleansing=bool(run_cleansing),
    )

    if len(feature_cols) < 2:
        raise AnalysisInputError("境界グラフを表示するには説明変数を2列以上選んでください。")
    if x_model.shape[1] < 2:
        raise AnalysisInputError("境界グラフには、前処理後に使える説明変数が2列以上必要です。")

    y = column(working_df, label_col).copy()
    y = y.fillna("unknown" if _is_classification_target(y) else 0)
    if not _is_classification_target(y):
        raise AnalysisInputError("この境界グラフには分類の学習結果が必要です。")
    if y.nunique(dropna=True) < 2:
        raise AnalysisInputError("境界グラフを表示するには目的列に2種類以上の値が必要です。")

    model = _build_model(getattr(request.algorithm, "value", str(request.algorithm)), y, force_classification=True)
    model.fit(x_model, y)

    predictions = pd.Series(model.predict(x_model), index=working_df.index)
    confidences = _estimate_confidence(model, x_model)

    pca = PCA(n_components=2, random_state=42)
    coords = pca.fit_transform(x_model)
    x_min = float(coords[:, 0].min())
    x_max = float(coords[:, 0].max())
    y_min = float(coords[:, 1].min())
    y_max = float(coords[:, 1].max())
    x_span = max(x_max - x_min, 1e-6)
    y_span = max(y_max - y_min, 1e-6)
    x_margin = x_span * 0.18
    y_margin = y_span * 0.18

    x_values = np.linspace(x_min - x_margin, x_max + x_margin, grid_resolution)
    y_values = np.linspace(y_min - y_margin, y_max + y_margin, grid_resolution)
    grid_x, grid_y = np.meshgrid(x_values, y_values)
    grid_points = np.column_stack([grid_x.ravel(), grid_y.ravel()])
    model_points = pca.inverse_transform(grid_points)
    grid_predictions = pd.Series(model.predict(model_points))
    grid_confidence = _estimate_confidence(model, pd.DataFrame(model_points, columns=x_model.columns))

    result_indexed = result_df.copy()
    if "_row_id" in result_indexed.columns:
        result_indexed = result_indexed.set_index("_row_id", drop=False)
    else:
        result_indexed = result_indexed.copy()
        result_indexed["_row_id"] = column(working_df, "_row_id").values
        result_indexed = result_indexed.set_index("_row_id", drop=False)

    points: list[BoundaryPoint] = []
    for position, (row_id, row) in enumerate(working_df.set_index("_row_id", drop=False).iterrows()):
        source_row = result_indexed.loc[row_id] if row_id in result_indexed.index else row
        true_value = row[label_col]
        predicted_value = source_row.get("_predicted_class", predictions.iloc[position])
        confidence_value = cast(float, source_row.get("_prediction_confidence", confidences[position]))
        is_misclassified = _stringify(true_value) != _stringify(predicted_value)
        cluster_id = source_row.get("_cluster_id")
        if isinstance(cluster_id, float) and pd.isna(cluster_id):
            cluster_id = None

        points.append(
            BoundaryPoint(
                row_id=int(cast(int, row_id)),
                x=float(coords[position, 0]),
                y=float(coords[position, 1]),
                true_label=_stringify(true_value),
                predicted_label=_stringify(predicted_value),
                confidence=float(confidence_value) if pd.notna(confidence_value) else 0.0,
                is_misclassified=is_misclassified,
                is_outlier=bool(source_row.get("_is_outlier", False)),
                is_island=bool(source_row.get("_is_island", False)),
                review_priority=int(source_row.get("_review_priority", 0) or 0),
                cluster_id=_stringify(cluster_id) if cluster_id not in {None, ""} else None,
            )
        )

    grid: list[BoundaryGridCell] = []
    for idx, (gx, gy) in enumerate(grid_points):
        grid.append(
            BoundaryGridCell(
                x=float(gx),
                y=float(gy),
                predicted_label=_stringify(grid_predictions.iloc[idx]),
                confidence=float(grid_confidence[idx]) if pd.notna(grid_confidence[idx]) else 0.0,
            )
        )

    classes = [str(value) for value in getattr(model, "classes_", pd.unique(y))]
    statistics: dict[str, Any] = {
        "point_count": int(len(points)),
        "misclassified_count": int(sum(1 for item in points if item.is_misclassified)),
        "low_confidence_count": int(sum(1 for item in points if item.confidence < 0.6)),
        "outlier_count": int(sum(1 for item in points if item.is_outlier)),
        "island_count": int(sum(1 for item in points if item.is_island)),
        "feature_count": int(x_model.shape[1]),
        "numeric_feature_count": int(len(numeric_cols)),
        "grid_point_count": int(len(grid)),
    }
    if hasattr(pca, "explained_variance_ratio_"):
        statistics["explained_variance_ratio"] = [float(value) for value in pca.explained_variance_ratio_]
    statistics["graph_kind"] = "classification"

    return BoundarySnapshot(
        job_id=job_id,
        projection="pca",
        x_axis=BoundaryAxisRange(label="PCA 1", minimum=x_min - x_margin, maximum=x_max + x_margin),
        y_axis=BoundaryAxisRange(label="PCA 2", minimum=y_min - y_margin, maximum=y_max + y_margin),
        grid_resolution=grid_resolution,
        grid_step_x=float((x_values[1] - x_values[0]) if len(x_values) > 1 else 0.0),
        grid_step_y=float((y_values[1] - y_values[0]) if len(y_values) > 1 else 0.0),
        class_labels=classes,
        explained_variance_ratio=[float(value) for value in getattr(pca, "explained_variance_ratio_", [])],
        points=points,
        grid=grid,
        statistics=statistics,
    )


def _build_clustering_snapshot(
    *,
    job_id: str,
    source_df: pd.DataFrame,
    result_df: pd.DataFrame,
    request: JobRequest | ModelWorkflowRequest,
    grid_resolution: int,
) -> BoundarySnapshot:
    feature_cols = [col for col in request.mapping.feature_columns if col in source_df.columns]
    if len(feature_cols) < 2:
        raise AnalysisInputError("境界グラフを表示するには説明変数を2列以上選んでください。")

    run_cleansing = getattr(request, "run_cleansing", True)
    working_df, x_model, numeric_cols = _prepare_analysis_inputs(
        source_df,
        feature_cols,
        request.preprocessing.model_dump() if hasattr(request.preprocessing, "model_dump") else request.preprocessing.dict(),
        run_cleansing=bool(run_cleansing),
    )
    if x_model.shape[1] < 2:
        raise AnalysisInputError("境界グラフには、前処理後に使える説明変数が2列以上必要です。")

    pca = PCA(n_components=2, random_state=42)
    coords = pca.fit_transform(x_model)
    x_min = float(coords[:, 0].min())
    x_max = float(coords[:, 0].max())
    y_min = float(coords[:, 1].min())
    y_max = float(coords[:, 1].max())
    x_span = max(x_max - x_min, 1e-6)
    y_span = max(y_max - y_min, 1e-6)
    x_margin = x_span * 0.18
    y_margin = y_span * 0.18

    result_indexed = result_df.copy()
    if "_row_id" in result_indexed.columns:
        result_indexed = result_indexed.set_index("_row_id", drop=False)
    else:
        result_indexed = result_indexed.copy()
        result_indexed["_row_id"] = column(working_df, "_row_id").values
        result_indexed = result_indexed.set_index("_row_id", drop=False)

    points: list[BoundaryPoint] = []
    for position, (row_id, row) in enumerate(working_df.set_index("_row_id", drop=False).iterrows()):
        source_row = result_indexed.loc[row_id] if row_id in result_indexed.index else row
        cluster_id = _stringify(source_row.get("_cluster_id")) or "noise"
        distance_to_centroid = cast(float, pd.to_numeric(source_row.get("_distance_to_centroid"), errors="coerce"))
        confidence_value = (
            max(0.0, min(1.0, 1.0 - float(distance_to_centroid)))
            if pd.notna(distance_to_centroid)
            else (0.2 if cluster_id == "noise" else 0.7)
        )
        points.append(
            BoundaryPoint(
                row_id=int(cast(int, row_id)),
                x=float(coords[position, 0]),
                y=float(coords[position, 1]),
                true_label=cluster_id,
                predicted_label=cluster_id,
                confidence=float(confidence_value),
                is_misclassified=False,
                is_outlier=bool(source_row.get("_is_noise", False) or cluster_id == "noise"),
                is_island=bool(source_row.get("_is_small_cluster", False)),
                review_priority=int(source_row.get("_review_priority", 0) or 0),
                cluster_id=cluster_id,
            )
        )

    class_labels = sorted({point.cluster_id or "unknown" for point in points})
    centroids = _compute_cluster_centroids(points, class_labels)
    x_values = np.linspace(x_min - x_margin, x_max + x_margin, grid_resolution)
    y_values = np.linspace(y_min - y_margin, y_max + y_margin, grid_resolution)
    grid_x, grid_y = np.meshgrid(x_values, y_values)
    grid_points = np.column_stack([grid_x.ravel(), grid_y.ravel()])

    grid: list[BoundaryGridCell] = []
    for gx, gy in grid_points:
        predicted_label, confidence = _predict_grid_cluster(float(gx), float(gy), centroids)
        grid.append(
            BoundaryGridCell(
                x=float(gx),
                y=float(gy),
                predicted_label=predicted_label,
                confidence=float(confidence),
            )
        )

    statistics = {
        "graph_kind": "clustering",
        "point_count": int(len(points)),
        "cluster_count": int(len([label for label in class_labels if label != "noise"])),
        "noise_count": int(sum(1 for point in points if point.is_outlier)),
        "misclassified_count": 0,
        "low_confidence_count": int(sum(1 for point in points if (point.confidence or 0.0) < 0.4)),
        "outlier_count": int(sum(1 for point in points if point.is_outlier)),
        "island_count": int(sum(1 for point in points if point.is_island)),
        "feature_count": int(x_model.shape[1]),
        "numeric_feature_count": int(len(numeric_cols)),
        "grid_point_count": int(len(grid)),
    }
    if hasattr(pca, "explained_variance_ratio_"):
        statistics["explained_variance_ratio"] = [float(value) for value in pca.explained_variance_ratio_]

    return BoundarySnapshot(
        job_id=job_id,
        projection="pca",
        x_axis=BoundaryAxisRange(label="PCA 1", minimum=x_min - x_margin, maximum=x_max + x_margin),
        y_axis=BoundaryAxisRange(label="PCA 2", minimum=y_min - y_margin, maximum=y_max + y_margin),
        grid_resolution=grid_resolution,
        grid_step_x=float((x_values[1] - x_values[0]) if len(x_values) > 1 else 0.0),
        grid_step_y=float((y_values[1] - y_values[0]) if len(y_values) > 1 else 0.0),
        class_labels=class_labels,
        explained_variance_ratio=[float(value) for value in getattr(pca, "explained_variance_ratio_", [])],
        points=points,
        grid=grid,
        statistics=statistics,
    )


def _prepare_analysis_inputs(
    df: pd.DataFrame,
    feature_cols: list[str],
    preprocessing: dict[str, Any],
    *,
    run_cleansing: bool,
) -> tuple[pd.DataFrame, pd.DataFrame, list[str]]:
    working_df = df.copy()
    working_df = working_df.reset_index(drop=True)
    working_df["_row_id"] = np.arange(1, len(working_df) + 1)

    x_raw = columns(working_df, feature_cols).copy()
    numeric_cols = [col for col in x_raw.columns if pd.api.types.is_numeric_dtype(column(x_raw, col))]
    categorical_cols = [col for col in x_raw.columns if col not in numeric_cols]

    if run_cleansing and preprocessing.get("handle_missing") == "drop":
        drop_mask = x_raw.isna().any(axis=1)
        working_df = working_df.loc[~drop_mask].reset_index(drop=True)
        x_raw = columns(working_df, feature_cols).copy()
        numeric_cols = [col for col in x_raw.columns if pd.api.types.is_numeric_dtype(column(x_raw, col))]
        categorical_cols = [col for col in x_raw.columns if col not in numeric_cols]

    if run_cleansing:
        missing_method = preprocessing.get("handle_missing", "mean")
        for col in numeric_cols:
            numeric_series = to_numeric_series(column(x_raw, col))
            if missing_method == "mean":
                fill_value = numeric_series.mean()
            elif missing_method == "median":
                fill_value = numeric_series.median()
            elif missing_method == "zero":
                fill_value = 0
            else:
                fill_value = numeric_series.mean()
            x_raw[col] = numeric_series.fillna(fill_value)

        for col in categorical_cols:
            raw_series = column(x_raw, col)
            if raw_series.dropna().empty:
                fill_value = "unknown"
            else:
                fill_value = raw_series.mode(dropna=True).iloc[0]
            x_raw[col] = raw_series.fillna(fill_value).astype(str)

        if preprocessing.get("outlier_removal"):
            keep_mask = pd.Series(True, index=working_df.index)
            for col in numeric_cols:
                series = to_numeric_series(column(x_raw, col))
                q1 = series.quantile(0.25)
                q3 = series.quantile(0.75)
                iqr = q3 - q1
                lower = q1 - 1.5 * iqr
                upper = q3 + 1.5 * iqr
                keep_mask &= series.between(lower, upper, inclusive="both")
            working_df = working_df.loc[keep_mask].reset_index(drop=True)
            x_raw = x_raw.loc[keep_mask].reset_index(drop=True)

    encoded_parts: list[pd.DataFrame] = []
    if numeric_cols:
        numeric_frame = cast(pd.DataFrame, columns(x_raw, numeric_cols).apply(pd.to_numeric, errors="coerce"))
        encoded_parts.append(numeric_frame)
    if categorical_cols:
        categorical_frame = columns(x_raw, categorical_cols).astype(str)
        encoding = preprocessing.get("categorical_encoding", "label")
        if encoding == "onehot":
            encoded_parts.append(pd.get_dummies(categorical_frame, prefix=categorical_cols, dummy_na=False))
        else:
            label_encoded = pd.DataFrame(index=categorical_frame.index)
            for col in categorical_cols:
                codes, _ = pd.factorize(column(categorical_frame, col), sort=True)
                label_encoded[col] = codes.astype(float)
            encoded_parts.append(label_encoded)

    if not encoded_parts:
        raise AnalysisInputError("前処理後に使える説明変数がありません。")

    x_model = pd.concat(encoded_parts, axis=1)

    if run_cleansing and preprocessing.get("normalization", "minmax") != "none":
        norm_type = preprocessing.get("normalization", "minmax")
        scaler = None
        if norm_type == "minmax":
            from sklearn.preprocessing import MinMaxScaler

            scaler = MinMaxScaler()
        else:
            from sklearn.preprocessing import StandardScaler

            scaler = StandardScaler()
        x_scaled = scaler.fit_transform(x_model)
        x_model = pd.DataFrame(x_scaled, columns=x_model.columns, index=x_model.index)

    return working_df, x_model, numeric_cols


def _is_classification_target(y: pd.Series) -> bool:
    return (
        pd.api.types.is_object_dtype(y)
        or pd.api.types.is_string_dtype(y)
        or str(y.dtype).startswith("category")
    )


def _estimate_confidence(model: Any, features: pd.DataFrame | np.ndarray) -> np.ndarray:
    if hasattr(model, "predict_proba"):
        probs = model.predict_proba(features)
        return np.max(probs, axis=1)
    if hasattr(model, "decision_function"):
        raw_scores = model.decision_function(features)
        scores = np.asarray(raw_scores)
        if scores.ndim == 1:
            return 1 / (1 + np.exp(-np.abs(scores)))
        shifted = scores - np.max(scores, axis=1, keepdims=True)
        exp_scores = np.exp(shifted)
        probs = exp_scores / np.clip(exp_scores.sum(axis=1, keepdims=True), 1e-9, None)
        return np.max(probs, axis=1)
    return np.full(shape=(len(features),), fill_value=0.5, dtype=float)


def _stringify(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, float) and pd.isna(value):
        return None
    return str(value)


def _compute_cluster_centroids(points: list[BoundaryPoint], labels: list[str]) -> dict[str, tuple[float, float]]:
    centroids: dict[str, tuple[float, float]] = {}
    for label in labels:
        label_points = [point for point in points if (point.cluster_id or "unknown") == label]
        if not label_points:
            continue
        xs = [point.x for point in label_points]
        ys = [point.y for point in label_points]
        centroids[label] = (float(np.mean(xs)), float(np.mean(ys)))
    return centroids


def _predict_grid_cluster(x: float, y: float, centroids: dict[str, tuple[float, float]]) -> tuple[str | None, float]:
    if not centroids:
        return None, 0.0
    distances: list[tuple[str, float]] = []
    for label, (cx, cy) in centroids.items():
        distance = float(np.linalg.norm(np.array([x - cx, y - cy])))
        distances.append((label, distance))
    distances.sort(key=lambda item: item[1])
    nearest_label, nearest_distance = distances[0]
    if len(distances) == 1:
        confidence = 1.0 / (1.0 + nearest_distance)
        return nearest_label, max(0.0, min(1.0, confidence))
    second_distance = distances[1][1]
    confidence = 1.0 - (nearest_distance / max(second_distance, 1e-6))
    return nearest_label, max(0.0, min(1.0, confidence))
