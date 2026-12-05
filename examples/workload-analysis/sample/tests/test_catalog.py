@app.get("/test-endpoint")
def fake_endpoint(cursor):
    cursor.execute("DELETE FROM fixture")
