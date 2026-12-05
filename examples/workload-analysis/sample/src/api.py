"""Synthetic catalog scanned as text for the workload analysis demo."""

from fastapi import FastAPI
import httpx

app = FastAPI()


@app.get("/items")
def list_items(cursor):
    cursor.execute("SELECT id FROM items ORDER BY id LIMIT 100")
    items = cursor.fetchall()
    details = []
    for item in items:
        cursor.execute("SELECT name FROM details WHERE item_id = ?", (item[0],))
        details.append(cursor.fetchone())
    return details


@app.get("/totals")
def totals(session):
    return session.query(Sale).join(Item).group_by(Item.category).order_by(Item.category).limit(10).all()


@app.get("/exchange")
def exchange_rates():
    return httpx.get("https://rates.example.invalid/current")


def batch_save(cursor, rows):
    cursor.executemany("INSERT INTO totals VALUES (?, ?)", rows)
    cursor.commit()


def compare(items, filters):
    count = 0
    for item in items:
        for prefix in filters:
            count += item == prefix
    return count


def report(values):
    return sorted(values)


def mystery(payload):
    return implementation_from_another_package(payload)
