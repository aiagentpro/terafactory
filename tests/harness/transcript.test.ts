// the attempt transcript is on disk as the agent works, and every
// line is redacted before it is written (NFR-SECURITY-01).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveTranscript } from "../../cli/src/harness/transcript.ts";

const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

describe("live transcript", () => {
  it("appends each line as it happens, redacted, and finish returns the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-transcript-"));
    try {
      const t = liveTranscript(join(dir, "prompt.md"), "[thread/start]");
      t.write(`[command] export KEY=${AWS_EXAMPLE_KEY}`);
      const midTurn = readFileSync(join(dir, "transcript"), "utf8");
      assert.match(midTurn, /\[thread\/start\]\n\[command\] export KEY=/);
      assert.doesNotMatch(midTurn, new RegExp(AWS_EXAMPLE_KEY), "a secret never reaches disk, even mid-turn");
      t.write("[turn/completed] status=completed");
      assert.equal(t.finish(), join(dir, "transcript"));
      assert.equal(readFileSync(join(dir, "transcript"), "utf8").split("\n").filter(Boolean).length, 3);
      assert.deepEqual(t.lines.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
