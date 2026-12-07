"""Generate the reproducible CSV inputs and browser report for this demo."""

import argparse
from collections import defaultdict
import csv
from datetime import datetime, timedelta, timezone
import gzip
import io
import json
from pathlib import Path
import random
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

from kakudo.process_mining import analyze


DEMO = Path(__file__).resolve().parent
JST = ZoneInfo("Asia/Tokyo")
EVENT_FIELDS = {
    "erp": ("record_id", "order_no", "action", "occurred_at", "instance_id"),
    "approval": ("request_event_id", "order_no", "transition", "occurred_at", "request_id"),
    "wms": ("wms_event_id", "source_order_ref", "action", "occurred_at_utc", "operation_id"),
}


def after(time: datetime, *, hours: int = 0, minutes: int = 0, seconds: int = 0) -> datetime:
    return time + timedelta(hours=hours, minutes=minutes, seconds=seconds)


class Sample:
    def __init__(self) -> None:
        self.orders: dict[str, tuple] = {}
        self.events: dict[str, list[tuple]] = defaultdict(list)

    def event(self, source: str, order: str, activity: str, time: datetime, instance: str = "") -> tuple:
        rows = self.events[source]
        if source == "wms":
            time = time.astimezone(timezone.utc)
        record = (f"{source}-{len(rows) + 1:05}", order, activity, time.isoformat(), instance)
        rows.append(record)
        return record

    def open_order(self, number: int, *, high_value: bool = False, day: int | None = None, mode: str = "single") -> tuple:
        order = f"ORD-{number:04}"
        received = datetime(2026, 11, day or 4 + (number - 1) % 23, 16, tzinfo=JST)
        self.orders[order] = (received, None, 120_000 if high_value else 35_000, mode)
        self.event("erp", order, "ORDER_CREATED", received)
        return order, received

    def deadline(self, order: str, due: datetime) -> None:
        received, _, amount, mode = self.orders[order]
        self.orders[order] = (received, due, amount, mode)

    def ship(self, order: str, ready: datetime, *, late: bool = False, automatic: bool = False) -> datetime:
        instruction = after(ready, minutes=40)
        shipped = after(instruction, hours=1, minutes=30)
        self.event("wms", order, "STOCK_RESERVED", after(ready, minutes=10))
        self.event("erp", order, "SHIP_INSTRUCTION_CREATED", instruction)
        if automatic:
            self.event("erp", order, "WMS_REQUEST_STARTED", after(instruction, seconds=1), "transfer-1")
            self.event("erp", order, "WMS_REQUEST_COMPLETED", after(instruction, seconds=11), "transfer-1")
        self.event("wms", order, "PICK_STARTED", after(instruction, minutes=22))
        self.event("wms", order, "PICK_COMPLETED", after(instruction, minutes=42))
        self.event("wms", order, "PACK_COMPLETED", after(instruction, minutes=62))
        self.event("wms", order, "SHIPMENT_CONFIRMED", shipped, "shipment-1")
        self.event("erp", order, "SHIPMENT_RESULT_RECEIVED", after(shipped, minutes=2))
        self.deadline(order, shipped + timedelta(hours=-2 if late else 3))
        return shipped

    def approve(self, order: str, requested: datetime, *, retry: bool) -> datetime:
        if retry:
            self.event("approval", order, "REQUESTED", after(requested, minutes=-60), "approval-1")
            self.event("approval", order, "STARTED", after(requested, minutes=-15), "approval-1")
            self.event("approval", order, "RETURNED", after(requested, minutes=-5), "approval-1")
        instance = "approval-2" if retry else "approval-1"
        started = after(requested, hours=14)
        granted = after(started, minutes=2)
        self.event("approval", order, "REQUESTED", requested, instance)
        self.event("approval", order, "STARTED", started, instance)
        self.event("approval", order, "APPROVED", granted, instance)
        return granted


def exceptions(sample: Sample) -> None:
    order, received = sample.open_order(791, high_value=True, day=1)
    sample.ship(order, after(received, hours=1))
    order, received = sample.open_order(792, high_value=True)
    shipped = sample.ship(order, after(received, hours=1))
    sample.event("approval", order, "APPROVED", after(shipped, minutes=13), "approval-1")
    order, received = sample.open_order(793, high_value=True)
    sample.ship(order, after(received, hours=1))
    order, received = sample.open_order(794, high_value=True)
    sample.deadline(order, after(received, hours=24))
    order, _ = sample.open_order(795)
    sample.deadline(order, datetime(2026, 12, 1, 18, tzinfo=JST))
    order, received = sample.open_order(796, high_value=True)
    sample.event("approval", order, "REQUESTED", after(received, hours=2), "approval-1")
    completed = after(received, hours=20, minutes=17)
    sample.event("approval", order, "APPROVED", completed, "approval-1")
    sample.ship(order, completed, late=True)
    order, received = sample.open_order(797, high_value=True)
    shipped = sample.ship(order, after(received, hours=1))
    sample.event("approval", order, "APPROVED", shipped, "approval-1")
    order, received = sample.open_order(798)
    shipped = sample.ship(order, after(received, hours=1))
    record = sample.events["wms"][-1]
    sample.events["wms"].append((*record[:3], after(shipped, seconds=20).isoformat(), record[4]))
    order, received = sample.open_order(799, mode="split")
    shipped = sample.ship(order, after(received, hours=1))
    sample.event("wms", order, "SHIPMENT_CONFIRMED", after(shipped, hours=1), "shipment-2")
    order, received = sample.open_order(800)
    sample.event("erp", order, "ORDER_CANCELLED", after(received, hours=1))


def make_sample() -> Sample:
    sample = Sample()
    for number in range(1, 431):
        order, received = sample.open_order(number)
        sample.ship(order, after(received, hours=1, minutes=number % 23), late=number <= 7, automatic=True)
    for number in range(431, 621):
        order, received = sample.open_order(number, high_value=True)
        granted = sample.approve(order, after(received, hours=2), retry=number <= 435)
        sample.ship(order, granted, late=number <= 442, automatic=True)
    for number in range(621, 726):
        order, received = sample.open_order(number)
        returned = after(received, minutes=40)
        confirmed = after(returned, hours=5, minutes=20)
        sample.event("erp", order, "ADDRESS_RETURNED", returned, "address-1")
        sample.event("erp", order, "ADDRESS_CONFIRMED", confirmed, "address-1")
        sample.ship(order, confirmed, late=number <= 651)
    for number in range(726, 791):
        order, received = sample.open_order(number)
        requested = after(received, minutes=20)
        answer = after(requested, hours=4, minutes=35)
        sample.event("erp", order, "STOCK_CHECK_REQUESTED", requested, "stock-1")
        sample.event("wms", order, "STOCK_CHECK_ANSWERED", answer, "stock-1")
        if number <= 730:
            requested = after(answer, minutes=10)
            answer = after(requested, minutes=15)
            sample.event("erp", order, "STOCK_CHECK_REQUESTED", requested, "stock-2")
            sample.event("wms", order, "STOCK_CHECK_ANSWERED", answer, "stock-2")
        sample.ship(order, answer, late=number <= 747)
    exceptions(sample)

    sample.events["wms"].append(next(row for row in sample.events["wms"] if row[2] == "SHIPMENT_CONFIRMED"))
    sample.event("wms", "ORD-UNMATCHED", "SHIPMENT_CONFIRMED", datetime(2026, 11, 9, 9, tzinfo=JST))
    updates = 10_000 - sum(map(len, sample.events.values()))
    assert updates >= 0
    order_ids = list(sample.orders)
    for index in range(updates):
        order = order_ids[index % len(order_ids)]
        received = sample.orders[order][0]
        sample.event("erp", order, "ORDER_METADATA_UPDATED", after(received, seconds=2 + index // len(order_ids)))
    return sample


def csv_gzip(path: Path, fields: tuple[str, ...], rows: list[tuple]) -> None:
    text = io.StringIO(newline="")
    writer = csv.writer(text, lineterminator="\n")
    writer.writerow(fields)
    writer.writerows(rows)
    with path.open("wb") as file:
        with gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as stream:
            stream.write(text.getvalue().encode("utf-8"))


def browser_report(report: dict) -> str:
    cases = report["cases"]
    header = json.dumps({key: value for key, value in report.items() if key != "cases"}, ensure_ascii=False, indent=2)
    lines = ",\n".join("    " + json.dumps(case, ensure_ascii=False, separators=(",", ":")) for case in cases)
    return (
        "// Generated by synthetic.py from analysis.yaml and its CSVs.\n"
        "globalThis.KakudoProcessMiningSample = " + header[:-2] + ',\n  "cases": [\n'
        + lines + "\n  ]\n};\n"
    )


def build(work: Path) -> list[Path]:
    sample = make_sample()
    (work / "analysis.yaml").write_bytes((DEMO / "analysis.yaml").read_bytes())
    (work / "fixtures").mkdir()
    orders = Path("fixtures/orders.csv.gz")
    csv_gzip(work / orders, ("order_no", "order_dt", "promised_ship_at", "total_amount", "shipment_mode"), [
        (key, received.isoformat(), due.isoformat() if due else "", amount, mode)
        for key, (received, due, amount, mode) in sample.orders.items()
    ])
    outputs = [orders]
    shuffle = random.Random(202611)
    for source, fields in EVENT_FIELDS.items():
        path = Path(f"fixtures/{source}.csv.gz")
        shuffle.shuffle(sample.events[source])
        csv_gzip(work / path, fields, sample.events[source])
        outputs.append(path)
    report = analyze(work / "analysis.yaml")
    assert report["summary"]["input_events"] == 10_000
    bundle = Path("demo-report.js")
    (work / bundle).write_text(browser_report(report), encoding="utf-8")
    return [*outputs, bundle]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify the checked-in fixture and report")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="kakudo-mining-", dir=DEMO) as directory:
        work = Path(directory)
        for path in build(work):
            generated = work / path
            target = DEMO / path
            if args.check:
                read = (lambda value: gzip.decompress(value.read_bytes())) if path.suffix == ".gz" else Path.read_bytes
                if not target.is_file() or read(generated) != read(target):
                    parser.exit(1, f"{path}: generated data is out of date\n")
            else:
                target.parent.mkdir(exist_ok=True)
                generated.replace(target)


if __name__ == "__main__":
    main()
