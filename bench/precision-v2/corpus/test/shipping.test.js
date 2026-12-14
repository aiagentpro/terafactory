import { test } from "node:test";
import assert from "node:assert/strict";
import { shippingCost } from "../src/shipping.js";
test("ships in the US for 4.99", () => assert.equal(shippingCost(1000, "US"), 499));
