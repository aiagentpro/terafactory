import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("keeps commas inside quoted fields", () => {
  assert.deepEqual(api.parseCsv('a,"b,c",d\n'), [["a", "b,c", "d"]]);
});
test("reads doubled quotes as one", () => {
  assert.deepEqual(api.parseCsv('"say ""hi"""'), [['say "hi"']]);
});
test("parses plain rows as before", () => {
  assert.deepEqual(api.parseCsv("a,b\n1,2\n"), [["a", "b"], ["1", "2"]]);
});
