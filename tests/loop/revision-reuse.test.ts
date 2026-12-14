// QA 2026-10-16 (FR-INSPECT-01): the builder waited on the
// inspector, and every proof revision re-ran the project's checks and
// re-installed the base. A revision of the proofs changes no code: the
// project's checks over the same revision are not run again, and the base
// copy's install is made once for the unit.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { oncePerRevision } from "../../cli/src/loop/verify.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { scripted, stationProject, writeFiles } from "../stations/helpers.ts";

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", ...args], { cwd, encoding: "utf8" }).stdout.trim();

describe("verifying a revision whose code has not moved (QA 2026-10-16)", () => {
  it("runs the project's checks once per attempt and revision, and again when the commit moves or the attempt changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-once-"));
    try {
      git(root, "init", "-q");
      writeFileSync(join(root, "a.txt"), "1\n");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "one");
      const trusted = git(root, "rev-parse", "HEAD");
      let runs = 0;
      const step = oncePerRevision({ worktree: root, policy: { commit: trusted } as unknown as TrustedPolicy }, async () => (runs++, { kind: "passed" as const }));
      await step!(1);
      await step!(1);
      assert.equal(runs, 1, "the same attempt on the same revision: not run again");
      writeFileSync(join(root, "a.txt"), "2\n");
      git(root, "commit", "-q", "-am", "two");
      await step!(1);
      assert.equal(runs, 2, "the commit moved");
      await step!(2);
      assert.equal(runs, 3, "a new attempt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("installs the base copy once though the inspector corrects its proofs on it", async () => {
    const count = mkdtempSync(join(tmpdir(), "tera-setup-count-"));
    const kanban = "## Ready\n- [RR-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n";
    const f = stationProject(kanban, { inspector: `      setup_command: echo "$PWD" >> ${join(count, "setups")}\n` });
    try {
      // The first proof passes before any change; the correction turn makes it sound: two runs on the base.
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" }), writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      const builder = scripted([writeFiles({ "extra.txt": "yes\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 2, "the inspector was asked to correct its proof once");
      const base = readFileSync(join(count, "setups"), "utf8").trim().split("\n").filter((p) => p.endsWith("-base"));
      assert.equal(base.length, 1, "the base copy's install ran once for both runs on it");
    } finally {
      f.cleanup();
      rmSync(count, { recursive: true, force: true });
    }
  });
});
