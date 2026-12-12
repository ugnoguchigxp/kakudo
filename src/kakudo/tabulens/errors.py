class AnalysisInputError(ValueError):
    """An analysis error with a message that can be shown in the UI."""


def analysis_error_message(error: Exception, fallback: str) -> str:
    return str(error) if isinstance(error, AnalysisInputError) else fallback
