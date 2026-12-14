import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
const srcDir = new URL("../src/", import.meta.url);
const sources = () => readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, srcDir), "utf8")).join("\n");
test("the module and its export are gone, every other export kept", () => {
  assert.equal(existsSync(new URL("legacy.js", srcDir)), false);
  assert.equal("legacyRound" in api, false);
  for (const name of ["formatMoney", "cartTotal", "applyDiscount", "slugify", "addDays", "isWeekend", "restock", "parseCsv", "loadConfig"]) assert.equal(typeof api[name], "function", name);
});
