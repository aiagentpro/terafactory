// (ADR-092): a retry's feedback files are written redacted, capped,
// under the attempt's own folder and never outside it, and named by the path
// the next session sees. The end-to-end proof through the loop is in
// tests/loop/verify-certify.test.ts; the container's home in
// tests/runtime/docker-runner.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { attemptDiff, FEEDBACK_FILE_MAX_BYTES, feedbackFiles } from "../../cli/src/loop/feedback-files.ts";

describe("a retry's feedback files (KT-480)", () => {
  it("names each file by the path the session sees, and keeps it inside the attempt's folder", () => {
    const host = mkdtempSync(join(tmpdir(), "tera-feedback-"));
    try {
      const files = feedbackFiles({ host, seen: "/tera-home/feedback" });
      assert.equal(files.write(3, "command.test_unit.log", "out"), "/tera-home/feedback/3/command.test_unit.log");
      assert.equal(files.write(3, "../../escape", "x"), "/tera-home/feedback/3/__.._escape");
      assert.deepEqual(readdirSync(join(host, "3")).sort(), ["__.._escape", "command.test_unit.log"]);
      assert.ok(!existsSync(join(host, "escape")));
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  it("keeps the end of an output over the cap, and says what was cut", () => {
    const host = mkdtempSync(join(tmpdir(), "tera-feedback-"));
    try {
      const big = `${"a".repeat(FEEDBACK_FILE_MAX_BYTES)}THE FAILURE\n`;
      feedbackFiles({ host, seen: host }).write(1, "big.log", big);
      const kept = readFileSync(join(host, "1", "big.log"), "utf8");
      assert.match(kept, /^\[the first 12 bytes are cut; the end follows\]\n/);
      assert.ok(kept.endsWith("THE FAILURE\n"));
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  it("diffs the attempt against its base, and says nothing when git cannot", () => {
    const repo = mkdtempSync(join(tmpdir(), "tera-feedback-repo-"));
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    try {
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      git("checkout", "-q", "-b", "unit");
      spawnSync("sh", ["-c", "echo changed > f.txt"], { cwd: repo });
      git("add", "f.txt");
      git("commit", "-q", "-m", "attempt");
      assert.match(attemptDiff(repo, "main") ?? "", /^\+changed$/m);
      assert.equal(attemptDiff(repo, "no-such-base"), undefined);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
