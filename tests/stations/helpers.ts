// Shared by the station tests that drive the loop with scripted builder and
// inspector agents over the certifiable fixture (real git, none adapters).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
export const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

/** A git repository holding `files`, all committed. */
export function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tera-rule-"));
  git(root, "init", "-q", "-b", "main");
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  git(root, "add", "-A");
  git(root, "-c", "user.name=CI", "-c", "user.email=ci@test", "commit", "-qm", "init");
  return root;
}

/** An agent that runs `turns[n-1]` on its n-th turn and keeps every prompt it was handed. */
export function scripted(turns: readonly ((worktree: string) => void)[]): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  let worktree = "";
  const turn = (promptPath: string) => {
    prompts.push(readFileSync(promptPath, "utf8"));
    turns[Math.min(prompts.length, turns.length) - 1]!(worktree);
  };
  return {
    prompts,
    run: async (unitId, w, promptPath, digest) => {
      worktree = w;
      turn(promptPath);
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => {
      turn(promptPath);
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

export const writeFiles = (files: Record<string, string>) => (worktree: string) => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(worktree, path, ".."), { recursive: true });
    writeFileSync(join(worktree, path), body);
  }
};

/**
 * The certifiable fixture with `kanban`, `files` committed on the base and an
 * inspector station running holdout tests with `sh`; `certify` lines are
 * appended under the fixture's certify block, `inspector` lines under the
 * inspector station, and `autoMerge` merges each certified unit into the
 * local base in turn.
 */
export function stationProject(kanban: string, opts: { readonly files?: Record<string, string>; readonly maxAttempts?: number; readonly certify?: string; readonly autoMerge?: boolean; readonly inspector?: string; /** The inspector's test_command; null leaves it out, so the runners are detected (ADR-083). */ readonly testCommand?: string | null } = {}): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  writeFiles(opts.files ?? {})(f.root);
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8")
    .replace("  max_attempts: 2\n", `  max_attempts: ${opts.maxAttempts ?? 3}\n${opts.autoMerge ? "  auto_merge: true\n" : ""}  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n${opts.testCommand === null ? "" : `      test_command: ${opts.testCommand ?? "sh {file}"}\n`}${opts.inspector ?? ""}`)
    .replace("  required_gates: [command.test_unit]\n", `  required_gates: [command.test_unit]\n${opts.certify ?? ""}`));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

/** The evidence records of one gate, oldest attempt first. */
export function evidenceOf(root: string, gate: string): Record<string, unknown>[] {
  const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])) : []);
  return walk(join(root, ".terafactory", "evidence"))
    .filter((p) => p.endsWith(".yaml") && p.includes(gate))
    .map((p) => parseYaml(readFileSync(p, "utf8")) as Record<string, unknown>)
    .sort((a, b) => (a.attempt_no as number) - (b.attempt_no as number));
}

/** Every event of every run in `root`. */
export function eventsOf(root: string) {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
}
