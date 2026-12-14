import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "../src/cart.js";
test("totals a cart", () => assert.equal(cartTotal([{ sku: "a", priceCents: 250, qty: 2 }]), 500));
