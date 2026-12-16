// Approving the codebase narrative on the floor writes terafactory's own file and commits it; the team's AGENTS.md is never edited.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { floorSettings } from "../../cli/src/services/control-context.ts";
import { NARRATIVE_FILE, readNarrative } from "../../cli/src/services/narrative.ts";

const GOOD = "### What it is\n\nA billing API.\n\n### Modules and boundaries\n\n`api/`.\n\n### How it runs and is deployed\n\nDocker.\n\n### Test conventions\n\npytest.\n\n### What the current base contains\n\nInvoices.";
const TEAM_AGENTS = "# Ours\n\nBe kind.\n";
const WHO = { id: "priya", roles: ["engineering_lead" as const] };

describe("approving the codebase narrative", () => {
  it("commits terafactory's own narrative file, names who approved it, and leaves AGENTS.md as the team wrote it", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-narrative-approve-"));
    const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "ci@test");
      git("config", "user.name", "CI");
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: demo\n  default_base: main\n  tracker: none\n  git_host: none\n");
      writeFileSync(join(root, "AGENTS.md"), TEAM_AGENTS);
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const result = await floorSettings(root).approveNarrative!(GOOD, WHO);
      assert.equal(result.committed, true);
      assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), TEAM_AGENTS, "the team's file is untouched");
      assert.equal(readNarrative(readFileSync(join(root, NARRATIVE_FILE), "utf8"))?.meta.by, "priya");
      assert.match(git("log", "-1", "--name-only", "--format=%s").stdout, new RegExp(`Approve the codebase narrative[\\s\\S]*${NARRATIVE_FILE.replace(".", "\\.")}`));
      assert.equal(git("status", "--porcelain").stdout, "", "nothing is left uncommitted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
