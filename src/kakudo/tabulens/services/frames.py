"""Typed pandas selections: the stubs type ``df[key]`` as a union of DataFrame, Series and scalars."""

from collections.abc import Hashable
from typing import Any, cast

import numpy as np
import pandas as pd


def column(df: pd.DataFrame, name: Hashable) -> pd.Series:
    """Return the Series stored under a single column label."""
    return cast(pd.Series, df[name])


def columns(df: pd.DataFrame, names: list[Any]) -> pd.DataFrame:
    """Return the DataFrame holding a list of column labels."""
    return cast(pd.DataFrame, df[names])


def to_numeric_series(values: pd.Series | pd.Index | list | np.ndarray) -> pd.Series:
    """Coerce a Series to numbers, turning unparsable entries into NaN."""
    return cast(pd.Series, pd.to_numeric(values, errors="coerce"))
