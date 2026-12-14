// a runner the detectors imply is proven by a test written under
// holdout/ and run as the inspection runs it, so a project whose test
// include leaves the folder out is named at setup and not on its first ticket.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { probeRecipe } from "../../cli/src/bootstrap/probe.ts";
import { canaryFor } from "../../cli/src/bootstrap/holdout-canary.ts";
import type { Recipe } from "../../cli/src/bootstrap/recipe.ts";
import type { GateExec } from "../../cli/src/evidence/command-gate.ts";

const recipe = (install = "true"): Recipe => ({
  schema_version: 1, system_packages: [], toolchains: [], services: [], env: {},
  workspaces: [{ dir: ".", stack: "typescript", install: { run: install }, test: { run: "true" } }],
} as unknown as Recipe);

const DETECTED = [{ dir: ".", runner: "vitest", run: "npx vitest run {file}" }];

/** An executor that runs nothing: the canary passes when the command names the holdout config. */
const fake = (scripts: string[], collects: boolean): GateExec => async (script) => {
  scripts.push(script);
  const isCanary = script.includes("tera-canary");
  const ok = !isCanary || (collects && script.includes("--config .tera-holdout.vitest.config.mts"));
  return { exitCode: ok ? 0 : 1, timedOut: false, output: ok ? "" : "No test files found, exiting with code 1\n" };
};

const worktree = (): string => {
  const w = mkdtempSync(join(tmpdir(), "canary-"));
  writeFileSync(join(w, "vitest.config.ts"), "export default { test: { include: ['src/**/*.test.ts'] } };\n");
  return w;
};

describe("a detected holdout runner is proven by a canary under holdout/ (KT-470)", () => {
  it("writes the canary where the inspector writes and runs it with the config that collects holdout/", async () => {
    const w = worktree();
    try {
      const scripts: string[] = [];
      const r = await probeRecipe(recipe(), w, { stepTimeoutMs: 30_000, exec: fake(scripts, true), detectedCanaries: DETECTED });
      const canary = r.workspaces[0]!.steps.find((s) => s.step === "holdout_canary")!;
      assert.equal(canary.class, "pass");
      assert.equal(canary.runner, "vitest");
      assert.match(canary.run, /vitest run --config \.tera-holdout\.vitest\.config\.mts 'holdout\/tera-canary\.test\.ts'/);
      assert.equal(readFileSync(join(w, "holdout/tera-canary.test.ts"), "utf8"), canaryFor("vitest")!.content);
    } finally {
      rmSync(w, { recursive: true, force: true });
    }
  });

  it("is a failed step, with the runner's own words, when the project's configuration will not collect it", async () => {
    const w = worktree();
    try {
      const r = await probeRecipe(recipe(), w, { stepTimeoutMs: 30_000, exec: fake([], false), detectedCanaries: DETECTED });
      const canary = r.workspaces[0]!.steps.find((s) => s.step === "holdout_canary")!;
      assert.notEqual(canary.class, "pass");
      assert.match(canary.output_tail, /No test files found/);
    } finally {
      rmSync(w, { recursive: true, force: true });
    }
  });

  it("is not tried when the workspace did not install, nor for a runner it has no canary for", async () => {
    const w = worktree();
    try {
      const failing: GateExec = async (script) => ({ exitCode: script.includes("exit 3") ? 3 : 0, timedOut: false, output: "" });
      const broken = await probeRecipe(recipe("exit 3"), w, { stepTimeoutMs: 30_000, exec: failing, detectedCanaries: DETECTED });
      assert.equal(broken.workspaces[0]!.steps.some((s) => s.step === "holdout_canary"), false);
      const unknown = await probeRecipe(recipe(), w, { stepTimeoutMs: 30_000, exec: fake([], true), detectedCanaries: [{ dir: ".", runner: "playwright", run: "npx playwright test {file}" }] });
      assert.equal(unknown.workspaces[0]!.steps.some((s) => s.step === "holdout_canary"), false);
      assert.equal(existsSync(join(w, "holdout/tera-canary.test.ts")), false);
    } finally {
      rmSync(w, { recursive: true, force: true });
    }
  });
});
