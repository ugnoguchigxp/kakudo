"""Contract checks for JSON arrays returned by imported OpenAPI operations."""
from pathlib import Path

import pytest

from kakudo.integration.contracts import validate_wire
from kakudo.integration.dsl import DslError
from kakudo.integration.schema import load_openapi_system


SPECS = Path(__file__).parents[1] / "spec/assets/semantic-integration-openapi"


def test_root_array_contract_checks_every_row_and_keeps_empty_lookup_results():
    employees = load_openapi_system(SPECS / "hr.yaml").get_api("listEmployees").response_fields
    sample = {"employeeId": "E1", "email": "example@example.test", "fullName": "Test"}
    validate_wire(employees, [sample])
    with pytest.raises(DslError, match=r"MISSING_REQUIRED \$\[1\]\.email"):
        validate_wire(employees, [sample, {"employeeId": "E2", "fullName": "Test"}])
    with pytest.raises(DslError, match=r"INVALID_ARRAY \$"):
        validate_wire(employees, sample)
    lookup = load_openapi_system(SPECS / "org.json").get_api("findDepartments")
    validate_wire(lookup.response_fields, [])
    validate_wire(lookup.response_fields, [{"departmentId": "D100"}])
    jobs = load_openapi_system(SPECS / "hr.yaml").get_api("listJobs")
    with pytest.raises(DslError, match=r"INVALID_TYPE \$\[1\]"):
        validate_wire(jobs.response_fields, ["job", False])
