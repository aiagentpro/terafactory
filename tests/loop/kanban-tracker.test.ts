// W3-CORE-004. Symphony SPEC.md §11 (Issue Tracker Integration
// Contract), FR-LOOP-04.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KanbanMdTracker } from "../../cli/src/loop/kanban-tracker.ts";
import { MalformedTrackerRecordError } from "../../cli/src/loop/tracker.ts";

const SAMPLE = `## Ready
- [KT-1] Fix the login bug #bug #p1-team (p1)
- [KT-2] Add dark mode #enhancement

## In Progress
- [KT-3] Refactor the scheduler

## Done
- [KT-0] Initial setup
`;

describe("KanbanMdTracker — zero external accounts (NFR-INSTALL-01)", () => {
  let cwd: string;
  let path: string;
  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-kanban-"));
    path = join(cwd, "kanban.md");
    writeFileSync(path, SAMPLE);
  });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });

  it("fetchIssuesByStates returns normalized issues for a state, case-insensitively", async () => {
    const tracker = new KanbanMdTracker(path);
    const ready = await tracker.fetchIssuesByStates(["ready"]);
    assert.equal(ready.length, 2);
    assert.deepEqual(ready.map((i) => i.identifier).sort(), ["KT-1", "KT-2"]);
    const one = ready.find((i) => i.identifier === "KT-1")!;
    assert.equal(one.title, "Fix the login bug");
    assert.equal(one.priority, 1);
    assert.deepEqual(one.labels, ["bug", "p1-team"]);
    assert.equal(one.dispatchable, true);
    assert.equal(one.state, "Ready");
  });

  it("fetchIssuesByStates with an empty list returns [] without reading the file (§11.1)", async () => {
    const tracker = new KanbanMdTracker(join(cwd, "does-not-exist.md"));
    assert.deepEqual(await tracker.fetchIssuesByStates([]), []);
  });

  it("fetchIssuesByIds returns current snapshots for requested ids, omitting ones not visible", async () => {
    const tracker = new KanbanMdTracker(path);
    const issues = await tracker.fetchIssuesByIds(["KT-1", "KT-999"]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.identifier, "KT-1");
  });

  it("fetchIssuesByIds with an empty list returns [] without reading the file (§11.1)", async () => {
    const tracker = new KanbanMdTracker(join(cwd, "does-not-exist.md"));
    assert.deepEqual(await tracker.fetchIssuesByIds([]), []);
  });

  it("a missing kanban.md file returns an empty result, never throws (account-free eval)", async () => {
    const tracker = new KanbanMdTracker(join(cwd, "does-not-exist.md"));
    assert.deepEqual(await tracker.fetchIssuesByStates(["Ready"]), []);
  });
});

describe("KanbanMdTracker — malformed-record handling (§11.1, §11.3)", () => {
  let cwd: string;
  before(() => { cwd = mkdtempSync(join(tmpdir(), "tera-kanban-bad-")); });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });

  it("fetchIssuesByStates omits a malformed record (duplicate identifier) rather than throwing", async () => {
    const path = join(cwd, "dup.md");
    writeFileSync(path, "## Ready\n- [KT-1] First\n- [KT-1] Duplicate\n- [KT-2] Fine\n");
    const tracker = new KanbanMdTracker(path);
    const issues = await tracker.fetchIssuesByStates(["Ready"]);
    assert.deepEqual(issues.map((i) => i.identifier).sort(), ["KT-1", "KT-2"]);
  });

  it("fetchIssuesByIds throws MalformedTrackerRecordError when the requested id itself is malformed (duplicate)", async () => {
    const path = join(cwd, "dup2.md");
    writeFileSync(path, "## Ready\n- [KT-1] First\n- [KT-1] Duplicate\n");
    const tracker = new KanbanMdTracker(path);
    await assert.rejects(() => tracker.fetchIssuesByIds(["KT-1"]), MalformedTrackerRecordError);
  });

  it("fetchIssuesByIds does NOT throw when an unrelated record elsewhere is malformed", async () => {
    const path = join(cwd, "dup3.md");
    writeFileSync(path, "## Ready\n- [KT-1] First\n- [KT-1] Duplicate\n- [KT-2] Fine\n");
    const tracker = new KanbanMdTracker(path);
    const issues = await tracker.fetchIssuesByIds(["KT-2"]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.identifier, "KT-2");
  });

  it("an item with an empty title is treated as malformed and omitted from state fetches", async () => {
    const path = join(cwd, "empty-title.md");
    writeFileSync(path, "## Ready\n- [KT-1] #onlylabels\n- [KT-2] Real title\n");
    const tracker = new KanbanMdTracker(path);
    const issues = await tracker.fetchIssuesByStates(["Ready"]);
    assert.deepEqual(issues.map((i) => i.identifier), ["KT-2"]);
  });

  it("a # inside a word of the title is text, not a label", async () => {
    const path = join(cwd, "hash-in-title.md");
    writeFileSync(path, "## Ready\n- [KT-1] Fix String#visible_length for wide characters #bug\n- [KT-2] Handle #a_b and Foo#bar. #urgent\n");
    const issues = await new KanbanMdTracker(path).fetchIssuesByStates(["Ready"]);
    assert.deepEqual(issues.map((i) => [i.title, i.labels]), [
      ["Fix String#visible_length for wide characters", ["bug"]],
      ["Handle #a_b and Foo#bar.", ["urgent"]],
    ]);
  });

  it("an item before any heading is treated as malformed", async () => {
    const path = join(cwd, "no-heading.md");
    writeFileSync(path, "- [KT-1] Orphan item\n\n## Ready\n- [KT-2] Fine\n");
    const tracker = new KanbanMdTracker(path);
    const issues = await tracker.fetchIssuesByStates(["Ready"]);
    assert.deepEqual(issues.map((i) => i.identifier), ["KT-2"]);
  });
});

describe("KanbanMdTracker — descriptions (KT-139)", () => {
  it("reads lines indented under an item as its description, and ends it at the next item, heading or unindented line", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-kanban-desc-"));
    try {
      const path = join(cwd, "kanban.md");
      writeFileSync(path, "## Ready\n- [D-1] Add the item model #model\n  Items have an id and a title.\n    Done when the tests pass.\n- [D-2] No description\n\n  not a description: a blank line ended D-2\n- [D-3] Last one\n  Its only line.\n## Done\n");
      const issues = await new KanbanMdTracker(path).fetchIssuesByStates(["Ready"]);
      assert.deepEqual(issues.map((i) => [i.identifier, i.description]), [
        ["D-1", "Items have an id and a title.\nDone when the tests pass."],
        ["D-2", null],
        ["D-3", "Its only line."],
      ]);
      assert.deepEqual(issues[0]!.labels, ["model"], "a description never adds labels");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
