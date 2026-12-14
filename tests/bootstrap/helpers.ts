// Fixtures for the bootstrap suites: tiny repositories made on disk, with a
// real git history so the loop's worktrees are real, and recorded agent
// answers so no test depends on a model (principle D.4).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface Fixture {
  readonly root: string;
  readonly cleanup: () => void;
}

/** A directory holding `files`, not a repository. */
export function tree(files: Readonly<Record<string, string>>): Fixture {
  const root = mkdtempSync(join(tmpdir(), "tera-boot-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (path.endsWith(".sh")) chmodSync(join(root, path), 0o755);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** `tree`, as a git repository with one commit on `main`. */
export function repo(files: Readonly<Record<string, string>>): Fixture {
  const t = tree(files);
  const git = (...args: string[]): void => {
    const r = spawnSync("git", args, { cwd: t.root, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "t");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return t;
}

/** A Makefile project whose tests print a runner-style summary; `test.sh` is its body. */
export const makeProject = (testBody: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
  Makefile: "test:\n\t./test.sh\n",
  "test.sh": `#!/bin/sh\n${testBody}\n`,
  ...extra,
});
