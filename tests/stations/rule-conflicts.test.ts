// (FR-INSPECT-01, ADR-070, design.md §9.12): two of the inspector's
// rules that no change can satisfy together — an absent rule forbidding text
// a present rule requires, in a file both apply to — are named in one more
// turn, then fail the inspection rules_conflict; they never reach a builder.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { loadRule, ruleConflicts, rulesForbiddingProofs } from "../../cli/src/loop/holdout-rule.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, repoWith, scripted, stationProject, writeFiles } from "./helpers.ts";

type Rule = { must_be: "absent" | "present"; pattern: string; paths?: string[]; exclude?: string[]; ignore_case?: boolean };

async function conflictsOf(files: Record<string, string>, rules: Record<string, Rule>): Promise<string[]> {
  const root = repoWith(files);
  try {
    const loaded = [];
    for (const [acId, r] of Object.entries(rules)) {
      const path = join(root, "..", `${acId}-${Math.random().toString(36).slice(2)}.rule.json`);
      writeFileSync(path, JSON.stringify({ schema_version: 1, ac_id: acId, ...r }));
      const l = await loadRule(path, acId);
      rmSync(path, { force: true });
      assert.ok(l.ok);
      loaded.push({ acId, loaded: l });
    }
    return ruleConflicts(root, loaded).map((k) => `${k.absent}/${k.present}@${k.file}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const DOCS = { "docs/prd.md": "# PRD\n", "docs/archive/old.md": "x-ext\n", "src/a.ts": "ok\n" };

describe("rules no change can satisfy together (KT-255)", () => {
  it("finds an absent rule forbidding, in a file both cover, the text every alternative of a present rule needs", async () => {
    // The testbed's AW-15: absent from docs/ outside the archive, yet present in the PRD to say it is withdrawn.
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "x-ext", paths: ["docs/**/*.md"], exclude: ["docs/archive/**"] },
      "AC-6": { must_be: "present", pattern: "(Withdraw `x-ext`\\.)|(open specs.*archive `x-ext`)", paths: ["docs/prd.md"] },
    }), ["AC-1/AC-6@docs/prd.md"]);
  });

  it("counts a file the present rule names that does not exist yet", async () => {
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "legacy", paths: ["docs/**"] },
      "AC-2": { must_be: "present", pattern: "legacy\\s+removed", paths: ["docs/new.md"] },
    }), ["AC-1/AC-2@docs/new.md"]);
  });

  it("finds none when the rules cover different files, or the present rule can be met without the forbidden text", async () => {
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "x-ext", paths: ["src/**"] },
      "AC-2": { must_be: "present", pattern: "x-ext withdrawn", paths: ["docs/prd.md"] },
    }), [], "different files");
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "x-ext", paths: ["docs/**"] },
      "AC-2": { must_be: "present", pattern: "(x-ext withdrawn)|(extension withdrawn)", paths: ["docs/prd.md"] },
    }), [], "one alternative avoids it");
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "x-ext", paths: ["docs/**"] },
      "AC-2": { must_be: "present", pattern: "(x-ext )?withdrawn", paths: ["docs/prd.md"] },
    }), [], "an optional part is never read as required");
    assert.deepEqual(await conflictsOf(DOCS, {
      "AC-1": { must_be: "absent", pattern: "x-ext", paths: ["docs/**"] },
      "AC-2": { must_be: "present", pattern: "[xy]-ext", paths: ["docs/prd.md"] },
    }), [], "a class is not plain text");
  });

  it("names the conflict in one more turn, and, if it stays, drops the proof no change can satisfy so the other criteria are still judged (KT-511)", async () => {
    const KANBAN = "## Ready\n- [CON-1] Withdraw\n  AC-1: given the docs, when read, then legacy is not mentioned outside the archive (check: holdout.rule).\n  AC-2: given the docs, when read, then README says legacy is withdrawn (check: holdout.rule).\n\n## Done\n";
    const absent = JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "legacy", paths: ["**/*.md"] });
    const present = JSON.stringify({ schema_version: 1, ac_id: "AC-2", must_be: "present", pattern: "legacy withdrawn", paths: ["README.md"] });
    const f = stationProject(KANBAN);
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": absent, "holdout/AC-2.rule.json": present })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "README.md": "legacy withdrawn\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /rules AC-1 and AC-2 cannot both hold: in README\.md, AC-2 requires text that AC-1 forbids; narrow one of them to what its criterion says/);
      const i = eventsOf(f.root).find((e) => e.type === "inspection.finished")!.payload as { result: string; failure_mode?: string; tests?: string[] };
      assert.deepEqual([i.result, i.failure_mode, i.tests], ["written", undefined, ["AC-2"]], "AC-1, the forbidding rule, is dropped");
    } finally {
      f.cleanup();
    }
  });

  it("names a rule that is not valid in one more turn, keeps the corrected one, and judges it on its own if it stays (AW-100, KT-511)", async () => {
    const KANBAN = "## Ready\n- [INV-1] Note\n  AC-1: given the docs, when read, then README says legacy is withdrawn (check: holdout.rule).\n\n## Done\n";
    const good = JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "present", pattern: "legacy withdrawn", paths: ["README.md"] });
    const bad = JSON.stringify([JSON.parse(good)]);
    for (const [second, result, failure] of [[good, "written", undefined], [bad, "written", undefined]] as const) {
      const f = stationProject(KANBAN);
      try {
        const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": bad }), writeFiles({ "holdout/AC-1.rule.json": second })]);
        await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "README.md": "legacy withdrawn\n" })]), inspectorHarness: inspector });
        assert.match(inspector.prompts[1]!, /holdout\/AC-1\.rule\.json is not a valid rule \(.*must be object.*\); write one JSON object as the holdout-rule schema describes/);
        const i = eventsOf(f.root).find((e) => e.type === "inspection.finished")!.payload as { result: string; failure_mode?: string };
        assert.deepEqual([i.result, i.failure_mode], [result, failure]);
      } finally {
        f.cleanup();
      }
    }
  });
});

describe("a rule that forbids what proving another criterion needs (testbed AW-109)", () => {
  // AW-109 removed GET /health/services: AC1 says it answers 404, AC4 that its tests go. The inspector's AC4 rule forbade
  // "health/services" in tests/**, which its own AC1 proof must say, so the builder satisfied it by deleting its correct 404 test.
  const AC4: Rule = { must_be: "absent", pattern: "health/services|ServicesHealthResponse", paths: ["tests/**"] };
  const AC1_PROOF = 'async def test_removed(api_client):\n    response = await api_client.get("/health/services")\n    assert response.status_code == 404\n';

  async function forbidding(files: Record<string, string>, rule: Rule): Promise<string[]> {
    const root = repoWith(files);
    try {
      const path = join(root, "..", `AC4-${Math.random().toString(36).slice(2)}.rule.json`);
      writeFileSync(path, JSON.stringify({ schema_version: 1, ac_id: "AW-109-AC4", ...rule }));
      const l = await loadRule(path, "AW-109-AC4");
      rmSync(path, { force: true });
      assert.ok(l.ok);
      return rulesForbiddingProofs(root, [{ acId: "AW-109-AC4", loaded: l }], [{ acId: "AW-109-AC1", file: "holdout/AW-109-AC1_test.py", text: AC1_PROOF }])
        .map((k) => `${k.absent} forbids "${k.text}" needed by ${k.proof}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("names an absent rule over the project's tests whose pattern the inspector's proof of another criterion contains", async () => {
    assert.deepEqual(await forbidding({ "tests/test_api/test_health.py": "def test_ok(): pass\n", "api/health.py": "x\n" }, AC4), ['AW-109-AC4 forbids "health/services" needed by AW-109-AC1']);
  });

  it("names a bare secret prefix the inspector's own sample needs, and leaves the real-shaped, test-excluding rule alone (testbed AW-112, KT-295)", async () => {
    // AW-112: "no real OAuth secret is committed" became an absent rule on the prefix sq0csp- over every file; the inspector's own tests used a sample with that prefix.
    const proof = 'def test_rejects_missing_secret(monkeypatch):\n    monkeypatch.setenv("SQUARE_CLIENT_SECRET", "sq0csp-sample")\n';
    const root = repoWith({ "tests/test_settings.py": "x\n", "api/settings.py": "x\n" });
    try {
      const check = async (rule: Rule): Promise<string[]> => {
        const path = join(root, "..", `AC4-${Math.random().toString(36).slice(2)}.rule.json`);
        writeFileSync(path, JSON.stringify({ schema_version: 1, ac_id: "AW-112-AC4", ...rule }));
        const l = await loadRule(path, "AW-112-AC4");
        rmSync(path, { force: true });
        assert.ok(l.ok);
        return rulesForbiddingProofs(root, [{ acId: "AW-112-AC4", loaded: l }], [{ acId: "AW-112-AC1", file: "holdout/AW-112-AC1_test.py", text: proof }]).map((k) => `${k.absent} needed by ${k.proof}`);
      };
      assert.deepEqual(await check({ must_be: "absent", pattern: "sq0csp-", paths: ["**"] }), ["AW-112-AC4 needed by AW-112-AC1"]);
      assert.deepEqual(await check({ must_be: "absent", pattern: "sq0csp-[A-Za-z0-9_-]{40,}", paths: ["**"], exclude: ["tests/**", "holdout/**", ".env.example"] }), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const rules = readFileSync(resolve(REPO_ROOT, "factory/skills/acceptance-tests/references/rules.md"), "utf8");
    assert.match(rules, /A secret, token or forbidden value: match a real one/);
    assert.match(rules, /`exclude`s where samples and placeholders live: tests, fixtures,\s+`holdout\/`, `\.env\.example`/);
  });

  it("leaves alone a rule narrowed to the removed code's own shape, or one that covers no test file", async () => {
    assert.deepEqual(await forbidding({ "tests/test_api/test_health.py": "x\n" }, { must_be: "absent", pattern: "ServicesHealthResponse", paths: ["tests/**"] }), []);
    assert.deepEqual(await forbidding({ "tests/test_api/test_health.py": "x\n", "api/routes/health.py": "x\n" }, { must_be: "absent", pattern: "health/services", paths: ["api/**"] }), []);
  });
});
