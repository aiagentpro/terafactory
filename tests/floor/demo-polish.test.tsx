// Floor fixes found on the live testbed before the investor demo: a held
// card never reads as a pass, checks say how many passed, the header and
// sidebar agree on whether the line runs, a redacted name reads in words,
// the report names tests by their short name, and policy lists of objects
// render as values. docs/design.md §13.7.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { Header } from "../../floor-client/src/components/Shell.tsx";
import { CommitPanel } from "../../floor-client/src/components/GitPage.tsx";
import { PolicyPanel } from "../../floor-client/src/components/FloorViews.tsx";
import { shortTest } from "../../floor-client/src/components/UnitPage.tsx";
import { REDACTED } from "../../cli/src/harness/redaction.ts";

const NOW = Date.parse("2026-09-27T12:00:00Z");

const CARD = { unitId: "U1", source: null, title: "Tag the legacy state", tokens: 0, station: "Testing" as const, agent: "claude-code", routing: null, inspector: null, attempts: 1, costUsd: 0, signed: true, certificateId: "c-1", blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [] as string[], checks: [] as { gate: string; outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN" }[] };

function floor(units: Record<string, string>): FactoryState {
  return {
    runs: { R: { state: "running" } }, frontier: [], wip: {},
    units: Object.fromEntries(Object.entries(units).map(([id, state]) => [id, { run_id: "R", state, station: "Testing", title: "t", agent: "codex", attempts: [], blocked_by: [] }])),
    throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 },
    projection: { last_event_id: null, age_ms: 0 },
  } as unknown as FactoryState;
}

describe("floor demo polish", () => {
  it("draws a signed hold as held, never as a pass", () => {
    const held = renderToString(<Card card={{ ...CARD, heldReasons: ["gate_fail"] }} />);
    assert.match(held, /class="card card--held"/);
    assert.match(held, />Held, signed</);
    assert.doesNotMatch(held, /card--signed|>Signed</);
    const passed = renderToString(<Card card={CARD} />);
    assert.match(passed, /class="card card--signed"/);
    assert.match(passed, />Signed</);
  });

  it("says how many checks passed beside the check marks, and marks a check not run", () => {
    const html = renderToString(<Card card={{ ...CARD, checks: [{ gate: "a", outcome: "NOT_RUN" }, { gate: "b", outcome: "PASS" }, { gate: "c", outcome: "FAIL" }] }} />);
    assert.match(html, /class="checks__sum" aria-hidden="true">1\/3</);
    assert.match(html, /<span aria-hidden="true">–<\/span><span class="visually-hidden">a: Not run/);
  });

  it("does not say the line runs on its own while the loop is not started", () => {
    const view = boardView(floor({ A: "verifying" }));
    const stopped = renderToString(<Header view={view} theme="dark" onTheme={() => undefined} now={NOW} loop={{ running: false }} />);
    assert.doesNotMatch(stopped, /Running on its own/);
    assert.match(stopped, /line-pill--idle[\s\S]*Idle[\s\S]*1 unit waits for the line to start\./);
    const running = renderToString(<Header view={view} theme="dark" onTheme={() => undefined} now={NOW} loop={{ running: true, state: "waiting" }} />);
    assert.match(running, /Running on its own/);
  });

  it("names a redacted person in words, not as the redaction marker", () => {
    const html = renderToString(<CommitPanel result={{ kind: "ok", detail: {
      sha: "c".repeat(40), subject: "U1: tag", body: "", author: { kind: "agent", agent: "claude-code" }, at: "2026-09-26T10:00:00Z", unit_id: "U1", attempts: 1,
      policy_digest: null, checks: [], people: { requester: REDACTED, assignees: [] }, proof: { kind: "held", certificate_id: "c-1" }, certificate_path: null, pr: null, diff: { status: "withheld" },
    } }} />);
    assert.doesNotMatch(html, /\[REDACTED\]/);
    assert.match(html, /asked by a person \(name withheld: it matches a stored credential\)/);
  });

  it("names a test by its last part", () => {
    assert.equal(shortTest("tests/test_docs/test_legacy_archive.py::TestLegacyArchiveReadme::test_names_legacy_tag"), "test_names_legacy_tag");
    assert.equal(shortTest("parses dates"), "parses dates");
  });

  it("renders a policy list of objects as values, never [object Object]", () => {
    const html = renderToString(<PolicyPanel initial={{ kind: "ok", policy: { status: "available", run_id: "R", run_digest: null, current_digest: "sha256:0", level: "full", document: { stations: [{ name: "inspector", harness: "codex" }] } } }} />);
    assert.doesNotMatch(html, /object Object/);
    assert.match(html, /inspector[\s\S]*codex/);
  });
});
