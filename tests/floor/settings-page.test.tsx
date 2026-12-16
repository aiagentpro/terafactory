// on the floor: only configure_policy may read or save Settings,
// enforced by the server (ADR-048); a save reaches the service with who made
// it; a refusal comes back typed; the page shows readiness and why it cannot
// save off the default branch.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { SettingsError, type SettingsInput, type SettingsView } from "../../cli/src/services/settings.ts";
import type { AgentCatalog } from "../../cli/src/services/model-catalog.ts";
import type { ConfigChangeActor } from "../../cli/src/services/config-commit.ts";
import type { FloorSettings } from "../../cli/src/floor/server.ts";
import type { AgentReadiness } from "../../cli/src/harness/readiness.ts";
import { agentState, AgentCard, concurrencyText, SettingsForm, SettingsPage } from "../../floor-client/src/components/SettingsPage.tsx";
import { PolicyPanel } from "../../floor-client/src/components/FloorViews.tsx";
import { withoutEmpty } from "../../floor-client/src/components/PackSettings.tsx";
import { packOptions } from "../../cli/src/services/settings.ts";
import type { LoadedConfig } from "../../cli/src/config/config-loader.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const VIEW: SettingsView = {
  values: { harness: "codex", candidates: [], runner: "local", inspector: { enabled: false }, require_independent_inspection: false, checks: [{ name: "lint", run: "npm run lint" }, { name: "test_unit", run: "npm test", report: { format: "junit-xml", path: "test-results.xml" } }], required_gates: ["command.test_unit"], max_attempts: 3, ci_wait_minutes: 90, max_concurrent: 1, usd_per_ticket: 10, auto_merge: false, policy_changes: "pull_request", models: { codex: { reasoning_effort: "medium" } }, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" }, security_exceptions: [] },
  agent_defaults: { "claude-code": { name: "opus" } },
  model_required: false, pack_options: [], packs_elsewhere: [], required_packs: [], security_options: { sast: ["none", "terafactory", "semgrep"], secrets: ["none", "gitleaks", "trivy"], deps: ["none", "trivy"], fail_at: ["critical", "high", "medium", "low"] }, security_accounts: { semgrep: { label: "Semgrep", yours: false, platform: false, credentials: ["SEMGREP_APP_TOKEN"] } },
  options: { harness: ["claude-code", "codex", "auto"], runner: ["local", "docker"], gates: ["command.lint", "command.test_unit"] },
  agents: [{ agent: "claude-code", installed: true, signedIn: false, ready: false, fix: "Sign in: claude auth login", fix_command: "claude auth login" }, { agent: "codex", installed: true, signedIn: true, ready: true, version: "codex-cli 0.154.0" }],
  runners: [{ runner: "local", ready: true }, { runner: "docker", ready: false }],
  inspector_proposal: { harness: "codex", independence: "different_vendor" },
  inspector_default: false, inspector_runners: [], inspector_runners_source: "repository", inspector_independence: null,
  merge_rules: null, merge_rules_words: null, repository_facts: [], narrative: null,
  suggested_checks: [{ name: "install", run: "npm ci --no-audit --no-fund" }, { name: "type_check", run: "npm run typecheck" }],
  suggested_from: "package.json",
  base: "main",
  can_commit: true, concurrency: { recommended_local: 4, max: 16 },
  isolation: { level: "none", why: "Sessions run on this machine, under the permission tiers, with no sandbox." },
};

// Each agent's list as the agents gave it on 2026-09-30, cut short.
const CATALOGS: Record<string, AgentCatalog> = {
  codex: { ok: true, read_at: "2026-09-30T10:00:00.000Z", catalog: {
    models: [{ id: "gpt-6-astra", label: "GPT-6-Astra", efforts: ["low", "medium", "high", "ultra"], default_effort: "low" }, { id: "gpt-5.5", label: "GPT-5.5", detail: "Everyday coding", efforts: ["low", "medium", "high"], default_effort: "medium" }],
    default_model: { id: "gpt-6-astra", label: "GPT-6-Astra" }, efforts: ["low", "medium", "high", "ultra"].map((id) => ({ id, label: id })), default_effort: "low",
  } },
  "claude-code": { ok: false, detail: "could not read claude-code's models: no response to \"initialize\" within 30000ms" },
};

describe("Settings chooses each security gate's scanner (KT-770, ADR-117)", () => {
  it("offers a scanner per gate in words, says whose account an account-backed one runs on, and offers to require each", () => {
    const html = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, security: { sast: "semgrep", secrets: "gitleaks", deps: "none", fail_at: "high" }, required_gates: ["command.test_unit", "security.secrets"] } }} onSaved={() => undefined} />);
    assert.match(html, /<h2 id="settings-security">Security<\/h2>/);
    for (const title of ["Code scanning", "Secret scanning", "Dependency scanning"]) assert.match(html, new RegExp(title));
    assert.match(html, /<option value="terafactory"[^>]*>Terafactory's scanners \(Bandit, eslint-plugin-security, Opengrep\)<\/option>/);
    assert.match(html, /Needs your Semgrep account: add SEMGREP_APP_TOKEN under Secrets for checks/, "an account-backed scanner says what it needs");
    assert.match(html, /<input type="checkbox" checked\/><span class="choice__text"><span class="choice__name">Required to certify \(security\.secrets\)/);
    assert.doesNotMatch(html, /Required to certify \(security\.deps\)/, "a scanner that is off is not offered to require");
    assert.doesNotMatch(html, /Other gates required to certify[\s\S]*security\.secrets/, "listed once, in its own section");
  });

  it("says a required gate with no scanner never certifies, and the platform's account when there is one", () => {
    const off = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" }, required_gates: ["security.sast"] } }} onSaved={() => undefined} />);
    assert.match(off, /security\.sast is still required, so with no scanner it is NOT_RUN on every change and no change certifies/);
    const hostedOff = renderToString(<SettingsForm view={{ ...VIEW, managed: true, values: { ...VIEW.values, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" } } }} onSaved={() => undefined} />);
    assert.match(hostedOff, /Secret scanning is off for this project\. Terafactory scans every hosted project's changes for secrets unless its Engineering Lead turns it off/, "a hosted project's lead sees it was turned off (KT-775)");
    const platform = renderToString(<SettingsForm view={{ ...VIEW, security_options: { ...VIEW.security_options, sast: ["none", "terafactory", "semgrep", "sonar"] }, security_accounts: { sonar: { label: "Sonar", yours: false, platform: true, credentials: ["SONAR_HOST_URL", "SONAR_TOKEN"] } }, values: { ...VIEW.values, security: { sast: "sonar", secrets: "none", deps: "none", fail_at: "high" } } }} onSaved={() => undefined} />);
    assert.match(platform, /Runs on Terafactory's Sonar\. To use your own, add SONAR_HOST_URL and SONAR_TOKEN under Secrets for checks\./);
  });
});

describe("a server project's models are chosen for it, to change (ADR-095)", () => {
  it("starts an agent with no model on its balanced default and says so, and keeps a model a person named", () => {
    const view = { ...VIEW, model_required: true, values: { ...VIEW.values, models: { codex: { model: "gpt-5.6" } } }, model_defaults: { "claude-code": { model: "sonnet", reasoning_effort: "medium" }, codex: { model: "gpt-5.6-terra", reasoning_effort: "medium" } } };
    const html = renderToString(<SettingsForm view={view as never} onSaved={() => undefined} />);
    assert.match(html, /data-model-defaults="chosen">Chosen for you: claude-code on sonnet\./, "only the agent with none is listed");
    assert.match(html, /id="settings-model-claude-code"[^>]*value="sonnet"/, "preselected, so Save keeps it");
    assert.doesNotMatch(html, /Chosen for you:[^<]*codex/, "a named model is left as it is");
    assert.doesNotMatch(renderToString(<SettingsForm view={{ ...view, model_required: false } as never} onSaved={() => undefined} />), /Chosen for you/, "not on a machine whose agents use their own default");
  });
});

describe("Settings reads as a few essentials with the rest under Advanced (KT-513)", () => {
  it("holds in Essentials only what a project needs to start, the agent and its model and inspection, and the tunables inside a collapsed Advanced", () => {
    const html = renderToString(<SettingsForm view={{ ...VIEW, model_required: true } as never} onSaved={() => undefined} />);
    const at = html.indexOf('<details class="settings__advanced"');
    assert.ok(at > 0, "an Advanced disclosure exists");
    const essentials = html.slice(0, at);
    assert.match(essentials, /<h2 id="settings-essentials">Essentials<\/h2>/);
    assert.match(essentials, /id="settings-harness"/, "the agent");
    assert.match(essentials, /id="settings-model-codex"/, "the model it runs on, which a server refuses to start without");
    assert.match(essentials, /id="settings-effort-codex"/);
    assert.match(essentials, /Inspect every change/);
    assert.doesNotMatch(essentials, /id="settings-attempts"|id="settings-spend"|id="settings-concurrent"|settings-checks/, "defaults that suit a typical project are not asked for");
    assert.doesNotMatch(html.slice(at, at + 40), /\sopen[\s>]/, "Advanced starts collapsed");
    const advanced = html.slice(at);
    for (const id of ["settings-attempts", "settings-spend", "settings-concurrent", "settings-checks", "settings-merging", "settings-environment"]) assert.ok(advanced.includes(id), `${id} is under Advanced`);
    assert.equal((html.match(/id="settings-model-codex"/g) ?? []).length, 1, "a model is asked for once, where it is needed");
  });
});

describe("every agent a ticket runs a session on has its model in Essentials (ADR-095)", () => {
  it("asks for the inspector's model beside its agent when it differs from the builder's, and not again under Advanced", () => {
    const view = { ...VIEW, model_required: true, values: { ...VIEW.values, harness: "codex", inspector: { enabled: true, harness: "claude-code" } } };
    const html = renderToString(<SettingsForm view={view as never} onSaved={() => undefined} />);
    const at = html.indexOf('<details class="settings__advanced"');
    const essentials = html.slice(0, at);
    assert.match(essentials, /id="settings-model-codex"/);
    assert.match(essentials, /id="settings-model-claude-code"/);
    assert.match(essentials, /id="settings-inspector"/, "the inspector's agent is chosen beside the checkbox");
    assert.doesNotMatch(html.slice(at), /id="settings-model-claude-code"|id="settings-inspector"/);
  });
});

describe("Tickets at once on Settings (KT-227)", () => {
  it("shows the field and says what the value means for this runner and machine", () => {
    const c = { recommended_local: 4, max: 16 };
    // Who takes a ticket when an agent's account is out of quota is said where the agent is chosen (ADR-095).
    const ready = (agents: SettingsView["agents"]) => renderToString(<SettingsForm view={{ ...VIEW, agents, values: { ...VIEW.values, harness: "claude-code" } }} onSaved={() => undefined} />);
    const both = VIEW.agents.map((a) => ({ ...a, ready: true }));
    assert.match(ready(both), /data-fallback="ready">If an agent's account hits its usage limit, its ticket goes to another agent that is ready: codex\./);
    assert.match(ready(VIEW.agents.map((a) => ({ ...a, ready: a.agent === "claude-code" }))), /data-fallback="none">No other agent is ready/);
    assert.match(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} />), /<label for="settings-concurrent">Tickets at once<\/label>/);
    // The codebase narrative: what terafactory keeps, and the agent's draft for a person to approve.
    assert.match(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} />), /<h2 id="settings-repository">This repository<\/h2>[\s\S]*No codebase narrative is kept yet\.[\s\S]*Ask the agent to draft the narrative/);
    assert.match(renderToString(<SettingsForm view={{ ...VIEW, narrative: { date: "2026-10-10", base: "abc123abc123", by: "priya" } }} onSaved={() => undefined} />), /was written 2026-10-10 by priya, for base abc123abc123\./);
    // The branch's rules beside the merging switch, when the host gave them.
    assert.doesNotMatch(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} />), /merge would be refused/);
    assert.match(renderToString(<SettingsForm view={{ ...VIEW, merge_rules_words: "main requires 1 approving review. The factory's merge would be refused: turn merging off so a person merges each certified change, or relax the rule." }} onSaved={() => undefined} />), /<p class="field__hint">main requires 1 approving review\. The factory's merge would be refused/);
    assert.equal(concurrencyText(1, "local", c), "One ticket at a time: each waits for the one before it. This machine suits up to 4 on the local runner.");
    assert.match(concurrencyText(6, "local", c), /^Up to 6 tickets build at once[\s\S]*This machine suits about 4 on the local runner; more may slow every ticket down\./);
    assert.match(concurrencyText(6, "github-actions", c), /They run on the github-actions runner, not this machine\.$/);
  });
});

describe("Settings on the floor (KT-174)", () => {
  let root: string;
  let floor: TestFloor;
  const saves: { input: SettingsInput; who: ConfigChangeActor }[] = [];
  const settings: FloorSettings = {
    describe: async () => VIEW,
    download: () => "project:\n  name: t\n",
    save: async (input, who) => {
      if (input.harness === "claude-code") throw new SettingsError("claude-code cannot work on this machine yet: Sign in: claude auth login", "settings.not_ready");
      saves.push({ input, who });
      return { changed: ["max_attempts"], committed: true };
    },
    draftChecks: async () => ({ ok: true, drafted_by: "codex", checks: [{ name: "unit", run: "go test ./..." }] }),
    models: async (refresh) => { reads.push(refresh); return CATALOGS; },
    agent: async (name) => {
      checks.push(name);
      if (name !== "claude-code" && name !== "codex") throw new SettingsError(`${name} is not an agent Settings offers: claude-code, codex`, "settings.invalid");
      return { agent: name, installed: true, signedIn: true, ready: true, version: "2.1.300" };
    },
  };
  const checks: string[] = [];
  const reads: boolean[] = [];
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-settings-floor-"));
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "eng", roles: ["engineer"] }, { id: "rev", roles: ["reviewer"] }, { id: "aud", roles: ["auditor"] }] } }, { settings });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses every role but the operator, on read and on save, before any work", async () => {
    for (const user of ["eng", "rev", "aud"]) {
      await floor.signIn(user);
      assert.equal((await floor.call("/api/settings")).status, 403, user);
      assert.equal((await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ auto_merge: true, checks: [{ name: "test_unit", run: "x" }] }) })).status, 403, user);
      assert.equal((await floor.call("/api/lessons")).status, 403, `${user} may not read the factory's lessons to act on them (KT-363)`);
      assert.equal((await floor.call("/api/actions/lesson", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ heading: "x", action: "dismiss" }) })).status, 403, `${user} may not promote or dismiss a lesson`);
      assert.equal(JSON.parse((await floor.call("/api/me")).body).actions.configure, false, user);
      assert.equal((await floor.call("/api/actions/draft-checks", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403, `${user} may not have the agent draft checks`);
      assert.equal((await floor.call("/api/settings/models?refresh=1")).status, 403, `${user} may not start the agents to read their models`);
      assert.equal((await floor.call("/api/settings/agent?name=claude-code")).status, 403, `${user} may not run an agent's CLI to check it (KT-287)`);
      assert.equal((await floor.call("/api/settings/download")).status, 403, `${user} may not download the project's settings (KT-378)`);
      assert.equal((await floor.call("/api/actions/require-certify", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403, `${user} may not change the branch's rules (KT-413)`);
      assert.equal((await floor.call("/api/actions/security-exception", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_id: "U-1", gate_id: "security.sast", fingerprint: "0".repeat(32), reason: "false positive" }) })).status, 403, `${user} may not let a security finding stand (KT-773)`);
    }
    assert.equal(saves.length, 0);
    assert.deepEqual(checks, [], "no agent was checked for a refused request");
    assert.deepEqual(reads, [], "no agent was started for a refused request");
  });

  it("gives the operator the view, saves with who saved it, and returns a refusal typed", async () => {
    await floor.signIn("op");
    assert.equal(JSON.parse((await floor.call("/api/me")).body).actions.configure, true);
    assert.deepEqual(JSON.parse((await floor.call("/api/settings")).body), VIEW);
    const file = await floor.call("/api/settings/download");
    assert.deepEqual([file.status, file.body], [200, "project:\n  name: t\n"], "the settings in force, to run the project locally (KT-378)");
    const ok = await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ max_attempts: 5 }) });
    assert.equal(ok.status, 202);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, outcome: "saved", units: [], changed: ["max_attempts"], committed: true });
    assert.deepEqual(saves.at(-1), { input: { max_attempts: 5 }, who: { id: "op", roles: ["admin", "engineering_lead"] } });
    assert.deepEqual(JSON.parse((await floor.call("/api/settings/models")).body), CATALOGS);
    await floor.call("/api/settings/models?refresh=1");
    assert.deepEqual(reads, [false, true], "refresh=1 reads the agents again");
    const drafted = await floor.call("/api/actions/draft-checks", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.deepEqual([drafted.status, JSON.parse(drafted.body)], [200, { ok: true, drafted_by: "codex", checks: [{ name: "unit", run: "go test ./..." }] }], "the operator gets the draft; nothing is saved by it");
    const no = await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ harness: "claude-code" }) });
    assert.equal(no.status, 400);
    assert.deepEqual([JSON.parse(no.body).failure_mode, JSON.parse(no.body).detail], ["settings.not_ready", "claude-code cannot work on this machine yet: Sign in: claude auth login"]);
  });

  it("checks one agent again for the operator, and refuses a name Settings does not offer typed (KT-287)", async () => {
    await floor.signIn("op");
    const again = await floor.call("/api/settings/agent?name=claude-code");
    assert.deepEqual([again.status, JSON.parse(again.body)], [200, { agent: "claude-code", installed: true, signedIn: true, ready: true, version: "2.1.300" }]);
    const odd = await floor.call("/api/settings/agent?name=dsh");
    assert.deepEqual([odd.status, JSON.parse(odd.body).failure_mode], [400, "settings.invalid"]);
    assert.equal((await floor.call("/api/settings/agent?name=codex", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404, "a check is a read");
    assert.deepEqual(checks, ["claude-code", "dsh"]);
  });

  it("shows an agent that is not ready as its command to copy and Check again, and names a chosen one before Save (KT-287)", () => {
    const missing: AgentReadiness = { agent: "kimi-code", installed: false, ready: false, fix: "Install Kimi Code: curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash, then put ~/.kimi-code/bin on PATH", fix_command: "curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash" };
    const card = renderToString(<ul><AgentCard agent={missing} onChecked={() => undefined} /></ul>);
    assert.match(card, /<strong>kimi-code<\/strong> not installed/);
    assert.match(card, /Install Kimi Code, in a terminal on this machine, then put ~\/\.kimi-code\/bin on PATH:/);
    assert.match(card, /<code class="mono">curl -fsSL https:\/\/code\.kimi\.ai\/kimi-code\/install\.sh \| bash<\/code>/);
    assert.match(card, />Copy<\/button>/);
    assert.match(card, />Check again<\/button>/);
    const server = renderToString(<ul><AgentCard agent={{ agent: "codex", installed: true, version: "0.160.0", credential: "missing", ready: false, fix: "Save a credential for codex under Connections, Agent credentials: an API key or a cloud account" }} onChecked={() => undefined} /></ul>);
    assert.match(server, /<strong>codex<\/strong> no credential saved/, "on a server: no terminal, no sign-in (KT-359)");
    assert.match(server, /<a [^>]*href="[^"]*\/agents"[^>]*>Set it up on the Agents page<\/a>/);
    assert.doesNotMatch(server, /terminal|<code/);
    const managed = renderToString(<ul><AgentCard managed agent={{ ...missing, installed: true, fix: "Sign in: claude auth login", fix_command: "claude auth login" }} onChecked={() => undefined} /></ul>);
    assert.match(managed, /Set it up on the Agents page/, "on the platform an agent's way to ready is a saved key (KT-422)");
    assert.doesNotMatch(managed, /terminal|<code|claude auth login/);
    const ready = renderToString(<ul><AgentCard agent={VIEW.agents[1]!} onChecked={() => undefined} /></ul>);
    assert.doesNotMatch(ready, /Check again/, "a ready agent is one line");
    const chosen = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, harness: "claude-code" } }} onSaved={() => undefined} catalogs={CATALOGS} />);
    assert.match(chosen, /role="status">claude-code is not ready on this machine yet\. Run the command below, then Check again/);
    assert.match(chosen, /<code class="mono">claude auth login<\/code>/);
    assert.doesNotMatch(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} catalogs={CATALOGS} />), /is not ready on this machine yet/, "codex, the chosen one, is ready");
  });

  it("shows the values, which agents are ready and what to do, and why it cannot save off the default branch", () => {
    const html = renderToString(<SettingsPage initial={VIEW} />);
    assert.match(html, /<h1 id="settings-title">Settings<\/h1>/);
    assert.match(html, /<option value="codex" selected>codex<\/option>|<option selected value="codex">codex<\/option>/);
    assert.match(html, /<strong>claude-code<\/strong> installed, not signed in/);
    assert.match(html, /Sign in, in a terminal on this machine:/);
    assert.match(html, /docker \(not available here\)/);
    assert.match(html, /aria-label="Check test_unit"[\s\S]*?<input type="checkbox" checked\/><span class="choice__name">Required to certify/);
    assert.match(html, /<h2 id="settings-agent">Agent[\s\S]*<h2 id="settings-inspection">Inspection[\s\S]*<h2 id="settings-checks">Checks[\s\S]*<h2 id="settings-merging">Merging[\s\S]*<h2 id="settings-limits">Limits[\s\S]*Save settings<\/button><\/footer><\/form>/, "five sections, Save at their foot");
    assert.doesNotMatch(html, /<main/, "the frame holds the one main landmark");
    const fresh = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, harness: "none" }, options: { ...VIEW.options, harness: [...VIEW.options.harness, "none"] } }} />);
    assert.match(fresh, /<option value="none" selected>none \(the loop runs, nothing is built\)<\/option>|<option selected value="none">/, "a new project's agent shows, not a blank choice");
    const kept = renderToString(<SettingsPage initial={{ ...VIEW, managed: true, history: [{ schema_version: 1, version: 2, digest: `sha256:${"a".repeat(64)}`, changed_at: "2026-10-09T18:00:00.000Z", changed_by: "priya", summary: "Change factory settings: auto_merge" }] }} />);
    assert.match(kept, /no pull request is opened/);
    assert.match(kept, /href="\/api\/settings\/download"[^>]*>Download agentic\.config\.yaml/);
    assert.match(kept, /v2<\/span> · [^<]* · priya: Change factory settings: auto_merge/);
    assert.match(kept, /Version 2, saved by priya on /);
    for (const gone of [/Apply changes to Settings and Connections/, /id="settings-runner"/, /on the local runner/]) assert.doesNotMatch(kept, gone, "on the platform a save is a settings version and every ticket runs in its sandbox (KT-380)");
    assert.match(kept, /Each runs in its own sandbox on the platform/);
    assert.match(html, /id="settings-runner"[\s\S]*?<p class="field__hint" data-isolation="none">Sessions run on this machine, under the permission tiers, with no sandbox\.<\/p>/, "the isolation in force sits under the Runner select (KT-462)");
    const sandboxed = renderToString(<SettingsPage initial={{ ...VIEW, managed: true, isolation: { level: "gvisor", why: "The platform runs every organization's tickets in their own gVisor sandbox and refuses a weaker one." } }} />);
    assert.match(sandboxed, /data-isolation="gvisor">The platform runs every organization(?:'|&#39;)s tickets in their own gVisor sandbox/, "on the platform, where the select is hidden, it is the only line (KT-462)");
    assert.match(html, /Apply changes to Settings and Connections straight to main/, "off the platform the commit path stays");
    const unchosen = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, harness: "none" }, model_required: true }} />);
    assert.match(unchosen, /<option value="none" disabled selected>Choose an agent<\/option>|<option selected value="none" disabled>|<option value="none" selected disabled>/, "on a server a project with no agent is asked for one (KT-369)");
    assert.doesNotMatch(unchosen, /nothing is built/);
    const off = renderToString(<SettingsPage initial={{ ...VIEW, can_commit: false, concurrency: { recommended_local: 4, max: 16 } }} />);
    assert.match(off, /role="alert">A save is committed on a policy branch cut from main/);
    assert.match(off, /<button type="submit"[^>]*disabled/);
  });

  it("says a suggested check is added as a pre-check when its CI job is already required (KT-453)", () => {
    const html = renderToString(<SettingsPage initial={{ ...VIEW, suggested_checks: [{ name: "ci", run: "npm test" }], suggested_covered_by: { ci: "Lint · Test" }, suggested_from: ".github/workflows/ci.yml" }} />);
    assert.match(html, /Add ci[\s\S]*Added as a pre-check, not required: the CI job &quot;Lint · Test&quot; is already required and certifies it on its own run\./);
    const plain = renderToString(<SettingsPage initial={{ ...VIEW, suggested_checks: [{ name: "ci", run: "npm test" }] }} />);
    assert.doesNotMatch(plain, /Added as a pre-check/);
  });

  it("shows each check by name with its command, offers the checks package.json suggests, and the merge switch (KT-184, KT-186)", () => {
    const html = renderToString(<SettingsPage initial={VIEW} />);
    assert.match(html, /<h2 id="settings-checks">Checks<\/h2>[\s\S]*id="settings-check-0-name"[^>]*value="lint"[\s\S]*id="settings-check-0-run"[^>]*>npm run lint<\/textarea>/);
    assert.match(html, /id="settings-check-1-name"[^>]*value="test_unit"[\s\S]*id="settings-check-1-run"[^>]*>npm test<\/textarea>/);
    assert.match(html, /Suggested from package\.json; added when you press Add, saved when you press Save[\s\S]*command\.install: npm ci --no-audit --no-fund[\s\S]*Add install/);
    assert.match(html, /Add a check/);
    const job = renderToString(<SettingsPage initial={{ ...VIEW, suggested_checks: [{ name: "backend", run: "set -e\nmake lint\nmake test-unit", report: { format: "junit-xml", path: "test-results.xml" }, needs: [{ name: "postgres", host: "localhost", port: 5433 }] }], suggested_from: ".github/workflows/ci.yml" }} />);
    assert.match(job, /<details><summary><span class="mono">command\.backend<\/span> runs 3 lines, reports each test \(junit-xml\), needs postgres<\/summary><pre class="mono">set -e\nmake lint\nmake test-unit<\/pre><\/details>[\s\S]*Add backend/, "a CI job's check shows its steps on request");
    assert.match(html, /aria-label="Check lint"[\s\S]*?<input type="checkbox"\/><span class="choice__name">Required to certify/, "a check not yet required can be required in the same save");
    assert.doesNotMatch(html, /Other gates required to certify/, "a check's gate is its row, not a second list");
    // Required as the CI job and as command.<name>: one row, required.
    const both = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, required_gates: ["lint", "semgrep"] }, options: { ...VIEW.options, gates: ["command.lint", "command.test_unit", "lint", "semgrep"] } }} />);
    assert.match(both, /aria-label="Check lint"[\s\S]*?<input type="checkbox" checked\/><span class="choice__name">Required to certify/);
    assert.equal((both.match(/>command\.lint</g) ?? []).length + (both.match(/class="choice__name mono">lint</g) ?? []).length, 0, "lint is not listed again under either name");
    assert.match(both, /Other gates required to certify[\s\S]*<input type="checkbox" checked\/><span class="choice__text"><span class="choice__name mono">semgrep</, "a gate that is not a check is listed apart");
    assert.match(html, /Merge certified work into main automatically[\s\S]*Off: certified work waits on its branch/);
    const on = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, auto_merge: true } }} />);
    assert.match(on, /type="checkbox" checked\/><span class="choice__text"><span class="choice__name">Merge certified work/);
  });

  it("shows each check's per-test report, and says when no check reports one so criteria naming a test cannot be certified (KT-187)", () => {
    const read = renderToString(<SettingsPage initial={VIEW} />);
    assert.match(read, /id="settings-check-1-report"[\s\S]*<option value="junit-xml" selected>JUnit XML<\/option>|id="settings-check-1-report"[\s\S]*<option selected value="junit-xml">/);
    assert.match(read, /id="settings-check-1-report-path"[^>]*value="test-results.xml"/);
    assert.doesNotMatch(read, /id="settings-check-0-report-path"/, "a check with no report asks for no path");
    assert.doesNotMatch(read, /No check reports each test/);
    const withNeeds = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, checks: [{ name: "backend", run: "make test-unit", needs: [{ name: "postgres", host: "localhost", port: 5433 }] }] } }} />);
    assert.match(withNeeds, /<legend>Needs running<\/legend>[\s\S]*aria-label="Service 1 name"[^>]*value="postgres"[\s\S]*aria-label="Service 1 port"[^>]*value="5433"[\s\S]*Remove postgres[\s\S]*Add a service/);
    assert.match(read, /<button type="button" class="action__button">Ask the agent to draft the checks<\/button>/, "offered beside the checks there are");
    const empty = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, checks: [], required_gates: [] }, suggested_checks: [], suggested_from: null }} />);
    assert.match(empty, /No check yet\.[\s\S]*<button type="button" class="action__button action__button--primary">Ask the agent to draft the checks<\/button>/, "the first thing to do when there is none (KT-198)");
    const none = renderToString(<SettingsPage initial={{ ...VIEW, values: { ...VIEW.values, checks: [{ name: "test_unit", run: "npm test" }] } }} />);
    assert.match(none, /No check reports each test, so an acceptance criterion that names a test cannot be certified/);
  });

  it("on a server offers no Agent default: each agent asks for a model to be named", () => {
    const html = renderToString(<SettingsForm view={{ ...VIEW, model_required: true }} onSaved={() => undefined} catalogs={CATALOGS} />);
    const codexModel = /<select id="settings-model-codex"[\s\S]*?<\/select>/.exec(html)?.[0] ?? "";
    assert.match(codexModel, /<option[^>]*\bdisabled[^>]*>Choose a model<\/option>/);
    assert.doesNotMatch(codexModel, /Agent default/);
    assert.match(html, /placeholder="a model it offers \(required here\)"/, "an agent whose list could not be read is typed, and required");
    assert.match(html, /bill the company's key/);
  });

  it("offers each agent's own models and efforts, its default named first, and says why a list could not be read (KT-229)", () => {
    const html = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, models: { codex: { model: "gpt-5.5" } } }, agent_defaults: { "claude-code": { name: "opus[1m]", reasoning_effort: "high" } } }} onSaved={() => undefined} catalogs={CATALOGS} />);
    const codexModel = /<select id="settings-model-codex"[\s\S]*?<\/select>/.exec(html)?.[0] ?? "";
    assert.match(codexModel, /<option value(="")?>Agent default: GPT-6-Astra<\/option><option value="gpt-6-astra">GPT-6-Astra<\/option>/);
    assert.match(codexModel, /<option (selected )?value="gpt-5.5"( selected)?>GPT-5.5<\/option>/);
    const codexEffort = /<select id="settings-effort-codex"[\s\S]*?<\/select>/.exec(html)?.[0] ?? "";
    assert.match(codexEffort, /<option (selected )?value(="")?( selected)?>Model default: medium<\/option>/, "the chosen model's own default effort");
    assert.doesNotMatch(codexEffort, /ultra/, "only the efforts the chosen model supports");
    assert.match(html, /Everyday coding/, "the agent's own words for the chosen model");
    assert.match(html, /<input id="settings-model-claude-code"/, "an agent whose list could not be read is typed");
    assert.match(html, /could not read claude-code's models: no response/);
    assert.match(html, /Last ran on its default: opus\[1m\] at high/);
    assert.match(html, />Read the lists again</);
    const auto = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, harness: "auto", candidates: ["codex", "claude-code@sonnet"] } }} onSaved={() => undefined} catalogs={CATALOGS} />);
    assert.match(auto, /<input type="checkbox" checked\/><span class="mono">claude-code@sonnet<\/span>/, "a pair auto chooses from shows, and can be unticked");
    assert.match(auto, /id="settings-candidate-pair"/);
    const gone = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, models: { codex: { model: "gpt-4", reasoning_effort: "ultra" } } } }} onSaved={() => undefined} catalogs={CATALOGS} />);
    assert.match(gone, /gpt-4 \(not offered now\)/, "a saved value the agent no longer lists shows, marked");
  });

  it("states that every change is inspected, lists the runners the repository implies, and asks for no command (ADR-083)", () => {
    const view: SettingsView = { ...VIEW, values: { ...VIEW.values, inspector: { enabled: true, harness: "codex" } }, inspector_default: true, inspector_independence: "different_session", inspector_runners: [{ stack: "typescript (pnpm)", dir: "dashboard", runner: "vitest", run: "pnpm exec vitest run {file}" }, { stack: "python (poetry)", dir: ".", runner: "pytest", run: "poetry run pytest {file}" }, { stack: "java (maven)", dir: "svc", runner: null, run: null }] };
    const html = renderToString(<SettingsForm view={view} onSaved={() => undefined} />);
    assert.match(html, /Every change is inspected by codex by default: a second session writes holdout tests/);
    assert.match(html, /typescript \(pnpm\) in dashboard\/: vitest, pnpm exec vitest run \{file\}/);
    assert.match(html, /python \(poetry\): pytest, poetry run pytest \{file\}/);
    assert.match(html, /java \(maven\) in svc\/: no runner known; name one with test_commands/);
    assert.match(html, /<summary>Override the command<\/summary>/, "the command is an override behind a fold, never a required field");
    const off = renderToString(<SettingsForm view={{ ...view, values: { ...view.values, inspector: { enabled: false } } }} onSaved={() => undefined} />);
    assert.match(off, /Inspection is off: certificates rest on the builder's own tests/);
  });

  it("offers the other vendor's inspector with one click, and says what certificates will record (KT-248)", () => {
    const html = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, harness: "claude-code" } }} onSaved={() => undefined} />);
    assert.match(html, /codex is ready and comes from another vendor than the builder[\s\S]*>Inspect with codex<\/button>/);
    assert.match(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} />), /No agent from another vendor is ready; a second codex session can inspect, and certificates will record a different session\./, "codex builds and is the only one ready");
    assert.match(html, /Strict verification/);
    const chosen = renderToString(<SettingsForm view={{ ...VIEW, values: { ...VIEW.values, harness: "claude-code", inspector: { enabled: true, harness: "codex", test_command: "sh {file}" } } }} onSaved={() => undefined} />);
    assert.match(chosen, /each certificate records an inspection by a different vendor's agent\./);
    assert.doesNotMatch(chosen, /Inspect with codex/, "already chosen");
  });

  it("the read-only Policy view points those who may edit to Settings", () => {
    const initial = { kind: "ok" as const, policy: { status: "available" as const, run_id: "R", run_digest: null, current_digest: "sha256:0", level: "full" as const, document: {} } };
    assert.match(renderToString(<PolicyPanel initial={initial} canConfigure />), /href="\/settings"/);
    assert.doesNotMatch(renderToString(<PolicyPanel initial={initial} />), /href="\/settings"/);
  });
});

describe("compliance packs, all on the Compliance page (KT-386, KT-516)", () => {
  const options = packOptions({ security: { deps: "none", secrets: "gitleaks", sast: "none" } } as unknown as LoadedConfig);

  it("sets up a pack with a setup, offers the others with a switch and, when on, their settings as the schema asks; Settings has no Compliance section", { skip: !existsSync(join(import.meta.dirname, "..", "..", "packs", "eu-ai-act", "pack.yaml")) && "the regulatory packs are Enterprise-only (ADR-121)" }, async () => {
    const { CompliancePage } = await import("../../floor-client/src/components/ComplianceSetup.tsx");
    const view = { ...VIEW, pack_options: options, required_packs: ["eu-cra"], values: { ...VIEW.values, packs: { "eu-cra": { disclosure_policy: "SECURITY.md" } } } };
    const html = renderToString(<CompliancePage initial={view} />);
    assert.match(html, /<h1 id="compliance-title">Compliance<\/h1>/);
    assert.match(html, /Set up EU AI Act/, "a pack with a setup is set up, never ticked on (ADR-099)");
    assert.doesNotMatch(html, /id="pack-eu-ai-act-/, "and its settings are never a form's");
    assert.match(html, /<input type="checkbox" checked disabled\/><span class="choice__text"><span class="choice__name">EU Cyber Resilience Act<\/span><span class="choice__hint">[^<]*Required by your organization\./);
    assert.match(html, /id="pack-eu-cra-disclosure_policy"[^>]*value="SECURITY\.md"/);
    assert.match(html, /Disclosure policy \(optional\)/, "what the schema does not require says so");
    assert.match(html, /What it adds: \d+ controls/);
    assert.match(html, /This project has no dependency vulnerability scanner \(security\.deps\) and no static analysis scanner \(security\.sast\) chosen/, "the scanners its controls need and the project lacks");
    assert.doesNotMatch(html, /id="pack-ai-change-management-/, "a pack switched off shows no settings");
    assert.match(html, /Save these packs/);
    const settings = renderToString(<SettingsPage initial={view} />);
    assert.doesNotMatch(settings, /settings-compliance|EU Cyber Resilience Act|EU AI Act/, "Settings has no compliance section");
  });

  it("drops what was left empty so an optional part left alone is not written", () => {
    assert.deepEqual(withoutEmpty({ risk_management: { document: " docs/r.md ", covers: [] }, event_logging: { command: "" }, evaluations: { thresholds: { accuracy: { min: 0.9 } } } }), { risk_management: { document: "docs/r.md" }, evaluations: { thresholds: { accuracy: { min: 0.9 } } } });
  });
});


describe("a pinned pack's sign-off no one can give (KT-417)", () => {
  it("is said on its own, only while the pack is on, and never in the scanners' sentence", async () => {
    const { PackRow } = await import("../../floor-client/src/components/PackSettings.tsx");
    const pack = { id: "ai-change-management", version: "1", framework: null, controls: [{ id: "c", title: "Approved", checks: [], sign_off: "change_approver" }], retention_days: null, settings_schema: null, needs: [], unsigned_roles: ["change_approver"], setup: false, state: "on" as const };
    const on = renderToString(<PackRow pack={pack} on={true} required={false} value={{}} onToggle={() => undefined} onChange={() => undefined} />);
    assert.match(on, /No one in your organization signs as the change approver, so every change this pack covers waits for a sign-off no one can give/);
    assert.doesNotMatch(on, /Scanners are chosen/);
    const off = renderToString(<PackRow pack={pack} on={false} required={false} value={{}} onToggle={() => undefined} onChange={() => undefined} />);
    assert.doesNotMatch(off, /No one in your organization signs/, "a pack the project has not turned on says nothing of its sign-offs");
  });
});

// QA (2026-10-16): after Save the form showed the settings it had replaced until the page was reloaded.
describe("Settings after a save", () => {
  it("shows the settings as saved, read back, without a reload", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const kept = Object.fromEntries(["window", "document", "HTMLElement", "Event", "fetch"].map((k) => [k, g[k]]));
    const saved: SettingsView = { ...VIEW, values: { ...VIEW.values, harness: "claude-code" } };
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string, init?: { method?: string }) => {
        // A slow read back: the form must wait for it, not be remade from what it held.
        if (String(url).endsWith("/api/settings")) await new Promise((r) => setTimeout(r, 50));
        const u = String(url);
        const body = u.endsWith("/api/actions/settings") && init?.method === "POST" ? { outcome: "saved", changed: ["harness"], committed: false, settings_version: 2 } : u.endsWith("/api/settings") ? saved : u.endsWith("/secrets") ? { secrets: [], ci_uses: [] } : u.endsWith("/models") ? {} : null;
        return new Response(JSON.stringify(body ?? { detail: "not served here" }), { status: body === null ? 404 : 200, headers: { "content-type": "application/json" } });
      },
    });
    try {
      const { render, h } = await import("preact");
      render(h(SettingsPage, { initial: VIEW }), dom.window.document.getElementById("app")!);
      await new Promise((r) => setTimeout(r, 80));
      // The form live on the page: the last one rendered (jsdom keeps a replaced keyed subtree beside it).
      const agent = () => ([...dom.window.document.querySelectorAll("#settings-harness")].at(-1) as HTMLSelectElement).value;
      assert.equal(agent(), "codex");
      dom.window.document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      const deadline = Date.now() + 5000;
      while (!/settings version 2/.test(dom.window.document.body.textContent ?? "") || agent() !== "claude-code") {
        if (Date.now() > deadline) assert.fail(`after the save the form shows ${agent()}`);
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(agent(), "claude-code", "the form shows what was saved");
    } finally {
      // Unmounted, and its pending reads let settle, before the window goes: nothing renders into a closed document.
      const { render } = await import("preact");
      render(null, dom.window.document.getElementById("app")!);
      await new Promise((r) => setTimeout(r, 300));
      dom.window.close();
      Object.assign(g, kept);
    }
  });
});

describe("a regulatory pack with a setup on Settings (ADR-099, KT-516)", () => {
  it("offers the setup, says nothing changes until it is turned on, and never shows the plain settings form", async () => {
    const { ComplianceSetup } = await import("../../floor-client/src/components/ComplianceSetup.tsx");
    const pack = { id: "eu-ai-act", version: "0.2.0", framework: { name: "EU AI Act", version: "Regulation (EU) 2024/1689", as_of: "2026-10-02" }, controls: [], retention_days: 3650, settings_schema: null, needs: [], unsigned_roles: [], setup: true, state: "off" as const };
    const off = renderToString(<ComplianceSetup pack={pack} required={false} />);
    assert.match(off, /Set up EU AI Act/);
    assert.match(off, /every one checked on every change once it is on/);
    assert.doesNotMatch(off, /type="checkbox"/, "a setup pack is not ticked on");
  });
});

describe("a kept document's parts on the Compliance page (KT-516)", () => {
  it("asks each part as its own field with the agent's proposal filled in, and confirms them in one step", async () => {
    const { DocumentRow } = await import("../../floor-client/src/components/ComplianceSetup.tsx");
    const doc = { id: "risk_management", title: "Risk management file (Art. 9)", versions: 1, confirmed_version: null, latest: { version: 1, by: "claude-code", at: "2026-10-17T12:00:00Z", summary: "drafted", text: "# Risk", parts: [{ question: "who it affects", proposed: "applicants refused credit" }, { question: "the provider's name" }] } };
    const html = renderToString(<DocumentRow pack="eu-ai-act" doc={doc} busy={false} act={async () => true} />);
    assert.match(html, /<label for="doc-eu-ai-act-risk_management-0">Who it affects<\/label><textarea[^>]*>applicants refused credit<\/textarea>/);
    assert.match(html, /<label for="doc-eu-ai-act-risk_management-1">The provider's name<\/label><textarea[^>]*placeholder="Only you can say this"/);
    assert.match(html, /the agent proposed answers for 1 from the repository/);
    assert.match(html, /Confirm \(1 still to answer\)/);
  });
});

describe("Settings says when no check of the project's own is required", () => {
  it("shows what a certificate then proves and the fix, and shows nothing when the view carries none", () => {
    const notice = { line: "No project checks are required: a certificate then proves little.", fix: "Run `terafactory bootstrap run`." };
    const html = renderToString(<SettingsForm view={{ ...VIEW, no_project_checks: notice }} onSaved={() => undefined} />);
    assert.match(html, /data-no-project-checks[^>]*>No project checks are required: a certificate then proves little\. Run `terafactory bootstrap run`\./);
    assert.doesNotMatch(renderToString(<SettingsForm view={VIEW} onSaved={() => undefined} />), /data-no-project-checks/);
  });
});

describe("an agent ready on a key in the environment (W15)", () => {
  it("says it is ready and what it runs on, not that it is not signed in", () => {
    const a: AgentReadiness = { agent: "claude-code", installed: true, version: "2.1", signedIn: false, ready: true, runs_on: "an Anthropic API key in the environment" };
    assert.equal(agentState(a), "ready (2.1): runs on an Anthropic API key in the environment");
    assert.equal(agentState({ agent: a.agent, installed: true, signedIn: false, ready: false }), "installed, not signed in");
  });
});
