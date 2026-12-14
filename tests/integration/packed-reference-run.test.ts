// W4-PLAN-007, NFR-INSTALL-01. The packed npm artifact, installed
// on a machine that never saw the source, runs the account-free reference
// project unmodified with no manual fix-up. Integration: `npm install`
// resolves the runtime dependencies from the registry, so this is gated
// by TERA_INTEGRATION=1 (`npm run test:integration`; nightly, principle
// D.6) and skipped in the default unit suite.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ENABLED = process.env["TERA_INTEGRATION"] === "1";
// npm pack + a registry install of three runtime dependencies; generous for a cold cache.
const INSTALL_TIMEOUT_MS = 300_000;
// One `run --once` pass over two tickets with the none agent.
const RUN_TIMEOUT_MS = 120_000;

function sh(cmd: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number): SpawnSyncReturns<string> {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout });
  if (r.error) throw r.error;
  return r;
}

function ok(r: SpawnSyncReturns<string>, what: string): string {
  assert.equal(r.status, 0, `${what} failed (exit ${String(r.status)}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

/** A clean-machine environment: its own HOME, only node/git/npm on PATH, no credentials. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const bins = [dirname(process.execPath), ...["git", "npm"].map((b) => dirname(spawnSync("which", [b], { encoding: "utf8" }).stdout.trim()))];
  return { HOME: home, PATH: [...new Set([...bins, "/usr/bin", "/bin"])].join(":"), npm_config_cache: join(home, ".npm"), npm_config_update_notifier: "false" };
}

describe("packed artifact on a clean machine (NFR-INSTALL-01)", { skip: ENABLED ? false : "set TERA_INTEGRATION=1 (npm run test:integration)" }, () => {
  it("npm pack → install into an empty prefix → run the reference project unmodified", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-packed-"));
    try {
      const home = join(root, "home");
      const prefix = join(root, "tool");
      const project = join(root, "demo");
      mkdirSync(home);
      mkdirSync(prefix);
      const env = cleanEnv(home);

      ok(sh("npm", ["pack", "--ignore-scripts", "--pack-destination", root], REPO_ROOT, env, INSTALL_TIMEOUT_MS), "npm pack");
      const tarball = readdirSync(root).find((f) => f.endsWith(".tgz"));
      assert.ok(tarball, "npm pack produced a tarball");

      const listing = ok(sh("tar", ["-tzf", join(root, tarball)], root, env, INSTALL_TIMEOUT_MS), "tar -tzf");
      assert.doesNotMatch(listing, /package\/\.(claude|codex|cursor)\//, "no harness-specific files ship");
      assert.doesNotMatch(listing, /package\/tests\//, "tests do not ship");

      ok(sh("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", join(root, tarball)], root, env, INSTALL_TIMEOUT_MS), "npm install");
      const bin = join(prefix, "node_modules", ".bin", "terafactory");
      assert.ok(existsSync(bin), "the installed package exposes the terafactory bin");

      cpSync(join(REPO_ROOT, "examples", "demo-spec"), project, { recursive: true });
      for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "add", "-A"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "-m", "reference project"]]) {
        ok(sh("git", args, project, env, RUN_TIMEOUT_MS), `git ${args.join(" ")}`);
      }
      const gitEnv = { ...env, GIT_AUTHOR_NAME: "CI", GIT_AUTHOR_EMAIL: "ci@test", GIT_COMMITTER_NAME: "CI", GIT_COMMITTER_EMAIL: "ci@test" };

      const first = ok(sh(bin, ["run", "--once"], project, gitEnv, RUN_TIMEOUT_MS), "terafactory run --once");
      assert.match(first, /^DEMO-1\s+verifying/m);
      assert.match(first, /^DEMO-2\s+verifying/m);
      const second = ok(sh(bin, ["run", "--once"], project, gitEnv, RUN_TIMEOUT_MS), "second terafactory run --once");
      assert.match(second, /^DEMO-1\s+skipped/m);
      assert.ok(existsSync(join(project, "AGENTS.memory.md")), "the learn exit phase wrote a lesson");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
