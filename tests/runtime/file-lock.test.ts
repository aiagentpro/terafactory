// Cross-process exclusive lock used by the event log (W8-INTAKE-001).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LockTimeoutError, STALE_LOCK_MS, withFileLock } from "../../cli/src/runtime/file-lock.ts";

function withDir(body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "tera-lock-"));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("withFileLock", () => {
  it("holds the lock only for the callback and returns its value", () => {
    withDir((dir) => {
      const lock = join(dir, "a.lock");
      assert.equal(
        withFileLock(lock, () => existsSync(lock)),
        true,
      );
      assert.equal(existsSync(lock), false);
    });
  });

  it("releases the lock when the callback throws", () => {
    withDir((dir) => {
      const lock = join(dir, "a.lock");
      assert.throws(() => withFileLock(lock, () => { throw new Error("boom"); }), /boom/);
      assert.equal(existsSync(lock), false);
    });
  });

  it("times out on a live lock held by someone else", () => {
    withDir((dir) => {
      const lock = join(dir, "a.lock");
      writeFileSync(lock, "123");
      assert.throws(() => withFileLock(lock, () => 1, 50), (err: unknown) => err instanceof LockTimeoutError && err.failureMode === "lock_timeout");
      assert.equal(existsSync(lock), true, "a live lock is never broken");
    });
  });

  it("breaks a stale lock left by a crashed holder", () => {
    withDir((dir) => {
      const lock = join(dir, "a.lock");
      writeFileSync(lock, "123");
      const old = (Date.now() - STALE_LOCK_MS - 1_000) / 1000;
      utimesSync(lock, old, old);
      assert.equal(withFileLock(lock, () => "ran", 1_000), "ran");
    });
  });
});
