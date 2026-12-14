// Real git fixtures for tests/certify: a bare "origin" whose default branch
// holds the trusted policy, and a clone checked out on a PR branch.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export function policyYaml(requiredGates: readonly string[], extra = ""): string {
  return `project:\n  name: demo\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\ncertify:\n  required_gates: [${requiredGates.join(", ")}]\n${extra}`;
}

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export function commitFile(cwd: string, file: string, content: string, message: string): string {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function identify(cwd: string): void {
  git(cwd, "config", "user.email", "ci@test");
  git(cwd, "config", "user.name", "CI");
}

export interface OriginClone {
  readonly root: string;
  readonly clone: string;
  readonly mainCommit: string;
  readonly cleanup: () => void;
}

/** A clone of a bare origin whose `main` carries `mainPolicy` as agentic.config.yaml, checked out on `branch`. */
export function originClone(mainPolicy: string, branch = "feat/change"): OriginClone {
  const root = mkdtempSync(join(tmpdir(), "tera-certify-git-"));
  const seed = join(root, "seed");
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "-q", "-b", "main", seed);
  identify(seed);
  const mainCommit = commitFile(seed, "agentic.config.yaml", mainPolicy, "trusted policy");
  git(root, "clone", "-q", "--bare", seed, origin);
  git(root, "clone", "-q", origin, clone);
  identify(clone);
  git(clone, "checkout", "-q", "-b", branch);
  return { root, clone, mainCommit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
