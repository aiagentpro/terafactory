// on the page: each connection shows whether it is ready, secret
// fields are password inputs that never carry a value, set secrets say so,
// and signing offers a one-click Turn on signing until it is on.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { ConnectionsPage } from "../../floor-client/src/components/ConnectionsPage.tsx";
import type { ConnectionsView } from "../../floor-client/src/api.ts";

const VIEW: ConnectionsView = {
  options: { tracker: ["none", "jira", "linear", "github"], git_host: ["none", "github"] },
  connections: [
    { category: "tracker", impl: "jira", ready: true, settings: { tracker_key: "KAN", assignee: "acc-bot", backlog_states: ["Backlog"], active_states: ["Ready"] },
      env: [
        { name: "JIRA_BASE_URL", hint: "Atlassian instance URL", secret: false, optional: false, set: true, value: "https://jira.example.test" },
        { name: "JIRA_API_TOKEN", hint: "Atlassian API token", secret: true, optional: false, set: true },
      ] },
    { category: "git_host", impl: "none", ready: true, settings: { default_base: "main" }, env: [] },
  ],
  env_for: { tracker: {}, git_host: { github: [{ name: "GH_TOKEN", hint: "GitHub token", secret: true, optional: false }] } },
  signing: { provider: "none", ready: false, keyring: { present: false, valid: false }, key: { configured: false, exists: false } },
};

describe("the Connections page", () => {
  it("shows each connection's state, keeps secrets out of the page and offers signing", () => {
    const html = renderToString(<ConnectionsPage initial={VIEW} />);
    assert.match(html, /Connected: Jira/);
    assert.match(html, /<input[^>]*id="conn-tracker-JIRA_API_TOKEN"[^>]*type="password"/);
    assert.match(html, /placeholder="Saved. Type a new value to replace it"/);
    assert.doesNotMatch(html, /id="conn-tracker-JIRA_API_TOKEN"[^>]*value="[^"]+"/, "a secret field never carries a value");
    assert.match(html, /placeholder="https:\/\/jira\.example\.test"/, "a non-secret setting shows what is set");
    assert.match(html, /value="Backlog"/);
    assert.match(html, />Test connection</);
    assert.match(html, />Turn on signing</);
    assert.match(html, /Certificates are not signed/);
  });

  it("in setup, goes on only once a tracker is connected or passed on purpose (KT-436)", () => {
    const open = renderToString(<ConnectionsPage initial={VIEW} settingUp trackerDecided={false} />);
    assert.match(open, /Choose the tracker your tickets come from below and press Save: Next appears once it is saved/);
    assert.match(open, /<button type="button" class="link-button">Go on without a tracker for now<\/button>/);
    assert.doesNotMatch(open, /Next: Choose the agent and checks/);
    const decided = renderToString(<ConnectionsPage initial={VIEW} settingUp trackerDecided />);
    assert.match(decided, /Next: Choose the agent and checks/);
    assert.doesNotMatch(renderToString(<ConnectionsPage initial={VIEW} />), /setup-steps/, "outside setup there is no step bar");
  });

  it("on the managed platform speaks of the organization's keys, not of a .env or a terminal (KT-422)", () => {
    const managed = renderToString(<ConnectionsPage initial={{ ...VIEW, managed: true }} />);
    assert.match(managed, /kept encrypted for your organization/);
    assert.doesNotMatch(managed, /\.env|WORKFLOW\.md|terminal|agentic\.config\.yaml/);
    const local = renderToString(<ConnectionsPage initial={VIEW} />);
    assert.match(local, /kept in this project's \.env/);
  });

  // QA (2026-10-17): the App's organization was filled in as the login, which GitHub cannot assign; the label needs none (ADR-100).
  it("for GitHub Issues asks no account, says the label sends an issue, and warns only when Issues is not granted", () => {
    const app = { source: "app" as const, account: "qa[bot]", ok: true, detail: "terafactory works as the GitHub App qa, installed on aiagentpro.", installed_on: "aiagentpro", app_slug: "qa-app" };
    const initial = (github: typeof app & { lacks_issues?: boolean }) => ({ ...VIEW, managed: true, github, connections: [{ ...VIEW.connections[0]!, impl: "none", ready: false, settings: {} }, VIEW.connections[1]!] });
    const lacking = renderToString(<ConnectionsPage initial={initial({ ...app, lacks_issues: true })} />);
    assert.doesNotMatch(lacking, /id="conn-tracker-assignee"/, "no account to type");
    assert.match(lacking, /Sending it adds the <strong class="mono">terafactory<\/strong> label/);
    assert.doesNotMatch(lacking, /Backlog states|Active states|Project key/, "GitHub has no states or project key");
    assert.match(lacking, /until it is allowed to/);
    assert.match(lacking, /settings\/apps\/qa-app\/permissions/, "a link to the App's own permissions page");
    assert.match(lacking, /settings\/installations/);
    assert.match(lacking, /This project&#39;s GitHub issues are used|This project's GitHub issues are used/, "a GitHub project defaults to its issues");
    const granted = renderToString(<ConnectionsPage initial={initial({ ...app, lacks_issues: false })} />);
    assert.doesNotMatch(granted, /until it is allowed to/);
  });

  it("for Jira asks the login first and fills the rest from it (KT-189)", () => {
    const connected = renderToString(<ConnectionsPage initial={VIEW} />);
    assert.match(connected, /JIRA_API_TOKEN[\s\S]*>Look up from Jira<\/button>[\s\S]*What terafactory will use[\s\S]*id="conn-tracker-tracker_key"[^>]*value="KAN"/, "the login, then the look-up, then what it filled");
    const fresh = renderToString(<ConnectionsPage initial={{ ...VIEW, connections: [{ ...VIEW.connections[0]!, ready: false, settings: {} }, VIEW.connections[1]!] }} />);
    assert.match(fresh, /class="action__button action__button--primary"[^>]*>Look up from Jira/, "nothing to type but the login: the look-up is the next step");
    assert.doesNotMatch(fresh, /id="conn-tracker-assignee"/, "no account id to type");
  });

  const GITHUB = { category: "git_host" as const, impl: "github", ready: true, settings: { default_base: "dev" }, env: [{ name: "GH_TOKEN", hint: "Not needed: signed in", secret: true, optional: true, set: false }, { name: "GH_REPO", hint: "owner/repo", secret: false, optional: true, set: false }] };

  it("says who terafactory works as on GitHub and keeps the token out of the way when that sign-in works (ADR-066 D6)", () => {
    const html = renderToString(<ConnectionsPage initial={{ ...VIEW, connections: [VIEW.connections[0]!, GITHUB], github: { source: "gh", account: "octo", ok: true, detail: "Signed in to GitHub as octo, with the gh sign-in on this machine." } }} />);
    assert.match(html, /role="status">Signed in to GitHub as octo, with the gh sign-in on this machine\.<\/p>/);
    assert.match(html, /<details class="connection__field"><summary>Use a token instead<\/summary>[\s\S]*id="conn-git_host-GH_TOKEN"/, "the token field only on request");
    assert.match(html, /id="conn-git_host-GH_REPO"/);
    assert.doesNotMatch(html, /Remove the saved token/);
  });

  // QA (2026-10-16): with the platform's App installed, the App's id and private key fields invited someone to paste a key.
  it("folds the App's own fields away with the token when terafactory already works as the platform's GitHub App", () => {
    const withApp = { ...GITHUB, env: [...GITHUB.env, { name: "GITHUB_APP_ID", hint: "the App's ID", secret: false, optional: true, set: false }, { name: "GITHUB_APP_PRIVATE_KEY", hint: "the .pem", secret: true, optional: true, set: false }] };
    const html = renderToString(<ConnectionsPage initial={{ ...VIEW, connections: [VIEW.connections[0]!, withApp], github: { source: "app", account: "tf[bot]", ok: true, installed_on: "acme", detail: "terafactory works as the GitHub App tf, installed on acme." } }} />);
    assert.match(html, /<details class="connection__field"><summary>Use another sign-in<\/summary>[\s\S]*id="conn-git_host-GH_TOKEN"[\s\S]*id="conn-git_host-GITHUB_APP_ID"[\s\S]*id="conn-git_host-GITHUB_APP_PRIVATE_KEY"/);
    assert.match(html, /id="conn-git_host-GH_REPO"[\s\S]*<details/, "the repository stays in view");
  });

  it("names a saved token GitHub refuses as the cause and offers the one fix", () => {
    const html = renderToString(<ConnectionsPage initial={{ ...VIEW, connections: [VIEW.connections[0]!, { ...GITHUB, ready: false }], github: { source: "saved", account: null, ok: false, without_saved: "octo", detail: "The GH_TOKEN saved in .env is refused: GitHub refuses it (401 Bad credentials)." } }} />);
    assert.match(html, /role="alert">The GH_TOKEN saved in \.env is refused/);
    assert.match(html, />Remove the saved token and use octo<\/button>/);
    assert.doesNotMatch(html, /Use a token instead/, "with the saved token refused, the token field is in plain sight to replace it");
  });

  // QA 2026-10-28: on the platform the checklist reads events a few seconds after they are recorded, so it took two clicks.
  it("goes on at the first click of Go on without a tracker, though the checklist has not read the record yet", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const lagging = { steps: [{ id: "no_tracker", done: false, label: "", href: "/connections", who: "" }], first_ticket_at: null, first_certified_at: null };
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string) => {
        const body = url.endsWith("/api/onboarding") ? lagging : url.endsWith("/api/connections") ? VIEW : url.endsWith("/api/projects") ? { projects: [], can_add: false } : { ok: true, outcome: "tracker_skipped", units: [] };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    try {
      const { render, h } = await import("preact");
      const app = dom.window.document.getElementById("app")!;
      render(h(ConnectionsPage, { initial: VIEW, settingUp: true, trackerDecided: false }), app);
      const button = [...app.querySelectorAll("button")].find((b) => b.textContent === "Go on without a tracker for now")!;
      button.click();
      const deadline = Date.now() + 5000;
      while (!/Next: Choose the agent and checks/.test(app.textContent ?? "") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 50));
      assert.match(app.textContent ?? "", /Next: Choose the agent and checks/, "one click, even while the checklist lags");
      render(null, app);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });
});
