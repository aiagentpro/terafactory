// (FR-LEARN-01): the builder's own lesson. Two lines at most, moved
// out of the worktree so it is never committed, redacted when recorded, and
// refused with why when it is too long or carries a secret.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LESSON_FILE, lessonPath, readLesson, takeLesson } from "../../cli/src/memory/builder-lesson.ts";

describe("the builder's lesson (KT-408)", () => {
  it("reads a short lesson trimmed, none from no file or an empty one, and refuses one too long or carrying a secret", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-lesson-"));
    try {
      const path = join(root, LESSON_FILE);
      assert.deepEqual(readLesson(path), { kind: "none" });
      writeFileSync(path, "\n  \n");
      assert.deepEqual(readLesson(path), { kind: "none" }, "a file that says nothing is no lesson");
      writeFileSync(path, "  The dashboard's tests need pnpm, not npm: `npm test` at the root runs nothing.  \n\nMigrations live under alembic/, not api/db/.\n");
      assert.deepEqual(readLesson(path), { kind: "lesson", text: "The dashboard's tests need pnpm, not npm: `npm test` at the root runs nothing.\nMigrations live under alembic/, not api/db/." });
      writeFileSync(path, "one\ntwo\nthree\n");
      assert.deepEqual(readLesson(path), { kind: "rejected", detail: "lesson.md has 3 lines; a lesson is at most 2" });
      writeFileSync(path, `${"x".repeat(401)}\n`);
      assert.deepEqual(readLesson(path), { kind: "rejected", detail: "lesson.md is 401 characters; a lesson is at most 400" });
      writeFileSync(path, `the token is ghp_${"S".repeat(36)}\n`);
      const refused = readLesson(path);
      assert.equal(refused.kind, "rejected");
      assert.match((refused as { detail: string }).detail, /^lesson\.md carries a secret \(/);
      assert.doesNotMatch((refused as { detail: string }).detail, /ghp_S/, "nothing from it is recorded");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("moves the file out of the worktree to the run's lessons folder, replacing an earlier attempt's", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-lesson-take-"));
    try {
      const worktree = join(root, "wt");
      const runDir = join(root, "run");
      const keep = lessonPath(runDir, "KAN/1");
      assert.equal(keep, join(runDir, "lessons", "KAN_1.md"));
      takeLesson(join(worktree, LESSON_FILE), keep);
      assert.equal(existsSync(keep), false, "nothing to take, nothing kept");
      mkdirSync(worktree);
      writeFileSync(join(worktree, LESSON_FILE), "first\n");
      takeLesson(join(worktree, LESSON_FILE), keep);
      assert.equal(existsSync(join(worktree, LESSON_FILE)), false, "out of the worktree, so the attempt commit cannot carry it");
      assert.equal(readFileSync(keep, "utf8"), "first\n");
      writeFileSync(join(worktree, LESSON_FILE), "second\n");
      takeLesson(join(worktree, LESSON_FILE), keep);
      assert.equal(readFileSync(keep, "utf8"), "second\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
