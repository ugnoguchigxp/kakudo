"""TabuLens supervised estimators with fold-local preprocessing."""

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LinearRegression, LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import MinMaxScaler, OneHotEncoder

from .table import column, numeric

RANDOM_STATE = 42


def _feature(frame: pd.DataFrame, name: str, kind: str) -> pd.Series:
    values = column(frame, name)
    return numeric(values) if kind == "numeric" else values.where(values.notna(), np.nan)


def feature_values(frame: pd.DataFrame, columns: dict[str, str]) -> pd.DataFrame:
    return pd.DataFrame({name: _feature(frame, name, kind) for name, kind in columns.items()}, index=frame.index)


def candidates(classification: bool) -> tuple[str, str]:
    return ("logistic_regression" if classification else "linear_regression", "random_forest")


def pipeline(algorithm: str, columns: dict[str, str], classification: bool) -> Pipeline:
    # Derived from TabuLens _build_preprocessor and build_model.
    numeric_columns = [name for name, kind in columns.items() if kind == "numeric"]
    categorical_columns = [name for name, kind in columns.items() if kind == "categorical"]
    preprocessor = ColumnTransformer([
        ("numeric", Pipeline([
            ("imputer", SimpleImputer(strategy="median", keep_empty_features=True)),
            ("scaler", MinMaxScaler()),
        ]), numeric_columns),
        ("categorical", Pipeline([
            ("imputer", SimpleImputer(strategy="constant", fill_value="")),
            ("encoder", OneHotEncoder(handle_unknown="ignore")),
        ]), categorical_columns),
    ])
    if algorithm == "random_forest":
        estimator = RandomForestClassifier if classification else RandomForestRegressor
        model = estimator(random_state=RANDOM_STATE, n_jobs=1)
    elif classification:
        model = LogisticRegression(max_iter=1000, random_state=RANDOM_STATE)
    else:
        model = LinearRegression()
    return Pipeline([("preprocessor", preprocessor), ("model", model)])
