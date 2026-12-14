import { test } from "node:test";
import assert from "node:assert/strict";
import { findPromo } from "../src/promotions.js";
test("finds a promotion by code", () => assert.equal(findPromo("SPRING10").percent, 10));
