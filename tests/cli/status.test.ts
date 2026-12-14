import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readStatus, formatStatus } from "../../cli/src/cli/status.ts";

describe("terafactory status", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-status-"));
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("returns no halts when .terafactory/runtime/ does not exist", () => {
    const result = readStatus(consumerRoot);
    assert.equal(result.recentHalts.length, 0);
    assert.match(formatStatus(result), /Recent halts: \(none\)/);
  });

  it("reads halt-log entries newest first and formats them", () => {
    const haltDir = join(consumerRoot, ".terafactory", "runtime", "halt-log");
    mkdirSync(haltDir, { recursive: true });
    writeFileSync(
      join(haltDir, "2026-09-25T12-00-00Z-a.yaml"),
      `halt_id: "halt-a"
context:
  unit_id: "KT-12"
failure_mode: "attempts_exhausted"
timestamp: "2026-09-25T12:00:00Z"
content_hash: "abc"
prev_content_hash: "GENESIS"
`,
    );
    writeFileSync(
      join(haltDir, "2026-09-25T13-00-00Z-b.yaml"),
      `halt_id: "halt-b"
context:
  unit_id: "KT-13"
failure_mode: "budget_exceeded"
timestamp: "2026-09-25T13:00:00Z"
content_hash: "def"
prev_content_hash: "abc"
`,
    );

    const result = readStatus(consumerRoot);
    assert.equal(result.recentHalts.length, 2);
    assert.equal(result.recentHalts[0]!.haltId, "halt-b");
    assert.equal(result.recentHalts[1]!.failureMode, "attempts_exhausted");
    const out = formatStatus(result);
    assert.match(out, /KT-13\s+budget_exceeded/);
  });

  it("skips a corrupted entry instead of failing", () => {
    const haltDir = join(consumerRoot, ".terafactory", "runtime", "halt-log");
    writeFileSync(join(haltDir, "2026-09-25T14-00-00Z-c.yaml"), "not: [valid");
    const result = readStatus(consumerRoot);
    assert.equal(result.recentHalts.length, 2);
  });
});
