// ADR-073 (FR-STATION-01): station standard work is a skill in the
// Agent Skills format, read and validated by terafactory and inlined into the
// station's prompt. Every shipped skill loads, names no agent and asks no
// person to approve anything.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadStationSkill, renderStationSkill, shippedSkillDir, StationSkillError } from "../../cli/src/stations/skill.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const HARNESS_NAMES = /\b(codex|claude|cline|opencode|kimi|deepseek|cursor|gemini|copilot|devin)\b/i;
const APPROVAL = /\b(wait for|ask (a|the) (human|person|operator|user)|confirm with)\b/i;

function skillIn(files: Record<string, string>, name = "demo"): { dir: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-skill-"));
  const dir = join(root, name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return { dir, done: () => rmSync(root, { recursive: true, force: true }) };
}

describe("station skills (ADR-073)", () => {
  it("reads SKILL.md and its references, and renders them filled in, naming the skill and its digest", () => {
    const s = skillIn({ "SKILL.md": "---\nname: demo\ndescription: A demo station.\n---\n\nWork on {{ key }}. {{ other }}\n", "references/b.md": "Second for {{ key }}.\n", "references/a.md": "First.\n", "references/notes.txt": "not a reference" });
    try {
      const skill = loadStationSkill(s.dir);
      assert.deepEqual([skill.name, skill.description, skill.body, skill.references.map((r) => r.file)], ["demo", "A demo station.", "Work on {{ key }}. {{ other }}", ["a.md", "b.md"]]);
      assert.match(skill.digest, /^sha256:[0-9a-f]{64}$/);
      assert.equal(renderStationSkill(skill, { key: "K-1" }), `<!-- standard work: skill demo ${skill.digest} -->\n\nWork on K-1. {{ other }}\n\n## Reference: a\n\nFirst.\n\n## Reference: b\n\nSecond for K-1.\n`);
      writeFileSync(join(s.dir, "references", "a.md"), "Changed.\n");
      assert.notEqual(loadStationSkill(s.dir).digest, skill.digest, "a changed reference changes the digest");
    } finally {
      s.done();
    }
  });

  it("refuses a skill with no SKILL.md, no front matter, a name other than its folder, or no description", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ "README.md": "x" }, /SKILL\.md does not exist/],
      [{ "SKILL.md": "Just text.\n" }, /has no front matter/],
      [{ "SKILL.md": "---\nname: other\ndescription: x\n---\nbody\n" }, /names itself other, not its folder demo/],
      [{ "SKILL.md": "---\nname: demo\n---\nbody\n" }, /has no description/],
    ];
    for (const [files, why] of cases) {
      const s = skillIn(files);
      try {
        assert.throws(() => loadStationSkill(s.dir), (e: unknown) => e instanceof StationSkillError && e.failure_mode === "station.skill_invalid" && why.test(e.message));
      } finally {
        s.done();
      }
    }
  });

  it("ships a valid skill for each station, harness-neutral and asking no one to approve anything", () => {
    const shipped = readdirSync(join(REPO_ROOT, "factory", "skills")).sort();
    assert.deepEqual(shipped, ["acceptance-tests", "bootstrap-holdout", "bootstrap-repair", "checks-drafting", "codebase-narrative", "compliance-documents", "conversation", "criteria-drafting", "product-planning"]);
    for (const name of shipped) {
      const skill = loadStationSkill(shippedSkillDir(name));
      const text = renderStationSkill(skill, {});
      assert.doesNotMatch(text, HARNESS_NAMES, name);
      assert.doesNotMatch(text, APPROVAL, name);
    }
  });

  it("tells the inspector a rule forbids only what its criterion forbids, rules hold together, and what stays is a keeps rule (KT-255..257)", () => {
    const text = renderStationSkill(loadStationSkill(shippedSkillDir("acceptance-tests")), {});
    assert.match(text, /Forbid only what the criterion forbids\.[\s\S]*write a test, not a rule/);
    assert.match(text, /`exclude` that\s+file from any rule forbidding the name/);
    assert.match(text, /"keeps": true/);
    const drafting = renderStationSkill(loadStationSkill(shippedSkillDir("criteria-drafting")), {});
    assert.match(drafting, /"no test asserts the field" is behaviour/);
  });

  it("tells the inspector to assert only what a criterion states: one about every item holds for none (KT-389, ACQA-81)", () => {
    const text = renderStationSkill(loadStationSkill(shippedSkillDir("acceptance-tests")), {});
    assert.match(text, /Assert only what the criterion states, never a condition it does\s+not say/);
    assert.match(text, /holds when there are none, so never also\s+require that there\s+is at least one/);
    assert.match(text, /never also\s+assert the list is non-empty/);
  });
});

describe("the inspector's standard work forbids requiring a name nobody gave (ACQA-12)", () => {
  it("tells it to find a created file by what it is about, never by a name it invented, and to say what was expected and found", () => {
    const text = renderStationSkill(loadStationSkill(shippedSkillDir("acceptance-tests")), {});
    assert.match(text, /A file or document the change creates has no name you may require/);
    assert.match(text, /names a\s+folder, or nothing, never a file/);
    assert.match(text, /Find the file by what\s+it is about/);
    assert.match(text, /says what you searched and what was there/);
    assert.match(text, /Every failure must say what was expected and what was found/);
    assert.doesNotMatch(text, HARNESS_NAMES);
    assert.doesNotMatch(text, APPROVAL);
  });
});
