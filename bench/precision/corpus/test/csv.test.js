import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv } from "../src/index.js";

test("parses plain rows", () => {
  assert.deepEqual(parseCsv("a,b\n1,2\n"), [["a", "b"], ["1", "2"]]);
});
