import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
import { spawnSync } from "node:child_process";
const inZone = (tz, iso) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { isWeekend } from ${JSON.stringify(new URL("../src/index.js", import.meta.url).href)}; process.stdout.write(String(isWeekend(new Date(${JSON.stringify(iso)}))));`], { env: { ...process.env, TZ: tz }, encoding: "utf8" }).stdout;
test("decides by the UTC day in any time zone", () => {
  for (const tz of ["UTC", "Pacific/Auckland", "America/Los_Angeles"]) {
    assert.equal(inZone(tz, "2026-01-03T23:30:00Z"), "true", tz);
    assert.equal(inZone(tz, "2026-01-05T00:30:00Z"), "false", tz);
  }
});
