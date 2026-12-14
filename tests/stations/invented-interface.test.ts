// (FR-INSPECT-01): an inspector proof that calls an interface nobody
// named goes back to the inspector, never the builder. In the Track A
// run Codex's proofs for DEMO-3 called mergeOperations from src/conflict.ts,
// a name neither the ticket, the PRD nor the repository gave; Claude Code had
// built mergeFieldEdits, never saw the proofs, and ran out of attempts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import { UnknownSessionError, type HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { importedNames, inventedNames, inventedPaths, inventedPathText, probedStructure } from "../../cli/src/loop/invented-interface.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, repoWith, scripted, stationProject, writeFiles } from "./helpers.ts";

// The shape of Codex's DEMO-3 proof: a dynamic import read by property.
const DEMO3 = 'async function merge(item, ops) {\n  const conflictModule: Record<string, unknown> = await import("../src/conflict.ts").catch(() => ({}));\n  const candidate = conflictModule.mergeOperations;\n  return candidate(item, ops);\n}\n';

describe("the names a proof imports from the project (KT-291)", () => {
  it("reads static and dynamic JavaScript imports and Python from-imports, only from the project's own modules", () => {
    const root = repoWith({ "api/routes/health.py": "def health(): pass\n", "src/conflict.ts": "export function mergeFieldEdits() {}\n" });
    try {
      assert.deepEqual(importedNames(DEMO3, "holdout/DEMO-3-AC1.test.ts", root), [{ module: "src/conflict.ts", name: "mergeOperations" }]);
      assert.deepEqual(importedNames('import { a, b as c } from "../src/x.js";\nimport { test } from "node:test";\n', "holdout/AC-1.test.ts", root).map((n) => n.name), ["a", "b"], "node:test is not the project's");
      assert.deepEqual(importedNames("from api.routes.health import health, status as s\nfrom pytest import fixture\n", "holdout/AC-1_test.py", root).map((n) => n.name), ["health", "status"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("calls a name invented when neither the change nor the ticket has it, and never one the ticket gives", () => {
    const root = repoWith({ "src/conflict.ts": "export function mergeFieldEdits() {}\n" });
    try {
      assert.deepEqual(inventedNames(DEMO3, "holdout/DEMO-3-AC1.test.ts", root, "Resolve conflicting offline edits field by field").map((n) => n.name), ["mergeOperations"]);
      assert.deepEqual(inventedNames(DEMO3, "holdout/DEMO-3-AC1.test.ts", root, "Add mergeOperations(item, operations) in src/conflict.ts"), [], "the ticket named it: the builder's to build");
      assert.deepEqual(inventedNames(DEMO3.replace("mergeOperations", "mergeFieldEdits"), "holdout/DEMO-3-AC1.test.ts", root, ""), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const KANBAN = "## Ready\n- [INV-1] Combine two lists\n  AC-1: given two lists, when they are combined, then the result holds both in order (check: holdout.acceptance).\n\n## Done\n";
const PROOF = (name: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { ${name} } from "../src/lists.mjs";\ntest("combines in order", () => assert.deepEqual(${name}([1], [2]), [1, 2]));\n`;

/** An inspector that first invents a name, and after being shown the change's names uses the one the change defines. */
function inspector(): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  const write = (worktree: string, prompt: string) => {
    prompts.push(prompt);
    mkdirSync(join(worktree, "holdout"), { recursive: true });
    writeFileSync(join(worktree, "holdout", "AC-1.test.mjs"), PROOF(prompt.includes("defines: joinLists") ? "joinLists" : "mergeLists"));
  };
  let worktree = "";
  return {
    prompts,
    run: async (u, w, p, d) => { worktree = w; write(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
    resume: async (i, p) => { write(worktree, readFileSync(p, "utf8")); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("a proof that calls an interface nobody named (KT-291)", () => {
  it("goes back to the inspector, the same commit is verified again and certified, and the builder is never sent back", async (t) => {
    const parent = process.env["NODE_TEST_CONTEXT"];
    delete process.env["NODE_TEST_CONTEXT"];
    t.after(() => { if (parent !== undefined) process.env["NODE_TEST_CONTEXT"] = parent; });
    const f = stationProject(KANBAN, { inspector: "      test_commands:\n        - { files: \"**/*.mjs\", run: \"node --test {file}\" }\n" });
    try {
      const builder = scripted([writeFiles({ "src/lists.mjs": "export function joinLists(a, b) { return [...a, ...b]; }\n" })]);
      const insp = inspector();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.equal(builder.prompts.length, 1, "one builder session: the inspector's invented name never reached it");
      assert.deepEqual(eventsOf(f.root).filter((e) => e.type === "attempt.feedback").length, 0);
      const revision = insp.prompts.find((p) => p.includes("## Your proofs call an interface nobody named"));
      assert.ok(revision, "the inspector is told");
      assert.match(revision!, /holdout\/AC-1\.test\.mjs \(AC-1\) imports mergeLists from src\/lists\.mjs, which neither the ticket nor the repository nor the change defines\. The change's src\/lists\.mjs defines: joinLists\./);
    } finally {
      f.cleanup();
    }
  });
});

describe("a file name a proof requires that nobody gave (ACQA-12)", () => {
  // The inspector's AC1 for ACQA-12: the ticket named no file, the test required one.
  const PROOF = 'DOCUMENT = Path(__file__).resolve().parent.parent / "docs" / "square-connector-verification.md"\nassert DOCUMENT.is_file(), "the connector verification document must be published in docs/"\n';
  const TICKET = "Verify the candidate connector API against representative service configurations. Publish the connector verification document in docs/.";

  it("calls the name invented when neither the ticket, the repository nor the change has it, and shows what the change has that it may mean", () => {
    const root = repoWith({ "docs/square-acuity-connector-verification.md": "# verification\n", "docs/README.md": "# docs\n", "api/main.py": "x = 1\n" });
    try {
      const found = inventedPaths(PROOF, "holdout/ACQA-12-AC1_test.py", root, TICKET);
      assert.deepEqual(found.map((f) => f.literal), ["square-connector-verification.md"]);
      assert.deepEqual(found[0]!.siblings, ["docs/square-acuity-connector-verification.md"]);
      const text = inventedPathText([{ ac_id: "ACQA-12-AC1", file: "holdout/ACQA-12-AC1_test.py", paths: found }]);
      assert.match(text, /requires the file square-connector-verification\.md, a name neither the ticket nor the repository gives/);
      assert.match(text, /The change has: docs\/square-acuity-connector-verification\.md/);
      assert.match(text, /find the file by what it is about/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never calls a name invented that the ticket gives, that exists in the repository, or that is the proof's own file", () => {
    const root = repoWith({ "docs/connectors.md": "# c\n", "pyproject.toml": "[project]\n" });
    try {
      assert.deepEqual(inventedPaths(PROOF, "holdout/AC1_test.py", root, `${TICKET} Name it square-connector-verification.md.`), [], "the ticket names it");
      assert.deepEqual(inventedPaths('p = "docs/connectors.md"\nq = "pyproject.toml"', "holdout/AC1_test.py", root, ""), [], "the repository has both");
      assert.deepEqual(inventedPaths('f = "AC1_test.py"\ng = "holdout/data.json"', "holdout/AC1_test.py", root, ""), [], "its own file and its own folder");
      assert.deepEqual(inventedPaths("assert True", "holdout/AC1_test.py", root, ""), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a proof that lists the code's names to find what it checks (ACQA-17)", () => {
  // The shape of ACQA-17's proof: it searched each module for a list named like a fixture, and the builder added constants to match.
  const AWQA17 = 'import importlib, re\nmod = importlib.import_module("platforms.opentable")\nnames = [n for n in dir(mod) if re.search("fixture|example|sample|url", n, re.I)]\nassert names, "platforms/opentable holds no fixture URL"\n';

  it("finds a listing of a module's or an object's names, in Python and JavaScript", () => {
    assert.deepEqual(probedStructure(AWQA17), ["dir()"]);
    assert.deepEqual(probedStructure("from inspect import getmembers\nfound = getmembers(mod)\n"), ["inspect.getmembers()"]);
    assert.deepEqual(probedStructure("assert 'x' in vars(settings)\nassert obj.__dict__ == {}\n"), ["vars()", "__dict__"]);
    assert.deepEqual(probedStructure('import * as lists from "../src/lists.mjs";\nconst fn = Object.keys(lists).find((k) => /join/.test(k));\n'), ["the module's exported keys"]);
    assert.deepEqual(probedStructure('const m = await import("../src/lists.mjs");\nfor (const k in m) {}\n'), ["the module's exported keys"]);
    // Boutique #20's AC-4: a required module, its members listed to find "a function the server exports".
    assert.deepEqual(probedStructure("let m;\ntry { m = require('./server.js'); } catch (e) {}\nfor (const k of Reflect.ownKeys(m)) seen.push(k);\n"), ["the module's exported keys"]);
    assert.deepEqual(probedStructure("const keys = Reflect.ownKeys(require('./server.js'));\n"), ["the module's exported keys"]);
  });

  it("never calls a proof that calls what it checks a listing, nor a comment or a path check", () => {
    assert.deepEqual(probedStructure('from platforms.opentable import recognise\nassert recognise("https://www.opentable.com/r/x") == "opentable"\n'), []);
    assert.deepEqual(probedStructure('assert os.path.isdir(root)\nassert getattr(mod, "PROVIDER") == "opentable"\n# not dir(mod)\n'), []);
    assert.deepEqual(probedStructure('import { joinLists } from "../src/lists.mjs";\nassert.deepEqual(Object.keys({ a: 1 }), ["a"]);\n'), []);
    assert.deepEqual(probedStructure("const { sortedCodes } = require('./server.js');\nassert.deepEqual(Reflect.ownKeys({ a: 1 }), ['a']);\n"), [], "a named import is a call, not a listing");
  });

  it("goes back to the inspector before any build, which proves the behaviour instead, and the builder is never sent back", async (t) => {
    const parent = process.env["NODE_TEST_CONTEXT"];
    delete process.env["NODE_TEST_CONTEXT"];
    t.after(() => { if (parent !== undefined) process.env["NODE_TEST_CONTEXT"] = parent; });
    const f = stationProject(KANBAN, { inspector: "      test_commands:\n        - { files: \"**/*.mjs\", run: \"node --test {file}\" }\n" });
    const PROBE = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport * as lists from "../src/lists.mjs";\ntest("combines in order", () => { const fn = lists[Object.keys(lists).find((k) => /merge/.test(k))]; assert.deepEqual(fn([1], [2]), [1, 2]); });\n';
    const none = new NoneHarnessClient();
    const prompts: string[] = [];
    let worktree = "";
    const write = (w: string, p: string): void => {
      prompts.push(p);
      mkdirSync(join(w, "holdout"), { recursive: true });
      writeFileSync(join(w, "holdout", "AC-1.test.mjs"), p.includes("by listing a module's or an object's names") ? PROOF("joinLists") : PROBE);
    };
    const insp: HarnessClient = {
      run: async (u, w, p, d) => { worktree = w; write(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
      resume: async (i, p) => { write(worktree, readFileSync(p, "utf8")); return none.resume(i, p); },
      stop: (i) => none.stop(i), events: (i) => none.events(i),
    };
    try {
      const builder = scripted([writeFiles({ "src/lists.mjs": "export function joinLists(a, b) { return [...a, ...b]; }\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.match(prompts[1] ?? "", /holdout\/AC-1\.test\.mjs \(AC-1\) finds what it checks by listing a module's or an object's names \(the module's exported keys\)/);
      assert.equal(builder.prompts.length, 1, "the builder never heard of the listing");
      assert.equal(eventsOf(f.root).filter((e) => e.type === "attempt.feedback").length, 0);
    } finally {
      f.cleanup();
    }
  });
});

describe("an objection resumes the inspector's own session (QA 2026-10-16)", () => {
  /** The inspector, counting fresh sessions and resumed ones; `lost` makes it no longer know its sessions, as a new process would not. */
  function counted(lost: boolean): HarnessClient & { runs: number; resumes: string[] } {
    const none = new NoneHarnessClient();
    let worktree = "";
    const write = (w: string, prompt: string): void => {
      mkdirSync(join(w, "holdout"), { recursive: true });
      writeFileSync(join(w, "holdout", "AC-1.test.mjs"), PROOF(prompt.includes("defines: joinLists") ? "joinLists" : "mergeLists"));
    };
    const c = {
      runs: 0, resumes: [] as string[],
      run: async (u: string, w: string, p: string, d: string) => { c.runs++; worktree = w; write(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
      resume: async (i: string, p: string) => {
        if (lost) throw new UnknownSessionError(i);
        c.resumes.push(readFileSync(p, "utf8"));
        write(worktree, readFileSync(p, "utf8"));
        return none.resume(i, p);
      },
      stop: (i: string) => none.stop(i), events: (i: string) => none.events(i),
    };
    return c;
  }

  for (const lost of [false, true]) {
    it(lost ? "starts a fresh session when the agent no longer has the one that wrote the proofs" : "puts the objection to the session that wrote the proofs, told only the objection, not the whole ticket again", async (t) => {
      const parent = process.env["NODE_TEST_CONTEXT"];
      delete process.env["NODE_TEST_CONTEXT"];
      t.after(() => { if (parent !== undefined) process.env["NODE_TEST_CONTEXT"] = parent; });
      const f = stationProject(KANBAN, { inspector: "      test_commands:\n        - { files: \"**/*.mjs\", run: \"node --test {file}\" }\n" });
      try {
        const builder = scripted([writeFiles({ "src/lists.mjs": "export function joinLists(a, b) { return [...a, ...b]; }\n" })]);
        const insp = counted(lost);
        const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
        const unit = dispatched[0]!;
        assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
        const finished = eventsOf(f.root).filter((e) => e.type === "inspection.finished").map((e) => e.payload as { objection?: string; resumed?: boolean; cost?: unknown });
        assert.deepEqual(finished.map((i) => [i.objection, i.resumed]), [[undefined, undefined], ["verification", lost ? undefined : true]]);
        // What each inspection cost is on its event; an agent that reports no dollars and has no price on the rate card has no source, never a $0 that reads as free.
        assert.deepEqual(finished.map((i) => i.cost), [{ tokens_in: 0, tokens_out: 0, usd: 0 }, { tokens_in: 0, tokens_out: 0, usd: 0 }]);
        assert.equal(insp.runs, lost ? 2 : 1);
        if (!lost) {
          assert.match(insp.resumes[0]!, /## Your proofs call an interface nobody named/);
          assert.doesNotMatch(insp.resumes[0]!, /Another agent is building this change/, "the ticket and the skill are not sent again");
        }
      } finally {
        f.cleanup();
      }
    });
  }
});
