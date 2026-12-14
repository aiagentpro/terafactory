// Halt-log writer used by the loop (W3-CORE-006). Verifies entries this
// writer produces are byte-compatible with the existing bash-adapter
// reader (cli/src/audit/chain-verifier.ts) and stay correctly ordered
// even when several entries land in the same millisecond.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeHaltLogEntry } from "../../cli/src/audit/halt-log-writer.ts";
import { verifyChain } from "../../cli/src/audit/chain-verifier.ts";

describe("writeHaltLogEntry", () => {
  it("writes a single entry that verifies as a clean chain", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-haltwriter-"));
    writeHaltLogEntry(cwd, { failureMode: "operator_stop", traceId: "t1", context: { unit_id: "u1" } });
    const result = verifyChain(cwd);
    assert.equal(result.status, "ok");
    assert.equal(result.entriesChecked, 1);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("chains many rapid entries with the same trace_id into a valid, correctly-ordered chain", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-haltwriter-"));
    for (let i = 0; i < 20; i++) {
      writeHaltLogEntry(cwd, { failureMode: "operator_stop", traceId: "same-trace", context: { i: String(i) } });
    }
    const files = readdirSync(join(cwd, ".terafactory", "runtime", "halt-log")).filter((f) => f.endsWith(".yaml"));
    assert.equal(files.length, 20, "every entry must get a distinct filename, none overwritten");
    const result = verifyChain(cwd);
    assert.equal(result.status, "ok", JSON.stringify(result.breaks));
    assert.equal(result.entriesChecked, 20);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("keeps a multi-line detail with quotes and backslashes as one readable value", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-haltwriter-"));
    const detail = 'subprocess exited before responding\nThe agent\'s last output:\nError: "not logged in" at C:\\agent';
    const path = writeHaltLogEntry(cwd, { failureMode: "harness_unavailable", traceId: "t2", context: { detail } });
    assert.equal((parseYaml(readFileSync(path, "utf8")) as { context: { detail: string } }).context.detail, detail);
    assert.equal(verifyChain(cwd).status, "ok");
    rmSync(cwd, { recursive: true, force: true });
  });
});
