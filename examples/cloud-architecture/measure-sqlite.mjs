import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";

const rowCount = 10_000;
const requestsPerRun = 5_000;
const runs = 5;
const directory = mkdtempSync(join(tmpdir(), "kakudo-sqlite-"));
let db;

try {
  db = new Database(join(directory, "items.sqlite"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL, visits INTEGER NOT NULL DEFAULT 0)");
  const insert = db.query("INSERT INTO items (id, body) VALUES (?, ?)");
  const body = "a".repeat(2_048);
  db.transaction(() => {
    for (let id = 1; id <= rowCount; id++) insert.run(id, body);
  })();

  const read = db.query("SELECT id, body, visits FROM items WHERE id = ?");
  const write = db.query("UPDATE items SET visits = visits + ? WHERE id = ?");
  async function handle(request) {
    const id = Number(new URL(request.url).pathname.slice("/items/".length));
    if (request.method === "PATCH") {
      const { increment } = await request.json();
      return Response.json({ updated: write.run(increment, id).changes });
    }
    return Response.json(read.get(id));
  }

  async function measure(offset) {
    const elapsedMs = [];
    const cpuStart = process.cpuUsage();
    for (let index = 0; index < requestsPerRun; index++) {
      const id = ((index + offset) * 1879) % rowCount + 1;
      const writeRequest = index % 10 === 0;
      const start = performance.now();
      const request = new Request(`http://localhost/items/${id}`, writeRequest ? { method: "PATCH", body: '{"increment":1}' } : undefined);
      const response = await handle(request);
      await response.arrayBuffer();
      elapsedMs.push(performance.now() - start);
    }
    const { user, system } = process.cpuUsage(cpuStart);
    elapsedMs.sort((a, b) => a - b);
    return {
      cpuMsPerRequest: (user + system) / (requestsPerRun * 1_000),
      elapsedP95Ms: elapsedMs[Math.ceil(requestsPerRun * 0.95) - 1],
      rssMiB: process.memoryUsage.rss() / 2 ** 20,
    };
  }

  await measure(0);
  const results = [];
  for (let run = 0; run < runs; run++) results.push(await measure(run * requestsPerRun));
  console.log(JSON.stringify({ bun: Bun.version, cpu: cpus()[0]?.model, rowCount, requestsPerRun, results }, null, 2));
} finally {
  db?.close();
  rmSync(directory, { recursive: true, force: true });
}
