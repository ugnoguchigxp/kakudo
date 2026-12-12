"""Expose the workbook operations to Kakudo's local demo worker."""

from pathlib import Path

from fastapi import FastAPI

from kakudo.tabular_prediction.contracts import PredictionSettings

from .routers import explorations, jobs, model_workflows, workbooks


class SampleWorkbookResponse(workbooks.WorkbookUploadResponse):
    comparison_defaults: PredictionSettings | None = None


def create_app(sample: Path) -> FastAPI:
    app = FastAPI(title="TabuLens in Kakudo", docs_url=None, redoc_url=None, openapi_url=None)

    @app.post("/api/workbooks/sample", response_model=SampleWorkbookResponse)
    def import_sample():
        settings = sample.with_name("prediction-settings.json")
        defaults = PredictionSettings.model_validate_json(settings.read_bytes()) if settings.is_file() else None
        workbook = workbooks.import_workbook(sample.read_bytes(), sample.name)
        return SampleWorkbookResponse(workbook_id=workbook.workbook_id, sheets=workbook.sheets, comparison_defaults=defaults)

    for name, module in (("workbooks", workbooks), ("jobs", jobs), ("explorations", explorations),
                         ("model-workflows", model_workflows)):
        app.include_router(module.router, prefix=f"/api/{name}")
    return app
