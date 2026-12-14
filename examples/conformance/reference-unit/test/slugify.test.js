import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("lower-cases and joins words with hyphens", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("drops punctuation and collapses separators", () => {
  assert.equal(slugify("  Terafactory: the Loop!  "), "terafactory-the-loop");
});

test("keeps digits", () => {
  assert.equal(slugify("Release 2 Notes"), "release-2-notes");
});
