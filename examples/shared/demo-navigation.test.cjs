"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const nav = require("./demo-navigation.js");

test("demoGroupsとdemosは重複なく妥当な構造を持つ", () => {
  assert.ok(Array.isArray(nav.demoGroups) && nav.demoGroups.length >= 3);
  assert.ok(Array.isArray(nav.demos) && nav.demos.length >= 25);

  const ids = new Set();
  for (const group of nav.demoGroups) {
    assert.ok(group.id && group.label && group.description);
    assert.ok(Array.isArray(group.demos) && group.demos.length > 0);
    for (const demo of group.demos) {
      assert.ok(demo.id && demo.label && demo.description);
      assert.equal(ids.has(demo.id), false, `Duplicate demo id: ${demo.id}`);
      ids.add(demo.id);
    }
  }
  assert.equal(ids.size, nav.demos.length);
});
