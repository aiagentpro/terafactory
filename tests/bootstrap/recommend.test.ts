// BOOT.4: a finding becomes a story only once, only when asked or when the
// project's policy says to, and never with a secret in it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolve } from "node:path";

import type { Finding } from "../../cli/src/bootstrap/findings.ts";
import { autoRaise, dismiss, dueToRaise, findingsMarkdown, raiseStory, storyOf } from "../../cli/src/bootstrap/recommend.ts";
import { tree } from "./helpers.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");
const f = (over: Partial<Finding> = {}): Finding => ({
  id: "bf-aaaaaaaaaaaa", fingerprint: "fp", kind: "flaky_tests", severity: "medium", title: "3 tests gave different answers on the same commit",
  detail: "Flaky tests make a green base unprovable.", evidence: ["a :: x", "a :: y"], workspace: ".",
  fix: { type: "repo_change", detail: "Make each deterministic.", auto_applicable: false }, status: "open",
  first_seen: "2026-10-10T00:00:00Z", last_seen: "2026-10-10T00:00:00Z", ...over,
});
const POLICY = { mode: "auto_raise", auto_raise_min_severity: "medium", max_stories_per_run: 10 } as const;

describe("a story carries the evidence, the fix and a way to know it is done (BOOT.4)", () => {
  it("has a title that cannot forge a card, the evidence, the proposed fix and a testable acceptance line", () => {
    const s = storyOf(f({ title: "Bad [BOOT-9] title\nsecond line" }));
    assert.doesNotMatch(s.title, /[[\]]\w+-\d+[[\]]\s*$/);
    assert.equal(s.title.includes("\n"), false);
    assert.match(s.description, /Evidence:\n- a :: x\n- a :: y/);
    assert.match(s.description, /Proposed fix \(repo_change\): Make each deterministic\./);
    assert.match(s.description, /Acceptance: given the default branch, when terafactory bootstrap is run, then finding bf-aaaaaaaaaaaa is no longer reported\./);
    assert.match(s.description, /Labels: terafactory-bootstrap/);
  });

  it("never carries a secret, even one that reached a finding's evidence", () => {
    const s = storyOf(f({ evidence: [`token gh${"p"}_abcdefghijklmnopqrstuvwxyz0123456789`] }));
    assert.doesNotMatch(s.description, /ghp_abcdefghijklmnopqrstuvwxyz/);
  });
});

describe("raising a story", () => {
  it("on a kanban board puts one card in Backlog with the next key, and leaves the line's active state alone", async () => {
    const t = tree({ "kanban.md": "# Board\n\n## Backlog\n- [APP-4] existing card\n\n## Ready\n- [APP-3] in progress\n\n## Done\n" });
    try {
      const r = await raiseStory(t.root, f(), { kind: "kanban", path: "kanban.md", keyPrefix: "APP" });
      assert.deepEqual(r, { ok: true, ticket: "APP-5" });
      const md = readFileSync(join(t.root, "kanban.md"), "utf8");
      const backlog = md.slice(md.indexOf("## Backlog"), md.indexOf("## Ready"));
      assert.match(backlog, /- \[APP-5\] \[bootstrap\] 3 tests gave different answers on the same commit #bootstrap/);
      assert.doesNotMatch(md.slice(md.indexOf("## Ready")), /APP-5/, "nothing enters the active state");
    } finally {
      t.cleanup();
    }
  });

  it("through a tracker adapter creates the issue and returns its key (the local tracker keeps it as a file)", async () => {
    const t = tree({ "x": "1" });
    try {
      const r = await raiseStory(t.root, f(), { kind: "adapter", impl: "none", projectKey: "APP", issueType: "Story", terafactoryRoot: PACKAGE_ROOT, env: { ...process.env, TERA_ARTIFACTS_DIR: join(t.root, "artifacts") } });
      assert.equal(r.ok, true, JSON.stringify(r));
      if (r.ok) assert.match(r.ticket, /^APP-LOCAL-\d+$/);
    } finally {
      t.cleanup();
    }
  });

  it("with no tracker says so, and the finding can be exported as Markdown instead", async () => {
    const r = await raiseStory("/nowhere", f(), { kind: "none" });
    assert.equal(r.ok, false);
    assert.match(findingsMarkdown([f()]), /## \[bootstrap\] 3 tests gave different answers on the same commit \(open\)/);
    assert.match(findingsMarkdown([]), /Nothing to report/);
  });
});

describe("auto_raise raises what policy says, once (BOOT.4)", () => {
  const high = f({ id: "bf-h", severity: "high", fingerprint: "h" });
  const med = f({ id: "bf-m", severity: "medium", fingerprint: "m" });
  const low = f({ id: "bf-l", severity: "low", fingerprint: "l" });
  const ext = f({ id: "bf-e", severity: "high", fingerprint: "e", fix: { type: "external_input", detail: "x", auto_applicable: false } });
  const applicable = f({ id: "bf-a", severity: "high", fingerprint: "a", fix: { type: "config_change", detail: "x", auto_applicable: true } });
  const raised = f({ id: "bf-r", fingerprint: "r", status: "raised", ticket: "APP-1" });
  const dismissed = dismiss(f({ id: "bf-d", fingerprint: "d" }), "a", "not now", new Date());

  it("raises open findings at or above the severity, not low ones, not what only a person can supply, not what terafactory can apply, not what already has a ticket or was dismissed", () => {
    const due = dueToRaise([high, med, low, ext, applicable, raised, dismissed], POLICY);
    assert.deepEqual(due.map((x) => x.id), ["bf-h", "bf-m"]);
  });

  it("does nothing under ask or off, and caps a run", () => {
    assert.deepEqual(dueToRaise([high, med], { ...POLICY, mode: "ask" }), []);
    assert.deepEqual(dueToRaise([high, med], { ...POLICY, mode: "off" }), []);
    assert.deepEqual(dueToRaise([high, med], { ...POLICY, max_stories_per_run: 1 }).map((x) => x.id), ["bf-h"]);
  });

  it("raises once: a second run over the same findings raises none", async () => {
    const t = tree({ "kanban.md": "## Backlog\n\n## Ready\n\n## Done\n" });
    try {
      const target = { kind: "kanban", path: "kanban.md", keyPrefix: "APP" } as const;
      const first = await autoRaise(t.root, [high, med, low], POLICY, target);
      assert.deepEqual(first.raised.map((r) => r.ticket), ["APP-1", "APP-2"]);
      assert.deepEqual(first.findings.map((x) => [x.id, x.status, x.ticket]), [["bf-h", "raised", "APP-1"], ["bf-m", "raised", "APP-2"], ["bf-l", "open", undefined]]);
      const second = await autoRaise(t.root, first.findings, POLICY, target);
      assert.deepEqual(second.raised, []);
      assert.equal((readFileSync(join(t.root, "kanban.md"), "utf8").match(/\[bootstrap\]/g) ?? []).length, 2);
    } finally {
      t.cleanup();
    }
  });

  it("a tracker that refuses leaves the finding open, with the reason, and raises the rest", async () => {
    const r = await autoRaise("/nowhere", [high], POLICY, { kind: "none" });
    assert.equal(r.findings[0]!.status, "open");
    assert.match(r.raised[0]!.reason!, /no tracker/);
  });
});
