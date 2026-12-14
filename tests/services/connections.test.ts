// connect the tracker and git host from the floor. Secrets go only
// to the git-ignored .env and never come back out; settings go to
// agentic.config.yaml and WORKFLOW.md with their comments kept, committed on
// the base branch; a live test runs through the real adapter (fake transport
// here); only operators may use it, and the next request uses the saved
// connection without a restart.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { withSealingKeys, type SealingKeys } from "../../cli/src/secrets/credential-store.ts";
import { describeConnections, discoverConnection, forgetSavedGithubToken, saveConnection, settingsFromDiscovery, testConnection, validateConnection, ConnectionError } from "../../cli/src/services/connections.ts";
import { githubSignIn, type GithubSignIn, type WhoAmI } from "../../cli/src/services/github-sign-in.ts";
import { floorConnections, floorContext, floorControls } from "../../cli/src/services/control-context.ts";
import { startFloor } from "../floor/helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const TOKEN = "atlassian-synthetic-token-7c1d9e";
const CONFIG = "# keep this comment\nproject:\n  name: demo\n  languages: [typescript, python]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const WORKFLOW = "---\n# tracker for the demo\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}.\n";
const JIRA = { category: "tracker" as const, impl: "jira", settings: { tracker_key: "KAN", assignee: "acc-bot", backlog_states: "Backlog, To Do", active_states: ["Ready"] }, env: { JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: TOKEN } };

function repo() {
  const root = mkdtempSync(join(tmpdir(), "tera-connections-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, "agentic.config.yaml"), CONFIG);
  writeFileSync(join(root, "WORKFLOW.md"), WORKFLOW);
  writeFileSync(join(root, "kanban.md"), "## Ready\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("connections: validate, save, describe", () => {
  it("refuses variables the adapter does not read, multi-line values, a bad project key and a missing account", () => {
    const refused = (input: Parameters<typeof validateConnection>[0]) => assert.throws(() => validateConnection(input), (e: unknown) => e instanceof ConnectionError && e.failure_mode === "connections.invalid");
    refused({ ...JIRA, env: { AWS_SECRET_ACCESS_KEY: "x" } });
    refused({ ...JIRA, env: { JIRA_API_TOKEN: "a\nb" } });
    refused({ ...JIRA, settings: { ...JIRA.settings, tracker_key: "my project" } });
    refused({ ...JIRA, settings: { tracker_key: "KAN" } });
    refused({ category: "tracker", impl: "trello" });
  });

  it("saves secrets to .env only, settings to config and WORKFLOW.md with comments kept, and commits them on main", async () => {
    const r = repo();
    try {
      const saved = saveConnection(r.root, JIRA);
      assert.equal(saved.committed, true);
      const config = readFileSync(join(r.root, "agentic.config.yaml"), "utf8");
      assert.match(config, /# keep this comment/);
      assert.match(config, /languages: \[typescript, python\]/, "flow lists keep their layout");
      const parsed = parseYaml(config) as { project: { tracker: string; tracker_key: string }; factory: { assignee: string } };
      assert.deepEqual([parsed.project.tracker, parsed.project.tracker_key, parsed.factory.assignee], ["jira", "KAN", "acc-bot"]);
      const workflow = readFileSync(join(r.root, "WORKFLOW.md"), "utf8");
      assert.match(workflow, /# tracker for the demo/);
      assert.match(workflow, /  active_states: \[Ready\]\n  backlog_states: \[Backlog, "To Do"\]/);
      assert.match(workflow, /\n---\nWork on \{\{ issue\.identifier \}\}\./, "the prompt body is untouched");
      assert.match(readFileSync(join(r.root, ".env"), "utf8"), new RegExp(`JIRA_API_TOKEN=${TOKEN}`));
      const committed = r.git("show", "--name-only", "--format=", "HEAD").stdout.trim().split("\n").sort();
      assert.deepEqual(committed, [".gitignore", "WORKFLOW.md", "agentic.config.yaml"]);
      assert.equal(r.git("log", "-p", "--all").stdout.includes(TOKEN), false, "the token is never committed");
      const view = describeConnections(r.root, await loadConfig(r.root, REPO_ROOT));
      assert.equal(JSON.stringify(view).includes(TOKEN), false, "the token is never described back");
      const tracker = view.connections.find((c) => c.category === "tracker")!;
      assert.equal(tracker.ready, true);
      const token = tracker.env.find((e) => e.name === "JIRA_API_TOKEN")!;
      assert.deepEqual({ ...token, url: undefined, permissions: undefined }, { name: "JIRA_API_TOKEN", hint: token.hint, secret: true, optional: false, set: true, url: undefined, permissions: undefined });
      assert.match(token.url ?? "", /id\.atlassian\.com/, "it says where to get it (KT-423)");
      assert.match(token.permissions ?? "", /account only the factory uses/);
      assert.equal(tracker.env.find((e) => e.name === "JIRA_BASE_URL")!.value, "https://jira.example.test", "a non-secret setting is shown");
      assert.equal(saveConnection(r.root, JIRA).committed, false, "saving the same again commits nothing");
    } finally {
      r.cleanup();
    }
  });

  // QA (2026-10-17): GitHub assigns issues only to people, so a GitHub tracker takes issues by label and asks no account (ADR-100).
  it("connects GitHub Issues with no account, and drops an account left from before", async () => {
    const r = repo();
    try {
      saveConnection(r.root, JIRA);
      const github = validateConnection({ category: "tracker", impl: "github", settings: { assignee: "acme" } });
      assert.equal("assignee" in github, false, "an account sent for GitHub is not kept");
      saveConnection(r.root, { category: "tracker", impl: "github", settings: {} });
      const parsed = parseYaml(readFileSync(join(r.root, "agentic.config.yaml"), "utf8")) as { project: { tracker: string }; factory?: { assignee?: string } };
      assert.equal(parsed.project.tracker, "github");
      assert.equal(parsed.factory?.assignee, undefined, "Jira's account is gone");
      const config = await loadConfig(r.root, REPO_ROOT);
      assert.equal(config.factory.assignee, undefined);
    } finally {
      r.cleanup();
    }
  });

  it("does not commit off the base branch, and says what to commit", () => {
    const r = repo();
    try {
      r.git("checkout", "-q", "-b", "feature");
      const saved = saveConnection(r.root, { category: "git_host", impl: "github", env: { GH_TOKEN: "ghp-synthetic" } }, undefined, { whoAmI: () => ({ login: "octo" }), env: {} });
      assert.equal(saved.committed, false);
      assert.match(saved.note, /Commit agentic\.config\.yaml/);
    } finally {
      r.cleanup();
    }
  });

  it("tests typed values live through the adapter, and never echoes the secret in a failure", async () => {
    const r = repo();
    const bin = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
    const saved = { PATH: process.env["PATH"], FAKE_CURL_RESPONSE: process.env["FAKE_CURL_RESPONSE"], FAKE_CURL_STATUS: process.env["FAKE_CURL_STATUS"] };
    try {
      process.env["PATH"] = `${bin}:${saved.PATH ?? ""}`;
      writeFileSync(join(r.root, "resp.json"), JSON.stringify({ issues: [{ key: "KT-1", fields: { summary: "x", status: { name: "Backlog" }, labels: [], issuelinks: [] } }] }));
      process.env["FAKE_CURL_RESPONSE"] = join(r.root, "resp.json");
      assert.deepEqual(await testConnection(r.root, JIRA), { ok: true, detail: "Connected: 1 ticket(s) waiting in the backlog states." });
      writeFileSync(join(r.root, "resp.json"), `401 Unauthorized for token ${TOKEN}`);
      process.env["FAKE_CURL_STATUS"] = "401";
      const bad = await testConnection(r.root, JIRA);
      assert.equal(bad.ok, false);
      assert.equal(bad.detail.includes(TOKEN), false);
      assert.deepEqual(await testConnection(r.root, { category: "tracker", impl: "none" }), { ok: true, detail: "kanban.md needs no account." });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      r.cleanup();
    }
  });
});

describe("connecting Jira with its login only (KT-189)", () => {
  it("fills the project, the account and the statuses from what the login sees", async () => {
    const r = repo();
    const bin = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
    const saved = { PATH: process.env["PATH"], FAKE_CURL_ROUTES: process.env["FAKE_CURL_ROUTES"] };
    const login = { category: "tracker" as const, impl: "jira", env: JIRA.env };
    try {
      process.env["PATH"] = `${bin}:${saved.PATH ?? ""}`;
      process.env["FAKE_CURL_ROUTES"] = join(r.root, "routes.json");
      writeFileSync(join(r.root, "routes.json"), JSON.stringify([
        { match: "GET /myself", body: { accountId: "acc-42", displayName: "Terafactory Bot" } },
        { match: "GET /project/search", body: { values: [{ key: "KAN", name: "Kanban" }] } },
        { match: "GET /project/KAN/statuses", body: [{ name: "Story", statuses: [{ name: "Backlog", statusCategory: { key: "new" } }, { name: "To Do", statusCategory: { key: "new" } }, { name: "In Progress", statusCategory: { key: "indeterminate" } }, { name: "Done", statusCategory: { key: "done" } }] }] },
      ]));
      const d = await discoverConnection(r.root, login);
      assert.deepEqual(d, { ok: true, account: { id: "acc-42", name: "Terafactory Bot" }, projects: [{ key: "KAN", name: "Kanban" }], project: "KAN", settings: { tracker_key: "KAN", assignee: "acc-42", backlog_states: ["Backlog", "To Do"], active_states: ["In Progress"] } });
      // Saving what was found is an ordinary save: nothing else is typed.
      const saveInput = { ...login, settings: { ...(d.ok ? d.settings : {}) } };
      saveConnection(r.root, saveInput as never, { id: "priya", roles: ["admin", "engineering_lead"] });
      const config = await loadConfig(r.root, REPO_ROOT);
      assert.deepEqual([config.project.tracker, config.project.tracker_key, config.factory.assignee], ["jira", "KAN", "acc-42"]);
      assert.match(readFileSync(join(r.root, "WORKFLOW.md"), "utf8"), /  active_states: \["In Progress"\]\n  backlog_states: \[Backlog, "To Do"\]\n/);
      writeFileSync(join(r.root, "routes.json"), JSON.stringify([{ match: "GET /myself", status: 401, body: `refused ${TOKEN}` }]));
      const refused = await discoverConnection(r.root, login);
      assert.deepEqual(refused, { ok: false, detail: "Jira refused the login: check the site, email and API token" });
      assert.deepEqual(await discoverConnection(r.root, { category: "tracker", impl: "linear" }), { ok: false, detail: "only Jira is looked up from its login; fill the fields in" });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      r.cleanup();
    }
  });

  it("takes a ticket to the status named for doing the work, even when Jira lists In Review first (the real KAN project)", () => {
    const statuses = [{ name: "To Do", category: "new" }, { name: "In Review", category: "indeterminate" }, { name: "Done", category: "done" }, { name: "In Progress", category: "indeterminate" }];
    assert.deepEqual(settingsFromDiscovery({ account: { id: "a", name: "" }, projects: [{ key: "KAN", name: "Kanban" }], project: "KAN", statuses }).active_states, ["In Progress"]);
    assert.deepEqual(settingsFromDiscovery({ account: { id: "a", name: "" }, projects: [], project: "X", statuses: [{ name: "Building", category: "indeterminate" }] }).active_states, ["Building"], "else the first in-progress status");
    // ADR-097: a ticket in another status where the work is done was never seen; one after the work (a review) stays out.
    const more = [...statuses, { name: "In Development", category: "indeterminate" }, { name: "QA Testing", category: "indeterminate" }];
    assert.deepEqual(settingsFromDiscovery({ account: { id: "a", name: "" }, projects: [], project: "KAN", statuses: more }).active_states, ["In Progress", "In Development"]);
  });

  it("with no in-progress status or no project chosen, fills only what it can", () => {
    assert.deepEqual(settingsFromDiscovery({ account: { id: "a", name: "" }, projects: [{ key: "A", name: "A" }, { key: "B", name: "B" }], project: null, statuses: [] }), { assignee: "a", backlog_states: [], active_states: [] });
  });
});

describe("GitHub through the person's own sign-in (KT-188, ADR-066 D6)", () => {
  const signedIn = (source: "gh" | "shell"): GithubSignIn => ({ source, account: "octo", ok: true, detail: "Signed in to GitHub as octo, with the gh sign-in on this machine." });
  const whoAmI = (good: Record<string, string>): WhoAmI => (env) => (env["GH_TOKEN"] === undefined ? (good["gh"] ? { login: good["gh"] } : { refused: "gh is not signed in" }) : good[env["GH_TOKEN"]] ? { login: good[env["GH_TOKEN"]]! } : { refused: "GitHub refuses it (401 Bad credentials)" });

  it("counts the person's own sign-in as connected, says as whom, and asks for no token; asks for one otherwise", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "agentic.config.yaml"), CONFIG.replace("git_host: none", "git_host: github"));
      const config = await loadConfig(r.root, REPO_ROOT);
      const view = describeConnections(r.root, config, { githubSignIn: () => signedIn("gh") });
      const withGh = view.connections.find((c) => c.category === "git_host")!;
      assert.equal(withGh.ready, true);
      assert.deepEqual({ ...withGh.env.find((e) => e.name === "GH_TOKEN"), url: undefined, permissions: undefined }, { name: "GH_TOKEN", hint: "Not needed: Signed in to GitHub as octo, with the gh sign-in on this machine.", secret: true, optional: true, set: false, url: undefined, permissions: undefined });
      assert.equal(view.github?.account, "octo");
      const without = describeConnections(r.root, config, { githubSignIn: () => ({ source: "none", account: null, ok: false, detail: "Not signed in to GitHub: run gh auth login on this machine." }) }).connections.find((c) => c.category === "git_host")!;
      assert.equal(without.ready, false);
    } finally {
      r.cleanup();
    }
  });

  it("on the platform, asks a project for none of the App's ID or key its registered App holds, and needs no token while the App works (KT-352)", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "agentic.config.yaml"), CONFIG.replace("git_host: none", "git_host: github"));
      const config = await loadConfig(r.root, REPO_ROOT);
      const app: GithubSignIn = { source: "app", account: "tf[bot]", ok: true, detail: "terafactory works as the GitHub App tf" };
      const names = (platformApp: boolean) => describeConnections(r.root, config, { githubSignIn: () => app, platformApp }).connections.find((c) => c.category === "git_host")!;
      const hosted = names(true);
      assert.deepEqual(hosted.env.map((e) => e.name).filter((n) => n.startsWith("GITHUB_APP")), ["GITHUB_APP_INSTALLATION_ID"], "only the installation is the project's");
      assert.equal(hosted.env.find((e) => e.name === "GH_TOKEN")?.optional, true);
      assert.equal(hosted.ready, true);
      assert.deepEqual(names(false).env.map((e) => e.name).filter((n) => n.startsWith("GITHUB_APP")), ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY"], "a Team Server sets its own App here");
    } finally {
      r.cleanup();
    }
  });

  it("never tells a platform project to run gh auth login on a server nobody can reach (KT-352)", () => {
    const r = repo();
    try {
      const current = { id: "k1", key: Buffer.alloc(32, 1) };
      const keys: SealingKeys = { current, get: (id) => (id === current.id ? current : undefined) };
      const hosted = withSealingKeys(keys, () => githubSignIn(r.root, {}, whoAmI({})));
      assert.equal(hosted.ok, false);
      assert.match(hosted.detail, /^Not connected to GitHub: an Admin connects GitHub on the organization's Projects page \(the App on an organization or a personal account, or a token\)/);
      assert.equal(githubSignIn(r.root, {}, whoAmI({})).detail, "Not signed in to GitHub: run gh auth login on this machine.", "on a person's machine, as before");
    } finally {
      r.cleanup();
    }
  });

  it("names a saved token GitHub refuses as the cause, and the gh sign-in it hides", () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, ".env"), "JIRA_API_TOKEN=keep\nGH_TOKEN=ghp_expired\n");
      const env = { GH_TOKEN: "ghp_expired" };
      assert.deepEqual(githubSignIn(r.root, env, whoAmI({ gh: "octo" })), {
        source: "saved", account: null, ok: false, without_saved: "octo",
        detail: "The GH_TOKEN saved in .env is refused: GitHub refuses it (401 Bad credentials). It takes the place of your gh sign-in as octo; remove it to use that, or save a token GitHub accepts.",
      });
      assert.deepEqual(githubSignIn(r.root, {}, whoAmI({ ghp_expired: "octo" })).source, "saved", "a saved token GitHub accepts is used, and said so");
      assert.deepEqual(githubSignIn(r.root, { GH_TOKEN: "ghp_shell" }, whoAmI({ ghp_shell: "octo" })).source, "shell", "a token from the person's shell is theirs, not the saved one");
    } finally {
      r.cleanup();
    }
  });

  it("removes only the saved token, from .env and from this floor, leaving every other key and a shell's own token", () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, ".env"), "JIRA_API_TOKEN=keep\nGH_TOKEN=ghp_expired\nJIRA_USER_EMAIL=a@b.c\n");
      const env: NodeJS.ProcessEnv = { GH_TOKEN: "ghp_expired" };
      assert.equal(forgetSavedGithubToken(r.root, env), true);
      assert.equal(readFileSync(join(r.root, ".env"), "utf8"), "JIRA_API_TOKEN=keep\nJIRA_USER_EMAIL=a@b.c\n");
      assert.equal(env["GH_TOKEN"], undefined, "the running floor stops using it at once");
      assert.equal(forgetSavedGithubToken(r.root, env), false, "nothing saved, nothing removed");
      writeFileSync(join(r.root, ".env"), "GH_TOKEN=ghp_saved\n");
      const shell: NodeJS.ProcessEnv = { GH_TOKEN: "ghp_shell" };
      forgetSavedGithubToken(r.root, shell);
      assert.equal(shell["GH_TOKEN"], "ghp_shell");
    } finally {
      r.cleanup();
    }
  });

  it("refuses to save a token GitHub refuses, leaving .env as it was", () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "agentic.config.yaml"), CONFIG.replace("git_host: none", "git_host: github"));
      writeFileSync(join(r.root, ".env"), "JIRA_API_TOKEN=keep\n");
      assert.throws(() => saveConnection(r.root, { category: "git_host", impl: "github", env: { GH_TOKEN: "ghp_bad" } }, undefined, { whoAmI: whoAmI({ gh: "octo" }) }), (e: unknown) => e instanceof ConnectionError && /GitHub refuses this token \(401 Bad credentials\); it was not saved/.test(e.message));
      assert.equal(readFileSync(join(r.root, ".env"), "utf8"), "JIRA_API_TOKEN=keep\n");
    } finally {
      r.cleanup();
    }
  });
});

describe("connections over HTTP", () => {
  it("lets an operator read and save, refuses other roles, and the next request uses the saved tracker", async () => {
    const r = repo();
    const users = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "mgr", roles: ["executive" as const] }];
    const controls = floorControls(r.root, await loadConfig(r.root, REPO_ROOT));
    const floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: users } }, { ...(controls ? { controls } : {}), context: floorContext(r.root, await loadConfig(r.root, REPO_ROOT)), connections: floorConnections(r.root) });
    const post = (path: string, body: unknown) => floor.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await floor.signIn("mgr");
      assert.equal(JSON.parse((await floor.call("/api/me")).body).actions.connect, false);
      assert.equal((await floor.call("/api/connections")).status, 403);
      assert.equal((await post("/api/actions/connect", JIRA)).status, 403);
      writeFileSync(join(r.root, ".env"), "GH_TOKEN=ghp_expired\n");
      assert.equal((await post("/api/actions/connect-forget-github-token", {})).status, 403, "only who may change connections removes a saved token");
      assert.equal(readFileSync(join(r.root, ".env"), "utf8"), "GH_TOKEN=ghp_expired\n");
      await floor.signIn("op");
      const forgot = await post("/api/actions/connect-forget-github-token", {});
      assert.deepEqual([forgot.status, JSON.parse(forgot.body).outcome], [202, "token_removed"]);
      assert.equal(readFileSync(join(r.root, ".env"), "utf8"), "");
      assert.equal(JSON.parse((await floor.call("/api/me")).body).actions.connect, true);
      assert.equal(JSON.parse((await floor.call("/api/me")).body).work_entry, "kanban");
      const bad = await post("/api/actions/connect", { ...JIRA, env: { AWS_SECRET_ACCESS_KEY: "x" } });
      assert.deepEqual([bad.status, JSON.parse(bad.body).failure_mode], [400, "connections.invalid"]);
      const saved = await post("/api/actions/connect", JIRA);
      assert.equal(saved.status, 202);
      assert.equal(saved.body.includes(TOKEN), false);
      assert.equal(JSON.parse((await floor.call("/api/me")).body).work_entry, "tracker", "the saved tracker is in use without a restart");
      assert.deepEqual(JSON.parse((await floor.call("/api/shell")).body).project.trackers, ["jira"], "the shell shows it too");
      const view = (await floor.call("/api/connections")).body;
      assert.equal(view.includes(TOKEN), false);
      assert.equal(JSON.parse(view).signing.ready, false);
    } finally {
      await floor.close();
      r.cleanup();
    }
  });

  it("shows each agent's spend from the source the platform gives, the organization's, not the checkout's runs (KT-815)", async () => {
    const r = repo();
    const view = await floorConnections(r.root, async () => new Map([["claude-code", 4.2]])).describe();
    const spent = Object.fromEntries((view.agents ?? []).map((a) => [a.agent, a.spent_this_month_usd]));
    assert.deepEqual([spent["claude-code"], spent["codex"]], [4.2, 0]);
  });
});
