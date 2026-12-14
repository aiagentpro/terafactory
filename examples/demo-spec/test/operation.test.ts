import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { createOperation } from "../src/operation.ts";

describe("createOperation (FR-1)", () => {
  it("records the write with its own id and the client timestamp", () => {
    const op = createOperation({ userId: "u1", itemId: "i1", kind: "update", fields: { title: "Buy milk" }, now: () => 1_000, newId: () => "op-1" });
    assert.deepEqual(op, { operation_id: "op-1", user_id: "u1", item_id: "i1", kind: "update", client_timestamp: 1_000, fields: { title: "Buy milk" } });
  });

  it("gives every operation a distinct UUID v4 by default", () => {
    const a = createOperation({ userId: "u1", itemId: "i1", kind: "create" });
    const b = createOperation({ userId: "u1", itemId: "i1", kind: "create" });
    assert.match(a.operation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(a.operation_id, b.operation_id);
  });

  it("refuses an operation without a user or an item", () => {
    assert.throws(() => createOperation({ userId: " ", itemId: "i1", kind: "create" }), /userId/);
    assert.throws(() => createOperation({ userId: "u1", itemId: "", kind: "create" }), /itemId/);
  });
});
