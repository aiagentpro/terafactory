// Sign in with GitHub. Only members of the configured organizations
// get in; with membership source git_host_teams their roles are the union of
// their mapped GitHub teams' roles, re-read within a minute so someone
// removed loses access at their next request after that; the organization's
// owners are the first admins while nothing is mapped; static membership
// stays the fallback. A fake GitHub answers; no network, no account.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FloorAuth, FloorAuthError, GITHUB_RECHECK_MS, parseIdentityConfig, assertBindAllowed, type IdentityConfig } from "../../cli/src/floor/auth.ts";
import { githubAuthorizeUrl, githubMember, readGithubPerson, type GithubFetch, type GithubPerson } from "../../cli/src/floor/github-auth.ts";
import { createFloorServer } from "../../cli/src/floor/server.ts";
import { checkedMembers, checkedTeams, PeopleError, withMembers } from "../../cli/src/services/people.ts";
import { raw } from "./helpers.ts";

const GITHUB = { client_id: "Iv1.test", client_secret_env: "TERA_TEST_GH_SECRET", organizations: ["acme"] };
const person = (over: Partial<GithubPerson> = {}): GithubPerson => ({ login: "octo", emails: ["octo@acme.test"], orgs: [{ org: "acme", owner: false }], teams: ["acme/product"], ...over });
type Teams = NonNullable<NonNullable<IdentityConfig["membership"]>["teams"]>;
const teamsIdentity = (teams: Teams, extra: { readonly static?: NonNullable<NonNullable<IdentityConfig["membership"]>["static"]> } = {}): IdentityConfig => ({ provider: "github", github: GITHUB, membership: { source: "git_host_teams", teams, ...extra } });
const rolesOf = (m: ReturnType<typeof githubMember>): readonly string[] | string => ("roles" in m ? m.roles : m.refused);

/** A GitHub whose answers each test sets: the person, their orgs and teams; counts calls. */
function fakeGithub(state: { login: string; orgs: Record<string, "member" | "admin">; teams: string[]; tokenOk?: boolean; calls?: string[] }): GithubFetch {
  return async (url, init) => {
    state.calls?.push(`${init.method} ${url}`);
    const json = (status: number, body: unknown) => ({ status, json: async () => body });
    if (url.endsWith("/login/oauth/access_token")) return state.tokenOk === false ? json(200, { error: "bad_verification_code" }) : json(200, { access_token: "gho_TESTONLY_person" });
    if (init.headers["authorization"] !== "Bearer gho_TESTONLY_person") return json(401, { message: "Bad credentials" });
    if (url.endsWith("/user")) return json(200, { login: state.login, name: "Octo Cat" });
    if (url.endsWith("/user/emails")) return json(200, [{ email: "Octo@Acme.test", verified: true }, { email: "spoof@else.test", verified: false }]);
    const org = /\/user\/memberships\/orgs\/([^/?]+)$/.exec(url);
    if (org) return state.orgs[org[1]!] ? json(200, { state: "active", role: state.orgs[org[1]!] }) : json(404, { message: "Not Found" });
    if (url.includes("/user/teams")) return json(200, state.teams.map((t) => ({ slug: t.split("/")[1], organization: { login: t.split("/")[0] } })));
    return json(404, {});
  };
}

describe("sign in with GitHub", () => {
  it("is configured only with its GitHub block, and serves beyond localhost like OIDC", () => {
    assert.throws(() => parseIdentityConfig({ provider: "github" }), (e: unknown) => e instanceof FloorAuthError && /needs floor\.identity\.github/.test(e.message));
    assert.throws(() => parseIdentityConfig({ provider: "oidc", oidc: { issuer: "https://id.example", client_id: "c", client_secret_env: "S" }, membership: { source: "git_host_teams", teams: [] } }), /needs provider github/);
    assert.throws(() => parseIdentityConfig({ provider: "github", github: { ...GITHUB, api_url: "http://ghe.example/api" } }), /must use https/);
    assert.doesNotThrow(() => parseIdentityConfig(teamsIdentity([{ team: "acme/product", roles: ["stakeholder"] }])));
    assert.doesNotThrow(() => assertBindAllowed({ host: "0.0.0.0", provider: "github", tls: false, behindProxy: true }));
    assert.throws(() => assertBindAllowed({ host: "0.0.0.0", provider: "local", tls: false, behindProxy: true }), /oidc or github/);
  });

  it("asks GitHub for the person, their verified emails, organizations and teams only", () => {
    const url = new URL(githubAuthorizeUrl(GITHUB, "https://floor.acme.test/auth/callback", "st"));
    assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(url.searchParams.get("scope"), "read:user user:email read:org");
    assert.equal(url.searchParams.get("allow_signup"), "false");
  });

  it("reads who the person is, keeping only verified emails", async () => {
    const p = await readGithubPerson(GITHUB, "gho_TESTONLY_person", fakeGithub({ login: "octo", orgs: { acme: "admin" }, teams: ["acme/Product", "other/x"] }));
    assert.deepEqual(p, { login: "octo", name: "Octo Cat", emails: ["octo@acme.test"], orgs: [{ org: "acme", owner: true }], teams: ["acme/product", "other/x"] });
  });

  it("grants the union of the person's mapped teams' rows, and nothing outside the organization", () => {
    const identity = teamsIdentity([
      { team: "acme/product", roles: ["stakeholder"], projects: ["payments"] },
      { team: "acme/platform", roles: ["engineer", "admin", "engineering_lead"], projects: ["core"], owns_checks: ["command.test"] },
      { team: "acme/qa", roles: ["qa"], signs_for: ["qa_lead"] },
    ]);
    const m = githubMember(person({ teams: ["acme/product", "acme/platform"] }), identity);
    assert.deepEqual(m, { id: "octo", roles: ["admin", "engineer", "engineering_lead", "stakeholder"], aliases: ["octo", "octo@acme.test"], teams: ["core", "payments"], owns_checks: ["command.test"] });
    assert.match((githubMember(person({ orgs: [] }), identity) as { refused: string }).refused, /not a member of acme/);
    assert.match((githubMember(person({ teams: ["acme/sales"] }), identity) as { refused: string }).refused, /no GitHub team this floor maps/);
  });

  it("makes the organization's owners the first admins only while nothing is mapped or listed", () => {
    const empty = teamsIdentity([]);
    assert.deepEqual(githubMember(person({ orgs: [{ org: "acme", owner: true }], teams: [] }), empty), { id: "octo", roles: ["admin", "engineering_lead"], aliases: ["octo", "octo@acme.test"] });
    assert.ok("refused" in githubMember(person({ teams: [] }), empty), "a member who is not an owner gets nothing");
    assert.ok("refused" in githubMember(person({ orgs: [{ org: "acme", owner: true }], teams: [] }), teamsIdentity([{ team: "acme/qa", roles: ["qa"] }])), "once a team is mapped, owning the organization grants nothing");
  });

  it("keeps people listed by login as the fallback, with teams or without", () => {
    const listed = teamsIdentity([{ team: "acme/qa", roles: ["qa"] }], { static: [{ id: "Octo", roles: ["auditor"] }] });
    assert.deepEqual(rolesOf(githubMember(person({ teams: [] }), listed)), ["auditor"]);
    const staticOnly: IdentityConfig = { provider: "github", github: GITHUB, membership: { source: "static", static: [{ id: "octo", roles: ["reviewer"] }] } };
    assert.deepEqual(rolesOf(githubMember(person(), staticOnly)), ["reviewer"]);
    assert.ok("refused" in githubMember(person({ login: "mallory" }), staticOnly));
  });

  it("signs in through the floor, takes roles from teams, and signs out someone removed within a minute", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-gh-floor-"));
    const state = { login: "octo", orgs: { acme: "member" as const }, teams: ["acme/platform"], calls: [] as string[] };
    let now = Date.parse("2026-10-05T10:00:00Z");
    let port = 0;
    const auth = new FloorAuth({
      identity: { ...teamsIdentity([{ team: "acme/platform", roles: ["admin", "engineering_lead"] }]), session_hours: 2 },
      publicUrl: () => `http://127.0.0.1:${port}`, secure: false, env: { TERA_TEST_GH_SECRET: "stub" }, now: () => now, fetch: fakeGithub(state),
    });
    const server = createFloorServer({ consumerRoot: root, auth });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    try {
      const login = await raw(port, "/auth/login");
      assert.equal(login.status, 302);
      const to = new URL(String(login.headers["location"]));
      assert.equal(to.searchParams.get("redirect_uri"), `http://127.0.0.1:${port}/auth/callback`);
      const stateParam = to.searchParams.get("state")!;
      assert.equal((await raw(port, `/auth/callback?code=c&state=forged`)).status, 401, "an unknown state is refused");
      const cb = await raw(port, `/auth/callback?code=c&state=${stateParam}`);
      assert.equal(cb.status, 303);
      const cookie = String(cb.headers["set-cookie"]).split(";")[0]!;
      assert.match(String(cb.headers["set-cookie"]), /HttpOnly; SameSite=Lax; Path=\/; Max-Age=7200/);
      const me = JSON.parse((await raw(port, "/api/me", { headers: { cookie } })).body) as { id: string; roles: string[]; provider: string };
      assert.deepEqual([me.id, me.roles, me.provider], ["octo", ["admin", "engineering_lead"], "github"]);
      assert.equal((await raw(port, "/auth/callback?code=c&state=" + stateParam)).status, 401, "a state is used once");

      // Taken off the team on GitHub: still in for up to a minute, out at the first request after.
      state.teams = [];
      assert.equal((await raw(port, "/api/me", { headers: { cookie } })).status, 200);
      now += GITHUB_RECHECK_MS;
      assert.equal((await raw(port, "/api/me", { headers: { cookie } })).status, 401);
      assert.ok(!state.calls.some((c) => /gho_/.test(c)), "the person's token never appears in a URL");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses someone outside the organization at sign-in", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-gh-floor-"));
    let port = 0;
    const auth = new FloorAuth({ identity: teamsIdentity([{ team: "acme/platform", roles: ["admin", "engineering_lead"] }]), publicUrl: () => `http://127.0.0.1:${port}`, secure: false, env: { TERA_TEST_GH_SECRET: "stub" }, fetch: fakeGithub({ login: "mallory", orgs: {}, teams: ["acme/platform"] }) });
    const server = createFloorServer({ consumerRoot: root, auth });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    try {
      const st = new URL(String((await raw(port, "/auth/login")).headers["location"])).searchParams.get("state")!;
      const cb = await raw(port, `/auth/callback?code=c&state=${st}`);
      assert.equal(cb.status, 401);
      assert.match(cb.body, /mallory is not a member of acme/);
      assert.equal(cb.headers["set-cookie"], undefined);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets an admin map teams on People, refusing a bad mapping or no Admin anywhere", () => {
    assert.deepEqual(checkedTeams([{ team: "acme/qa", roles: ["qa"], projects: ["payments", " payments "] }]), [{ team: "acme/qa", roles: ["qa"], projects: ["payments"] }]);
    assert.throws(() => checkedTeams([{ team: "qa", roles: ["qa"] }]), (e: unknown) => e instanceof PeopleError && /organization\/team-slug/.test(e.message));
    assert.throws(() => checkedTeams([{ team: "acme/qa", roles: ["root"] }]), /not a role/);
    assert.throws(() => checkedTeams([{ team: "acme/qa", roles: ["auditor"] }, { team: "ACME/qa", roles: ["auditor"] }]), /mapped twice/);
    assert.doesNotThrow(() => checkedMembers([], "github", [{ team: "acme/platform", roles: ["admin", "engineering_lead"] }]), "an Admin from a team is enough");
    assert.doesNotThrow(() => checkedMembers([], "github", []), "nothing mapped: the owners are the first admins");
    assert.throws(() => checkedMembers([], "github", [{ team: "acme/qa", roles: ["qa"] }]), (e: unknown) => e instanceof PeopleError && e.failure_mode === "people.last_admin");
    assert.throws(() => checkedMembers([{ id: "not a login", roles: ["admin", "engineering_lead"] }], "github"), /not a GitHub login/);
    const yaml = withMembers("floor:\n  identity:\n    provider: github\n", [{ id: "octo", roles: ["auditor"] }], [{ team: "acme/platform", roles: ["admin", "engineering_lead"] }]);
    assert.match(yaml, /source: git_host_teams\n\s+teams:\n\s+- team: acme\/platform\n\s+roles:\n\s+- admin\n\s+- engineering_lead\n\s+static:\n\s+- id: octo/);
  });
});
