// Open PR takes a reviewer, auditor or requester to the pull request
// from the unit page, a commit, a signed record and the requester view. The
// adapter's URL is untrusted: only http(s) is kept, anything else is dropped
// at the source and logged, and no page ever builds or guesses a URL.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { webUrl } from "../../cli/src/runtime/web-url.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { OpenPr } from "../../floor-client/src/components/OpenPr.tsx";
import { CommitPanel } from "../../floor-client/src/components/GitPage.tsx";
import { RequesterView } from "../../floor-client/src/components/Personas.tsx";
import type { Me } from "../../floor-client/src/api.ts";

const NOW = new Date("2026-09-27T12:00:00Z");
let seq = 0;
const ev = (type: string, payload: Record<string, unknown>, unit: string | null = "SBX-1"): EventEnvelope => ({
  schema_version: 1, event_id: `e-${++seq}`, ts: "2026-09-27T10:00:00.000Z", trace_id: "t", run_id: "R1", unit_id: unit,
  actor: { kind: "system", id: "scheduler" }, type, payload,
} as unknown as EventEnvelope);

function stateWith(prUrl?: string) {
  return projectFactoryState([
    ev("run.created", { source_key: "tracker:kanban:SBX-1", policy_digest: null }, null),
    ev("intake.received", { source_key: "tracker:kanban:SBX-1", title: "Add items" }, null),
    ev("unit.state_changed", { from: "queued", to: "planned" }),
    ev("unit.state_changed", { from: "planned", to: "building" }),
    ev("unit.pr_opened", { pr_number: 9, ...(prUrl !== undefined ? { pr_url: prUrl } : {}) }),
  ], { now: NOW });
}

const ME: Me = { id: "req", roles: ["stakeholder"], actions: { stop_unit: false, stop_line: false, recover: false, add_work: false } } as unknown as Me;

describe("Open PR (KT-128)", () => {
  it("keeps only absolute http(s) URLs", () => {
    assert.equal(webUrl("https://github.com/o/r/pull/9"), "https://github.com/o/r/pull/9");
    assert.equal(webUrl("http://git.local/o/r/pull/9"), "http://git.local/o/r/pull/9");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "/o/r/pull/9", "", undefined, 42]) assert.equal(webUrl(bad), null, String(bad));
  });

  it("projects the PR URL, and a javascript: URL in the log never reaches the floor", () => {
    assert.deepEqual(stateWith("https://github.com/o/r/pull/9").units["SBX-1"]!.pr, { number: 9, url: "https://github.com/o/r/pull/9" });
    assert.deepEqual(stateWith("javascript:alert(1)").units["SBX-1"]!.pr, { number: 9 });
    assert.deepEqual(stateWith().units["SBX-1"]!.pr, { number: 9 });
  });

  it("links Open PR #N with noopener, and says Pull request #N without a URL, never guessing one", () => {
    const linked = renderToString(<OpenPr number={9} url="https://github.com/o/r/pull/9" />);
    assert.match(linked, /<a class="open-pr" href="https:\/\/github.com\/o\/r\/pull\/9" target="_blank" rel="noopener noreferrer">Open PR #9<\/a>/);
    assert.equal(renderToString(<OpenPr number={9} url={null} />), '<span class="muted">Pull request #9</span>');
    assert.doesNotMatch(renderToString(<OpenPr number={9} url="javascript:alert(1)" />), /href/);
  });

  it("shows Open PR on the commit panel and the requester view", () => {
    const commit = renderToString(<CommitPanel result={{ kind: "ok", detail: {
      sha: "c".repeat(40), subject: "SBX-1: add items", body: "", author: { kind: "agent", agent: "claude-code" }, at: "2026-09-27T10:00:00Z", unit_id: "SBX-1", attempts: 1,
      policy_digest: null, checks: null, people: null, proof: { kind: "certified", certificate_id: "cert-1" }, certificate_path: null, pr: { number: 9, url: "https://github.com/o/r/pull/9" }, diff: { status: "withheld" },
    } }} />);
    assert.match(commit, /Open PR #9/);
    assert.match(renderToString(<RequesterView state={stateWith("https://github.com/o/r/pull/9")} me={ME} />), /href="https:\/\/github.com\/o\/r\/pull\/9"[^>]*>Open PR #9/);
    assert.doesNotMatch(renderToString(<RequesterView state={stateWith()} me={ME} />), /Open PR/, "no URL on record: no link");
  });

  it("shows no pull request at all for git_host none (no pr_opened event)", () => {
    const none = projectFactoryState([
      ev("run.created", { source_key: "tracker:kanban:SBX-1", policy_digest: null }, null),
      ev("unit.state_changed", { from: "queued", to: "planned" }),
    ], { now: NOW });
    assert.equal(none.units["SBX-1"]!.pr, null);
    assert.doesNotMatch(renderToString(<RequesterView state={none} me={ME} />), /Pull request|Open PR/);
  });
});
