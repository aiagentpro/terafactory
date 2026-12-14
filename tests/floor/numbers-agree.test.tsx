// every number that describes the same thing agrees on every
// surface — people needed against stops, the Backlog count against tickets
// waiting in the tracker, signed against unsigned, and "Not recorded yet"
// rather than "$0.00" for spend nobody reported.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { boardView, recordedMoney } from "../../floor-client/src/board.ts";
import { costView, timelineView } from "../../floor-client/src/views.ts";
import { Board } from "../../floor-client/src/components/Board.tsx";
import { CostPanel, ThroughputPanel } from "../../floor-client/src/components/FloorViews.tsx";
import { Header, Sidebar } from "../../floor-client/src/components/Shell.tsx";
import type { AvailableTicket, Me } from "../../floor-client/src/api.ts";

const NOW = Date.parse("2026-09-27T12:00:00Z");
const MANAGER: Me = { id: "m", roles: ["executive"], provider: "local", actions: {}, work_entry: "kanban" } as unknown as Me;
const SHELL = { project: { name: "demo", default_branch: "main", trackers: ["kanban.md"] }, workflow_digest: null, git: null, portfolio: false };

function unit(state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { run_id: "R", state, station: state === "certified" ? "Certified" : "Building", title: "t", agent: "codex", attempts: [], blocked_by: [], ...extra };
}

function floor(units: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): FactoryState {
  return {
    runs: { R: { state: "running" } }, units, frontier: [], wip: {},
    throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 },
    projection: { last_event_id: null, age_ms: 0 }, ...extra,
  } as unknown as FactoryState;
}

describe("the floor's numbers agree (KT-167)", () => {
  it("people needed counts certified changes, so it never reads as a count of stops", () => {
    const state = floor({ A: unit("halted"), B: unit("halted"), C: unit("certified", { certificate_id: "c" }) }, { autonomy: { certified_today: 3, certified_unattended_today: 3, held_today: 0 } });
    const html = renderToString(<Header view={boardView(state)} theme="dark" onTheme={() => undefined} now={NOW} />);
    assert.match(html, /2 stops need a person/);
    assert.match(html, /Certified, last 24 hours<\/dt><dd>3<span class="metrics__delta">none needed a person/);
    assert.doesNotMatch(html, /Needed a person/);
    const none = renderToString(<Header view={boardView(floor({ A: unit("halted") }))} theme="dark" onTheme={() => undefined} now={NOW} />);
    assert.match(none, /Certified, last 24 hours<\/dt><dd>0<\/dd>/);
    assert.match(none, /Certified in all<\/dt><dd class="metrics__none">Nothing certified yet/);
  });

  it("the day's count is anchored by the count in all, so a quiet line never reads as one that has never run (KT-390)", () => {
    const quiet = floor({ C: unit("certified", { certificate_id: "c" }) }, { throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 2, certified_total: 14 }, autonomy: { certified_today: 1, certified_unattended_today: 0, held_today: 0 } });
    const html = renderToString(<Header view={boardView(quiet)} theme="dark" onTheme={() => undefined} now={NOW} />);
    assert.match(html, /Certified, last 24 hours<\/dt><dd>1<span class="metrics__delta">1 needed a person/);
    assert.match(html, /Certified in all<\/dt><dd>14<\/dd>/);
    assert.match(html, /title="The average over every certified change on record"><dt>Cost per certified change/);
  });

  it("Backlog counts the tickets waiting in the tracker, so its number matches the cards it shows", () => {
    const waiting: AvailableTicket[] = [{ key: "DEMO-7", title: "CSV", description: null, state: "Backlog", labels: [], priority: null, url: null } as AvailableTicket];
    const html = renderToString(<Board view={boardView(floor({}))} waiting={waiting} />);
    assert.match(html, /<h2>Backlog<\/h2><span class="column__count" title="0 on the line, 1 waiting in the tracker">1<\/span>/);
  });

  it("Cost says unsigned for an unsigned certificate, like the card, and never shows $0.00", () => {
    const state = floor({ A: unit("certified", { certificate_id: "c1", signed: false }), B: unit("certified", { certificate_id: "c2", signed: true, cost: { usd: 1.5, tokens_in: 10, tokens_out: 5 } }) });
    assert.deepEqual(costView(state, "unit").rows.map((r) => [r.unitId, r.signed]), [["A", false], ["B", true]]);
    const html = renderToString(<CostPanel state={state} initialSort="unit" />);
    assert.match(html, />A<\/a><\/td><td>codex<\/td><td>Certified, unsigned</);
    assert.match(html, />B<\/a><\/td><td>codex<\/td><td>Certified, signed</);
    const spentNothing = renderToString(<CostPanel state={floor({ A: unit("certified", { certificate_id: "c1" }) })} />);
    assert.match(spentNothing, /Spent on this floor<\/dt><dd>Not recorded yet/);
    assert.doesNotMatch(spentNothing, /\$0\.00/);
    assert.equal(recordedMoney(0), "Not recorded yet");
    assert.equal(recordedMoney(null), "Not recorded yet");
    assert.equal(recordedMoney(2.5), "$2.50");
  });

  it("throughput rows are dates, and a day with no price recorded says so", () => {
    const state = floor({}, { throughput: { certified_per_day: 1, released_per_day: 0, cost_per_certified_change_usd: 0, daily: [{ ends_at: "2026-09-27T11:10:54Z", certified: 1, released: 0, held: 0, usd: 0 }] } });
    const html = renderToString(<ThroughputPanel state={state} />);
    assert.doesNotMatch(html, /11:10|AM|PM/);
    assert.match(html, /<td>1<\/td><td>0<\/td><td>0<\/td><td>Not recorded yet<\/td>/);
  });

  it("every role's sidebar reads the same project state, from the server's floor-wide count", () => {
    // A manager's scoped state may hold no halted unit; the shell's count still says 2 stops.
    const html = renderToString(<Sidebar me={MANAGER} state={floor({ C: unit("certified", { certificate_id: "c" }) })} shell={{ ...SHELL, line: { running: false, stops: 2 } }} />);
    assert.match(html, /demo<\/span><span class="project-card__status">2 stops need a person/);
  });

  it("the agent line says cost not recorded instead of $0.00", () => {
    const state = floor({}, { agents: { codex: { units_working: 0, certified: 3, first_pass_certified: 3, cost_per_certified_change_usd: 0, inspected: 0 } } });
    const html = renderToString(<Sidebar me={MANAGER} state={state} shell={{ ...SHELL, line: { running: false, stops: 0 } }} />);
    assert.match(html, /100% first pass · cost not recorded/);
    assert.doesNotMatch(html, /\$0\.00/);
  });

  it("attempts too short to measure still count toward how many ran at once", () => {
    const at = "2026-09-27T11:59:00Z";
    const state = floor({
      A: unit("certified", { attempts: [{ attempt_no: 1, ended_at: at, duration_ms: 0, terminal_state: "completed" }] }),
      B: unit("certified", { attempts: [{ attempt_no: 1, ended_at: "2026-09-27T11:59:30Z", duration_ms: 0, terminal_state: "completed" }] }),
    });
    assert.equal(timelineView(state, NOW).peakParallel, 1);
  });
});
