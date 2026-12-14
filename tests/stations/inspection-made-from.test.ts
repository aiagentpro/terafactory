// (FR-INSPECT-01, FR-RUN-03, ADR-042, design.md §9.12): a unit
// continued by a recovery reuses the inspection kept for it only while what
// it was made from — the ticket, its criteria, the inspector's standard
// work and agent — is unchanged. A corrected ticket is inspected again, with
// a fresh base run; the old tests never judge the new ticket.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { floorControls } from "../../cli/src/services/control-context.ts";
import { recoverNow } from "../../cli/src/services/control.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const OP: Identity = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" };
const KANBAN = "## Ready\n- [MADE-1] Drop the old call\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n";
const rule = (pattern: string) => JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern, paths: ["src/**"] });

describe("a kept inspection and what it was made from (KT-250)", () => {
  it("inspects a corrected ticket again after correct_input, and judges the change by the new tests", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\nold_call\n" }, maxAttempts: 1 });
    try {
      // First pass: the builder leaves the call in place, so the rule fails and the unit halts.
      const first = scripted([writeFiles({ "holdout/AC-1.rule.json": rule("legacy_call") })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: first });
      assert.ok(eventsOf(f.root).some((e) => e.type === "unit.halted"));

      // The ticket is corrected: it was old_call that had to go.
      const kanban = join(f.root, "kanban.md");
      writeFileSync(kanban, readFileSync(kanban, "utf8").replace("nothing calls legacy_call", "nothing calls old_call"));
      const controls = floorControls(f.root, await loadConfig(f.root, REPO_ROOT))!;
      await recoverNow(f.root, "MADE-1", "correct_input", OP, controls.deps);

      const second = scripted([writeFiles({ "holdout/AC-1.rule.json": rule("old_call") })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n", "src/app.sh": "legacy_call\n" })]), inspectorHarness: second });
      assert.equal(second.prompts.length, 1, "the inspector was asked again");
      assert.match(second.prompts[0]!, /nothing calls old_call/);
      assert.equal(eventsOf(f.root).filter((e) => e.type === "inspection.finished").length, 2);
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED", "judged by the new rule and a new base run");
    } finally {
      f.cleanup();
    }
  });

  it("makes a kept inspection again when one of its rules no longer loads (AW-100)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1 });
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: scripted([writeFiles({ "holdout/AC-1.rule.json": rule("legacy_call") })]) });
      assert.ok(eventsOf(f.root).some((e) => e.type === "unit.halted"));
      // An inspection kept before its rules were checked: the rule is an array, not one rule.
      const runs = join(f.root, ".terafactory", "runtime", "runs");
      const kept = readdirSync(runs).map((r) => join(runs, r, "holdout", "MADE-1", "files", "holdout", "AC-1.rule.json")).find((p) => existsSync(p))!;
      writeFileSync(kept, `[${rule("legacy_call")}]`);
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("max_attempts: 1", "max_attempts: 2"));
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "two attempts"], { cwd: f.root });
      const controls = floorControls(f.root, await loadConfig(f.root, REPO_ROOT))!;
      await recoverNow(f.root, "MADE-1", "change_policy", OP, controls.deps);

      const again = scripted([writeFiles({ "holdout/AC-1.rule.json": rule("legacy_call") })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "src/app.sh": "new_call\n" })]), inspectorHarness: again });
      assert.equal(again.prompts.length, 1, "the inspection was made again, not kept");
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });

  it("keeps the hidden tests across change_policy: no new inspection while the ticket is unchanged, and the committed work is checked before the agent works (KT-404, KT-405)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1 });
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: scripted([writeFiles({ "holdout/AC-1.rule.json": rule("legacy_call") })]) });
      assert.ok(eventsOf(f.root).some((e) => e.type === "unit.halted"));
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("max_attempts: 1", "max_attempts: 2"));
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "two attempts"], { cwd: f.root });
      const controls = floorControls(f.root, await loadConfig(f.root, REPO_ROOT))!;
      await recoverNow(f.root, "MADE-1", "change_policy", OP, controls.deps);

      const inspector = scripted([]);
      const builder = scripted([writeFiles({ "src/app.sh": "new_call\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 0, "the kept tests judge it; the inspector is not asked again");
      assert.equal(eventsOf(f.root).filter((e) => e.type === "inspection.finished").length, 1);
      assert.match(builder.prompts[0]!, /AC-1/, "the builder is told what the committed work still fails");
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });
});
