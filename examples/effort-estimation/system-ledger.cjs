"use strict";

const { basename, join, resolve } = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { demoPython, runWorker } = require("../shared/python-worker.cjs");
const { timestamp } = require("../../src/kakudo/js/effort/system-input.js");

async function pinLedger(bundle, file) {
  const selected = bundle.factors.filter(factor => factor.ledgerId);
  if (!selected.length) throw new Error("係数に台帳の ledgerId を指定してください。");
  const asOf = timestamp(bundle.project.asOf, "見積基準日時");
  const ids = [...new Set(selected.map(factor => factor.ledgerId))];
  if (ids.some(id => typeof id !== "string" || !/^[A-Z][A-Z0-9]*-\d+$/.test(id))) throw new Error("台帳の係数IDを確認してください。");
  const signal = AbortSignal.timeout(7000);
  const table = await runWorker(demoPython(), join(__dirname, "system-ledger.py"), "ledger", { file: resolve(file), asOf, ids }, signal);
  const next = structuredClone(bundle);
  next.inputs ??= [];
  const existing = new Set([...next.inputs, ...(next.derived ?? [])].map(row => row.id));
  const references = new Map();
  for (const [ledgerId, { low, base, high, unit, revision, date, source, basis, evidence }] of Object.entries(table)) {
    const pinned = { label: "台帳 " + ledgerId, low, base, high, unit,
      kind: low === high ? "fixed" : "bounds", basis: source === "ACTUAL" ? "actual" : "provisional",
      source: basename(file) + " " + ledgerId + "／" + revision + "　" + basis,
      availableAt: date + "T00:00:00.000Z", ledger: { id: ledgerId, revision, document: basename(file), evidence } };
    const same = next.inputs.find(({ id, ...row }) => isDeepStrictEqual(row, pinned));
    if (same) {
      references.set(ledgerId, { id: same.id, revision });
      continue;
    }
    let index = 1;
    while (existing.has("ledger_factor_" + index)) index++;
    const id = "ledger_factor_" + index;
    existing.add(id);
    references.set(ledgerId, { id, revision });
    next.inputs.push({ id, ...pinned });
  }
  for (const factor of next.factors.filter(row => row.ledgerId)) {
    const { id, revision } = references.get(factor.ledgerId);
    factor.coefficient = id;
    factor.version = revision;
  }
  return next;
}

module.exports = { pinLedger };
