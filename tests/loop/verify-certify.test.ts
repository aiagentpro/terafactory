// The loop verifies and certifies (W2-CERT-001/006, FR-VERIFY-01,
// FR-CERT-01/02, design.md §3.2 steps 6–7, §9.2–§9.4): each attempt's commit
// runs the trusted policy's `command.*` gates before anything is pushed, a
// FAIL goes back to the agent, and a unit that reaches verifying is
// certified from persisted evidence. Real git, the none adapters, and a
// scripted agent that writes files.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";
import { PROJECT, scriptedAgent, write, unitEvents, certificates } from "../helpers/loop-fixtures.ts";

describe("the loop verifies each attempt and certifies the unit", () => {
  it("certifies a unit whose required gate passes, with evidence and certificate in the project", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: scriptedAgent([write("ok")]) });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      assert.deepEqual(unitEvents(repo.root, "gate.finished").map((p) => [p.gate_id, p.outcome]), [["command.test_unit", "PASS"], ["test.integrity", "PASS"]]);
      assert.deepEqual(unitEvents(repo.root, "certify.decided").map((p) => p.verdict), ["CERTIFIED"]);
      assert.ok(unitEvents(repo.root, "unit.state_changed").some((p) => p.to === "certified"));
      assert.equal(certificates(repo.root).length, 1, "the certificate lands in the project's .terafactory, not the unit worktree's");
      assert.match(readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8"), /Outcome: PASS/);
    } finally {
      repo.cleanup();
    }
  });

  it("feeds a failing gate's output back to the agent and certifies once the next attempt fixes it", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const agent = scriptedAgent([write("broken"), write("ok")]);
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") {
        assert.equal(unit.attempts, 2);
        assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      }
      assert.match(agent.prompts[1]!, /command\.test_unit failed \(`test ! -e built\.txt \|\| grep -qx ok built\.txt`\)/);
      assert.deepEqual(unitEvents(repo.root, "gate.finished").filter((p) => p.gate_id === "command.test_unit").map((p) => p.outcome), ["FAIL", "PASS"]);
    } finally {
      repo.cleanup();
    }
  });

  it("runs the trusted policy's command, so an agent that rewrites its own config cannot pass the gate", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const weaken = (worktree: string) => {
        write("broken")(worktree);
        const config = join(worktree, "agentic.config.yaml");
        writeFileSync(config, readFileSync(config, "utf8").replace('test_unit: "test ! -e built.txt || grep -qx ok built.txt"', 'test_unit: "true"'));
      };
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: scriptedAgent([weaken]) });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "halted");
      if (unit.kind === "halted") {
        // The scripted agent writes the same rewrite again: its second attempt changes nothing, so the check is not run again.
        assert.equal(unit.reason, "no_progress");
        assert.match(unit.detail, /attempt 2 changed nothing, so its failing checks \(command\.test_unit\) would fail again/);
      }
      assert.deepEqual(haltLogCodes(repo.root), ["no_progress"]);
      const store = new EvidenceStore({ repoRoot: repo.root });
      const tree = spawnSync("git", ["rev-parse", "tera/CERT-1^{tree}"], { cwd: repo.root, encoding: "utf8" }).stdout.trim();
      const evidence = store.lookupGate(tree, "command.test_unit");
      assert.equal(evidence.state, "recorded");
      if (evidence.state === "recorded") assert.equal(evidence.valid[0]!.producer.command, "test ! -e built.txt || grep -qx ok built.txt");
    } finally {
      repo.cleanup();
    }
  });

  it("halts a unit not_certified, naming NOT_CERTIFIED, and learns the halt, when a required gate never ran (KT-206)", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const config = join(repo.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, command.lint]"));
      spawnSync("git", ["commit", "-qam", "require lint, which the project does not configure"], { cwd: repo.root });
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: scriptedAgent([write("ok")]) });
      const unit = dispatched[0]!;
      // on_not_run defaults to not_certified: a required gate that never ran is not certified (FR-CERT-02), and the unit halts with a recovery.
      assert.equal(unit.kind === "halted" && unit.reason, "not_certified");
      if (unit.kind === "halted") assert.match(unit.detail, /came back NOT_CERTIFIED/);
      assert.deepEqual(unitEvents(repo.root, "gate.finished").map((p) => [p.gate_id, p.outcome]), [["command.test_unit", "PASS"], ["command.lint", "NOT_RUN"], ["test.integrity", "PASS"]]);
      assert.equal(unitEvents(repo.root, "unit.state_changed").some((p) => p.to === "certified"), false);
      assert.match(readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8"), /Outcome: HALT\(not_certified\)/);
    } finally {
      repo.cleanup();
    }
  });
});

describe("a retry reads its failing checks' full output and its previous change (KT-480, ADR-092)", () => {
  it("names the redacted full log and the previous attempt's diff in the retry prompt, and they go with the workspace", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      // Synthetic, built at runtime so no scanner reads it as a key.
      const token = "ghp_" + "Q".repeat(36);
      const config = join(repo.root, "agentic.config.yaml");
      // A failing check that prints far more than the prompt's tail, a secret among its first lines; the command's own text has neither.
      writeFileSync(config, readFileSync(config, "utf8").replace('test_unit: "test ! -e built.txt || grep -qx ok built.txt"', `test_unit: "test ! -e built.txt || grep -qx ok built.txt || { echo first-line-of-the-log | tr a-z A-Z; echo token ghp_$(printf 'Q%.0s' $(seq 36)); echo app.py:3:1: F401 os imported but unused; seq 1 3000; exit 1; }"`));
      spawnSync("git", ["commit", "-qam", "a check that prints its whole run"], { cwd: repo.root });
      const read: { log: string; diff: string; logPath: string; diffPath: string }[] = [];
      const agent = scriptedAgent([write("broken"), (worktree) => {
        const prompt = agent.prompts[1]!;
        const logPath = /Full output: (\S+)/.exec(prompt)?.[1] ?? "";
        const diffPath = /Your previous attempt's change: (\S+)/.exec(prompt)?.[1] ?? "";
        read.push({ log: readFileSync(logPath, "utf8"), diff: readFileSync(diffPath, "utf8"), logPath, diffPath });
        write("ok")(worktree);
      }]);
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(dispatched[0]!.kind, "verifying");
      const [seen] = read;
      assert.ok(seen, "the retry read both files it was named");
      const unitHome = join(runtimeDir(repo.root), "feedback");
      assert.ok(seen.logPath.startsWith(unitHome) && seen.logPath.endsWith("/2/command.test_unit.log"), seen.logPath);
      assert.ok(seen.diffPath.endsWith("/2/previous-attempt.diff"), seen.diffPath);
      assert.ok(!agent.prompts[1]!.includes("FIRST-LINE-OF-THE-LOG"), "the prompt keeps only the tail");
      assert.match(agent.prompts[1]!, /Errors it printed:\n- app\.py: F401 os imported but unused/, "an error printed before the tail is named in the prompt (KT-500)");
      assert.match(seen.log, /^FIRST-LINE-OF-THE-LOG\n/, "the file has the whole output");
      assert.match(seen.log, /\n3000\n$/);
      assert.ok(!seen.log.includes(token) && seen.log.includes("[REDACTED]"), "a secret the check printed is redacted in the file (AC2)");
      assert.match(seen.diff, /^\+broken$/m, "the previous attempt's change against the base");
      assert.ok(!existsSync(seen.logPath) && !existsSync(seen.diffPath), "the files go with the unit's workspace (AC3)");
      const told = unitEvents(repo.root, "attempt.feedback").map((p) => String(p.text));
      assert.ok(told.some((t) => t.includes(`Full output: ${seen.logPath}`) && t.includes(`Your previous attempt's change: ${seen.diffPath}`)), "the floor shows where the retry was pointed");
    } finally {
      repo.cleanup();
    }
  });
});

describe("a local check the default branch already fails, through the real loop (KT-213)", () => {
  it("halts baseline_failing after one attempt instead of sending the base's failure to the agent", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const config = join(repo.root, "agentic.config.yaml");
      // A second required check that fails on main before any change: legacy.txt has never existed.
      writeFileSync(config, readFileSync(config, "utf8").replace('test_unit: "test ! -e built.txt || grep -qx ok built.txt"', 'test_unit: "test ! -e built.txt || grep -qx ok built.txt"\n    legacy: "test -e legacy.txt"').replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, command.legacy]"));
      spawnSync("git", ["commit", "-qam", "require a check main already fails"], { cwd: repo.root });
      const agent = scriptedAgent([write("ok")]);
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.deepEqual(dispatched.map((d) => (d.kind === "halted" ? [d.kind, d.reason] : [d.kind])), [["halted", "baseline_failing"]]);
      assert.equal(agent.prompts.length, 1, "the base's failure is never the agent's next attempt");
      assert.ok(haltLogCodes(repo.root).includes("baseline_failing"));
    } finally {
      repo.cleanup();
    }
  });
});
