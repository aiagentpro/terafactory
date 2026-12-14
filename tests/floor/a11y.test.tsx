// W6-FLOOR-009: accessibility. Every view is audited with axe-core
// against WCAG 2.2 A and AA in a DOM, keyboard behaviour is exercised in a
// live DOM (Search opens on ⌘K and returns focus on Escape, unit tabs move
// with the arrow keys, the skip link reaches the content), motion stops
// under prefers-reduced-motion, and no state is carried by colour alone.
// Colour contrast is proven on the token pairs in theme.test.tsx, since a
// DOM without layout cannot compute it. design.md §13.7; NFR-ACCESS-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import type { JSX } from "preact";
import { renderToString } from "preact-render-to-string";

import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import { FloorView } from "../../floor-client/src/components/App.tsx";
import { Frame } from "../../floor-client/src/components/Shell.tsx";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import { AndonInboxView, CostPanel, DagViewPanel, PolicyPanel, ThroughputPanel, TimelinePanel } from "../../floor-client/src/components/FloorViews.tsx";
import { AgentsPage } from "../../floor-client/src/components/AgentsPage.tsx";
import { GitBody } from "../../floor-client/src/components/GitPage.tsx";
import { HistoryBody, RecordBody } from "../../floor-client/src/components/HistoryPage.tsx";
import { PortfolioBody } from "../../floor-client/src/components/PortfolioPage.tsx";
import { SearchResults } from "../../floor-client/src/components/Search.tsx";
import { AuditorBody, ManagerBody, QaBody, RequesterView, ReviewerBody } from "../../floor-client/src/components/Personas.tsx";
import { sumAggregates } from "../../cli/src/floor/portfolio.ts";
import type { Me } from "../../floor-client/src/api.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { axeViolations } from "../helpers/axe.ts";
import { ConnectionsPage } from "../../floor-client/src/components/ConnectionsPage.tsx";
import { PeoplePage } from "../../floor-client/src/components/PeoplePage.tsx";
import { SettingsForm, SettingsPage } from "../../floor-client/src/components/SettingsPage.tsx";
import { SetupPage } from "../../floor-client/src/components/SetupPage.tsx";
import { EmptyScope } from "../../floor-client/src/components/EmptyScope.tsx";
import { EngineerView } from "../../floor-client/src/components/Personas.tsx";
import type { ConnectionsView } from "../../floor-client/src/api.ts";
import { FloorAuth, parseIdentityConfig } from "../../cli/src/floor/auth.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AddWork, NOTHING_ALLOWED } from "../../floor-client/src/components/Controls.tsx";

const STYLES = readFileSync(join(import.meta.dirname, "..", "..", "floor-client", "src", "styles.css"), "utf8");
const OPERATOR: Me = { id: "op", roles: ["admin", "engineering_lead"], provider: "local", banner: "Trial sign-in as op, no password: anyone on this computer can sign in as anyone. Turn on single sign-on before sharing.", actions: { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true }, work_entry: "kanban" };

const CONNECTIONS: ConnectionsView = {
  options: { tracker: ["none", "jira"], git_host: ["none", "github"] },
  connections: [
    { category: "tracker", impl: "jira", ready: true, settings: { tracker_key: "KAN", assignee: "bot", backlog_states: ["Backlog"], active_states: ["Ready"] }, env: [{ name: "JIRA_API_TOKEN", hint: "Atlassian API token", secret: true, optional: false, set: true }] },
    { category: "git_host", impl: "github", ready: true, settings: { default_base: "main" }, env: [{ name: "GH_TOKEN", hint: "Not needed", secret: true, optional: true, set: false }] },
  ],
  env_for: { tracker: {}, git_host: {} },
  signing: { provider: "none", ready: false, keyring: { present: false, valid: false }, key: { configured: false, exists: false } },
  github: { source: "saved", account: null, ok: false, without_saved: "octo", detail: "The GH_TOKEN saved in .env is refused." },
};

/** The local sign-in page exactly as the floor serves it. */
async function signInPage(): Promise<string> {
  const auth = new FloorAuth({ identity: parseIdentityConfig({ provider: "local", membership: { source: "static", static: [{ id: "operator", roles: ["admin", "engineering_lead"] }, { id: "rev", roles: ["reviewer"] }] } }), publicUrl: "http://127.0.0.1", secure: false });
  let body = "";
  const res = { writeHead: () => res, end: (b: string) => { body = b; } } as unknown as ServerResponse;
  await auth.handle({ method: "GET", url: "/auth/login", headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, res, new URL("http://127.0.0.1/auth/login"));
  return body;
}

/** Runs axe on `markup` inside the floor's frame; returns the violations as `rule: target` lines. */
async function audit(markup: JSX.Element | string, theme: "light" | "dark" = "dark"): Promise<string[]> {
  // A whole page (the sign-in page) is audited as served; a view inside the floor's frame.
  const page = typeof markup === "string" ? markup.replace("<html lang=\"en\">", `<html lang="en" data-theme="${theme}">`) : `<!doctype html><html lang="en" data-theme="${theme}"><head><title>Floor</title></head><body>${renderToString(<Frame me={OPERATOR}>{markup}</Frame>)}</body></html>`;
  return axeViolations(page);
}

describe("every view passes axe (WCAG 2.2 A and AA)", () => {
  let root: string;
  let state: FactoryState;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-a11y-"));
    seedSampleFloor(root);
    state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date() }), ["engineering_lead"], () => ({}));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const detail = (): UnitDetail => ({
    schema_version: 1, unit_id: "KT-201", run_id: "RUN-KT-201", source: "tracker:jira:KT-201", unit: state.units["KT-201"]!,
    sections: {
      report: { status: "withheld" }, spec: { status: "available", criteria: [{ ac_id: "AC-1", priority: "must", check: "unit::a", status: "covered" }], coverage: 1 },
      inspection: { status: "available", station: "inspector", agent: "claude-code", result: "written", drafted_criteria: false, outcome: "FAIL", criteria: [{ ac_id: "AC-1", outcome: "FAIL", observed: "expected 42, got 40" }] },
      gates: { status: "available", items: [{ gate_id: "unit", outcome: "FAIL", evidence_id: "ev-1" }] },
      timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" }, diff: { status: "available", base: "a".repeat(40), head: "b".repeat(40), files: [{ path: "a.ts", added: 1, removed: 0 }], patch: "+x" },
      evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "not_recorded" }, memory: { status: "not_recorded" },
    },
  });

  const views: readonly (readonly [string, () => JSX.Element])[] = [
    ["floor board", () => <FloorView feed={{ kind: "live", view: state, receivedAt: Date.now() }} me={OPERATOR} />],
    ["floor stale", () => <FloorView feed={{ kind: "live", view: state, receivedAt: 0 }} me={OPERATOR} now={Date.now()} onReconnect={() => undefined} />],
    ["andon inbox", () => <AndonInboxView state={state} />],
    ["DAG", () => <DagViewPanel state={state} />],
    ["timeline", () => <TimelinePanel state={state} now={Date.now()} />],
    ["cost", () => <CostPanel state={state} />],
    ["throughput", () => <ThroughputPanel state={state} />],
    ["policy", () => <PolicyPanel initial={{ kind: "ok", policy: { status: "available", run_id: "R", run_digest: null, current_digest: "sha256:0", level: "full", document: { max_attempts: 3, budget: { usd_per_ticket: 5 } } } }} />],
    ["agents", () => <AgentsPage state={state} />],
    ["unit page", () => <UnitPage detail={detail()} allowed={OPERATOR.actions!} me={OPERATOR} />],
    ["git", () => <GitBody git={{ summary: { branch: "main", head: null, sync: null, worktrees: 0 }, merge_queue: [{ unit_id: "KT-1", rank: 1, state: "queued" }], branches: [{ name: "main", kind: "default", head: null }], remotes: [{ name: "origin/main", head: "a".repeat(40) }], commits: [{ sha: "a".repeat(40), subject: "Fix", author: { kind: "agent", agent: "codex" }, at: "2026-09-26T10:00:00Z", ref: "main", unit_id: "KT-1", proof: { kind: "certified", certificate_id: "c-1" } }], truncated: false }} now={Date.now()} selected={null} onSelect={() => undefined} commit={null} />],
    ["history", () => <HistoryBody history={{ records: [{ record_id: "c-1", certificate_id: "c-1", run_id: "R", unit_id: "KT-1", state: "certified", verdict: "CERTIFIED", self_certified: false, assurance: "independently verified", agent: "codex", revision: null, digest: null, decided_at: "2026-09-26T10:00:00Z", integrity: { status: "verified" }, level: "full" }], verified: 1, broken: [] }} />],
    ["signed record", () => <RecordBody result={{ kind: "ok", detail: { record: { record_id: "c-1", certificate_id: "c-1", run_id: "R", unit_id: "KT-1", state: "certified", verdict: "CERTIFIED", self_certified: false, assurance: "independently verified", agent: "codex", revision: null, digest: null, decided_at: "2026-09-26T10:00:00Z", integrity: { status: "verified" }, level: "full" }, title: "Cache the pricing lookup", attempts: 1, previous: null, next: null, policy: null, verifier: null, checks: [{ gate_id: "unit", outcome: "PASS", required: true, evidence_id: "ev" }], provenance: [{ field: "Agent", value: "codex" }], signature: { status: "valid", key_id: "k" }, evidence_root: "absent", evidence: { status: "intact", checked: 1 }, in_toto: "present", storage: { certificate: ".terafactory/certificates/x/c-1.json", statement: null }, pr: null, verify_command: "terafactory certify verify x" } }} me={OPERATOR} />],
    ["portfolio", () => <PortfolioBody portfolio={{ repository: sumAggregates([]), teams: [{ team: "payments", projects: [{ project: "billing", recorded: true, ...sumAggregates([]) }], totals: sumAggregates([]) }], totals: sumAggregates([]) }} />],
    ["add work", () => <AddWork allowed={{ ...NOTHING_ALLOWED, add_work: true }} entry="kanban" paused={false} initialOpen />],
    ["search results", () => <div role="dialog" aria-modal="true" aria-label="Search the floor"><input role="combobox" aria-expanded="true" aria-controls="search-results" aria-label="Search" /><SearchResults result={{ query: "k", projection: { last_event_id: "e", age_ms: 0 }, groups: [{ kind: "unit", hits: [{ kind: "unit", id: "KT-1", label: "KT-1", detail: "Building", href: "/units/KT-1" }], more: false }] }} active={0} onPick={() => undefined} /></div>],
    ["stakeholder", () => <RequesterView state={floorViewFor(state, ["stakeholder"], () => ({ own: true }))} me={{ ...OPERATOR, roles: ["stakeholder"] }} />],
    ["reviewer", () => <ReviewerBody result={{ kind: "ok", detail: detail() }} />],
    ["qa", () => <QaBody view={{ evidence: true, units: [{ unit_id: "KT-201", state: "halted", sign_off: "failed", rows: [{ unit_id: "KT-201", ac_id: "AC-1", priority: "must", check: "unit::x", result: "FAIL", evidence_id: "ev" }] }] }} me={OPERATOR} />],
    ["executive", () => <ManagerBody state={floorViewFor(state, ["executive"], () => ({}))} portfolio={null} />],
    // the pages the first audit left out.
    ["connections", () => <ConnectionsPage initial={CONNECTIONS} />],
    ["people & teams", () => <PeoplePage initial={{ provider: "local", members: [{ id: "operator", roles: ["admin", "engineering_lead"] }, { id: "qa-lead", roles: ["qa"], owns_checks: ["command.test_unit"] }], roles: ["stakeholder", "admin", "engineering_lead", "reviewer", "engineer", "qa", "executive", "auditor"], checks: ["command.test_unit", "*"], source: "static", teams: [], groups: [], providers: ["local"], custom_roles: [], capabilities: [], can_commit: true, base: "main" }} />],
    ["settings", () => <SettingsPage initial={{ values: { harness: "auto", candidates: ["codex"], runner: "local", inspector: { enabled: true, harness: "codex", test_command: "sh {file}" }, require_independent_inspection: false, checks: [{ name: "lint", run: "npm run lint" }, { name: "test_unit", run: "npm test", report: { format: "junit-xml", path: "test-results.xml" }, needs: [{ name: "postgres", host: "localhost", port: 5433 }] }], required_gates: ["command.test_unit"], max_attempts: 3, ci_wait_minutes: 90, max_concurrent: 1, usd_per_ticket: 10, auto_merge: true, policy_changes: "pull_request", models: { codex: { reasoning_effort: "medium" } }, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" }, security_exceptions: [] }, agent_defaults: { "claude-code": { name: "opus" } }, suggested_checks: [{ name: "install", run: "npm ci" }], suggested_from: "package.json", options: { harness: ["claude-code", "codex", "auto"], runner: ["local"], gates: ["command.test_unit"] }, agents: [{ agent: "codex", installed: true, signedIn: true, ready: true }], inspector_proposal: { harness: "codex", independence: "different_session" }, inspector_default: false, inspector_runners: [], inspector_runners_source: "repository", inspector_independence: "different_session", merge_rules: null, merge_rules_words: null, repository_facts: [], narrative: null, runners: [{ runner: "local", ready: true }], base: "main", can_commit: true, concurrency: { recommended_local: 4, max: 16 }, model_required: false, pack_options: [], packs_elsewhere: [], required_packs: [], security_options: { sast: ["none", "terafactory", "semgrep"], secrets: ["none", "gitleaks", "trivy"], deps: ["none", "trivy"], fail_at: ["critical", "high", "medium", "low"] }, security_accounts: { semgrep: { label: "Semgrep", yours: false, platform: false, credentials: ["SEMGREP_APP_TOKEN"] } }, isolation: { level: "none", why: "Sessions run on this machine, under the permission tiers, with no sandbox." } }} />],
    ["settings with each agent's models (KT-229)", () => <SettingsForm view={{ values: { harness: "auto", candidates: ["codex"], runner: "local", inspector: { enabled: true, harness: "codex", test_command: "sh {file}" }, require_independent_inspection: false, checks: [{ name: "lint", run: "npm run lint" }, { name: "test_unit", run: "npm test", report: { format: "junit-xml", path: "test-results.xml" }, needs: [{ name: "postgres", host: "localhost", port: 5433 }] }], required_gates: ["command.test_unit"], max_attempts: 3, ci_wait_minutes: 90, max_concurrent: 1, usd_per_ticket: 10, auto_merge: true, policy_changes: "pull_request", models: { codex: { reasoning_effort: "medium" } }, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" }, security_exceptions: [] }, agent_defaults: { "claude-code": { name: "opus" } }, suggested_checks: [{ name: "install", run: "npm ci" }], suggested_from: "package.json", options: { harness: ["claude-code", "codex", "auto"], runner: ["local"], gates: ["command.test_unit"] }, agents: [{ agent: "codex", installed: true, signedIn: true, ready: true }], inspector_proposal: { harness: "codex", independence: "different_session" }, inspector_default: false, inspector_runners: [], inspector_runners_source: "repository", inspector_independence: "different_session", merge_rules: null, merge_rules_words: null, repository_facts: [], narrative: null, runners: [{ runner: "local", ready: true }], base: "main", can_commit: true, concurrency: { recommended_local: 4, max: 16 }, model_required: false, pack_options: [], packs_elsewhere: [], required_packs: [], security_options: { sast: ["none", "terafactory", "semgrep"], secrets: ["none", "gitleaks", "trivy"], deps: ["none", "trivy"], fail_at: ["critical", "high", "medium", "low"] }, security_accounts: { semgrep: { label: "Semgrep", yours: false, platform: false, credentials: ["SEMGREP_APP_TOKEN"] } }, isolation: { level: "none", why: "Sessions run on this machine, under the permission tiers, with no sandbox." } }} onSaved={() => undefined} catalogs={{ codex: { ok: true, read_at: "2026-09-30T10:00:00.000Z", catalog: { models: [{ id: "gpt-6-astra", label: "GPT-6-Astra", detail: "Frontier", efforts: ["low", "medium"], default_effort: "low" }], default_model: { id: "gpt-6-astra", label: "GPT-6-Astra" }, efforts: [{ id: "low", label: "low" }, { id: "medium", label: "medium" }], default_effort: "low" } } }} />],
    ["engineer", () => <EngineerView state={floorViewFor(state, ["engineer"], () => ({ assigned: true }))} />],
    ["nothing in view", () => <EmptyScope roles={["stakeholder", "reviewer"]} />],
    ["setup", () => <SetupPage initial={{ git: true, configured: false, name: "billing", branch: "main", dirty: [], writes: ["agentic.config.yaml"] }} />],
    ["setup with the example project", () => <SetupPage initial={{ git: true, configured: false, name: "try", branch: "main", dirty: [], writes: ["agentic.config.yaml"], example: { available: true, allowed: true, reason: null, init: false, agents: [{ agent: "claude-code", installed: true, ready: true }, { agent: "codex", installed: false, ready: false, fix: "Install Codex" }] } }} />],
    ["auditor", () => <AuditorBody view={{ records: { verified: 1, total: 1, broken: [] }, controls: [], security_exceptions: [], runs: { verified: 1, total: 1, broken: [] }, halt_log: { status: "ok", entries: 2, breaks: [] }, releases: [], decisions: [{ at: "2026-09-26T10:00:00Z", run_id: "R", unit_id: "U", type: "run.terminal", actor: "release_service", text: "R ended" }] }} />],
  ];
  for (const theme of ["dark", "light"] as const) {
    for (const [name, view] of views) {
      it(`${name} (${theme})`, async () => assert.deepEqual(await audit(view(), theme), []));
    }
    it(`sign-in page (${theme})`, async () => {
      const page = await signInPage();
      // The page as served: the floor's stylesheet, a viewport, a named title, one main landmark.
      assert.match(page, /<link rel="stylesheet" href="\/assets\/app\.css">/);
      assert.match(page, /<meta name="viewport"/);
      assert.match(page, /<title>Sign in · terafactory floor<\/title>/);
      assert.equal(page.match(/<main\b/g)?.length, 1);
      assert.match(page, /value="rev"><span>rev<\/span><span class="signin__roles">Reviewer<\/span>/);
      assert.deepEqual(await audit(page, theme), []);
    });
  }
});

describe("keyboard", () => {
  /** A live DOM with preact rendering into it, for key handling and focus. */
  function live(): { dom: JSDOM; restore: () => void } {
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "navigator", "HTMLElement", "KeyboardEvent", "Event"].map((k) => [k, g[k]]));
    Object.assign(g, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, KeyboardEvent: dom.window.KeyboardEvent, Event: dom.window.Event });
    Object.defineProperty(g, "navigator", { value: dom.window.navigator, configurable: true });
    return {
      dom,
      restore: () => {
        dom.window.close();
        for (const [k, v] of Object.entries(saved)) {
          if (k === "navigator") Object.defineProperty(g, "navigator", { value: v, configurable: true });
          else g[k] = v;
        }
      },
    };
  }
  /** Preact runs effects on the next animation frame; a few frames settle a render. */
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 80));
  /** Waits for `cond` rather than for a fixed time, so a slow machine is slower, not failing. */
  async function until(cond: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!cond()) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("moves between unit tabs with the arrow keys, following the ARIA tabs pattern", async () => {
    const { dom, restore } = live();
    try {
      const { render, h } = await import("preact");
      const root = mkdtempSync(join(tmpdir(), "tera-a11y-tabs-"));
      seedSampleFloor(root);
      const state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      const d: UnitDetail = { schema_version: 1, unit_id: "KT-199", run_id: "RUN-KT-199", source: null, unit: state.units["KT-199"]!, sections: Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((s) => [s, { status: "not_recorded" }])) as UnitDetail["sections"] };
      render(h(UnitPage, { detail: d }), dom.window.document.getElementById("app")!);
      await flush();
      const first = dom.window.document.getElementById("tab-spec")!;
      first.focus();
      first.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      // The tab after Spec is the unit's Timeline.
      await until(() => dom.window.document.activeElement?.id === "tab-timeline", "the next tab");
      assert.equal(dom.window.document.activeElement?.id, "tab-timeline");
      assert.equal(dom.window.document.getElementById("tab-timeline")!.getAttribute("aria-selected"), "true");
      dom.window.document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await until(() => dom.window.document.activeElement?.id === "tab-spec", "the previous tab");
      assert.equal(dom.window.document.activeElement?.id, "tab-spec");
      rmSync(root, { recursive: true, force: true });
    } finally {
      restore();
    }
  });

  it("opens Search on Cmd+K, keeps focus in it, and returns focus on Escape", async () => {
    const { dom, restore } = live();
    try {
      const { render, h } = await import("preact");
      const { useSearchShortcut, SearchDialog } = await import("../../floor-client/src/components/Search.tsx");
      function Harness(): JSX.Element {
        const s = useSearchShortcut();
        return h("div", null, h("button", { id: "before", type: "button" }, "Somewhere"), s.open ? h(SearchDialog, { onClose: s.hide }) : null) as JSX.Element;
      }
      render(h(Harness, null), dom.window.document.getElementById("app")!);
      await flush();
      const before = dom.window.document.getElementById("before")!;
      before.focus();
      dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
      await until(() => dom.window.document.activeElement === dom.window.document.querySelector(".search__input"), "the dialog to open and take focus");
      const input = dom.window.document.querySelector<HTMLInputElement>(".search__input");
      assert.ok(input, "the dialog opened");
      assert.equal(dom.window.document.activeElement, input, "focus moves into the dialog");
      assert.equal(dom.window.document.querySelector('[role="dialog"]')!.getAttribute("aria-modal"), "true");
      input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      await flush();
      assert.equal(dom.window.document.activeElement, input, "Tab stays inside the modal");
      input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await until(() => dom.window.document.activeElement === before, "focus to return");
      assert.equal(dom.window.document.querySelector(".search__input"), null, "Escape closes it");
      assert.equal(dom.window.document.activeElement, before, "and focus returns where it was");
    } finally {
      restore();
    }
  });

  it("offers a skip link to the content, and a main landmark to receive it", () => {
    const html = renderToString(<Frame me={OPERATOR}><p>Body</p></Frame>);
    assert.match(html, /<a class="skip-link" href="#content">Skip to content<\/a>/);
    assert.match(html, /<main class="main" id="content" tabindex="-1">/);
  });
});

describe("motion and colour", () => {
  it("stops every animation under prefers-reduced-motion", () => {
    assert.match(STYLES, /@media \(prefers-reduced-motion: reduce\) \{ \*, \*::before, \*::after \{ animation: none !important; transition: none !important; \} \}/);
    const animated = [...new Set([...STYLES.matchAll(/animation:\s*([a-z-]+)/g)].map((m) => m[1]).filter((a) => a !== "none"))];
    assert.deepEqual(animated, ["caret-blink", "sealing", "card-arrive", "seal-set", "station-run"], "the live activity caret (KT-127), the sealing pulse, a card arriving at a station, a pass sealing and a bootstrap station running (BOOT.7) are the only animations");
  });

  it("carries every state in words as well as colour", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-a11y-words-"));
    seedSampleFloor(root);
    const state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date(), wipLimits: { Building: 2 } }), ["engineering_lead"], () => ({}));
    const html = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: Date.now() }} me={OPERATOR} />);
    for (const word of ["Passed", "Unclear", "Not run", "Signed", "Stopped", "limit reached"]) assert.ok(html.includes(word), word);
    const agents = [...html.matchAll(/class="agent-badge"[^>]*aria-hidden="true"/g)].length;
    assert.ok(agents > 0, "agent colour badges are decorative");
    for (const name of ["Codex", "Claude Code", "OpenCode", "Kimi Code"]) assert.ok(html.includes(`<span>${name}</span>`), `${name} is named beside its colour`);
    rmSync(root, { recursive: true, force: true });
  });
});
