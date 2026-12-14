// (ADR-066 D3, ADR-060): with no CI to read checks from, the
// project's agent drafts them read-only on a throwaway worktree; the draft is
// validated as the config is, nothing is written until a person saves it,
// and the saving commit records who drafted and who approved it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { checksFromAnswer, draftChecks } from "../../cli/src/services/checks-draft.ts";
import { describeSettings, saveSettings } from "../../cli/src/services/settings.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const SKILL = join(ROOT, "factory", "skills", "checks-drafting");
const CONFIG = "project:\n  name: t\n  languages: [go]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands: {}\nfactory:\n  harness: codex\n";
const ANSWER = [
  "I read the Makefile and go.mod.",
  "",
  "```yaml",
  "commands:",
  "  lint:",
  "    run: go vet ./...",
  "  unit:",
  "    run: |",
  "      go mod download",
  "      gotestsum --junitfile report.xml ./...",
  "    report: { format: junit-xml, path: report.xml }",
  "    needs: [{ name: postgres, port: 5432 }]",
  "```",
].join("\n");

function repo(): { root: string; git: (...a: string[]) => ReturnType<typeof spawnSync>; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-checks-draft-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, "agentic.config.yaml"), CONFIG);
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  active_states: [Ready]\n---\nWork.\n");
  writeFileSync(join(root, "Makefile"), "test:\n\tgo test ./...\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An agent that answers `answer` and, like a careless one, tries to write in its worktree. */
function scripted(answer: string, exit = 0): HarnessClient & { seen: { worktree: string; prompt: string }[] } {
  const none = new NoneHarnessClient();
  const seen: { worktree: string; prompt: string }[] = [];
  return {
    seen,
    run: async (_u, w, p) => {
      seen.push({ worktree: w, prompt: readFileSync(p, "utf8") });
      writeFileSync(join(w, "stray.txt"), "written by the agent\n");
      return { unit_id: "draft", exit_code: exit, terminal_state: exit === 0 ? "end_turn" : "error", final_message: answer, files_written: [], cost: { tokens_in: 0, tokens_out: 0, usd: 0, duration_ms: 1 } } as never;
    },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("the agent drafts the checks (KT-198)", () => {
  it("drafts on a throwaway worktree, validated as the config is, and changes nothing in the repository", async () => {
    const r = repo();
    try {
      const agent = scripted(ANSWER);
      const d = await draftChecks(r.root, { harness: agent, agent: "codex", base: "main", skill: SKILL, terafactoryRoot: ROOT });
      assert.deepEqual(d, { ok: true, drafted_by: "codex", checks: [
        { name: "lint", run: "go vet ./..." },
        { name: "unit", run: "go mod download\ngotestsum --junitfile report.xml ./...", report: { format: "junit-xml", path: "report.xml" }, needs: [{ name: "postgres", host: "localhost", port: 5432 }] },
      ] });
      const { worktree, prompt } = agent.seen[0]!;
      assert.notEqual(worktree, r.root, "the agent works on a copy, never the checkout");
      assert.match(prompt, /drafting the checks for this repository[\s\S]*Do not change any file and do not run\s+anything/);
      assert.equal(existsSync(worktree), false, "the worktree is removed");
      assert.equal(existsSync(join(r.root, "stray.txt")), false, "what the agent wrote never reaches the repository");
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG, "the config is unchanged until a person saves");
      assert.equal(r.git("status", "--porcelain", "--", ".", ":!.terafactory").stdout, "", "no file of the repository changed (the draft's record is terafactory's own)");
      const drafts = join(runtimeDir(r.root), "drafts");
      const kept = readdirSync(drafts).find((f) => f.startsWith("checks-"))!;
      assert.equal(readFileSync(join(drafts, kept, "answer.md"), "utf8"), ANSWER, "the draft stays on record: what it was asked and what it answered");
    } finally {
      r.cleanup();
    }
  });

  it("says why when the agent fails, or answers with nothing the config would take", async () => {
    const r = repo();
    try {
      const deps = { agent: "codex", base: "main", skill: SKILL, terafactoryRoot: ROOT };
      assert.deepEqual(await draftChecks(r.root, { ...deps, harness: scripted("rate limited", 1) }), { ok: false, detail: "codex could not draft the checks: rate limited" });
      assert.deepEqual(await draftChecks(r.root, { ...deps, harness: scripted("Run make test.") }), { ok: false, detail: "codex answered with no YAML block of checks; add the checks by hand" });
    } finally {
      r.cleanup();
    }
  });

  it("refuses a draft the config would refuse: a bad name, a report with no format, a host that could carry shell text, too many", async () => {
    const block = (yaml: string) => `\`\`\`yaml\n${yaml}\n\`\`\``;
    assert.match(JSON.stringify(await checksFromAnswer(block("commands:\n  Unit Tests: npm test"), ROOT)), /config would refuse/);
    assert.match(JSON.stringify(await checksFromAnswer(block("commands:\n  unit: { run: npm test, report: { path: r.xml } }"), ROOT)), /config would refuse/);
    assert.match(JSON.stringify(await checksFromAnswer(block("commands:\n  unit: { run: npm test, needs: [{ name: db, host: 'x;rm -rf /', port: 5432 }] }"), ROOT)), /config would refuse/);
    assert.deepEqual(await checksFromAnswer(block(`commands:\n${Array.from({ length: 11 }, (_, i) => `  c${i}: echo ${i}`).join("\n")}`), ROOT), { problem: "more than 10 checks" });
    assert.deepEqual(await checksFromAnswer(block("commands:\n  unit: \"  \""), ROOT), { problem: "the unit check has no command" });
    assert.deepEqual(await checksFromAnswer("```yaml\nchecks: [npm test]\n```", ROOT), { problem: "no checks under commands" });
  });

  it("saves an approved draft with a commit that names the drafting agent and the person who approved it, the draft edited first", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), { readiness: (agent) => ({ agent, installed: true, signedIn: true, ready: true }), runnerBin: () => true });
      const drafted = [{ name: "lint", run: "go vet ./..." }, { name: "unit", run: "go test ./...", report: { format: "junit-xml" as const, path: "report.xml" } }];
      const edited = drafted.map((c) => (c.name === "unit" ? { ...c, run: "gotestsum --junitfile report.xml ./..." } : c));
      const saved = await saveSettings(r.root, ROOT, { ...view.values, checks: edited, required_gates: ["command.lint", "command.unit"], drafted_by: "codex" }, { id: "priya", roles: ["admin", "engineering_lead"] }, { readiness: (agent) => ({ agent, installed: true, signedIn: true, ready: true }), runnerBin: () => true });
      assert.deepEqual([...saved.changed].sort(), ["checks", "required_gates"]);
      const message = r.git("log", "-1", "--format=%B").stdout as string;
      assert.match(message, /^Change factory settings: checks, required_gates \(terafactory floor, checks drafted by codex and approved\)\n\nTera-Operator: priya/);
      assert.deepEqual((await loadConfig(r.root, ROOT)).project.commands["unit"], { run: "gotestsum --junitfile report.xml ./...", report: { format: "junit-xml", path: "report.xml" } }, "what the person corrected is what is saved");
    } finally {
      r.cleanup();
    }
  });
});
