// end to end: a required security gate runs in the loop like a
// command gate. A secret the scanner finds fails the attempt, the agent is
// told where, the next attempt that removes it certifies; a required scanner
// that is not installed leaves the gate NOT_RUN and certification fails
// closed. Real git, the none adapters, a scripted agent, a fake gitleaks
// that writes Gitleaks' own report, converted by the adapter (ADR-117).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
// The fake scanner reports a secret while config.ts holds the marker line, in Gitleaks' report format (gitleaks dir <target> ... --report-path <file>).
const FAKE_GITLEAKS = `#!/bin/sh\ntarget="$2"; out=""; prev=""; for a in "$@"; do [ "$prev" = "--report-path" ] && out="$a"; prev="$a"; done\nif grep -q LEAKED "$target/config.ts" 2>/dev/null; then printf '[{"RuleID":"generic-api-key","Description":"Generic API Key","File":"%s/config.ts","StartLine":1,"Secret":"LEAKED"}]' "$target" > "$out"; else printf '[]' > "$out"; fi\n`;

function project(): { root: string; bin: string; cleanup(): void } {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [SEC-1] Add config\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
    .replace("  required_gates: [command.test_unit]", "  required_gates: [command.test_unit, security.secrets]")
    .concat("security:\n  sast: none\n  secrets: gitleaks\n  deps: none\n");
  writeFileSync(join(f.root, "agentic.config.yaml"), config);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  const bin = mkdtempSync(join(tmpdir(), "tera-fake-gitleaks-"));
  writeFileSync(join(bin, "gitleaks"), FAKE_GITLEAKS);
  chmodSync(join(bin, "gitleaks"), 0o755);
  return { root: f.root, bin, cleanup: () => { f.cleanup(); rmSync(bin, { recursive: true, force: true }); } };
}

function agent(configOnAttempt: (attempt: number) => string): HarnessClient & { prompts: string[]; handed: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  // What a full output the prompt points at held while the agent worked, as the agent would read it.
  const handed: string[] = [];
  let worktree = "";
  const attempt = (w: string, p: string) => {
    prompts.push(readFileSync(p, "utf8"));
    const full = /Full output: (\S+)/.exec(prompts.at(-1)!)?.[1];
    if (full) handed.push(readFileSync(full, "utf8"));
    writeFileSync(join(w, "built.txt"), "ok\n");
    writeFileSync(join(w, "config.ts"), configOnAttempt(prompts.length));
  };
  return {
    prompts,
    handed,
    run: async (u, w, p, d) => { worktree = w; attempt(w, p); return none.run(u, w, p, d); },
    resume: async (i, p) => { attempt(worktree, p); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("a required scanner gate in the loop (KT-157)", () => {
  it("fails the attempt on a found secret, tells the agent where, and certifies once it is gone", async () => {
    const p = project();
    try {
      const a = agent((n) => (n === 1 ? "export const key = 'LEAKED';\n" : "export const key = process.env.KEY;\n"));
      const { dispatched } = await runOnce({ repoRoot: p.root, terafactoryRoot: REPO_ROOT, harness: a, env: { ...process.env, PATH: `${p.bin}:${process.env.PATH}` } });
      assert.deepEqual(dispatched.map((d) => (d.kind === "verifying" ? d.certification : d.kind)), [{ kind: "decided", verdict: "CERTIFIED" }]);
      assert.equal(a.prompts.length, 2);
      assert.match(a.prompts[1]!, /security\.secrets failed[\s\S]*config\.ts:1 high gitleaks\/generic-api-key: Generic API Key/);
      // The whole judged report beside it, for a builder with more findings than the prompt names.
      assert.match(a.prompts[1]!, /Full output: \S+security\.secrets\.json/, "the full findings report is handed over");
      const handed = a.handed[0]!;
      assert.deepEqual((JSON.parse(handed) as { findings: { file: string; introduced: boolean }[] }).findings.map((f) => [f.file, f.introduced]), [["config.ts", true]]);
      assert.ok(!handed.includes("LEAKED"), "never the secret itself");
    } finally {
      p.cleanup();
    }
  });

  it("never certifies when the required scanner is not installed: NOT_RUN, fail closed", async () => {
    const p = project();
    try {
      const { dispatched } = await runOnce({ repoRoot: p.root, terafactoryRoot: REPO_ROOT, harness: agent(() => "export const key = 1;\n"), env: { ...process.env, PATH: "/usr/bin:/bin" } });
      const d = dispatched[0]!;
      // Not certified, and halted with a recovery rather than left waiting.
      assert.ok(d.kind === "halted" && d.reason === "not_certified" && /came back (NOT_CERTIFIED|FAILED)/.test(d.detail), JSON.stringify(d));
    } finally {
      p.cleanup();
    }
  });
});
