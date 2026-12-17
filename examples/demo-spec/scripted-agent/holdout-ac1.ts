import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createItem } from "../src/item.ts";

describe("DEMO-1-AC1", () => {
  it("fills the defaults from a title", () => {
    const item = createItem({ id: "h1", userId: "u1", title: "ok", now: () => 1000 });
    assert.equal(item.done, false, "done must be false");
    assert.equal(item.priority, "normal", "priority must be normal");
    assert.equal(item.revision, 0, "revision must be 0");
    assert.deepEqual(item.conflict_log, [], "conflict_log must be empty");
  });
});
