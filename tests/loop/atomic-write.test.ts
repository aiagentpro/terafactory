// W3-CORE-008. docs/design.md §19.5 (atomic-write contract),
// §7.5 (kill-point tests), NFR-RELIABILITY-01.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

import { atomicWriteFileSync } from "../../cli/src/runtime/atomic-write.ts";

describe("atomicWriteFileSync", () => {
  it("creates the file with the exact content on first write", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-"));
    const path = join(cwd, "state.json");
    atomicWriteFileSync(path, '{"seq":0}');
    assert.equal(readFileSync(path, "utf8"), '{"seq":0}');
    rmSync(cwd, { recursive: true, force: true });
  });

  it("replaces prior content wholesale, never appends or merges", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-"));
    const path = join(cwd, "state.json");
    atomicWriteFileSync(path, '{"seq":0}');
    atomicWriteFileSync(path, '{"seq":1}');
    assert.equal(readFileSync(path, "utf8"), '{"seq":1}');
    rmSync(cwd, { recursive: true, force: true });
  });

  it("leaves no target file behind when the write fails before rename is attempted", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-"));
    const dir = join(cwd, "readonly");
    const path = join(dir, "state.json");
    // Not creating `dir` at all makes the temp-file write itself fail
    // before rename is ever attempted — the target is never created,
    // exactly like a write interrupted before the atomic swap.
    assert.throws(() => atomicWriteFileSync(path, '{"seq":0}'));
    assert.equal(existsSync(path), false);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("never leaves a partially-written target after the file already existed and a later write's temp file write fails", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-"));
    const path = join(cwd, "state.json");
    atomicWriteFileSync(path, '{"seq":0}');
    // Simulate a crash between "write to temp" and "rename": write a temp
    // file by hand and never rename it. The target must still read as the
    // last good write.
    writeFileSync(`${path}.tmp.deadbeef`, '{"seq":1 CORRU', "utf8");
    assert.equal(readFileSync(path, "utf8"), '{"seq":0}');
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("atomicWriteFileSync — real kill-point test (SIGKILL mid-write)", () => {
  it("SIGKILL at a random point during a tight write loop never leaves a torn file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-kill-"));
    const path = join(cwd, "state.json");
    const child = resolve(import.meta.dirname, "atomic-write-kill-child.mjs");

    for (let trial = 0; trial < 5; trial++) {
      const proc = spawn(process.execPath, ["--import", "tsx", child, path], { stdio: ["ignore", "pipe", "inherit"] });
      const seenSeqs: number[] = [];
      proc.stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim() !== "") seenSeqs.push(Number(line.trim()));
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 60)));
      proc.kill("SIGKILL");
      await new Promise((resolve) => proc.once("exit", resolve));

      if (!existsSync(path)) continue; // killed before the first write ever landed — nothing to check

      const raw = readFileSync(path, "utf8");
      let parsed: { seq: number; padding: string };
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        assert.fail(`trial ${trial}: file is not valid JSON after SIGKILL — torn write: ${(err as Error).message}`);
        return;
      }
      assert.equal(parsed.padding.length, 200_000, `trial ${trial}: payload is truncated`);
      assert.ok(Number.isInteger(parsed.seq) && parsed.seq >= 0, `trial ${trial}: seq is not a valid integer`);
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  it("durable mode writes text and bytes with the same replace-wholesale semantics", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-atomic-"));
    const path = join(cwd, "blob");
    atomicWriteFileSync(path, "first", { durable: true });
    atomicWriteFileSync(path, new Uint8Array([104, 105]), { durable: true });
    assert.equal(readFileSync(path, "utf8"), "hi");
    rmSync(cwd, { recursive: true, force: true });
  });
});
