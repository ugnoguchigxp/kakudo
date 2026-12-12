"""Take a UTF-8 snapshot of one worksheet using only its stored values."""

from collections import Counter
from contextlib import closing, contextmanager
import csv
from datetime import date, datetime, time
from io import StringIO
from pathlib import Path
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import DocumentError


def _text(value, utc_offset):
    if isinstance(value, datetime) and value.tzinfo is None and utc_offset is not None:
        return value.isoformat() + utc_offset
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, bool):
        return str(value).lower()
    return "" if value is None else str(value)


def _headings(cells):
    headings = [_text(cell.value, None).strip() for cell in cells]
    while headings and not headings[-1]:
        headings.pop()
    if not headings or "" in headings or len(headings) != len(set(headings)):
        raise DocumentError("invalid_spreadsheet_header", row=1)
    return headings


def _snapshot(formulas, values, target, remaining, utc_offset):
    # Ignore declared worksheet dimensions and use the rows present in the file.
    formulas.reset_dimensions()
    values.reset_dimensions()
    rows = zip(formulas.iter_rows(), values.iter_rows(), strict=True)
    original_header, header = next(rows, ((), ()))
    if any(cached.data_type == "e" or (raw.value is not None and cached.value is None)
           for raw, cached in zip(original_header, header, strict=True)):
        raise DocumentError("invalid_spreadsheet_header", row=1)
    headings = _headings(header)
    width = len(headings)
    uncached = Counter()
    errors = Counter()
    buffer = StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\n")
    with target.open("wb") as output:
        def write(row):
            nonlocal remaining
            writer.writerow(row)
            data = buffer.getvalue().encode("utf-8")
            if len(data) > remaining:
                raise DocumentError("spreadsheet_snapshot_too_large")
            output.write(data)
            remaining -= len(data)
            buffer.seek(0)
            buffer.truncate(0)

        write(headings)
        for row_number, (original, stored) in enumerate(rows, 2):
            if any(cell.value is not None for cell in original[width:]):
                raise DocumentError("spreadsheet_row_exceeds_header", row=row_number)
            if not any(cell.value is not None for cell in original):
                write([])
                continue
            row = [""] * width
            for index, (raw, cached) in enumerate(zip(original[:width], stored[:width], strict=True)):
                if cached.data_type == "e":
                    errors[headings[index]] += 1
                elif raw.data_type == "f" and cached.value is None:
                    uncached[headings[index]] += 1
                else:
                    row[index] = _text(cached.value, utc_offset)
            write(row)
    return {"conversion_version": 1, "uncached_formulas": dict(uncached), "cell_errors": dict(errors)}


@contextmanager
def _validated_package(source: Path):
    try:
        with ZipFile(source) as package:
            if sum(entry.file_size for entry in package.infolist()) > MAX_PAYLOAD_BYTES:
                raise DocumentError("spreadsheet_expansion_too_large")
        yield
    except DocumentError:
        raise
    except (BadZipFile, InvalidFileException, KeyError, ParseError, TypeError, ValueError) as error:
        raise DocumentError("invalid_spreadsheet") from error


def worksheet_names(source: Path) -> list[str]:
    with _validated_package(source), closing(load_workbook(source, read_only=True, data_only=True, keep_links=False)) as book:
        return [sheet.title for sheet in book.worksheets]


def snapshot_sheet(source: Path, target: Path, sheet: str, remaining: int, utc_offset: str | None):
    with _validated_package(source):
        with (
            closing(load_workbook(source, read_only=True, data_only=False, keep_links=False)) as formulas,
            closing(load_workbook(source, read_only=True, data_only=True, keep_links=False)) as values,
        ):
            if sheet not in values.sheetnames:
                raise DocumentError("spreadsheet_sheet_not_found", sheet_name=sheet)
            worksheet = values[sheet]
            if worksheet not in values.worksheets:
                raise DocumentError("spreadsheet_sheet_is_not_table", sheet_name=sheet)
            return _snapshot(formulas[sheet], worksheet, target, remaining, utc_offset)
