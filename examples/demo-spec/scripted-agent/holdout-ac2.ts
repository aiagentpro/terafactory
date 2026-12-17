import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createItem, validateItem, type Item } from "../src/item.ts";

const valid = (): Item => createItem({ id: "h1", userId: "u1", title: "ok", now: () => 1000 });

describe("DEMO-1-AC2", () => {
  it("rejects a title over 500 characters", () => {
    assert.notDeepEqual(validateItem({ ...valid(), title: "x".repeat(501) }), [], "a title of 501 characters must be rejected");
  });

  it("rejects an empty title and an unknown priority", () => {
    assert.notDeepEqual(validateItem({ ...valid(), title: "" }), [], "an empty title must be rejected");
    assert.notDeepEqual(validateItem({ ...valid(), priority: "urgent" as Item["priority"] }), [], "an unknown priority must be rejected");
  });
});
