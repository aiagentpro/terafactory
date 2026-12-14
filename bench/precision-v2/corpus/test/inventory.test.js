import { test } from "node:test";
import assert from "node:assert/strict";
import { reserve, restock } from "../src/inventory.js";
test("restocks", () => assert.deepEqual(restock({ a: 1 }, "a", 2), { a: 3 }));
test("reserves", () => assert.equal(reserve({ a: 5 }, [{ sku: "a", qty: 2 }]).a, 3));
