// (FR-LEARN-01, guardrails.md §8, ADR-082): a lesson one
// ticket leaves reaches the next ticket, and lives on the records branch. On the testbed the learn step wrote 113 lines of
// lessons to the repository root's AGENTS.memory.md, never committed, while
// each ticket read the file from its own worktree made from the default
// branch: no ticket was ever given a lesson.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { keepLessonsOffDefaultBranch, publishLessons, seedLessons } from "../../cli/src/services/lessons-publish.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { scripted, writeFiles } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", ...args], { cwd, encoding: "utf8" });

function project(kanban: string) {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

/** Every provenance record the run wrote, as parsed JSON. */
function provenance(root: string): { unit_id: string; inputs: { lessons?: string[] } }[] {
  const runs = join(runtimeDir(root), "runs");
  const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])) : []);
  return walk(runs).filter((p) => /provenance-attempt-\d+\.json$/.test(p)).map((p) => JSON.parse(readFileSync(p, "utf8")));
}

describe("a lesson one ticket leaves reaches the next (KT-267)", () => {
  it("gives the next ticket the lesson the first one left, though the worktree's copy has none, and records which", async () => {
    const f = project("## Ready\n- [LES-1] First\n\n## Done\n");
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]) });
      const memory = readFileSync(join(f.root, "AGENTS.memory.md"), "utf8");
      const heading = /^### (unit — .+)$/m.exec(memory)![1]!;
      assert.equal(git(f.root, "show", "HEAD:AGENTS.memory.md").status === 0 && git(f.root, "show", "HEAD:AGENTS.memory.md").stdout.includes(heading), false, "the lesson is not on the default branch, so no worktree has it");

      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [LES-2] Second\n\n## Done\n");
      git(f.root, "commit", "-q", "-m", "the next ticket", "--", "kanban.md");
      const second = scripted([writeFiles({ "built.txt": "ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: second });
      assert.match(second.prompts[0]!, new RegExp(`## Recent lessons \\(AGENTS\\.memory\\.md\\)[^]*### ${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the second ticket's instructions carry the first one's lesson");
      const record = provenance(f.root).find((r) => r.unit_id === "LES-2")!;
      assert.ok(record.inputs.lessons?.includes(heading), "its provenance names the lesson it was given");
    } finally {
      f.cleanup();
    }
  });
});

describe("lessons on the records branch, never the default branch (ADR-082, KT-363)", () => {
  it("pushes the lessons to the records branch only, with no pull request and nothing on the default branch, and a fresh clone takes them back", async () => {
    const f = project("## Ready\n\n## Done\n");
    const origin = mkdtempSync(join(tmpdir(), "tera-lessons-origin-"));
    const clone = mkdtempSync(join(tmpdir(), "tera-lessons-clone-"));
    const o = { recordsBranch: "terafactory/records", gitHost: "github" };
    try {
      git(origin, "init", "-q", "--bare", "-b", "main");
      git(f.root, "remote", "add", "origin", origin);
      git(f.root, "push", "-q", "origin", "main");
      assert.equal(await publishLessons(f.root, o), null, "no lessons yet");
      const head = git(f.root, "rev-parse", "HEAD").stdout;
      writeFileSync(join(f.root, "AGENTS.memory.md"), "# AGENTS.memory.md\n\n## Run outcomes\n\n### unit — 2026-10-02 — t1\n\nA lesson.\n");
      const published = await publishLessons(f.root, o);
      assert.equal(published?.pushed, true);
      assert.match(git(origin, "show", "terafactory/records:AGENTS.memory.md").stdout, /A lesson\./, "on the records branch");
      assert.equal(git(origin, "log", "-1", "--format=%s", "terafactory/records").stdout.trim(), "terafactory: record lessons from finished tickets");
      assert.equal(git(f.root, "rev-parse", "HEAD").stdout, head, "the default branch is untouched");
      assert.equal(git(f.root, "branch", "--show-current").stdout.trim(), "main", "no policy branch");
      assert.equal(git(origin, "show", "main:AGENTS.memory.md").status === 0 && git(origin, "show", "main:AGENTS.memory.md").stdout.includes("A lesson"), false, "nothing of it on the default branch");
      assert.equal((await publishLessons(f.root, o))?.commit, null, "nothing new since");

      git(clone, "clone", "-q", origin, ".");
      git(clone, "fetch", "-q", "origin", "+refs/heads/terafactory/records:refs/remotes/origin/terafactory/records");
      rmSync(join(clone, "AGENTS.memory.md"), { force: true });
      assert.equal(seedLessons(clone, "terafactory/records"), true);
      assert.match(readFileSync(join(clone, "AGENTS.memory.md"), "utf8"), /A lesson\./, "a fresh clone keeps what the line learned");
      assert.equal(seedLessons(clone, "terafactory/records"), false, "once");
    } finally {
      rmSync(origin, { recursive: true, force: true });
      rmSync(clone, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("leaves a default branch that tracks AGENTS.memory.md as people made it", async () => {
    const f = project("## Ready\n\n## Done\n");
    try {
      writeFileSync(join(f.root, "AGENTS.memory.md"), "# AGENTS.memory.md\n\nPeople's own.\n");
      git(f.root, "add", "AGENTS.memory.md");
      git(f.root, "commit", "-q", "-m", "tracked before ADR-082");
      keepLessonsOffDefaultBranch(f.root);
      writeFileSync(join(f.root, "AGENTS.memory.md"), "# AGENTS.memory.md\n\n## Run outcomes\n\n### unit — 2026-10-09 — t2\n\nLearned.\n");
      assert.equal(git(f.root, "status", "--porcelain").stdout.trim(), "", "the learn step's changes are not the checkout's changes");
    } finally {
      f.cleanup();
    }
  });
});
