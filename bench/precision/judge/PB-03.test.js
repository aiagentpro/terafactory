import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("leaves short text alone", () => {
  assert.equal(api.truncate("Blue shirt", 10), "Blue shirt");
});
test("cuts at a word and appends an ellipsis, within max", () => {
  assert.equal(api.truncate("Blue cotton shirt", 12), "Blue cotton…");
  assert.equal(api.truncate("Blue cotton shirt", 11), "Blue…");
  assert.ok(api.truncate("Blue cotton shirt with pockets", 20).length <= 20);
});
test("cuts a single long word", () => {
  assert.equal(api.truncate("Supercalifragilistic", 6), "Super…");
});
