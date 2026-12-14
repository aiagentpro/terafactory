// a proof of a repository starts from what the last proof of it
// learned, so a known fix is not rediscovered on every proof. Whole recipe
// while the repository's seed is unchanged; only system packages once it has
// moved; nothing when the last proof did not converge.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { stringify } from "yaml";

import { readBaseline } from "../../cli/src/bootstrap/baseline.ts";
import { runBootstrap, type LoopDeps } from "../../cli/src/bootstrap/loop.ts";
import { parseRecipe, type Recipe } from "../../cli/src/bootstrap/recipe.ts";
import { bootstrapProject } from "../../cli/src/bootstrap/run.ts";
import { readBootstrapLog } from "../../cli/src/bootstrap/stream.ts";
import type { BootstrapEvent } from "../../cli/src/bootstrap/types.ts";
import { runShell, type GateExec } from "../../cli/src/evidence/command-gate.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const TF = resolve(import.meta.dirname, "../..");
const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const who = { id: "cli:test", roles: ["engineering_lead"] as const };

const seeing = (exec: GateExec): GateExec => (command, cwd, timeoutMs, env) => (command.includes(".sight") ? runShell(command, cwd, timeoutMs, env) : exec(command, cwd, timeoutMs, env));
// A sandbox whose tests pass once jq is in its image, and fail with "jq: not found" until then.
const sandbox = (): NonNullable<LoopDeps["session"]> => (_w, r) => ({
  execFor: () => seeing(async () => (r.system_packages.includes("jq")
    ? { exitCode: 0, timedOut: false, output: "Tests  43 passed (43)" }
    : { exitCode: 1, timedOut: false, output: "scripts/check.sh: line 4: jq: command not found\nTests  3 failed | 40 passed (43)" })),
  close: () => undefined,
});
const recipeOf = (over: Record<string, unknown>): Recipe => {
  const p = parseRecipe({ schema_version: 1, workspaces: [{ dir: ".", stack: "sh", test: { run: "make test" } }], ...over });
  if (!p.ok) throw new Error(p.problems.join());
  return p.recipe;
};

function proof(root: string, over: Partial<LoopDeps> = {}) {
  const events: { event: BootstrapEvent; detail: Record<string, unknown> }[] = [];
  const result = runBootstrap({
    root, base: "main", budget: { maxIterations: 2, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "",
    probe: { stepTimeoutMs: 30_000, execution: "container" }, session: sandbox(),
    emit: (event, detail) => events.push({ event, detail }),
    ...over,
  });
  return { result, events };
}

describe("a proof starts from what the last proof learned (KT-440)", () => {
  it("does not rediscover a known fix: the second proof of an unchanged repository passes its first probe", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const first = await proof(fx.root).result;
      assert.equal(first.outcome, "green");
      assert.equal(first.first_pass, false, "the seed lacks jq, so round 0 fails and the known fix applies");
      assert.ok(first.recipe.system_packages.includes("jq"));
      const second = proof(fx.root, { remembered: { recipe: first.recipe, seed_digest: first.seed_digest } });
      const r = await second.result;
      assert.equal(r.outcome, "green");
      assert.equal(r.first_pass, true);
      assert.equal(r.iterations, 0);
      assert.equal(r.remembered, "recipe");
      assert.equal(second.events.find((e) => e.event === "bootstrap.started")!.detail["remembered"], "recipe");
      assert.equal(second.events.filter((e) => e.event === "bootstrap.repair_applied").length, 0);
      assert.equal(r.baseline!.seed_digest, first.seed_digest);
    } finally {
      fx.cleanup();
    }
  });

  it("when the repository's files have moved, carries over only the system packages", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const kept = recipeOf({ system_packages: ["jq"], env: { API_MODE: { kind: "value", value: "stale" } } });
      const { result, events } = proof(fx.root, { remembered: { recipe: kept, seed_digest: "sha256:" + "0".repeat(64) } });
      const r = await result;
      assert.equal(r.remembered, "packages");
      assert.equal(r.first_pass, true);
      assert.ok(r.recipe.system_packages.includes("jq"), "the carried package is in the recipe, with what the seed had");
      assert.deepEqual(r.recipe.env, {}, "nothing but packages is carried over a changed seed");
      assert.equal(events.find((e) => e.event === "bootstrap.started")!.detail["remembered"], "packages");
    } finally {
      fx.cleanup();
    }
  });

  it("a recipe given to start from is never replaced by a remembered one", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const start = recipeOf({});
      const r = await proof(fx.root, { start, remembered: { recipe: recipeOf({ system_packages: ["jq"] }), seed_digest: "sha256:" + "1".repeat(64) } }).result;
      assert.equal(r.remembered, undefined);
      assert.equal(r.first_pass, false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("a kept recipe that no longer works is dropped, not repaired (KT-440)", () => {
  // On this machine, as the project's own checks run here: the kept recipe's command is what changed.
  function onHost(root: string, over: Partial<LoopDeps> = {}) {
    const events: { event: BootstrapEvent; detail: Record<string, unknown> }[] = [];
    const result = runBootstrap({
      root, base: "main", budget: { maxIterations: 2, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "",
      probe: { stepTimeoutMs: 30_000 }, emit: (event, detail) => events.push({ event, detail }), ...over,
    });
    return { result, events };
  }

  it("proves the repository from its files again, in the same round, with the packages the kept recipe learned", async () => {
    const fx = repo(makeProject("echo '3 passed in 0.1s'"));
    try {
      const seeded = await onHost(fx.root).result;
      const kept = recipeOf({ workspaces: [{ dir: ".", stack: "sh", test: { run: "false" } }], system_packages: ["jq"] });
      const { result, events } = onHost(fx.root, { remembered: { recipe: kept, seed_digest: seeded.seed_digest } });
      const r = await result;
      assert.equal(r.outcome, "green");
      assert.equal(r.iterations, 0, "dropping a stale recipe is not a repair");
      assert.equal(r.first_pass, true);
      assert.equal(r.remembered, "packages");
      assert.equal(r.recipe.workspaces[0]!.test!.run, "make test", "the seed's command, not the kept one");
      assert.ok(r.recipe.system_packages.includes("jq"));
      assert.ok(events.some((e) => e.event === "bootstrap.probe_result" && String(e.detail["reasons"]).includes("kept from the last proof no longer works")), "the page can say why it started again");
      assert.equal(events.filter((e) => e.event === "bootstrap.repair_applied").length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("is not retried when only a person can supply what was missing: the seed would stop on it too", async () => {
    const fx = repo(makeProject("echo '3 passed in 0.1s'"));
    try {
      const seeded = await onHost(fx.root).result;
      const needy = recipeOf({
        workspaces: [{ dir: ".", stack: "sh", test: { run: 'echo "STRIPE_SECRET_KEY is not set" >&2; exit 1' } }],
        env: { STRIPE_SECRET_KEY: { kind: "external", why: "the payments key" } },
      });
      const { result, events } = onHost(fx.root, { remembered: { recipe: needy, seed_digest: seeded.seed_digest } });
      const r = await result;
      assert.equal(r.outcome, "needs_input");
      assert.equal(events.some((e) => e.event === "bootstrap.probe_result" && String(e.detail["reasons"]).includes("kept from the last proof")), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("what is remembered is read from the kept recipe and its baseline (KT-440)", () => {
  const sandboxed = { requireSandbox: false } as const;

  it("a converged proof is kept with the seed it came from, and the next proof starts from it", async () => {
    const fx = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    try {
      const a = await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, ...sandboxed, who, trace: "0192a000-0000-7000-8000-000000000001" });
      assert.equal(a.result.outcome, "green");
      assert.ok(readBaseline(fx.root)!.seed_digest, "the baseline names the seed it was proven from");
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, ...sandboxed, who, trace: "0192a000-0000-7000-8000-000000000002" });
      const started = readBootstrapLog(fx.root, "0192a000-0000-7000-8000-000000000002").find((e) => e.type === "bootstrap.started")!.payload as Record<string, unknown>;
      assert.equal(started["remembered"], "recipe");
    } finally {
      fx.cleanup();
    }
  });

  it("a kept recipe that is not the one its baseline was proven for is not used", async () => {
    const fx = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    try {
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, ...sandboxed, who, trace: "0192a000-0000-7000-8000-000000000001" });
      // A later, unproven run left its recipe behind: the baseline is still the earlier proof's.
      const dir = join(fx.root, ".terafactory", "runtime", "bootstrap");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "last-recipe.yaml"), stringify(recipeOf({ system_packages: ["unproven-package"] })));
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, ...sandboxed, who, trace: "0192a000-0000-7000-8000-000000000003" });
      const started = readBootstrapLog(fx.root, "0192a000-0000-7000-8000-000000000003").find((e) => e.type === "bootstrap.started")!.payload as Record<string, unknown>;
      assert.equal(started["remembered"], undefined);
    } finally {
      fx.cleanup();
    }
  });
});
