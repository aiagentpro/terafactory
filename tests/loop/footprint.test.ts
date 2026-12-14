// (ADR-094): tickets that change the same code wait for each other.
// A footprint is the repository paths a ticket's text names that exist on
// the base, plus a running ticket's changed files; overlap is a shared path
// or one inside the other's folder; what removes code waits for what moves it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { namedPaths, overlapWaits, pathIndex, sharedPaths } from "../../cli/src/loop/footprint.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { scripted } from "../stations/helpers.ts";

const TREE = pathIndex([
  "extractor/widget_adapters/fresha.py", "extractor/widget_adapters/sevenrooms.py", "extractor/schema_extractor.py",
  "extractor/widget_config_extractor.py", "config/prompts/extract.md", "api/utils/slug.py", "docs/acme-web-reset-prd.md", "CLAUDE.md",
]);
// The two tickets as acme-web-qa held them (synthetic copies of their wording).
const SALVAGE = "Salvage provider URL signatures and fixtures into platforms/\nMove provider regexes from widget_config_extractor.py and URL/template logic from extractor/widget_adapters into one module per platform under platforms/.\nReferences: docs/acme-web-reset-prd.md; CLAUDE.md disposition table";
const REMOVE = "Remove the crawl and LLM extraction pipeline\nRemove extractor/ crawl + LLM extraction, completeness filter, dedup, FailurePatternStore, config/prompts/, Crawl4AI/Firecrawl clients.\nReferences: docs/acme-web-reset-prd.md";

describe("a ticket's footprint (KT-505)", () => {
  it("names the paths, folders and file names a ticket mentions that exist, never a document it cites or a folder yet to exist", () => {
    assert.deepEqual(namedPaths(SALVAGE, TREE), ["extractor/widget_adapters/", "extractor/widget_config_extractor.py"]);
    assert.deepEqual(namedPaths(REMOVE, TREE), ["config/prompts/", "extractor/"]);
    assert.deepEqual(namedPaths("Turn titles into URL slugs in api/utils/slug.py.", TREE), ["api/utils/slug.py"]);
  });

  it("finds a shared path or one inside the other's folder, and nothing for neighbours", () => {
    assert.deepEqual(sharedPaths(["extractor/widget_adapters/"], ["extractor/"]), ["extractor/"]);
    assert.deepEqual(sharedPaths(["api/utils/slug.py"], ["api/utils/slug.py"]), ["api/utils/slug.py"]);
    assert.deepEqual(sharedPaths(["api/utils/slug.py"], ["api/utils/"]), ["api/utils/"]);
    assert.deepEqual(sharedPaths(["extractor/"], ["extractor_v2/"]), []);
  });
});

describe("which ready tickets wait (KT-505)", () => {
  it("holds the removal for the salvage when both are ready, whichever the queue had first (ACQA-19 and ACQA-17)", () => {
    const ready = [
      { id: "ACQA-19", paths: namedPaths(REMOVE, TREE), removes: true },
      { id: "ACQA-17", paths: namedPaths(SALVAGE, TREE), removes: false },
    ];
    assert.deepEqual([...overlapWaits(ready, [])], [["ACQA-19", { on: ["ACQA-17"], paths: ["extractor/"] }]]);
  });

  it("holds a ticket that overlaps one at work, and lets tickets that share nothing go together", () => {
    const waits = overlapWaits([
      { id: "B-2", paths: ["extractor/schema_extractor.py"], removes: false },
      { id: "B-3", paths: ["api/utils/slug.py"], removes: false },
    ], [{ id: "B-1", paths: ["extractor/"] }]);
    assert.deepEqual([...waits], [["B-2", { on: ["B-1"], paths: ["extractor/"] }]]);
  });

  it("orders nothing for a ticket that names no path", () => {
    assert.equal(overlapWaits([{ id: "C-1", paths: [], removes: false }, { id: "C-2", paths: [], removes: true }], [{ id: "C-0", paths: ["src/"] }]).size, 0);
  });
});

describe("tickets that change the same code, through the loop (KT-505)", () => {
  it("starts the salvage and holds the removal of the same folder for a later pass, then starts it", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [OV-2] Remove the legacy extractor\n  Remove extractor/ and its tests.\n- [OV-1] Salvage the URL patterns\n  Move the patterns out of extractor/widgets into platforms/.\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      mkdirSync(join(f.root, "extractor", "widgets"), { recursive: true });
      writeFileSync(join(f.root, "extractor", "widgets", "fresha.py"), "PATTERN = 'fresha'\n");
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-q", "-m", "setup"], { cwd: f.root });
      const built = (w: string) => writeFileSync(join(w, "built.txt"), "ok\n");
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([built]) });
      assert.deepEqual(first.dispatched.map((d) => d.identifier), ["OV-1"], "the removal waits for the salvage of the same folder");
      const second = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([built]) });
      assert.ok(second.dispatched.some((d) => d.identifier === "OV-2"), "once the salvage is certified, the removal starts");
    } finally {
      f.cleanup();
    }
  });
});
