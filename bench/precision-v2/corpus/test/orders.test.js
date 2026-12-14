import { test } from "node:test";
import assert from "node:assert/strict";
import { orderTotal, placeOrder } from "../src/orders.js";
test("an order costs its items", () => assert.equal(orderTotal(placeOrder([{ sku: "a", priceCents: 100, qty: 3 }], "2026-03-01")), 300));
