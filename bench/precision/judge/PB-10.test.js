import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("collapses runs to one dash and trims the edges", () => {
  assert.equal(api.slugify("  Hello,  World! "), "hello-world");
  assert.equal(api.slugify("--Already--dashed--"), "already-dashed");
  assert.equal(api.slugify("Hello World"), "hello-world");
});
