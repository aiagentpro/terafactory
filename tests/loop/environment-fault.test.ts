// QA 2026-10-09..16 (FR-INSPECT-01, W15): about half of the hidden-test
// failures the builder was told to fix were its environment's. Every distinct
// failure QA showed the builder is kept in tests/fixtures/holdout-failures/,
// labelled with whose it was; the classifier must call each environment
// failure the environment's and never take a failure of the change away from
// the builder, even where every dependency named anywhere is declared.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { declaresDependency, environmentFault, unreachableHost, unresolvedDependency } from "../../cli/src/loop/environment-fault.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, stationProject, writeFiles } from "../stations/helpers.ts";

interface Case { readonly id: string; readonly observed: string; readonly expect: "change" | "dependency_missing" | "host_unreachable" | "not_this_classifier"; readonly names?: string; readonly manifests?: Readonly<Record<string, string>> }
const CORPUS = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/holdout-failures/qa-2026-10.json"), "utf8")) as { cases: Case[] };

/** A git repository holding `files`, for the manifests the classifier reads. */
function repo(files: Readonly<Record<string, string>>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-envfault-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["add", "-A"], { cwd: root });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// Every manifest the corpus declares, together: a failure of the change must stay the change's even then.
const EVERYTHING = Object.assign({}, ...CORPUS.cases.map((c) => c.manifests ?? {})) as Record<string, string>;

describe("whose failure a hidden test's is (QA 2026-10-09..16)", () => {
  it("keeps every failure of the change the builder's, with every dependency in the corpus declared", () => {
    const r = repo(EVERYTHING);
    try {
      const change = CORPUS.cases.filter((c) => c.expect === "change");
      assert.ok(change.length >= 20, "the corpus holds the change's failures");
      for (const c of change) assert.equal(environmentFault(c.observed, r.root), null, c.id);
    } finally {
      r.cleanup();
    }
  });

  it("calls each environment failure the environment's, naming what was missing", () => {
    for (const c of CORPUS.cases.filter((c) => c.expect === "dependency_missing" || c.expect === "host_unreachable")) {
      const r = repo(c.manifests ?? {});
      try {
        const fault = environmentFault(c.observed, r.root);
        assert.equal(fault?.reason, c.expect, c.id);
        assert.equal(fault?.reason === "dependency_missing" ? fault.dependency : fault?.host, c.names, c.id);
      } finally {
        r.cleanup();
      }
    }
  });

  it("leaves a dependency the project does not declare to the builder, which must declare it", () => {
    const r = repo({ "package.json": "{\"dependencies\":{\"express\":\"4\"}}\n" });
    try {
      for (const c of CORPUS.cases.filter((c) => c.expect === "dependency_missing")) assert.equal(environmentFault(c.observed, r.root), null, c.id);
    } finally {
      r.cleanup();
    }
  });

  it("reads each runtime's own words for what it could not load, and never a file path", () => {
    assert.equal(unresolvedDependency("Error: Cannot find module 'left-pad'\nRequire stack:"), "left-pad");
    assert.equal(unresolvedDependency("Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@scope/pkg' imported from /x.js"), "@scope/pkg");
    assert.equal(unresolvedDependency("Error: Cannot find module './charge'"), null, "a file of the project is the change's");
    assert.equal(unresolvedDependency("ModuleNotFoundError: No module named 'httpx'"), "httpx");
    assert.equal(unresolvedDependency("java.lang.ClassNotFoundException: com.google.gson.Gson"), "com.google.gson.Gson");
    assert.equal(unresolvedDependency("main.go:4:2: no required module provides package github.com/pkg/errors; to add it:"), "github.com/pkg/errors");
    assert.equal(unresolvedDependency("TypeError: x is not a function"), null);
    assert.equal(unreachableHost("Error: getaddrinfo ENOTFOUND registry.npmjs.org"), "registry.npmjs.org");
    assert.equal(unreachableHost("curl: (6) Could not resolve host: example.com"), "example.com");
    assert.equal(unreachableHost("Error: connect ECONNREFUSED 127.0.0.1:5432"), null, "a refused connection may be the service under test");
  });

  it("finds a dependency in the manifest each ecosystem keeps it in", () => {
    const r = repo({ "requirements.txt": "httpx==0.27\n", "go.mod": "module x\nrequire github.com/pkg/errors v0.9.1\n", "app/app.csproj": "<PackageReference Include=\"Newtonsoft.Json\" Version=\"13.0.3\" />\n" });
    try {
      assert.equal(declaresDependency(r.root, "httpx"), true);
      assert.equal(declaresDependency(r.root, "github.com/pkg/errors"), true);
      assert.equal(declaresDependency(r.root, "Newtonsoft.Json"), true);
      assert.equal(declaresDependency(r.root, "requests"), false);
      assert.equal(declaresDependency(r.root, "pkg"), false, "a name inside another is not that dependency");
    } finally {
      r.cleanup();
    }
  });

  it("through the loop: a declared dependency missing from the hidden test's copy is never the builder's to fix", async () => {
    const kanban = "## Ready\n- [ENV-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n";
    const f = stationProject(kanban, { files: { "package.json": "{\"name\":\"demo\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n" } });
    try {
      // The test stands for one that requires a package the project declares but the copy never installed.
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt || { echo \"Error: Cannot find module 'left-pad'\" >&2; exit 1; }\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const criteria = (evidenceOf(f.root, "holdout.acceptance")[0]!.summary as { criteria: { ac_id: string; outcome: string; reason?: string }[] }).criteria;
      assert.deepEqual(criteria.map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "INCONCLUSIVE", "dependency_missing"]]);
      const told = eventsOf(f.root).filter((e) => e.type === "attempt.feedback");
      assert.equal(told.length, 0, "the builder is charged no attempt for the environment");
    } finally {
      f.cleanup();
    }
  });
});
