// (ADR-090 D2, D3): on the platform a project's workflow and
// terafactory's notes to the agent are kept with its settings, versioned and
// recorded, and given to each session; the repository's own WORKFLOW.md is
// imported once, its AGENTS.md is read and never edited, and nothing of
// terafactory's is written into it. Off the platform nothing changes.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { managedFilePath, writeManagedFile } from "../../cli/src/config/managed-settings.ts";
import { keepRepositorySettings, recordManagedFile } from "../../cli/src/services/settings-history.ts";
import { NOTES_PREAMBLE, notesFromAgentsMd, readAgentNotes, refreshSurveyNotes } from "../../cli/src/services/agent-notes.ts";
import { readNarrative, writeNarrative } from "../../cli/src/services/narrative.ts";
import { saveConnection } from "../../cli/src/services/connections.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { REPOSITORY_FENCE_END, REPOSITORY_FENCE_START } from "../../cli/src/services/repo-survey.ts";
import { assemblePrompt } from "../../cli/src/loop/prompt.ts";

const CONFIG = "project:\n  name: web\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: codex\n";
const TEAM_AGENTS = `# Web\n\nUse pnpm. Never touch billing/.\n\n${REPOSITORY_FENCE_START}\n## This repository\n\n- \`web/\`: typescript\n${REPOSITORY_FENCE_END}\n`;
const WHO = { id: "priya", roles: ["engineering_lead" as const] };

describe("a hosted project's workflow and notes are kept with its settings (KT-433, ADR-090)", () => {
  const data = mkdtempSync(join(tmpdir(), "tera-managed-files-"));
  const checkout = join(data, "orgs", "org-1", "repos", "web");
  const git = (...args: string[]) => spawnSync("git", args, { cwd: checkout, encoding: "utf8" });
  const saved = process.env["TERA_PLATFORM_DATA"];

  before(() => {
    mkdirSync(checkout, { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "ci@test");
    git("config", "user.name", "CI");
    writeFileSync(join(checkout, "agentic.config.yaml"), CONFIG);
    writeFileSync(join(checkout, "AGENTS.md"), TEAM_AGENTS);
    writeFileSync(join(checkout, ".gitignore"), ".terafactory/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    process.env["TERA_PLATFORM_DATA"] = data;
  });
  after(() => {
    if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
    else process.env["TERA_PLATFORM_DATA"] = saved;
    rmSync(data, { recursive: true, force: true });
  });

  const settings = join(data, "orgs", "org-1", "settings", "web");
  const clean = () => assert.equal(git("status", "--porcelain").stdout, "", "the repository's checkout is unchanged");

  it("takes in terafactory's default workflow and, from the team's AGENTS.md, only what terafactory wrote there", () => {
    keepRepositorySettings(checkout);
    assert.equal(managedFilePath(checkout, "WORKFLOW.md"), join(settings, "WORKFLOW.md"));
    assert.match(readFileSync(join(settings, "WORKFLOW.md"), "utf8"), /\{\{ standard_work \}\}/);
    const notes = readAgentNotes(checkout)!;
    assert.ok(notes.startsWith(NOTES_PREAMBLE));
    assert.match(notes, /- `web\/`: typescript/);
    assert.doesNotMatch(notes, /Never touch billing/, "the team's own guidance stays theirs, read from the repository");
    assert.equal(readFileSync(join(checkout, "AGENTS.md"), "utf8"), TEAM_AGENTS);
    assert.ok(!existsSync(join(checkout, "WORKFLOW.md")));
    clean();
    const recorded = loadFactoryEvents(checkout).filter((e) => e.type === "operator_action").map((e) => (e.payload as { target: string }).target);
    assert.ok(recorded.includes("WORKFLOW.md v1") && recorded.includes("AGENTS.md v1"), recorded.join(", "));
    keepRepositorySettings(checkout);
    assert.ok(!existsSync(join(settings, "file-versions", "WORKFLOW.md", "2.md")), "taken in once");
  });

  it("keeps each change as a version, never rewritten, and records who made it", () => {
    const text = readFileSync(join(settings, "WORKFLOW.md"), "utf8");
    assert.equal(writeManagedFile(checkout, "WORKFLOW.md", text, "priya", "no change"), null, "the same text is no new version");
    const v = recordManagedFile(checkout, "WORKFLOW.md", `${text}\nKeep changes small.\n`, "a line for this repository", WHO)!;
    assert.equal(v.version, 2);
    assert.equal(readFileSync(join(settings, "file-versions", "WORKFLOW.md", "1.md"), "utf8"), text);
    assert.throws(() => writeFileSync(join(settings, "file-versions", "WORKFLOW.md", "2.md"), "x", { flag: "wx" }));
    const last = loadFactoryEvents(checkout).filter((e) => e.type === "operator_action").at(-1)!;
    assert.equal(last.actor.id, "priya");
    assert.deepEqual([(last.payload as { target: string }).target, (last.payload as { outcome: string }).outcome], ["WORKFLOW.md v2", "a line for this repository"]);
    clean();
  });

  it("the tracker's states from Connections land in the kept workflow, not the repository", () => {
    const saved = saveConnection(checkout, { category: "tracker", impl: "none", settings: { active_states: "Doing", backlog_states: "Todo" } }, WHO);
    assert.equal(saved.note, "Saved; the next pass uses it.", "nothing to commit or merge on the platform");
    assert.match(readFileSync(join(settings, "WORKFLOW.md"), "utf8"), /active_states:\s*\n?\s*-?\s*\[?Doing/);
    assert.ok(!existsSync(join(checkout, "WORKFLOW.md")));
    assert.equal(readFileSync(join(checkout, "AGENTS.md"), "utf8"), TEAM_AGENTS);
  });

  it("a session in a unit's worktree is given the team's AGENTS.md and terafactory's notes, each once", () => {
    const worktree = join(checkout, ".terafactory", "worktrees", "WEB-1");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, "AGENTS.md"), TEAM_AGENTS);
    const issue = { id: "1", native_ref: null, identifier: "WEB-1", title: "t", description: "d", priority: null, state: "Ready", branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null };
    const prompt = assemblePrompt({ issue, workflow: { config: {}, promptTemplate: "Work on {{ issue.identifier }}." }, worktree, attempt: 1 });
    assert.match(prompt, /## Repository guidance \(AGENTS\.md\)[\s\S]*Never touch billing/);
    assert.match(prompt, /## terafactory's notes on this repository[\s\S]*Never push, open pull requests or move tickets yourself/);
    assert.equal(prompt.split("## terafactory's notes on this repository").length, 2);
  });

  it("the survey in the kept notes is read again, as a new version, leaving the rest of the notes (KT-449)", () => {
    const before = readAgentNotes(checkout)!;
    assert.doesNotMatch(before, /Check a change narrowly/);
    mkdirSync(join(checkout, "web"), { recursive: true });
    writeFileSync(join(checkout, "web", "package.json"), JSON.stringify({ devDependencies: { vitest: "^2.0.0" } }));
    try {
      assert.equal(refreshSurveyNotes(checkout), true);
      const after = readAgentNotes(checkout)!;
      assert.match(after, /- Check a change narrowly in `web\/`: `cd web && npx vitest related --run <the files you changed>`/);
      assert.ok(after.startsWith(NOTES_PREAMBLE));
      assert.equal(refreshSurveyNotes(checkout), false, "nothing changed, no new version");
      assert.equal(readFileSync(join(checkout, "AGENTS.md"), "utf8"), TEAM_AGENTS, "the team's own file is untouched");
    } finally {
      rmSync(join(checkout, "web", "package.json"), { force: true });
    }
  });

  it("an approved narrative joins the notes, and is read from them", () => {
    writeNarrative(checkout, "### What it is\n\nA web app.", { date: "2026-10-11", base: "abc123", by: "priya" }, WHO);
    const notes = readAgentNotes(checkout)!;
    assert.equal(readNarrative(notes)!.meta.by, "priya");
    assert.equal(readFileSync(join(checkout, "AGENTS.md"), "utf8"), TEAM_AGENTS);
  });
});

describe("off the platform terafactory's notes stay in AGENTS.md", () => {
  it("writes the repository's own files; the narrative goes to terafactory's own file", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-unmanaged-"));
    const saved = process.env["TERA_PLATFORM_DATA"];
    delete process.env["TERA_PLATFORM_DATA"];
    try {
      assert.equal(managedFilePath(root, "AGENTS.md"), join(root, "AGENTS.md"));
      assert.equal(readAgentNotes(root), null);
      writeNarrative(root, "### What it is\n\nA tool.", { date: "2026-10-11", base: "abc", by: "the survey" });
      assert.match(readFileSync(join(root, ".terafactory-narrative.md"), "utf8"), /A tool\./);
      assert.ok(!existsSync(join(root, "AGENTS.md")), "the narrative is never written into AGENTS.md");
    } finally {
      if (saved !== undefined) process.env["TERA_PLATFORM_DATA"] = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("from an AGENTS.md with nothing of terafactory's the notes are the preamble alone", () => {
    assert.equal(notesFromAgentsMd("# Ours\n\nBe kind.\n"), NOTES_PREAMBLE);
  });
});
