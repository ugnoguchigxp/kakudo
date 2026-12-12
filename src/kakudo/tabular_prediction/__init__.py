"""Validate whether a prediction can improve an existing decision."""

from importlib.metadata import PackageNotFoundError, version


def dependency_versions() -> dict[str, str | None]:
    versions = {}
    for name in ("numpy", "pandas", "scipy", "scikit-learn", "openpyxl"):
        try:
            versions[name] = version(name)
        except PackageNotFoundError:
            versions[name] = None
    return versions
