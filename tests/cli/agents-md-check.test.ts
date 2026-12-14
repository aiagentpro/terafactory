// (FR-EXEC-01, NFR-INSTALL-01, ADR-072): doctor flags lines of
// AGENTS.md that contradict the loop, and its size in the prompt; it never
// edits the file. Synthetic AGENTS.md text only.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENTS_MD_PROMPT_BYTES, agentsMdChecks } from "../../cli/src/cli/agents-md-check.ts";
import { runDoctor } from "../../cli/src/cli/doctor.ts";

function withAgents<T>(text: string, fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "tera-agents-md-"));
  try {
    writeFileSync(join(root, "AGENTS.md"), text);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CONFLICTING = [
  "# Team conventions",
  "",
  "## Git",
  "- One branch per epic, one commit per story, one PR per epic.",
  "- When the story is done, commit your changes and push them.",
  "- Never push to main yourself.",
  "- The Release Agent merges each epic after review.",
  "- Phase 8 rewrites this file.",
  "",
  "## Code",
  "- Use the shared error helper.",
  "",
].join("\n");

describe("AGENTS.md against the loop (KT-242)", () => {
  it("names each contradicting line with its number and why, and leaves the rest alone", () => {
    withAgents(CONFLICTING, (root) => {
      const checks = agentsMdChecks(root);
      assert.deepEqual(checks.map((c) => [c.name, c.ok]), [
        ["AGENTS.md line 4 contradicts the loop", false],
        ["AGENTS.md line 5 contradicts the loop", false],
        ["AGENTS.md line 7 contradicts the loop", false],
        ["AGENTS.md line 8 contradicts the loop", false],
      ]);
      assert.match(checks[0]!.detail!, /^"- One branch per epic, one commit per story, one PR per epic\.": the loop makes one branch per ticket\./);
      assert.match(checks[1]!.detail!, /the loop commits, pushes and opens pull requests itself; the agent never does/);
      assert.match(checks[2]!.detail!, /names a role or phase of another pipeline/);
      assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), CONFLICTING, "nothing edits the file");
    });
  });

  it("does not flag a line that forbids what it names, or terafactory's own block", () => {
    const own = "<!-- terafactory:start -->\nThe loop commits your changes and opens the pull request.\n<!-- terafactory:end -->\n";
    withAgents(`# Rules\n- Do not commit your changes or open a PR yourself.\n- git push is banned for agents.\n${own}`, (root) => {
      assert.deepEqual(agentsMdChecks(root), []);
    });
  });

  it("reports a file too large for the prompt with its largest sections, and nothing for a small clean one", () => {
    const big = ["# Notes", "## Small", "a", `## Large\n${"x".repeat(AGENTS_MD_PROMPT_BYTES)}`, `## Medium\n${"y".repeat(500)}`].join("\n");
    withAgents(big, (root) => {
      const [size] = agentsMdChecks(root);
      assert.equal(size!.name, "AGENTS.md size in the prompt");
      assert.match(size!.detail!, /past 16000: it is sent whole on every attempt\. Largest sections: "Large" \(\d+ bytes\), "Medium" \(\d+ bytes\), "Small" \(\d+ bytes\)\./);
    });
    withAgents("# Rules\n- Use the shared error helper.\n", (root) => assert.deepEqual(agentsMdChecks(root), []));
  });

  it("is part of doctor", async () => {
    await withAgents(CONFLICTING, async (root) => {
      const report = await runDoctor(root);
      assert.ok(report.checks.some((c) => c.name === "AGENTS.md line 4 contradicts the loop" && !c.ok));
      assert.equal(report.allOk, false);
    });
  });
});
