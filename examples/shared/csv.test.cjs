"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const csv = require("../../src/kakudo/js/data/csv.js");

test("toCsvは既存の書き出しと同じ引用符規則で出す", () => {
  assert.equal(csv.toCsv([["a", "b,c"], ['d"e', null]]), 'a,"b,c"\n"d""e",\n');
  assert.equal(csv.toCsv([["x"]]), "x\n");
});

test("toCsvの出力をcsvRowsで読み戻せる", () => {
  const rows = csv.csvRows(csv.toCsv([["名前", "値"], ["a,b", '1"2']]));
  assert.deepEqual(rows.map(({ fields }) => fields), [["名前", "値"], ["a,b", '1"2']]);
});
