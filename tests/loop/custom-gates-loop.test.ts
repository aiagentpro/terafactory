// end to end: a gate the project defines itself (a command in
// project.commands, or an oracle of a local pack) is required, fails an
// attempt, is fed back to the agent, and passes on the next attempt that
// fixes it; while it keeps failing the unit never certifies and nothing is
// merged. Real git, the none adapters and a scripted agent; no network.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

const VIOLATION = "TODO_FORBIDDEN\n";
// The oracle states its verdict on its last line, as the pack contract asks; it reads the worktree it is run in.
const ORACLE = `#!/bin/sh
if grep -q TODO_FORBIDDEN src.txt 2>/dev/null; then
  printf '{"outcome":"FAIL","summary":{"violations":1}}\\n'
else
  printf '{"outcome":"PASS","summary":{"violations":0}}\\n'
fi
`;
const PACK = `schema_version: 1
id: no-forbidden
version: 0.1.0
engine: { min: "0.1.0" }
permissions: [read_repo]
oracles:
  - id: marker
    gate_id: pack.no-forbidden.marker
    entry: oracles/marker.sh
    inputs: [src.txt]
    evidence_schema: schema/marker.yaml
    required_by_default: false
`;
const EVIDENCE_SCHEMA = `$schema: https://json-schema.org/draft/2020-12/schema
type: object
additionalProperties: false
required: [violations]
properties:
  violations: { type: integer, minimum: 0 }
`;

type Kind = "command" | "pack";

/** A project whose policy requires the custom gate beside its own test gate; the gate and, for a pack, the pack are on main. */
function project(kind: Kind) {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CG-1] Add the source file\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  let config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8");
  if (kind === "command") {
    config = config
      .replace("  required_gates: [command.test_unit]", "  required_gates: [command.test_unit, command.no_forbidden]")
      .replace("  commands:\n", "  commands:\n    no_forbidden: \"! grep -q TODO_FORBIDDEN src.txt\"\n");
  } else {
    const dir = join(f.root, "local-packs", "no-forbidden");
    mkdirSync(join(dir, "oracles"), { recursive: true });
    mkdirSync(join(dir, "schema"), { recursive: true });
    writeFileSync(join(dir, "pack.yaml"), PACK);
    writeFileSync(join(dir, "oracles", "marker.sh"), ORACLE);
    writeFileSync(join(dir, "schema", "marker.yaml"), EVIDENCE_SCHEMA);
    config = config
      .replace("  required_gates: [command.test_unit]", "  required_gates: [command.test_unit, pack.no-forbidden.marker]")
      .concat("packs:\n  no-forbidden:\n    version: 0.1.0\n    source: path:local-packs/no-forbidden\n");
  }
  writeFileSync(join(f.root, "agentic.config.yaml"), config);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

/** A scripted agent: attempt n writes what `source(n)` says into src.txt. */
function agent(source: (attempt: number) => string): HarnessClient & { prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  let worktree = "";
  const attempt = (w: string, p: string) => {
    prompts.push(readFileSync(p, "utf8"));
    writeFileSync(join(w, "built.txt"), "ok\n");
    writeFileSync(join(w, "src.txt"), source(prompts.length));
  };
  return {
    prompts,
    run: async (u, w, p, d) => { worktree = w; attempt(w, p); return none.run(u, w, p, d); },
    resume: async (i, p) => { attempt(worktree, p); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

/** The certificates kept on the records branch (it holds lessons too, even when nothing certified). */
function certificates(root: string): { project_checks?: string; subject: { commit: string }; checks: { required: { gate_id: string; outcome: string }[] }; verdict: string }[] {
  if (git(root, "branch", "--list", "terafactory/records") === "") return [];
  const files = git(root, "ls-tree", "-r", "--name-only", "terafactory/records").split("\n")
    .filter((p) => /^\.terafactory\/certificates\/[0-9a-f]{40}\/[^/]+\.json$/.test(p) && !p.endsWith(".intoto.json"));
  return files.map((p) => JSON.parse(git(root, "show", `terafactory/records:${p}`)));
}

for (const [kind, gate] of [["command", "command.no_forbidden"], ["pack", "pack.no-forbidden.marker"]] as const) {
  describe(`a project's own ${kind} gate in the loop`, () => {
    it("fails the first attempt, is fed back, and certifies once the next attempt fixes it", async () => {
      const f = project(kind);
      try {
        const a = agent((n) => (n === 1 ? VIOLATION : "clean\n"));
        const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
        assert.deepEqual(dispatched.map((d) => (d.kind === "verifying" ? d.certification : d.kind)), [{ kind: "decided", verdict: "CERTIFIED" }]);
        assert.equal(a.prompts.length, 2, "one failed attempt, one that fixed it");
        assert.match(a.prompts[1]!, new RegExp(`${gate.replace(/\./g, "\\.")} failed`), "the failure is fed back, naming the gate");
        const certified = certificates(f.root);
        assert.equal(certified.length, 1);
        assert.equal(certified[0]!.verdict, "CERTIFIED");
        assert.equal(certified[0]!.project_checks, undefined, "a project check was required, so no 'none required' statement");
        assert.deepEqual(certified[0]!.checks.required.filter((c) => c.gate_id === gate).map((c) => c.outcome), ["PASS"], "the certified revision carries the gate as PASS");
        assert.equal(git(f.root, "show", `${certified[0]!.subject.commit}:src.txt`), "clean", "the certified revision is the fixed one");
      } finally {
        f.cleanup();
      }
    });

    it("never certifies, and merges nothing, while the gate keeps failing", async () => {
      const f = project(kind);
      try {
        const a = agent(() => VIOLATION);
        const before = git(f.root, "rev-parse", "main");
        const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
        const d = dispatched[0]!;
        assert.ok(d.kind === "halted", JSON.stringify(d));
        assert.equal(a.prompts.length, 2, "every attempt the policy allows was spent");
        assert.equal(git(f.root, "rev-parse", "main"), before, "main did not move");
        assert.deepEqual(certificates(f.root), [], "no certificate was kept");
      } finally {
        f.cleanup();
      }
    });
  });
}
