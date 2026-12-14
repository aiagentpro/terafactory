// sign in with Google Workspace, Microsoft Entra ID or Okta, with
// roles from identity-provider groups. Presets set the issuer and scopes;
// groups map to roles (and to one project) like GitHub teams; roles are
// recomputed at each sign-in and each re-check, so someone removed from a
// group or disabled at the provider loses access at their next request after
// it; GitHub and an OIDC provider sign in side by side, the same person
// linked by verified email; every refusal is a denial with its reason.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { FloorAuth, FloorAuthError, GITHUB_RECHECK_MS, parseIdentityConfig, type IdentityConfig } from "../../cli/src/floor/auth.ts";
import { oidcMember, OidcPersonError, presetIssuer, readOidcPerson, type OidcPerson } from "../../cli/src/floor/oidc-person.ts";
import type { GithubFetch } from "../../cli/src/floor/github-auth.ts";
import { createFloorServer } from "../../cli/src/floor/server.ts";
import { checkedGroups, nextMembership, PeopleError } from "../../cli/src/services/people.ts";
import { startFakeOidc } from "./fake-oidc.ts";
import { raw } from "./helpers.ts";

const SECRET_ENV = "TERA_TEST_OIDC_SECRET";
const GITHUB = { client_id: "Iv1.test", client_secret_env: "TERA_TEST_GH_SECRET", organizations: ["acme"] };
const oidcCfg = (issuer: string, extra: Partial<NonNullable<IdentityConfig["oidc"]>> = {}) => ({ issuer, client_id: "floor-client", client_secret_env: SECRET_ENV, ...extra });
const GROUPS = [{ group: "eng@acme.test", roles: ["engineer" as const] }, { group: "floor-admins@acme.test", roles: ["admin" as const, "engineering_lead" as const] }, { group: "po@acme.test", roles: ["product_owner" as const], project: "web" }];
const person = (over: Partial<OidcPerson> = {}): OidcPerson => ({ sub: "s-1", email: "ana@acme.test", groups: ["eng@acme.test"], ...over });

describe("identity-provider presets and groups: configuration", () => {
  it("makes each preset's issuer from a few answers, refusing what discovery could not match", () => {
    assert.equal(presetIssuer("google", {}), "https://accounts.google.com");
    assert.equal(presetIssuer("entra", { tenant: "6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c" }), "https://login.microsoftonline.com/6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c/v2.0");
    assert.throws(() => presetIssuer("entra", { tenant: "acme.onmicrosoft.com" }), OidcPersonError, "a domain: discovery names the issuer by tenant id");
    assert.equal(presetIssuer("okta", { domain: "acme.okta.com" }), "https://acme.okta.com");
    assert.equal(presetIssuer("okta", { domain: "acme.okta.com", auth_server: "default" }), "https://acme.okta.com/oauth2/default");
    assert.throws(() => presetIssuer("okta", { domain: "https://acme.okta.com" }), OidcPersonError);
  });

  it("checks groups, a second provider and their blocks", () => {
    assert.doesNotThrow(() => parseIdentityConfig({ provider: "oidc", oidc: oidcCfg("https://accounts.google.com", { preset: "google", email_domains: ["acme.test"] }), membership: { source: "idp_groups", groups: GROUPS } }));
    assert.throws(() => parseIdentityConfig({ provider: "github", github: GITHUB, membership: { source: "idp_groups", groups: GROUPS } }), (e: unknown) => e instanceof FloorAuthError && /needs an OIDC provider/.test(e.message));
    assert.throws(() => parseIdentityConfig({ provider: "github", github: GITHUB, additional_provider: "oidc" }), /needs floor\.identity\.oidc/);
    assert.throws(() => parseIdentityConfig({ provider: "github", github: GITHUB, additional_provider: "github" }), /GitHub beside an OIDC provider/);
    assert.throws(() => parseIdentityConfig({ provider: "local", additional_provider: "oidc", oidc: oidcCfg("https://idp.test") }), /GitHub beside an OIDC provider/);
    assert.throws(() => parseIdentityConfig({ provider: "oidc", oidc: oidcCfg("https://idp.test", { email_domains: ["Not A Domain"] }) }), FloorAuthError);
    const both = parseIdentityConfig({ provider: "github", github: GITHUB, additional_provider: "oidc", oidc: oidcCfg("https://idp.test", { preset: "okta" }), membership: { source: "git_host_teams", teams: [{ team: "acme/platform", roles: ["admin"] }], groups: GROUPS } });
    assert.equal(both.additional_provider, "oidc");
  });

  it("lets an Admin map groups on Access & roles, refusing a bad mapping, groups without OIDC, or no Admin anywhere", () => {
    assert.deepEqual(checkedGroups([{ group: " eng@acme.test ", roles: ["engineer"], project: "web" }]), [{ group: "eng@acme.test", roles: ["engineer"], project: "web" }]);
    assert.throws(() => checkedGroups([{ group: "a\nb", roles: ["engineer"] }]), PeopleError);
    assert.throws(() => checkedGroups([{ group: "eng", roles: ["engineer"] }, { group: "ENG", roles: ["qa"] }]), /mapped twice/);
    assert.throws(() => checkedGroups([{ group: "eng", roles: [] }]), /at least one role/);
    const oidc: IdentityConfig = { provider: "oidc", oidc: oidcCfg("https://idp.test", { preset: "entra" }) };
    const saved = nextMembership(oidc, [], { groups: GROUPS });
    assert.equal(saved.membership.source, "idp_groups");
    assert.deepEqual(saved.changed, ["mapped group eng@acme.test (engineer)", "mapped group floor-admins@acme.test (admin, engineering_lead)", "mapped group po@acme.test (product_owner)"]);
    assert.throws(() => nextMembership({ provider: "github", github: GITHUB }, [], { groups: GROUPS }), /need sign-in through Google, Microsoft, Okta/);
    assert.throws(() => nextMembership(oidc, [], { groups: [{ group: "eng", roles: ["engineer"] }] }), (e: unknown) => e instanceof PeopleError && e.failure_mode === "people.last_admin");
    const linked: IdentityConfig = { provider: "github", github: GITHUB, additional_provider: "oidc", oidc: oidcCfg("https://idp.test") };
    assert.throws(() => nextMembership(linked, [{ id: "octo", roles: ["admin"] }]), /not an email/, "with two sign-ins a person is their email");
  });
});

describe("identity-provider groups: who signs in, with which roles", () => {
  const identity: IdentityConfig = { provider: "oidc", oidc: oidcCfg("https://idp.test", { email_domains: ["acme.test"] }), membership: { source: "idp_groups", groups: GROUPS, static: [{ id: "auditor@acme.test", roles: ["auditor"] }] } };

  it("gives the union of a person's mapped groups, a project row only on that project", () => {
    assert.deepEqual(oidcMember(person({ groups: ["eng@acme.test", "po@acme.test"] }), identity), { id: "ana@acme.test", roles: ["engineer"], aliases: ["ana@acme.test"] });
    assert.deepEqual((oidcMember(person({ groups: ["eng@acme.test", "po@acme.test"] }), identity, "web") as unknown as { roles: string[] }).roles, ["engineer", "product_owner"]);
    assert.deepEqual((oidcMember(person({ email: "auditor@acme.test", groups: [] }), identity) as unknown as { roles: string[] }).roles, ["auditor"], "a listed person needs no group");
  });

  it("refuses an email outside the domains, a person in no mapped group, and one with no verified email under a domain rule", () => {
    assert.match((oidcMember(person({ email: "ana@other.test" }), identity) as { refused: string }).refused, /not in acme\.test/);
    assert.match((oidcMember(person({ groups: ["sales@acme.test"] }), identity) as { refused: string }).refused, /in no group this floor maps/);
    assert.ok("refused" in oidcMember({ sub: "s-1", groups: ["eng@acme.test"] }, identity));
  });

  it("reads Entra ID's and Okta's groups from the claim, refusing Entra's overage; Google's from Cloud Identity", async () => {
    const noFetch: GithubFetch = async () => { throw new Error("no call expected"); };
    const entra = await readOidcPerson(oidcCfg("https://idp.test", { preset: "entra" }), { sub: "s", email: "Ana@Acme.test", email_verified: true, groups: ["9F2E-OBJECT-ID", 7] }, "at", noFetch);
    assert.deepEqual(entra, { sub: "s", email: "ana@acme.test", groups: ["9f2e-object-id"] });
    await assert.rejects(readOidcPerson(oidcCfg("https://idp.test", { preset: "entra" }), { sub: "s", _claim_names: { groups: "src1" } }, "at", noFetch), /more groups than Microsoft puts in a sign-in/);
    const okta = await readOidcPerson(oidcCfg("https://idp.test", { preset: "okta", groups_claim: "roles" }), { sub: "s", roles: ["Floor Admins"] }, "at", noFetch);
    assert.deepEqual(okta.groups, ["floor admins"]);
    const calls: string[] = [];
    const google = (status: number): GithubFetch => async (url, init) => {
      calls.push(`${init.headers["authorization"]} ${url}`);
      return { status, json: async () => ({ memberships: [{ groupKey: { id: "Eng@Acme.test" } }] }) };
    };
    const g = await readOidcPerson(oidcCfg("https://accounts.google.com", { preset: "google" }), { sub: "s", email: "ana@acme.test", email_verified: true }, "ya29.TESTONLY", google(200));
    assert.deepEqual(g.groups, ["eng@acme.test"]);
    assert.match(calls[0]!, /^Bearer ya29\.TESTONLY https:\/\/cloudidentity\.googleapis\.com\/v1\/groups\/-\/memberships:searchTransitiveGroups\?query=/);
    await assert.rejects(readOidcPerson(oidcCfg("https://accounts.google.com", { preset: "google" }), { sub: "s", email: "ana@acme.test", email_verified: true }, "t", google(403)), OidcPersonError, "refused: the person is signed out");
    await assert.rejects(readOidcPerson(oidcCfg("https://accounts.google.com", { preset: "google" }), { sub: "s", email: "ana@acme.test", email_verified: true }, "t", google(503)), (e: unknown) => !(e instanceof OidcPersonError), "unreachable: the last answer stands");
  });
});

describe("identity-provider groups over HTTP", () => {
  async function floorWith(identity: IdentityConfig, fetcher?: GithubFetch) {
    const root = mkdtempSync(join(tmpdir(), "tera-idp-floor-"));
    let now = Date.parse("2026-10-06T10:00:00Z");
    let port = 0;
    let membership: IdentityConfig["membership"] = identity.membership;
    const auth = new FloorAuth({
      identity, publicUrl: () => `http://127.0.0.1:${port}`, secure: false, env: { [SECRET_ENV]: "s3cret", TERA_TEST_GH_SECRET: "stub" }, now: () => now,
      membership: () => membership ?? null, ...(fetcher ? { fetch: fetcher } : {}),
    });
    const server = createFloorServer({ consumerRoot: root, auth });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    return {
      port, auth,
      tick: (ms: number) => { now += ms; },
      setMembership: (m: IdentityConfig["membership"]) => { membership = m; },
      me: async (cookie: string) => raw(port, "/api/me", { headers: { cookie } }),
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  /** Follows a sign-in start through the provider and back. */
  async function viaProvider(port: number, start: string): Promise<{ status: number; cookie: string; body: string }> {
    const first = await raw(port, start);
    const authorize = new URL(String(first.headers.location));
    const bounce = await fetch(authorize, { redirect: "manual" });
    const callback = new URL(String(bounce.headers.get("location")));
    const back = await raw(port, callback.pathname + callback.search);
    return { status: back.status, cookie: String(back.headers["set-cookie"] ?? "").split(";")[0] ?? "", body: back.body };
  }

  it("takes roles from groups at sign-in, follows a mapping change at once, and signs out someone removed or disabled after the re-check", async () => {
    const idp = await startFakeOidc("floor-client", "s3cret");
    const f = await floorWith({ provider: "oidc", oidc: oidcCfg(idp.issuer, { preset: "okta", email_domains: ["acme.test"] }), membership: { source: "idp_groups", groups: GROUPS } });
    try {
      idp.claims = { email: "ana@acme.test", email_verified: true, groups: ["eng@acme.test"] };
      const start = await raw(f.port, "/auth/login");
      assert.match(new URL(String(start.headers.location)).searchParams.get("scope")!, /groups offline_access/, "Okta's preset asks for groups and a refresh token");
      const signed = await viaProvider(f.port, "/auth/login");
      assert.equal(signed.status, 303, signed.body);
      const me = JSON.parse((await f.me(signed.cookie)).body);
      assert.deepEqual([me.id, me.roles, me.provider], ["ana@acme.test", ["engineer"], "oidc"]);

      f.setMembership({ source: "idp_groups", groups: [...GROUPS, { group: "eng@acme.test", roles: ["reviewer"] }].filter((g, i) => i !== 0) });
      assert.deepEqual(JSON.parse((await f.me(signed.cookie)).body).roles, ["reviewer"], "a mapping changed on Access & roles applies at the next request");

      idp.claims = { ...idp.claims, groups: [] };
      assert.equal((await f.me(signed.cookie)).status, 200, "until the re-check, the groups last read stand");
      f.tick(GITHUB_RECHECK_MS);
      assert.equal((await f.me(signed.cookie)).status, 401, "removed from the group: out at the first request after the re-check");
      assert.ok(idp.refreshes >= 1);

      idp.claims = { email: "ana@acme.test", email_verified: true, groups: ["eng@acme.test"] };
      const again = await viaProvider(f.port, "/auth/login");
      idp.revoked = true;
      f.tick(GITHUB_RECHECK_MS);
      assert.equal((await f.me(again.cookie)).status, 401, "disabled at the provider: the refresh is refused and the session ends");

      idp.revoked = false;
      idp.claims = { email: "eve@acme.test", email_verified: true, groups: ["sales@acme.test"] };
      const denied = await viaProvider(f.port, "/auth/login");
      assert.equal(denied.status, 401);
      assert.match(JSON.parse(denied.body).detail, /in no group this floor maps/);
      idp.claims = { email: "ana@gmail.test", email_verified: true, groups: ["eng@acme.test"] };
      assert.match(JSON.parse((await viaProvider(f.port, "/auth/login")).body).detail, /not in acme\.test/);
    } finally {
      await f.close();
      await idp.close();
    }
  });

  it("keeps the last groups when the provider cannot be reached at the re-check", async () => {
    const idp = await startFakeOidc("floor-client", "s3cret");
    const f = await floorWith({ provider: "oidc", oidc: oidcCfg(idp.issuer, { preset: "entra" }), membership: { source: "idp_groups", groups: GROUPS } });
    try {
      idp.claims = { email: "ana@acme.test", email_verified: true, groups: ["floor-admins@acme.test"] };
      const signed = await viaProvider(f.port, "/auth/login");
      await f.auth.revalidate({ headers: { cookie: signed.cookie } } as never);
      await idp.close();
      f.tick(GITHUB_RECHECK_MS);
      assert.deepEqual(JSON.parse((await f.me(signed.cookie)).body).roles, ["admin", "engineering_lead"]);
    } finally {
      await f.close();
    }
  });

  it("offers GitHub and the identity provider side by side, the same person linked by verified email", async () => {
    const idp = await startFakeOidc("floor-client", "s3cret");
    const github: GithubFetch = async (url, init) => {
      const json = (status: number, body: unknown) => ({ status, json: async () => body });
      if (url.endsWith("/login/oauth/access_token")) return json(200, { access_token: "gho_TESTONLY_person" });
      if (init.headers["authorization"] !== "Bearer gho_TESTONLY_person") return json(401, {});
      if (url.endsWith("/user")) return json(200, { login: "ana-gh" });
      if (url.endsWith("/user/emails")) return json(200, [{ email: "ana@home.test", verified: true, primary: true }, { email: "Ana@Acme.test", verified: true }]);
      if (/\/user\/memberships\/orgs\/acme$/.test(url)) return json(200, { state: "active", role: "member" });
      if (url.includes("/user/teams")) return json(200, [{ slug: "platform", organization: { login: "acme" } }]);
      return json(404, {});
    };
    const f = await floorWith({
      provider: "github", github: GITHUB, additional_provider: "oidc", oidc: oidcCfg(idp.issuer, { preset: "entra", email_domains: ["acme.test"] }),
      membership: { source: "git_host_teams", teams: [{ team: "acme/platform", roles: ["engineer"] }], groups: [{ group: "po-group", roles: ["product_owner"] }], static: [{ id: "ana@acme.test", roles: ["admin"], aliases: ["ana"] }] },
    }, github);
    try {
      const chooser = await raw(f.port, "/auth/login");
      assert.equal(chooser.status, 200);
      assert.match(chooser.body, /href="\/auth\/login\/oidc">Sign in with Microsoft</);
      assert.match(chooser.body, /href="\/auth\/login\/github">Sign in with GitHub</);

      idp.claims = { email: "ana@acme.test", email_verified: true, groups: ["po-group"] };
      const viaOidc = await viaProvider(f.port, "/auth/login/oidc");
      assert.equal(viaOidc.status, 303, viaOidc.body);
      const oidcMe = JSON.parse((await f.me(viaOidc.cookie)).body);

      const gh = await raw(f.port, "/auth/login/github");
      const st = new URL(String(gh.headers.location)).searchParams.get("state")!;
      const back = await raw(f.port, `/auth/callback?code=c&state=${st}`);
      assert.equal(back.status, 303, back.body);
      const ghMe = JSON.parse((await f.me(String(back.headers["set-cookie"]).split(";")[0]!)).body);

      assert.equal(oidcMe.id, "ana@acme.test");
      assert.equal(ghMe.id, "ana@acme.test", "the verified email in the company's domain, not the GitHub login or primary email");
      assert.deepEqual(oidcMe.roles, ["admin", "product_owner"], "their own row and their group");
      assert.deepEqual(ghMe.roles, ["admin", "engineer"], "their own row and their team");
      assert.deepEqual([oidcMe.provider, ghMe.provider], ["oidc", "github"]);
    } finally {
      await f.close();
      await idp.close();
    }
  });
});
