// W6-FLOOR-014: Search across the authorized floor. It finds
// units, commits, agents and records by fragments of their keys or titles,
// only among what the viewer may read, and never changes anything.
// docs/design.md §13.7 Controls and Keyboard; FR-FLOOR-03, FR-PERSONA-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { listRuns, runEventsPath } from "../../cli/src/audit/event-chain.ts";
import { search, SEARCH_LIMIT_PER_KIND, type SearchResult } from "../../cli/src/floor/search.ts";
import { isSearchShortcut, SearchResults, shortcutLabel } from "../../floor-client/src/components/Search.tsx";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { gitFloorRepo, type Repo } from "./sample-git.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const members: { id: string; roles: Persona[] }[] = [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "priya", roles: ["stakeholder"] }, { id: "stranger", roles: ["stakeholder"] }];
// The fixture's ticket prefix, read from an id so the test follows it when ids are renamed.
const PREFIX = "KT-1".split("-")[0]!;
const kinds = (r: SearchResult): Record<string, string[]> => Object.fromEntries(r.groups.map((g) => [g.kind, g.hits.map((h) => h.id)]));

describe("search", () => {
  let r: Repo;
  let floor: TestFloor;
  const q = async (text: string): Promise<SearchResult> => JSON.parse((await floor.call(`/api/search?q=${encodeURIComponent(text)}`)).body) as SearchResult;

  before(async () => {
    r = gitFloorRepo();
    RunRegistry.resume(join(r.root, ".terafactory", "runtime", "runs", "RUN-KT-2")).recordRunEvent("intake.received", { source_key: "tracker:jira:KT-2", title: "Prorate annual upgrades" }, { kind: "system", component: "intake" });
    floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: members } }, {
      context: { project: { name: "demo", defaultBranch: "main", trackers: ["jira"] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }) },
    });
  });
  after(async () => {
    await floor.close();
    rmSync(r.root, { recursive: true, force: true });
  });

  it("finds units by key and title words, commits by SHA and message, and agents", async () => {
    await floor.signIn("op");
    assert.deepEqual(kinds(await q("prorate upgrades")).unit, ["KT-2"], "every word must match, in any order");
    assert.deepEqual(kinds(await q(r.held.slice(0, 8))).commit, [r.held]);
    assert.ok(kinds(await q("add b")).commit?.includes(r.held));
    assert.deepEqual(kinds(await q("claude")).agent, ["claude-code"]);
    const byKey = await q(PREFIX.toLowerCase() + "-1");
    assert.deepEqual(byKey.groups.find((g) => g.kind === "unit")!.hits[0]!.href, "/units/KT-1");
  });

  it("returns nothing, not even a count, for what the viewer cannot read", async () => {
    await floor.signIn("stranger");
    assert.deepEqual((await q(PREFIX)).groups, []);
    await floor.signIn("priya");
    const mine = kinds(await q(PREFIX));
    assert.deepEqual(mine.unit, ["KT-1"], "Priya asked for KT-1 only");
    assert.deepEqual(mine.commit, [r.agentCommit], "only her unit's commit; commits of other units and of no unit are withheld");
    assert.equal(mine.agent, undefined, "agent telemetry needs routing_telemetry");
  });

  it("answers an empty query and a query with no match with no results", async () => {
    await floor.signIn("op");
    assert.deepEqual((await q("")).groups, []);
    assert.deepEqual((await q("   ")).groups, []);
    assert.deepEqual((await q("no-such-thing-anywhere")).groups, []);
  });

  it("reads the floor as it is now, never a cached copy", async () => {
    await floor.signIn("op");
    assert.deepEqual((await q("KT-9")).groups, []);
    const W = { kind: "system" as const, component: "scheduler" };
    RunRegistry.create(join(r.root, ".terafactory", "runtime", "runs", "RUN-KT-9"), "tracker:jira:KT-9", W, undefined, { runId: "RUN-KT-9" }).transitionUnit("KT-9", "planned", W);
    const after = await q("KT-9");
    assert.deepEqual(kinds(after).unit, ["KT-9"]);
    assert.notEqual(after.projection.last_event_id, null);
  });

  it("only reads: no event is written and only GET is served", async () => {
    await floor.signIn("op");
    const logs = (): string => listRuns(r.root).map((id) => readFileSync(runEventsPath(r.root, id), "utf8")).join("");
    const before = logs();
    await q(PREFIX);
    await q(r.certified);
    assert.equal(logs(), before);
    const post = await floor.call("/api/search?q=KAN", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(post.status, 404);
  });

  it("caps each kind and says there is more", () => {
    const units = Object.fromEntries(Array.from({ length: SEARCH_LIMIT_PER_KIND + 2 }, (_, i) => [`U-${i}`, { run_id: "R", state: "building", station: "Building" }]));
    const floorState = { runs: {}, units, frontier: [], wip: {}, throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 }, projection: { last_event_id: "e", age_ms: 0 } } as unknown as FactoryState;
    const out = search("U-", { floor: floorState, git: null, history: { records: [], verified: 0, broken: [] } });
    assert.equal(out.groups[0]!.hits.length, SEARCH_LIMIT_PER_KIND);
    assert.equal(out.groups[0]!.more, true);
  });
});

describe("search dialog", () => {
  it("opens on Cmd+K or Ctrl+K only", () => {
    assert.equal(isSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), true);
    assert.equal(isSearchShortcut({ key: "K", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }), true);
    assert.equal(isSearchShortcut({ key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }), false);
    assert.equal(isSearchShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), false);
    assert.equal(shortcutLabel("MacIntel"), "⌘K");
    assert.equal(shortcutLabel("Win32"), "Ctrl K");
  });

  it("groups results as a listbox with the active option marked, and says when nothing matches", () => {
    const result: SearchResult = {
      query: "kan", projection: { last_event_id: "e", age_ms: 0 },
      groups: [
        { kind: "unit", hits: [{ kind: "unit", id: "KT-1", label: "KT-1", detail: "Building", href: "/units/KT-1" }, { kind: "unit", id: "KT-2", label: "KT-2", detail: "Planned", href: "/units/KT-2" }], more: false },
        { kind: "record", hits: [{ kind: "record", id: "cert-1", label: "cert-1", detail: "Certified, KT-1", href: "/records/cert-1" }], more: true },
      ],
    };
    const html = renderToString(<SearchResults result={result} active={1} onPick={() => undefined} />);
    assert.match(html, /role="listbox"/);
    assert.match(html, /id="search-hit-1" role="option" aria-selected="true"/);
    assert.match(html, /Signed records, showing the first few/);
    assert.match(renderToString(<SearchResults result={{ ...result, groups: [] }} active={0} onPick={() => undefined} />), /Nothing you can see matches kan\./);
    assert.match(renderToString(<SearchResults result={null} active={0} onPick={() => undefined} />), /Type part of a key/);
  });
});
