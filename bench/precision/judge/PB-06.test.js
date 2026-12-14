import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("joins fields and rows, with a final newline", () => {
  assert.equal(api.toCsv([["a", "b"], ["1", 2]]), "a,b\n1,2\n");
});
test("quotes fields with commas, quotes or newlines", () => {
  assert.equal(api.toCsv([["x,y", 'say "hi"', "two\nlines", "plain"]]), '"x,y","say ""hi""","two\nlines",plain\n');
});
