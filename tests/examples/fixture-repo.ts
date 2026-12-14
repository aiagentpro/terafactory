// Copies an example project into a fresh git repository (the reference
// project and the seeded-failure corpus are run from their own checkout,
// never in place), optionally with a seeded agent under `.seeded/`.

import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SEEDED_AGENTS: Record<string, string> = {
  "fake-codex-app-server": resolve(REPO_ROOT, "tests/harness/fake-codex-app-server.mjs"),
};

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

export interface FixtureRepo {
  readonly root: string;
  cleanup(): void;
}

export function fixtureRepo(exampleDir: string, agent?: string): FixtureRepo {
  const root = mkdtempSync(join(tmpdir(), "tera-example-"));
  cpSync(exampleDir, root, { recursive: true });
  rmSync(join(root, "expected.yaml"), { force: true });
  if (agent !== undefined) {
    const source = SEEDED_AGENTS[agent];
    if (!source) throw new Error(`unknown seeded agent ${agent}`);
    mkdirSync(join(root, ".seeded"), { recursive: true });
    cpSync(source, join(root, ".seeded", `${agent}.mjs`));
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "ci@test");
  git(root, "config", "user.name", "CI");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** failure_mode of every halt-log entry, sorted. */
export function haltLogCodes(consumerRoot: string): string[] {
  const dir = haltLogDir(consumerRoot);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".yaml"));
  } catch {
    return [];
  }
  return files.map((f) => (parseYaml(readFileSync(join(dir, f), "utf8")) as { failure_mode: string }).failure_mode).sort();
}
