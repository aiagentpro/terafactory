// a story raised from a finding must be in the backlog the floor
// reads, not only created. A new ticket lands in its project's first status,
// which is not always a backlog state (a board that starts new issues in
// "Backlog" where the floor's backlog is "To Do"), so it is moved there; a
// tracker that cannot is told, with the ticket still created.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commentEvidence, raiseStory } from "../../cli/src/bootstrap/recommend.ts";
import type { Finding } from "../../cli/src/bootstrap/findings.ts";

const finding = (): Finding => ({
  id: "bf-aaaaaaaaaaaa", fingerprint: "f".repeat(64), kind: "red_base", severity: "high", title: "E2E Full fails in your CI on the default branch",
  detail: "red before any change", evidence: ["commit abc"], fix: { type: "repo_change", detail: "fix it", auto_applicable: false },
  status: "open", first_seen: "2026-10-11T12:00:00Z", last_seen: "2026-10-11T12:00:00Z",
});

// A tracker adapter of our own: it records what it is asked, and refuses a transition on request.
function fakeRoot(): { root: string; work: string; log: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-fake-root-"));
  const work = mkdtempSync(join(tmpdir(), "tera-fake-work-"));
  const dir = join(root, "factory", "adapters", "tracker");
  mkdirSync(dir, { recursive: true });
  const log = join(work, "calls.log");
  const script = `#!/usr/bin/env bash
set -euo pipefail
tera_tracker_create_issue() {
  echo "create|$1|$2|$3" >> "${log}"
  if [ -f "${work}/refuse-create" ]; then printf '{"ok":false,"reason":"gh_create_failed","detail":"%s","operation":"create_issue"}\\n' "$(cat "${work}/refuse-create")"; return 1; fi
  printf '{"ok":true,"operation":"create_issue","issue_key":"APP-9"}\\n'
}
tera_tracker_add_comment() { echo "comment|$1|$2" >> "${log}"; printf '{"ok":true,"operation":"add_comment","issue_key":"%s","comment_id":"1"}\\n' "$1"; }
tera_tracker_transition() {
  echo "transition|$1|$2" >> "${log}"
  if [ -f "${work}/refuse" ]; then printf '{"ok":false,"reason":"transition_not_found","operation":"transition"}\\n'; return 1; fi
  printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s"}\\n' "$1" "$2"
}
"$@"
`;
  writeFileSync(join(dir, "fake.sh"), script);
  chmodSync(join(dir, "fake.sh"), 0o755);
  return { root, work, log, cleanup: () => { rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); } };
}

const target = (root: string, backlogStates?: readonly string[]) => ({
  kind: "adapter" as const, impl: "fake", projectKey: "APP", issueType: "Story", terafactoryRoot: root, ...(backlogStates ? { backlogStates } : {}),
});

describe("a raised story is put in the backlog the floor reads (KT-443)", () => {
  it("is moved to the first backlog state after it is created", async () => {
    const f = fakeRoot();
    try {
      const r = await raiseStory(f.work, finding(), target(f.root, ["To Do", "Ready"]));
      assert.deepEqual(r, { ok: true, ticket: "APP-9" });
      const calls = readFileSync(f.log, "utf8").trim().split("\n");
      assert.match(calls[0]!, /^create\|APP\|Story\|\[bootstrap\] E2E Full fails/);
      assert.equal(calls[1], "transition|APP-9|To Do");
      assert.equal(calls.length, 2, "never into an active state");
    } finally {
      f.cleanup();
    }
  });

  it("is only created when the project names no backlog state: nothing to move it to", async () => {
    const f = fakeRoot();
    try {
      const r = await raiseStory(f.work, finding(), target(f.root));
      assert.deepEqual(r, { ok: true, ticket: "APP-9" });
      assert.equal(readFileSync(f.log, "utf8").trim().split("\n").length, 1);
    } finally {
      f.cleanup();
    }
  });

  it("stays created and says where it is when the tracker cannot move it", async () => {
    const f = fakeRoot();
    try {
      writeFileSync(join(f.work, "refuse"), "1");
      const r = await raiseStory(f.work, finding(), target(f.root, ["To Do"]));
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.ticket, "APP-9");
      assert.match(r.note ?? "", /APP-9 was created, but could not be moved to To Do \(transition_not_found\): move it there by hand/);
      assert.ok(existsSync(f.log));
    } finally {
      f.cleanup();
    }
  });
});

describe("a backlog the tracker held more of than it read says so (KT-444)", () => {
  it("carries the adapter's truncated flag to the floor's backlog, and withoutTaken keeps it", async () => {
    const { fetchBacklog, withoutTaken } = await import("../../cli/src/services/backlog.ts");
    const root = mkdtempSync(join(tmpdir(), "tera-fake-root-"));
    const work = mkdtempSync(join(tmpdir(), "tera-fake-work-"));
    try {
      const dir = join(root, "factory", "adapters", "tracker");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fake.sh"), `#!/usr/bin/env bash
tera_tracker_list_available() { printf '{"ok":true,"operation":"list_available","states":["To Do"],"issues":[{"key":"APP-1","title":"One","description":null,"state":"To Do","labels":[],"priority":null,"url":null}],"truncated":true}\\n'; }
"$@"
`);
      const tracker = { kind: "fake", kanbanPath: "kanban.md", backlogStates: ["To Do"], activeState: "In Progress", projectKey: "APP", assignee: "bot", terafactoryRoot: root };
      const got = await fetchBacklog(work, tracker);
      assert.equal(got.kind, "ok");
      assert.equal(got.kind === "ok" && got.truncated, true);
      const shown = withoutTaken(got, new Set(["APP-1"]));
      assert.equal(shown.kind === "ok" && shown.truncated, true, "filtering what the floor holds does not drop it");
      assert.equal(shown.kind === "ok" && shown.tickets.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("a story already raised gets the proof's current evidence as a comment (KT-456)", () => {
  it("comments on its ticket with the finding's detail, evidence and fix, redacted, and never raises a second", async () => {
    const f = fakeRoot();
    try {
      const raised: Finding = { ...finding(), status: "raised", ticket: "APP-9", evidence: ["commit abc", "1) checkout.spec.ts:12 pays by card", `token ghp_${"a".repeat(36)}`] };
      const r = await commentEvidence(f.work, raised, target(f.root, ["To Do"]));
      assert.deepEqual(r, { ok: true, ticket: "APP-9", note: "Added the current evidence to APP-9 as a comment." });
      const log = readFileSync(f.log, "utf8");
      assert.equal((log.match(/^(create|comment|transition)\|/gm) ?? []).length, 1, "one comment, no new issue");
      assert.match(log, /^comment\|APP-9\|From the latest environment proof of this repository:/);
      assert.match(log, /checkout\.spec\.ts:12 pays by card/);
      assert.doesNotMatch(log, /ghp_/);
    } finally {
      f.cleanup();
    }
  });

  it("refuses a finding with no story, and a tracker that is not reached by an adapter", async () => {
    const f = fakeRoot();
    try {
      assert.equal((await commentEvidence(f.work, finding(), target(f.root))).ok, false);
      const kanban = await commentEvidence(f.work, { ...finding(), status: "raised", ticket: "K-1" }, { kind: "kanban", path: "kanban.md", keyPrefix: "K" });
      assert.equal(kanban.ok, false);
    } finally {
      f.cleanup();
    }
  });

  it("says why the tracker refused it, in the tracker's own words, redacted (KT-750)", async () => {
    const f = fakeRoot();
    try {
      writeFileSync(join(f.work, "refuse-create"), "GraphQL: Resource not accessible by integration (createIssue) token ghs_" + "a".repeat(36));
      const r = await raiseStory(f.work, finding(), target(f.root));
      assert.equal(r.ok, false);
      assert.match(r.ok ? "" : r.reason, /^gh_create_failed: GraphQL: Resource not accessible by integration \(createIssue\)/);
      assert.doesNotMatch(r.ok ? "" : r.reason, /ghs_a{36}/, "a token in the tracker's words is never shown");
      writeFileSync(join(f.work, "refuse-create"), "");
      const bare = await raiseStory(f.work, finding(), target(f.root));
      assert.equal(bare.ok ? "" : bare.reason, "gh_create_failed", "with no words, the code alone");
    } finally {
      f.cleanup();
    }
  });
});
