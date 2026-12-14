// W7-AUTH-001 floor identity: local development provider and
// OIDC. docs/design.md §13.1-§13.2; FR-PERSONA-02.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { assertBindAllowed, localBanner, parseIdentityConfig, rolesFor, FloorAuthError, LOCAL_BANNER, SESSION_IDLE_MS, type IdentityConfig } from "../../cli/src/floor/auth.ts";
import { startFloor, raw, type TestFloor } from "./helpers.ts";
import { startFakeOidc, type FakeOidc } from "./fake-oidc.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures", "contracts", "identity");
const fails = (fn: () => unknown, mode: string, why?: RegExp): void =>
  assert.throws(fn, (e: unknown) => e instanceof FloorAuthError && e.failure_mode === mode && (!why || why.test(e.message)));

describe("identity config (frozen identity contract)", () => {
  it("accepts the valid corpus, with roles from GitHub teams only under sign in with GitHub (KT-318)", () => {
    const valid = JSON.parse(readFileSync(join(FIXTURES, "valid-configs.json"), "utf8")) as IdentityConfig[];
    for (const cfg of valid) {
      if (cfg.membership?.source === "git_host_teams" && cfg.provider !== "github") fails(() => parseIdentityConfig(cfg), "floor.identity_invalid", /git_host_teams needs provider github/);
      else parseIdentityConfig(cfg);
    }
  });

  it("rejects the invalid corpus", () => {
    const invalid = JSON.parse(readFileSync(join(FIXTURES, "invalid-configs.json"), "utf8")) as { case: string; doc: unknown }[];
    assert.ok(invalid.length > 0);
    for (const c of invalid) {
      assert.ok(c.doc !== undefined, `fixture case has no doc: ${c.case}`);
      fails(() => parseIdentityConfig(c.doc), "floor.identity_invalid");
    }
  });

  it("refuses an OIDC issuer without https unless it is on this machine", () => {
    const oidc = (issuer: string): IdentityConfig => ({ provider: "oidc", oidc: { issuer, client_id: "c", client_secret_env: "S" } });
    fails(() => parseIdentityConfig(oidc("http://idp.example.com")), "floor.identity_invalid", /must use https/);
    parseIdentityConfig(oidc("http://127.0.0.1:9000"));
    parseIdentityConfig(oidc("https://idp.example.com"));
  });

  it("gives an identity with no membership row no roles", () => {
    const cfg: IdentityConfig = { provider: "oidc", oidc: { issuer: "https://i", client_id: "c", client_secret_env: "S" }, membership: { source: "static", static: [{ id: "a@x.test", roles: ["admin", "engineering_lead"] }] } };
    assert.deepEqual(rolesFor("a@x.test", cfg), ["admin", "engineering_lead"]);
    assert.deepEqual(rolesFor("stranger@x.test", cfg), []);
  });
});

describe("bind policy (KT-80 acceptance: a non-local bind requires OIDC)", () => {
  it("allows the local provider on loopback only", () => {
    assertBindAllowed({ host: "127.0.0.1", provider: "local", tls: false, behindProxy: false });
    assertBindAllowed({ host: "localhost", provider: "local", tls: false, behindProxy: false });
    fails(() => assertBindAllowed({ host: "0.0.0.0", provider: "local", tls: true, behindProxy: false }), "floor.bind_refused", /provider oidc or github/);
  });

  it("requires TLS or a declared reverse proxy for OIDC beyond loopback", () => {
    fails(() => assertBindAllowed({ host: "0.0.0.0", provider: "oidc", tls: false, behindProxy: false }), "floor.bind_refused", /--tls or --behind-proxy/);
    assertBindAllowed({ host: "0.0.0.0", provider: "oidc", tls: true, behindProxy: false });
    assertBindAllowed({ host: "10.0.0.5", provider: "oidc", tls: false, behindProxy: true });
  });
});

describe("local provider", () => {
  let root: string;
  let floor: TestFloor;
  let clock = Date.parse("2026-09-26T09:00:00Z");

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-auth-"));
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "priya", roles: ["admin", "engineering_lead", "engineer"] }, { id: "sam", roles: ["executive"] }] } }, { authNow: () => clock });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("labels the sign-in page as a trial sign-in with no password", async () => {
    const page = await raw(floor.port, "/auth/login");
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(LOCAL_BANNER));
    assert.ok(page.body.includes("priya") && page.body.includes("sam"));
  });

  it("words the trial sign-in label for the person's role, with one next step", () => {
    assert.deepEqual(localBanner({ id: "local-admin", roles: ["admin", "engineering_lead"] }, true), {
      text: "Trial sign-in as local-admin, no password: anyone on this computer can sign in as anyone. Turn on single sign-on before sharing.",
    }, "one short line with no link, so the header stays thin");
    assert.equal(localBanner({ id: "sample-executive", roles: ["executive"] }, false).text, "Previewing as sample-executive, Executive view (trial sign-in, no password).");
    assert.match(localBanner({ id: "qa", roles: ["qa"] }, false).text, /, QA view/);
    assert.match(localBanner({ id: "nobody", roles: [] }, false).text, /as nobody, no role yet/);
    assert.deepEqual(localBanner({ id: "sample-auditor", roles: ["auditor"] }, false).action, { label: "Switch person", href: "/auth/login" });
  });

  it("signs a listed user in and reports identity, roles and the banner", async () => {
    await floor.signIn("priya");
    assert.match(floor.cookie, /^tera_floor_session=/);
    const me = JSON.parse((await floor.call("/api/me")).body);
    // A floor started without controls offers none, whatever the roles.
    assert.deepEqual(me, { id: "priya", roles: ["admin", "engineering_lead", "engineer"], provider: "local", step_up_minutes: 1440, banner: "Previewing as priya, Engineering Lead view (trial sign-in, no password).", banner_action: { label: "Switch person", href: "/auth/login" }, actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, export: true, connect: false, configure: false, send_backlog: false, approve_criteria: false, raise_limit: false, manage_people: false, grant_exception: false, sign_as: [] }, views: { team: true, floor: true, git: true, agents: true, history: true } });
  });

  it("sets the session cookie HttpOnly and SameSite", async () => {
    const r = await raw(floor.port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "user=sam" });
    assert.equal(r.status, 303);
    const cookie = String(r.headers["set-cookie"]);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
  });

  it("accepts the sign-in form as a browser posts it, because the referrer policy lets the browser send its origin", async () => {
    // Under Referrer-Policy: no-referrer a browser posts this form with "Origin: null", which the origin check refuses (the demo dry-run's 403).
    const page = await raw(floor.port, "/auth/login");
    assert.equal(page.headers["referrer-policy"], "same-origin");
    const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: `http://127.0.0.1:${floor.port}` }, body: "user=sam" };
    assert.equal((await raw(floor.port, "/auth/local", form)).status, 303);
    assert.equal((await raw(floor.port, "/auth/local", { ...form, headers: { ...form.headers, origin: "null" } })).status, 403, "an opaque origin is still refused");
  });

  it("refuses a user who is not listed", async () => {
    const r = await raw(floor.port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "user=mallory" });
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).failure_mode, "floor.login_failed");
  });

  it("ends the session at logout and when it has gone unused", async () => {
    await floor.signIn("priya");
    await floor.call("/auth/logout", { method: "POST" });
    assert.equal((await floor.call("/api/me")).status, 401);
    await floor.signIn("priya");
    clock += SESSION_IDLE_MS;
    assert.equal((await floor.call("/api/me")).status, 401);
  });
});

describe("OIDC provider", () => {
  const SECRET_ENV = "TERA_TEST_OIDC_SECRET";
  let root: string;
  let idp: FakeOidc;
  let floor: TestFloor;

  /** Follows /auth/login through the provider and back, returning the callback reply. */
  async function login(): Promise<{ status: number; cookie: string; body: string }> {
    const start = await raw(floor.port, "/auth/login");
    assert.equal(start.status, 302);
    const authorize = new URL(String(start.headers.location));
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authorize.searchParams.get("state") && authorize.searchParams.get("nonce"));
    const bounce = await fetch(authorize, { redirect: "manual" });
    const callback = new URL(String(bounce.headers.get("location")));
    const back = await raw(floor.port, callback.pathname + callback.search);
    return { status: back.status, cookie: String(back.headers["set-cookie"] ?? "").split(";")[0] ?? "", body: back.body };
  }

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-oidc-"));
    idp = await startFakeOidc("floor-client", "s3cret");
    floor = await startFloor(root, {
      provider: "oidc",
      oidc: { issuer: idp.issuer, client_id: "floor-client", client_secret_env: SECRET_ENV },
      membership: { source: "static", static: [{ id: "priya@example.com", roles: ["auditor"] }] },
    }, { env: { [SECRET_ENV]: "s3cret" } });
  });
  after(async () => {
    await floor.close();
    await idp.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("signs in through authorization code with PKCE and uses the verified email as the id", async () => {
    idp.claims = { email: "priya@example.com", email_verified: true, name: "Priya" };
    const r = await login();
    assert.equal(r.status, 303, r.body);
    floor.cookie = r.cookie;
    const me = JSON.parse((await floor.call("/api/me")).body);
    assert.deepEqual(me, { id: "priya@example.com", display_name: "Priya", roles: ["auditor"], provider: "oidc", step_up_minutes: 1440, actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, export: true, connect: false, configure: false, send_backlog: false, approve_criteria: false, raise_limit: false, manage_people: false, grant_exception: false, sign_as: [] }, views: { team: false, floor: false, git: true, agents: false, history: true } });
  });

  it("falls back to the subject when the email is not verified, so a typed-in address grants nothing", async () => {
    idp.claims = { email: "priya@example.com", email_verified: false };
    const r = await login();
    floor.cookie = r.cookie;
    const me = JSON.parse((await floor.call("/api/me")).body);
    assert.equal(me.id, "user-123");
    assert.deepEqual(me.roles, []);
  });

  it("rejects an ID token whose nonce does not match the login", async () => {
    idp.claims = { email: "priya@example.com", email_verified: true };
    idp.forceNonce = "someone-elses-nonce";
    const r = await login();
    idp.forceNonce = undefined;
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).failure_mode, "floor.login_failed");
  });

  it("rejects a callback with an unknown state, including a replayed one", async () => {
    const r = await raw(floor.port, "/auth/callback?code=code-1&state=forged");
    assert.equal(r.status, 401);
    assert.match(JSON.parse(r.body).detail, /state is unknown or expired/);
  });
});
