import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createItem, validateItem } from "../src/item.ts";

describe("item", () => {
  it("createItem fills defaults", () => {
    const item = createItem({ id: "i1", userId: "u1", title: "write docs", now: () => 1000 });
    assert.equal(item.done, false);
    assert.equal(item.priority, "normal");
    assert.equal(item.revision, 0);
    assert.deepEqual(item.conflict_log, []);
  });

  it("validateItem rejects bad input", () => {
    const base = createItem({ id: "i1", userId: "u1", title: "ok", now: () => 1000 });
    assert.deepEqual(validateItem(base), []);
    assert.notEqual(validateItem({ ...base, title: "" }).length, 0);
  });
});
