// BOOT.1-BOOT.4 end to end through the service the CLI and the floor share:
// a brownfield repository with a config in, a proven baseline, findings and
// (when asked) the recipe on the policy branch out, with the project's own
// commands as the oracle and recorded answers for the agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { readBaseline } from "../../cli/src/bootstrap/baseline.ts";
import { readFindings } from "../../cli/src/bootstrap/findings.ts";
import { runBootstrap } from "../../cli/src/bootstrap/loop.ts";
import { parseRecipe } from "../../cli/src/bootstrap/recipe.ts";
import { bootstrapProject } from "../../cli/src/bootstrap/run.ts";
import type { AskAgent } from "../../cli/src/bootstrap/repair.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const TF = resolve(import.meta.dirname, "../..");
const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const who = { id: "cli:test", roles: ["engineering_lead"] as const };
const patch = (y: string): string => `\`\`\`yaml\n${y}\n\`\`\``;
const common = { terafactoryRoot: TF, deriveHoldouts: false, fromConfig: false, who, trace: "trace-1" } as const;

describe("a brownfield project is proven and its results kept (BOOT.1, BOOT.3, BOOT.4)", () => {
  it("proves it, keeps the baseline and findings on disk, and writes nothing into policy without --write", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      const events: string[] = [];
      const r = await bootstrapProject({ ...common, root: fx.root, repair: false, write: false, requireSandbox: false, emit: (e) => events.push(e) });
      assert.equal(r.result.outcome, "green");
      assert.equal(r.execution, "host");
      assert.ok(events.includes("bootstrap.host_execution"), "running on this machine is said");
      assert.ok(readBaseline(fx.root)!.tests_ran);
      assert.ok(existsSync(join(fx.root, ".terafactory", "runtime", "bootstrap", "last-recipe.yaml")));
      assert.deepEqual(readFindings(fx.root).findings.map((f) => f.kind).sort(), ["no_checks", "no_holdout_runner", "no_scanners"], "a project with no scanner is offered them (KT-770)");
      assert.equal(readFileSync(join(fx.root, "agentic.config.yaml"), "utf8"), CONFIG, "nothing is written into policy");
      assert.equal(r.persisted, null);
    } finally {
      fx.cleanup();
    }
  });

  it("with write, puts the proven recipe on the policy branch, and the loaded config reads it back", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      const r = await bootstrapProject({ ...common, root: fx.root, repair: false, write: true, requireSandbox: false });
      assert.equal(r.persisted!.committed, true);
      const cfg = await loadConfig(fx.root, TF);
      assert.equal(cfg.runner.environment!.workspaces[0]!.test!.run, "make test");
      assert.equal(cfg.runner.environment!.provenance!.derived_by, "seed");
      assert.match(spawnSync("git", ["log", "-1", "--format=%s"], { cwd: fx.root, encoding: "utf8" }).stdout, /Record the proven environment recipe/);
    } finally {
      fx.cleanup();
    }
  });

  it("does not put an unproven recipe into policy, and says why", async () => {
    const fx = repo({ ...makeProject('[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL is not set" >&2; exit 1; }'), "agentic.config.yaml": CONFIG });
    try {
      const r = await bootstrapProject({ ...common, root: fx.root, repair: false, write: true, requireSandbox: false });
      assert.equal(r.result.outcome, "unconverged");
      assert.equal(r.persisted, null);
      assert.match(r.not_written!, /not put into policy/);
      assert.equal(readFileSync(join(fx.root, "agentic.config.yaml"), "utf8"), CONFIG);
      assert.ok(readFindings(fx.root).findings.some((f) => f.kind === "unconverged"));
    } finally {
      fx.cleanup();
    }
  });

  it("repairs through the agent, then the recipe it proved is what is written", async () => {
    const fx = repo({ ...makeProject('[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL is not set" >&2; exit 1; }\necho "2 passed"'), "agentic.config.yaml": CONFIG });
    try {
      const ask: AskAgent = async () => ({ ok: true, answer: patch("patch:\n  - op: set_env\n    name: DATABASE_URL\n    spec: { kind: dummy }") });
      const r = await bootstrapProject({ ...common, root: fx.root, repair: true, write: true, requireSandbox: false, ask });
      assert.equal(r.result.outcome, "green");
      assert.equal(r.result.iterations, 1);
      const cfg = await loadConfig(fx.root, TF);
      assert.deepEqual(cfg.runner.environment!.env["DATABASE_URL"], { kind: "dummy" });
      assert.equal(cfg.runner.environment!.provenance!.derived_by, "agent");
    } finally {
      fx.cleanup();
    }
  });

  it("refuses to run on this host when the caller requires a sandbox, before anything runs", async () => {
    const fx = repo({ ...makeProject("echo '1 passed'"), "agentic.config.yaml": CONFIG });
    try {
      await assert.rejects(() => bootstrapProject({ ...common, root: fx.root, repair: false, write: false, requireSandbox: true }), (e: unknown) => (e as { failure_mode?: string }).failure_mode === "bootstrap.sandbox_unavailable");
      assert.equal(readBaseline(fx.root), null, "nothing was run");
    } finally {
      fx.cleanup();
    }
  });
});

describe("a holdout runner is proposed for any stack and kept only when its canary runs (BOOT.2 AC6)", () => {
  const files = { Makefile: "test:\n\t./ok.sh\n", "ok.sh": "#!/bin/sh\necho '2 passed'\n", "canary.sh": "#!/bin/sh\necho '1 passed'\n", "bad.sh": "#!/bin/sh\necho boom >&2\nexit 7\n" };
  const run = (fx: { root: string }, answer: string) => runBootstrap({
    root: fx.root, base: "main", budget: { maxIterations: 2, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 },
    ask: async () => ({ ok: true, answer }), deriveHoldouts: true,
    start: (() => { const p = parseRecipe({ schema_version: 1, workspaces: [{ dir: ".", stack: "java", test: { run: "make test" } }] }); if (!p.ok) throw new Error("x"); return p.recipe; })(),
  });

  it("keeps a runner whose canary passes, and records it as verified", async () => {
    const fx = repo(files);
    try {
      const r = await run(fx, patch('patch:\n  - op: set_holdout\n    workspace: "."\n    holdout: { files: "holdout/**/*.sh", run: "sh {file}", canary: "canary.sh" }'));
      assert.equal(r.outcome, "green");
      assert.equal(r.recipe.workspaces[0]!.holdout!.canary, "canary.sh");
      assert.deepEqual(r.unverified_holdouts, []);
      assert.equal(r.probe.workspaces[0]!.steps.find((s) => s.step === "holdout_canary")!.class, "pass");
    } finally {
      fx.cleanup();
    }
  });

  it("drops a runner whose canary does not pass, never persists it unproven, and reports it", async () => {
    const fx = repo(files);
    try {
      const r = await run(fx, patch('patch:\n  - op: set_holdout\n    workspace: "."\n    holdout: { files: "holdout/**/*.sh", run: "sh {file}", canary: "bad.sh" }'));
      assert.equal(r.outcome, "green");
      assert.equal(r.recipe.workspaces[0]!.holdout, undefined);
      assert.deepEqual(r.unverified_holdouts, ["."]);
    } finally {
      fx.cleanup();
    }
  });

  it("only a holdout operation is accepted from that question", async () => {
    const fx = repo(files);
    try {
      const r = await run(fx, patch("patch:\n  - op: add_system_package\n    package: curl"));
      assert.equal(r.recipe.workspaces[0]!.holdout, undefined);
      assert.deepEqual(r.recipe.system_packages, [], "an unasked-for change is not applied");
    } finally {
      fx.cleanup();
    }
  });
});
