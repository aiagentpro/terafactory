// The steps after setup name choosing the agent only while none is chosen.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configuredHarness, nextStepsAfterSetup } from "../../cli/src/cli/next-steps.ts";

describe("the steps after setup", () => {
  it("lead with choosing the agent while none is chosen, numbered in order", () => {
    const text = nextStepsAfterSetup(false);
    assert.match(text, /^Next:\n  1\. Choose the agent: set factory\.harness/);
    assert.match(text, /\n  2\. Sign the agent in[\s\S]*\n  5\. terafactory run --once/);
  });

  it("do not tell a project that has an agent to choose one, and renumber from the sign-in", () => {
    const text = nextStepsAfterSetup(true);
    assert.doesNotMatch(text, /Choose the agent/);
    assert.match(text, /^Next:\n  1\. Sign the agent in[\s\S]*\n  4\. terafactory run --once/);
  });

  it("read the agent from the project's file: set means chosen", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-next-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\nfactory:\n  harness: codex\n");
      assert.equal(configuredHarness(root), "codex");
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\nfactory:\n  harness: none\n");
      assert.equal(configuredHarness(root), "none");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
