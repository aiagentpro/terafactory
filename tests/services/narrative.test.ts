// the codebase narrative. Setup writes one from the survey alone;
// the agent drafts a fuller one read-only, validated before a person
// approves it; terafactory's own file keeps it between fences; the inspector is given
// the survey and its test conventions; a prompt adds what merged since.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { baseRevision, draftNarrative, inspectorBrief, mergedSince, NARRATIVE_FENCE_START, NARRATIVE_FILE, NARRATIVE_HEADINGS, narrativeFromAnswer, narrativeBlock, narrativeFromSurvey, narrativeSection, readNarrative, readNarrativeFile, withoutNarrative, writeNarrative } from "../../cli/src/services/narrative.ts";
import { findGuidance, mapRepository, surveyMarkdown } from "../../cli/src/services/repo-survey.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const SKILL = join(ROOT, "factory", "skills", "codebase-narrative");
const META = { date: "2026-10-10", base: "abc123abc123", by: "the survey" };
const GOOD = `### What it is\n\nA billing API.\n\n### Modules and boundaries\n\n\`api/\` owns the HTTP layer.\n\n### How it runs and is deployed\n\nDocker, to Fly.io.\n\n### Test conventions\n\npytest under \`tests/\`, one file per module; the database comes from the \`db\` fixture.\n\n### What the current base contains\n\nInvoices and refunds.`;

function repo(files: Readonly<Record<string, string>> = {}): { readonly root: string; readonly git: (...a: string[]) => string; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-narrative-"));
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: root, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  writeFileSync(join(root, "README.md"), "# Billing\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An agent that answers `answer`. */
function scripted(answer: string, exit = 0): HarnessClient & { seen: string[] } {
  const none = new NoneHarnessClient();
  const seen: string[] = [];
  return {
    seen,
    run: async (_u, _w, p) => {
      seen.push(readFileSync(p, "utf8"));
      return { unit_id: "draft", exit_code: exit, terminal_state: exit === 0 ? "end_turn" : "error", final_message: answer, files_written: [], cost: { tokens_in: 0, tokens_out: 0, usd: 0, duration_ms: 1 } } as never;
    },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("the codebase narrative (KT-406)", () => {
  it("is written from the survey alone with every section, true to what the survey found", () => {
    const r = repo({ "pyproject.toml": "[tool.poetry]\nname='api'\n[tool.poetry.group.dev.dependencies]\npytest='8'\n", "Dockerfile": "FROM python\n", "CLAUDE.md": "# Billing\n", "api/__init__.py": "" });
    try {
      const text = narrativeFromSurvey(mapRepository(r.root), findGuidance(r.root));
      for (const h of NARRATIVE_HEADINGS) assert.ok(text.includes(h), h);
      assert.match(text, /A repository of python \(poetry\)\. Its own guidance for agents and contributors: `CLAUDE\.md`; read them first\./);
      assert.match(text, /Top folders: `api\/`\./);
      assert.match(text, /- Runs in containers: `Dockerfile`/);
      assert.match(text, /the root tests with pytest\./);
      assert.match(text, /Not described yet: this narrative is from the survey alone/);
      const bare = narrativeFromSurvey(mapRepository(repo().root), []);
      assert.match(bare, /no manifest the survey recognises\. It has no guidance file of its own yet/);
      assert.match(bare, /No test runner found in the manifests\./);
    } finally {
      r.cleanup();
    }
  });

  it("takes the agent's last markdown block with every section, within bounds and without a secret, and refuses the rest with why", () => {
    assert.deepEqual(narrativeFromAnswer(`I read the repository.\n\n\`\`\`markdown\n### What it is\n\ndraft one\n\`\`\`\n\n\`\`\`markdown\n${GOOD}\n\`\`\`\n`), { narrative: GOOD });
    assert.deepEqual(narrativeFromAnswer(GOOD), { narrative: GOOD }, "an answer that is the narrative itself is taken as it is");
    assert.deepEqual(narrativeFromAnswer(""), { problem: "an empty answer" });
    assert.deepEqual(narrativeFromAnswer("### What it is\n\nx\n\n### Test conventions\n\ny"), { problem: 'a narrative without "Modules and boundaries", "How it runs and is deployed", "What the current base contains"' });
    assert.deepEqual(narrativeFromAnswer(`${GOOD}\n\n${"x".repeat(8_000)}`), { problem: `a narrative of ${GOOD.length + 2 + 8_000} characters; at most 8000` });
    const leaked = narrativeFromAnswer(`${GOOD}\n\nUse AKIA${"A".repeat(16)}.`);
    assert.deepEqual(leaked, { problem: "a narrative carrying a secret (aws_access_key_id)" });
  });

  it("drafts with the project's agent from the survey, the guidance and recent history, read-only", async () => {
    const r = repo({ "package.json": JSON.stringify({ name: "web", devDependencies: { vitest: "1" } }), "CLAUDE.md": "# Web\n" });
    try {
      const agent = scripted(`Here it is.\n\n\`\`\`markdown\n${GOOD}\n\`\`\``);
      const d = await draftNarrative(r.root, { harness: agent, agent: "codex", base: "main", skill: SKILL, map: mapRepository(r.root), guidance: findGuidance(r.root) });
      assert.deepEqual(d, { ok: true, narrative: GOOD, drafted_by: "codex" });
      const prompt = agent.seen[0]!;
      assert.match(prompt, /You are writing the narrative of this repository/);
      assert.match(prompt, /- Root: javascript, npm; tests with vitest/, "the survey is in the prompt");
      assert.match(prompt, /- `CLAUDE\.md`: Web/, "the guidance files are named");
      assert.match(prompt, /[0-9a-f]{7} \d{4}-\d{2}-\d{2} init/, "recent history is in the prompt");
      assert.match(prompt, /Do not change any file and do not\s+run anything/);
      const refused = await draftNarrative(r.root, { harness: scripted("I could not tell."), agent: "codex", base: "main", skill: SKILL, map: mapRepository(r.root), guidance: [] });
      assert.deepEqual(refused, { ok: false, detail: 'codex answered with a narrative without "What it is", "Modules and boundaries", "How it runs and is deployed", "Test conventions", "What the current base contains"; ask again, or write the narrative in .terafactory-narrative.md by hand' });
    } finally {
      r.cleanup();
    }
  });

  it("is kept in terafactory's own file, replaced when approved again, and never written into AGENTS.md", () => {
    const r = repo();
    try {
      const survey = surveyMarkdown(mapRepository(r.root), []);
      const team = `# AGENTS.md — t\n\n## Architecture notes\n\n<!-- Fill in as the project grows. Terafactory agents read this at every phase. -->\n\n${survey}\n\n## Keep this\n\nA person's own section.\n`;
      writeFileSync(join(r.root, "AGENTS.md"), team);
      writeNarrative(r.root, GOOD, META);
      assert.equal(readFileSync(join(r.root, "AGENTS.md"), "utf8"), team, "the team's AGENTS.md is byte for byte what it was");
      const file = readFileSync(join(r.root, NARRATIVE_FILE), "utf8");
      assert.match(file, /^<!-- terafactory:narrative:start -->\n## About this codebase \(written 2026-10-10, base abc123abc123, by the survey\)\n\n### What it is/);
      assert.deepEqual(readNarrative(file), { meta: META, body: GOOD });
      writeNarrative(r.root, GOOD.replace("A billing API.", "A billing API for merchants."), { ...META, by: "priya" });
      const again = readNarrativeFile(r.root);
      assert.equal(again.split(NARRATIVE_FENCE_START).length, 2, "one narrative, replaced");
      assert.deepEqual(readNarrative(again)?.meta, { ...META, by: "priya" });
      assert.match(again, /A billing API for merchants\./);
      assert.equal(readFileSync(join(r.root, "AGENTS.md"), "utf8"), team);
      assert.equal(readNarrative("# AGENTS.md\n\nnothing\n"), null);
      assert.equal(narrativeSection(GOOD, "### Test conventions"), "pytest under `tests/`, one file per module; the database comes from the `db` fixture.");
      assert.equal(narrativeSection(GOOD, "### What the current base contains"), "Invoices and refunds.");
      rmSync(join(r.root, "AGENTS.md"));
      writeNarrative(r.root, GOOD, META);
      assert.ok(!existsSync(join(r.root, "AGENTS.md")), "no AGENTS.md is made either");
      assert.equal(readNarrativeFile(join(r.root, "nowhere")), "", "no file, no narrative");
    } finally {
      r.cleanup();
    }
  });

  it("still reads a narrative an earlier version wrote into AGENTS.md, and the file wins over it", () => {
    const r = repo();
    try {
      const old = `# A\n\n${narrativeBlock("### What it is\n\nOld.\n\n### Test conventions\n\nold tests", META)}\n\n## Mine\n`;
      assert.equal(readNarrative(old)?.body.startsWith("### What it is\n\nOld."), true);
      assert.match(inspectorBrief(old), /How its tests are written:\nold tests/);
      writeNarrative(r.root, GOOD, META);
      assert.match(inspectorBrief(old, readNarrativeFile(r.root)), /How its tests are written:\npytest under/, "the file wins");
      assert.doesNotMatch(inspectorBrief(old, readNarrativeFile(r.root)), /old tests/);
      const left = withoutNarrative(old);
      assert.doesNotMatch(left, /Old\./);
      assert.match(left, /## Mine/);
      assert.equal(withoutNarrative("# plain\n"), "# plain\n");
    } finally {
      r.cleanup();
    }
  });

  it("briefs the inspector with the survey and the test conventions, or says nothing is recorded", () => {
    const r = repo({ "pyproject.toml": "[tool.poetry]\nname='api'\n[tool.poetry.group.dev.dependencies]\npytest='8'\n" });
    try {
      writeFileSync(join(r.root, "AGENTS.md"), `# A\n\n${surveyMarkdown(mapRepository(r.root), [])}\n`);
      writeNarrative(r.root, GOOD, META);
      const brief = inspectorBrief(readFileSync(join(r.root, "AGENTS.md"), "utf8"), readNarrativeFile(r.root));
      assert.match(brief, /^What the repository is, as setup found it:\n- Root: python, poetry; tests with pytest\n/);
      assert.match(brief, /\n\nHow its tests are written:\npytest under `tests\/`, one file per module; the database comes from the `db` fixture\.$/);
      assert.equal(inspectorBrief("# AGENTS.md\n"), "Nothing is recorded of the repository yet: read AGENTS.md and its existing tests.");
    } finally {
      r.cleanup();
    }
  });

  it("lists what merged since the narrative's base, newest first and bounded, and nothing for an unknown base", () => {
    const r = repo();
    try {
      const base = baseRevision(r.root);
      assert.match(base, /^[0-9a-f]{12}$/);
      assert.deepEqual(mergedSince(r.root, base), []);
      for (let i = 1; i <= 22; i++) {
        writeFileSync(join(r.root, `f${i}.txt`), `${i}\n`);
        r.git("add", "-A");
        r.git("commit", "-q", "-m", `change ${i}`);
      }
      const since = mergedSince(r.root, base);
      assert.equal(since.length, 21);
      assert.match(since[0]!, /^[0-9a-f]{7} \d{4}-\d{2}-\d{2} change 22$/);
      assert.equal(since[20], `… and more: git log ${base}..HEAD`);
      assert.deepEqual(mergedSince(r.root, "unknown"), []);
      assert.equal(baseRevision(mkdtempSync(join(tmpdir(), "tera-no-git-"))), "unknown");
    } finally {
      r.cleanup();
    }
  });
});
