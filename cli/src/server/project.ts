// The projects a Team Server serves: each a repository
// cloned onto the data volume once, then reused on every start.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

// A first clone of a large repository over a slow link; later starts reuse it.
const CLONE_TIMEOUT_MS = 10 * 60_000;

export class ServerProjectError extends Error {
  constructor(readonly failure_mode: "server.no_project" | "server.clone_failed" | "server.not_a_repository", message: string) {
    super(message);
    this.name = "ServerProjectError";
  }
}

/** The checkout directory name for a clone URL or path: its last segment without `.git`. */
export function projectName(repo: string): string {
  const name = basename(repo.replace(/[/\\]+$/, "")).replace(/\.git$/, "");
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") throw new ServerProjectError("server.no_project", `cannot name a checkout after ${repo}`);
  return name;
}

export type Clone = (repo: string, into: string) => { readonly ok: boolean; readonly detail: string };

const gitClone: Clone = (repo, into) => {
  const r = spawnSync("git", ["clone", "--quiet", repo, into], { encoding: "utf8", timeout: CLONE_TIMEOUT_MS });
  return { ok: r.status === 0, detail: (r.stderr || r.error?.message || "").trim() };
};

/** The checkout of `repo` as `name` under `reposDir`: cloned the first time, reused after. */
export function checkoutProject(reposDir: string, name: string, repo: string, clone: Clone = gitClone): string {
  const dir = join(reposDir, name);
  if (!existsSync(dir)) {
    const r = clone(repo, dir);
    if (!r.ok) throw new ServerProjectError("server.clone_failed", `could not clone ${repo}: ${r.detail || "git clone failed"}. Check the URL and that the server's git sign-in can read it`);
  }
  if (!existsSync(join(dir, ".git"))) throw new ServerProjectError("server.not_a_repository", `${dir} is on the volume but is not a git repository; move it aside and start again`);
  return dir;
}

/** The checkouts already on the volume, by folder name: a server started before server.yaml listed its projects. */
export function checkoutsOn(reposDir: string): string[] {
  return existsSync(reposDir) ? readdirSync(reposDir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(reposDir, e.name, ".git"))).map((e) => e.name).sort() : [];
}
