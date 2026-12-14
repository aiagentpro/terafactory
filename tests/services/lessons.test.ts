// (ADR-082 D4): the factory's lessons on the floor. Whoever sets
// policy sees them, promoted ones first then newest; promotes one into
// AGENTS.md (in their own words, or the lesson's) as a policy change naming
// them, after which agents no longer read it as a lesson; or dismisses it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { dismissLesson, LessonsError, listLessons, promoteLesson } from "../../cli/src/services/lessons.ts";
import { LessonsPanel } from "../../floor-client/src/components/HistoryPage.tsx";
import { renderToString } from "preact-render-to-string";
import { h } from "preact";

const WHO = { id: "priya", roles: ["admin" as const, "engineering_lead" as const] };
const MEMORY = `# AGENTS.memory.md

## Decisions
## Patterns
## Anti-patterns
### anti-patterns-unit — 2026-10-07 — trace0
Outcome: HALT(baseline_failing)
Station: builder

lint fails on the default branch: unused import in api/app.py

## Profile drift
## Release outcomes
## Run outcomes
### unit — 2026-10-08 — trace1
Outcome: PASS
Station: builder

Run the API tests with poetry run pytest; the dashboard's with pnpm test.

### unit — 2026-10-09 — trace2
Outcome: PASS
Station: builder

Alembic migrations need a down revision.
`;

function repo(): { root: string; git: (...a: string[]) => { stdout: string }; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-lessons-"));
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CI");
  git("config", "user.email", "ci@test");
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nBe kind.\n");
  writeFileSync(join(root, ".gitignore"), "AGENTS.memory.md\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  writeFileSync(join(root, "AGENTS.memory.md"), MEMORY);
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("the factory's lessons on the floor (KT-363)", () => {
  it("lists promoted lessons first, then the newest", () => {
    const r = repo();
    try {
      assert.deepEqual(listLessons(r.root).map((l) => [l.section, l.date]), [["Anti-patterns", "2026-10-07"], ["Run outcomes", "2026-10-09"], ["Run outcomes", "2026-10-08"]]);
    } finally {
      r.cleanup();
    }
  });

  it("promotes a lesson into AGENTS.md as a policy change naming the person, in their words, and agents stop reading it as a lesson", () => {
    const r = repo();
    try {
      assert.equal(promoteLesson(r.root, "unit — 2026-10-08 — trace1", "Run API tests with `poetry run pytest`.", WHO), true);
      const agents = readFileSync(join(r.root, "AGENTS.md"), "utf8");
      assert.match(agents, /^# Agents\n\nBe kind\.\n\n## Lessons from the factory\n\n- Run API tests with `poetry run pytest`\.\n$/);
      assert.match(r.git("log", "-1", "--format=%B").stdout, /^Promote a lesson into AGENTS\.md \(terafactory floor\)\n\nTera-Operator: priya/);
      assert.equal(listLessons(r.root).some((l) => l.heading === "unit — 2026-10-08 — trace1"), false);
      promoteLesson(r.root, "unit — 2026-10-09 — trace2", "", WHO);
      assert.match(readFileSync(join(r.root, "AGENTS.md"), "utf8"), /## Lessons from the factory\n\n- Alembic migrations need a down revision\.\n- Run API tests/, "the lesson's own words when none are given, newest first under the heading");
    } finally {
      r.cleanup();
    }
  });

  it("dismisses a lesson, and refuses one it does not have", () => {
    const r = repo();
    try {
      dismissLesson(r.root, "anti-patterns-unit — 2026-10-07 — trace0");
      assert.equal(listLessons(r.root).length, 2);
      assert.throws(() => dismissLesson(r.root, "nope"), (e: unknown) => e instanceof LessonsError && e.failure_mode === "lessons.not_found");
      assert.throws(() => promoteLesson(r.root, "nope", "", WHO), LessonsError);
    } finally {
      r.cleanup();
    }
  });

  it("shows each lesson with promote and dismiss", () => {
    const html = renderToString(h(LessonsPanel, { initial: [{ heading: "unit — 2026-10-09 — trace2", section: "Run outcomes", date: "2026-10-09", body: "Alembic migrations need a down revision." }] }));
    for (const s of [/Lessons the factory learned/, /Alembic migrations need a down revision/, />Promote to AGENTS\.md</, />Dismiss</]) assert.match(html, s);
    assert.match(renderToString(h(LessonsPanel, { initial: [] })), /No lessons yet/);
  });
});
