// on QA shop-demo's adservice (Gradle, no test sources) and
// its untested Node and Python services were "installs but has no test or
// build", so a ticket touching only them had no check. Setup now proves each
// such service's build apart from the recipe: a pass is proposed as its
// required check, a failure is a finding, and neither changes the verdict.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { findingsFrom } from "../../cli/src/bootstrap/findings.ts";
import { runBootstrap } from "../../cli/src/bootstrap/loop.ts";
import { runShell, type GateExec } from "../../cli/src/evidence/command-gate.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const SERVICES = {
  "services/ads/build.gradle": "plugins { id 'java' }\n",
  "services/ads/gradlew": "#!/bin/sh\n",
  "services/web/package.json": JSON.stringify({ name: "web", devDependencies: { typescript: "5" }, scripts: { test: "echo \"Error: no test specified\" && exit 1" } }),
  "services/web/tsconfig.json": "{}",
};

/** This host for the project's own test; the two services' toolchains answered here: the Gradle build passes, the TypeScript one does not compile. */
const exec: GateExec = async (command, cwd, timeoutMs, env, onOutput, signal) => {
  if (command.includes("gradlew")) return { exitCode: 0, timedOut: false, output: "BUILD SUCCESSFUL\n" };
  if (command.includes("tsc --noEmit")) return { exitCode: 2, timedOut: false, output: "src/server.ts(3,1): error TS2304: Cannot find name 'genproto'.\n" };
  if (/\b(npm|pnpm|yarn)\b/.test(command)) return { exitCode: 0, timedOut: false, output: "" };
  return runShell(command, cwd, timeoutMs, env, onOutput, signal);
};

describe("a service with a build but no tests (KT-759)", () => {
  it("is built apart from the recipe: a pass is proposed as its required check, a failure is a finding, and the verdict is the recipe's alone", async () => {
    const fx = repo(makeProject("echo '3 passed in 0.1s'", SERVICES));
    try {
      const r = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000, exec } });
      assert.equal(r.outcome, "green", "a build that fails here never makes the environment broken");
      assert.deepEqual(r.recipe.workspaces.map((w) => w.dir), ["."]);
      assert.deepEqual(r.built.map((b) => [b.dir, b.ok]), [["services/ads", true], ["services/web", false]]);

      const findings = findingsFrom(r, { configChecks: [], detectedHoldout: new Set<string>(), now: new Date("2026-11-05T12:00:00Z") });
      const change = findings.find((f) => f.kind === "no_checks")!.fix.change as unknown as { checks: Record<string, { run: string }>; require: string[] };
      assert.equal(change.checks["services_ads_build"]?.run, 'cd "services/ads" && sh ./gradlew --no-daemon -q classes');
      assert.ok(change.require.includes("command.services_ads_build"), "required, so a ticket touching only it has a check to pass");
      assert.ok(!Object.keys(change.checks).some((n) => n.startsWith("services_web")), "a build that failed is no check");
      const web = findings.find((f) => f.workspace === "services/web")!;
      assert.equal(web.title, "services/web has no tests, and its build fails here");
      assert.ok(web.evidence.some((e) => e.includes("Cannot find name 'genproto'")), "with what the build said");
      assert.equal(findings.some((f) => f.workspace === "services/ads" && f.kind === "uncovered_workspace"), false);
    } finally {
      fx.cleanup();
    }
  });
});
