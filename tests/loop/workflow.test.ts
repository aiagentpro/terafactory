// W3-CORE-002. Symphony SPEC.md §5 (Workflow Specification),
// §5.4 (Prompt Template Contract), §6.2 (Dynamic Reload Semantics).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STANDARD_WORK } from "../../cli/src/loop/standard-work.ts";
import {
  loadWorkflow,
  effectivePromptTemplate,
  renderPrompt,
  watchWorkflow,
  MissingWorkflowFileError,
  WorkflowParseError,
  WorkflowFrontMatterNotAMapError,
  TemplateParseError,
  TemplateRenderError,
  type Issue,
} from "../../cli/src/loop/workflow.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ISSUE: Issue = {
  id: "gh-1",
  native_ref: null,
  identifier: "ABC-123",
  title: "Fix the login bug",
  description: "Users cannot log in with SSO",
  priority: 1,
  state: "ready",
  branch_name: null,
  url: "https://example.invalid/ABC-123",
  assignee_id: null,
  labels: ["bug", "P1"],
  blocked_by: [],
  dispatchable: true,
  created_at: "2026-09-25T00:00:00Z",
  updated_at: "2026-09-25T00:00:00Z",
};

describe("loadWorkflow — file discovery and parsing (§5.1, §5.2)", () => {
  let cwd: string;
  before(() => { cwd = mkdtempSync(join(tmpdir(), "tera-workflow-")); });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });

  it("throws MissingWorkflowFileError when the file doesn't exist", () => {
    assert.throws(() => loadWorkflow(join(cwd, "nope.md")), MissingWorkflowFileError);
  });

  it("parses front matter and body, trimming the body", () => {
    const path = join(cwd, "WORKFLOW.md");
    writeFileSync(path, "---\ntracker:\n  kind: github\nagent:\n  max_turns: 5\n---\n\n  Fix {{ issue.identifier }}.  \n");
    const def = loadWorkflow(path);
    assert.deepEqual(def.config.tracker, { kind: "github" });
    assert.deepEqual(def.config.agent, { max_turns: 5 });
    assert.equal(def.promptTemplate, "Fix {{ issue.identifier }}.");
  });

  it("preserves unknown top-level keys for forward compatibility and extensions (ADR-054)", () => {
    const path = join(cwd, "WORKFLOW-ext.md");
    writeFileSync(path, "---\nagent:\n  protocol: acp\n  command: claude-code-acp\nsome_future_extension:\n  x: 1\n---\nbody\n");
    const def = loadWorkflow(path);
    assert.equal(def.config.agent?.protocol, "acp");
    assert.deepEqual(def.config.some_future_extension, { x: 1 });
  });

  it("treats a file with no front matter as the whole file being the prompt, config = {}", () => {
    const path = join(cwd, "WORKFLOW-plain.md");
    writeFileSync(path, "Just do the ticket.\n");
    const def = loadWorkflow(path);
    assert.deepEqual(def.config, {});
    assert.equal(def.promptTemplate, "Just do the ticket.");
  });

  it("throws WorkflowFrontMatterNotAMapError when front matter is not a map", () => {
    const path = join(cwd, "WORKFLOW-badmap.md");
    writeFileSync(path, "---\n- one\n- two\n---\nbody\n");
    assert.throws(() => loadWorkflow(path), WorkflowFrontMatterNotAMapError);
  });

  it("throws WorkflowParseError for invalid YAML and for an unclosed front-matter fence", () => {
    const badYaml = join(cwd, "WORKFLOW-badyaml.md");
    writeFileSync(badYaml, "---\ntracker: [unclosed\n---\nbody\n");
    assert.throws(() => loadWorkflow(badYaml), WorkflowParseError);

    const unclosed = join(cwd, "WORKFLOW-unclosed.md");
    writeFileSync(unclosed, "---\ntracker:\n  kind: github\nbody with no closing fence\n");
    assert.throws(() => loadWorkflow(unclosed), WorkflowParseError);
  });

  it("falls back to the standard work only when the body is empty (§5.4, KT-161), never on a read/parse failure", () => {
    const path = join(cwd, "WORKFLOW-empty.md");
    writeFileSync(path, "---\ntracker:\n  kind: github\n---\n");
    const def = loadWorkflow(path);
    assert.equal(def.promptTemplate, "");
    assert.equal(effectivePromptTemplate(def), STANDARD_WORK);
  });
});

describe("renderPrompt — strict rendering (§5.4)", () => {
  it("interpolates issue and attempt variables", () => {
    const out = renderPrompt("Ticket {{ issue.identifier }}: {{ issue.title }} (attempt {{ attempt }})", {
      issue: ISSUE,
      attempt: 2,
    });
    assert.equal(out, "Ticket ABC-123: Fix the login bug (attempt 2)");
  });

  it("renders attempt as empty string when null (first attempt)", () => {
    const out = renderPrompt("attempt={{ attempt }}", { issue: ISSUE, attempt: null });
    assert.equal(out, "attempt=");
  });

  it("applies a filter pipeline", () => {
    const out = renderPrompt("{{ issue.title | upcase }}", { issue: ISSUE, attempt: null });
    assert.equal(out, "FIX THE LOGIN BUG");
  });

  it("applies a filter with an argument", () => {
    const out = renderPrompt("{{ issue.labels | join: \" + \" }}", { issue: ISSUE, attempt: null });
    assert.equal(out, "bug + P1");
  });

  it("MUST fail rendering on an unknown variable, never render it blank (AC1)", () => {
    assert.throws(() => renderPrompt("{{ issue.does_not_exist }}", { issue: ISSUE, attempt: null }), TemplateRenderError);
  });

  it("MUST fail rendering on an unknown filter, never render it blank (AC1)", () => {
    assert.throws(() => renderPrompt("{{ issue.title | shout }}", { issue: ISSUE, attempt: null }), TemplateRenderError);
  });

  it("throws TemplateParseError on a malformed variable expression", () => {
    assert.throws(() => renderPrompt("{{ 123bad }}", { issue: ISSUE, attempt: null }), TemplateParseError);
  });

  it("never silently produces a partially-rendered template on error", () => {
    try {
      renderPrompt("Prefix {{ issue.title }} middle {{ issue.nope }} suffix", { issue: ISSUE, attempt: null });
      assert.fail("expected TemplateRenderError");
    } catch (err) {
      assert.ok(err instanceof TemplateRenderError);
    }
  });
});

describe("watchWorkflow — dynamic reload (§6.2)", () => {
  let cwd: string;
  before(() => { cwd = mkdtempSync(join(tmpdir(), "tera-workflow-watch-")); });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });

  it("re-reads the file on change and reflects the new front matter (AC2)", async () => {
    const path = join(cwd, "WORKFLOW.md");
    writeFileSync(path, "---\npolling:\n  interval_ms: 30000\n---\nbody\n");
    // A long poll interval — the test drives reloads deterministically via
    // checkNow() rather than waiting on the background timer, so this test
    // never races real time.
    const watcher = watchWorkflow(path, () => {}, 60_000);
    assert.equal(watcher.current.config.polling?.interval_ms, 30000);

    await sleep(10); // ensure the filesystem mtime actually advances
    writeFileSync(path, "---\npolling:\n  interval_ms: 5000\n---\nbody\n");
    assert.equal(watcher.checkNow(), true, "checkNow() must report a reload happened");
    assert.equal(watcher.current.config.polling?.interval_ms, 5000);
    watcher.close();
  });

  it("checkNow() is a no-op when the file hasn't changed", () => {
    const path = join(cwd, "WORKFLOW-nochange.md");
    writeFileSync(path, "---\ntracker:\n  kind: github\n---\nbody\n");
    const watcher = watchWorkflow(path, () => {}, 60_000);
    assert.equal(watcher.checkNow(), false);
    watcher.close();
  });

  it("keeps the last known good config and calls onError when a reload is invalid, never crashing (AC2)", async () => {
    const path = join(cwd, "WORKFLOW-recover.md");
    writeFileSync(path, "---\ntracker:\n  kind: github\n---\nbody\n");
    const errors: Error[] = [];
    const watcher = watchWorkflow(path, (err) => errors.push(err), 60_000);
    assert.deepEqual(watcher.current.config.tracker, { kind: "github" });

    await sleep(10);
    writeFileSync(path, "---\ntracker: [broken\n---\nbody\n");
    assert.equal(watcher.checkNow(), false, "an invalid reload must not report success");
    assert.equal(errors.length, 1, "onError must be called exactly once for the invalid reload");
    assert.deepEqual(watcher.current.config.tracker, { kind: "github" }, "last known good config must still be served");

    // A still-broken file must not spam onError on every subsequent check.
    assert.equal(watcher.checkNow(), false);
    assert.equal(errors.length, 1);

    // Once fixed, the next change is picked up normally.
    await sleep(10);
    writeFileSync(path, "---\ntracker:\n  kind: linear\n---\nbody\n");
    assert.equal(watcher.checkNow(), true);
    assert.deepEqual(watcher.current.config.tracker, { kind: "linear" });
    watcher.close();
  });
});
