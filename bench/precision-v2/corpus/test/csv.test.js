import { test } from "node:test";
import assert from "node:assert/strict";
import { exportOrders, parseCsv } from "../src/csv.js";
test("parses CSV", () => assert.deepEqual(parseCsv("a,b\nc,d"), [["a", "b"], ["c", "d"]]));
test("exports orders for the bank", () => assert.equal(exportOrders([{ id: "o1", items: [{ sku: "a", priceCents: 1234, qty: 1 }] }]), "id,total\no1,USD 12.34"));
