import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  verifyChain,
  computeEntryHash,
  haltLogDir,
} from "../../cli/src/audit/chain-verifier.ts";

function buildEntry(opts: {
  haltId: string;
  prevHash: string;
  failureMode: string;
  workflow: string;
}): string {
  // Mirror the bash writer: build the body without content_hash, hash
  // that, then append content_hash as the last line.
  const partial = [
    `halt_id: "${opts.haltId}"`,
    `trace_id: "test-trace"`,
    `workflow: "${opts.workflow}"`,
    `phase: "implement"`,
    `failure_mode: "${opts.failureMode}"`,
    `timestamp: "2026-04-29T00:00:00Z"`,
    `prev_content_hash: "${opts.prevHash}"`,
    `context:`,
    `  what: "test"`,
    "",
  ].join("\n");
  const hash = createHash("sha256").update(partial, "utf8").digest("hex");
  return `${partial}content_hash: "${hash}"\n`;
}

describe("computeEntryHash", () => {
  it("hashes the partial entry (everything before content_hash:)", () => {
    const partial = `halt_id: "x"\ntrace_id: "y"\n`;
    const fullWithHash = `${partial}content_hash: "abc123"\n`;
    const expected = createHash("sha256").update(partial, "utf8").digest("hex");
    assert.equal(computeEntryHash(fullWithHash), expected);
  });
});

describe("verifyChain", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-audit-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("returns no-chain when halt-log dir doesn't exist", () => {
    const result = verifyChain(cwd);
    assert.equal(result.status, "no-chain");
    assert.equal(result.entriesChecked, 0);
  });

  it("returns no-chain when halt-log dir is empty", () => {
    mkdirSync(haltLogDir(cwd), { recursive: true });
    const result = verifyChain(cwd);
    assert.equal(result.status, "no-chain");
  });

  it("validates a single entry chained from GENESIS", () => {
    const dir = haltLogDir(cwd);
    const entry1 = buildEntry({
      haltId: "halt-001",
      prevHash: "GENESIS",
      failureMode: "build_fix_ceiling",
      workflow: "build",
    });
    writeFileSync(join(dir, "2026-04-29T00-00-00Z-001.yaml"), entry1);

    const result = verifyChain(cwd);
    assert.equal(result.status, "ok");
    assert.equal(result.entriesChecked, 1);
    assert.ok(result.chainTipHash);
    assert.equal(result.breaks.length, 0);
  });

  it("validates a multi-entry chain", () => {
    const dir = haltLogDir(cwd);
    const entry1 = buildEntry({
      haltId: "halt-001",
      prevHash: "GENESIS",
      failureMode: "build_fix_ceiling",
      workflow: "build",
    });
    const hash1 = computeEntryHash(entry1);
    const entry2 = buildEntry({
      haltId: "halt-002",
      prevHash: hash1,
      failureMode: "merge_conflict_unresolvable",
      workflow: "build",
    });
    writeFileSync(join(dir, "2026-04-29T00-00-00Z-001.yaml"), entry1);
    writeFileSync(join(dir, "2026-04-29T01-00-00Z-002.yaml"), entry2);

    const result = verifyChain(cwd);
    assert.equal(result.status, "ok");
    assert.equal(result.entriesChecked, 2);
  });

  it("detects a broken-link when prev_content_hash doesn't match the previous entry", () => {
    const dir = haltLogDir(cwd);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    const entry1 = buildEntry({
      haltId: "halt-001",
      prevHash: "GENESIS",
      failureMode: "build_fix_ceiling",
      workflow: "build",
    });
    // Lie about the prev hash on entry 2 — claim it chains to entry 1
    // with a wrong hash.
    const entry2 = buildEntry({
      haltId: "halt-002",
      prevHash: "0000000000000000000000000000000000000000000000000000000000000000",
      failureMode: "merge_conflict_unresolvable",
      workflow: "build",
    });
    writeFileSync(join(dir, "2026-04-29T00-00-00Z-001.yaml"), entry1);
    writeFileSync(join(dir, "2026-04-29T01-00-00Z-002.yaml"), entry2);

    const result = verifyChain(cwd);
    assert.equal(result.status, "broken-link");
    assert.equal(result.breaks.length, 1);
    assert.equal(result.breaks[0]!.status, "broken-link");
  });

  it("detects a hash-mismatch when content_hash was tampered with", () => {
    const dir = haltLogDir(cwd);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    const partial = [
      `halt_id: "halt-tamper"`,
      `trace_id: "test"`,
      `workflow: "build"`,
      `phase: "implement"`,
      `failure_mode: "build_fix_ceiling"`,
      `timestamp: "2026-04-29T00:00:00Z"`,
      `prev_content_hash: "GENESIS"`,
      `context:`,
      `  what: "test"`,
      "",
    ].join("\n");
    // Use a wrong content_hash.
    const tampered = `${partial}content_hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"\n`;
    writeFileSync(join(dir, "2026-04-29T00-00-00Z-tamper.yaml"), tampered);

    const result = verifyChain(cwd);
    assert.equal(result.status, "hash-mismatch");
  });

  it("detects malformed entries (missing content_hash field)", () => {
    const dir = haltLogDir(cwd);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "2026-04-29T00-00-00Z-broken.yaml"),
      `halt_id: "x"\ntrace_id: "y"\n`,
    );
    const result = verifyChain(cwd);
    assert.equal(result.status, "malformed-entry");
  });
});
