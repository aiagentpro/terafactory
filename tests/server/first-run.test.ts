// a Team Server's guided first run. A fresh server's first person
// signs in with a one-time setup code from its log, as the first Admin; from
// the browser they set up sign in with GitHub and the GitHub App, each
// checked or tested before it is kept, with the secrets sealed on the volume
// and only named in server.yaml; the checklist says what is left; and a
// project set up from its setup screen gets its floor and its line.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { FloorAuth, assertBindAllowed } from "../../cli/src/floor/auth.ts";
import { createHub, type HubProject } from "../../cli/src/server/hub.ts";
import { FirstRunError, issueSetupCode, loadServerSecrets, retireSetupCode, saveGithubApp, saveGithubSignIn, saveOidcSignIn, setupCodeValid } from "../../cli/src/server/first-run.ts";
import { onboarding, routeServerSetup } from "../../cli/src/server/setup-routes.ts";
import { readServerConfig, serverConfigPath } from "../../cli/src/server/server-config.ts";
import { runServer, type ProjectFloorContext, type ServerDeps } from "../../cli/src/cli/server.ts";
import { raw } from "../floor/helpers.ts";

const NOW = new Date("2026-10-06T09:00:00Z");
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${"QUJD".repeat(40)}\n-----END RSA PRIVATE KEY-----`;

function tmp(): { dir: string; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-first-run-"));
  return { dir, env: { HOME: join(dir, "home"), TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("a Team Server's first run: its pieces", () => {
  it("takes a setup code once issued, typed with or without dashes, until it expires or sign-in is set up", () => {
    const t = tmp();
    try {
      const code = issueSetupCode(t.dir, NOW);
      assert.match(code, /^[0-9a-f]{10}-[0-9a-f]{10}-[0-9a-f]{10}$/);
      assert.equal(readFileSync(join(t.dir, "setup-code.json"), "utf8").includes(code), false, "the code itself is never kept");
      assert.equal(setupCodeValid(t.dir, code, NOW), true);
      assert.equal(setupCodeValid(t.dir, ` ${code.replace(/-/g, "").toUpperCase()} `, NOW), true);
      assert.equal(setupCodeValid(t.dir, "0".repeat(30), NOW), false);
      assert.equal(setupCodeValid(t.dir, code, new Date(NOW.getTime() + 25 * 3_600_000)), false, "a day at most");
      retireSetupCode(t.dir);
      assert.equal(setupCodeValid(t.dir, code, NOW), false);
      assert.doesNotThrow(() => assertBindAllowed({ host: "0.0.0.0", provider: "local", tls: false, behindProxy: true, setupCode: true }));
      assert.throws(() => assertBindAllowed({ host: "0.0.0.0", provider: "local", tls: false, behindProxy: false, setupCode: true }), /oidc or github/, "only behind the TLS proxy");
    } finally {
      t.cleanup();
    }
  });

  it("seals sign-in's secret, names it in the identity only, and refuses what sign-in cannot use", () => {
    const t = tmp();
    try {
      assert.throws(() => saveGithubSignIn(t.dir, { client_id: "Iv1.abc", client_secret: "s", organizations: "" }, t.env), FirstRunError);
      assert.throws(() => saveGithubSignIn(t.dir, { client_id: "", client_secret: "s", organizations: "acme" }, t.env), FirstRunError);
      assert.throws(() => saveGithubSignIn(t.dir, { client_id: "Iv1.abc", client_secret: "s", organizations: "not an org!" }, t.env), (e: unknown) => e instanceof FirstRunError && e.failure_mode === "first_run.invalid");
      const identity = saveGithubSignIn(t.dir, { client_id: "Iv1.abc", client_secret: "oauth-secret-TESTONLY", organizations: "acme, acme-labs" }, t.env);
      assert.deepEqual(identity.github, { client_id: "Iv1.abc", client_secret_env: "TERA_GITHUB_OAUTH_SECRET", organizations: ["acme", "acme-labs"] });
      assert.deepEqual(identity.membership, { source: "git_host_teams", teams: [] });
      assert.equal(t.env["TERA_GITHUB_OAUTH_SECRET"], "oauth-secret-TESTONLY");
      assert.doesNotMatch(readFileSync(join(t.dir, "server-secrets.enc"), "utf8"), /oauth-secret/, "sealed");
      const restarted: NodeJS.ProcessEnv = { TERA_CREDENTIALS_KEY: t.env["TERA_CREDENTIALS_KEY"] };
      assert.deepEqual(loadServerSecrets(t.dir, restarted), ["TERA_GITHUB_OAUTH_SECRET"]);
      assert.equal(restarted["TERA_GITHUB_OAUTH_SECRET"], "oauth-secret-TESTONLY");
      const fromCompose: NodeJS.ProcessEnv = { TERA_CREDENTIALS_KEY: t.env["TERA_CREDENTIALS_KEY"], TERA_GITHUB_OAUTH_SECRET: "from-compose" };
      assert.deepEqual(loadServerSecrets(t.dir, fromCompose), [], "a variable the compose file sets wins");
      assert.equal(fromCompose["TERA_GITHUB_OAUTH_SECRET"], "from-compose");
    } finally {
      t.cleanup();
    }
  });

  it("sets up Google, Microsoft or Okta from a preset, the person setting it up its first Admin, or beside GitHub (KT-322)", async () => {
    const t = tmp();
    const found: string[] = [];
    const discover = async (issuer: string) => { found.push(issuer); };
    try {
      const google = { preset: "google", client_id: "123.apps.googleusercontent.com", client_secret: "GOCSPX-TESTONLY", email_domains: "acme.test", admin_email: "Ana@acme.test" };
      await assert.rejects(saveOidcSignIn(t.dir, { ...google, email_domains: "" }, t.env, undefined, discover), /Google Workspace domain/);
      await assert.rejects(saveOidcSignIn(t.dir, { ...google, admin_email: "ana@gmail.test" }, t.env, undefined, discover), /not in acme\.test/);
      await assert.rejects(saveOidcSignIn(t.dir, { ...google, admin_email: "" }, t.env, undefined, discover), /first Admin/);
      await assert.rejects(saveOidcSignIn(t.dir, { ...google, preset: "azure" }, t.env, undefined, discover), /google, entra or okta/);
      await assert.rejects(saveOidcSignIn(t.dir, google, t.env, undefined, async () => { throw new Error("fetch failed"); }), (e: unknown) => e instanceof FirstRunError && e.failure_mode === "first_run.test_failed");
      assert.equal(existsSync(join(t.dir, "server-secrets.enc")), false, "nothing kept when discovery fails");
      const g = await saveOidcSignIn(t.dir, google, t.env, undefined, discover);
      assert.deepEqual(g.oidc, { issuer: "https://accounts.google.com", client_id: "123.apps.googleusercontent.com", client_secret_env: "TERA_OIDC_CLIENT_SECRET", preset: "google", email_domains: ["acme.test"] });
      assert.deepEqual(g.membership, { source: "idp_groups", groups: [], static: [{ id: "ana@acme.test", roles: ["admin", "engineering_lead"] }] });
      assert.deepEqual(found, ["https://accounts.google.com"]);
      assert.equal(t.env["TERA_OIDC_CLIENT_SECRET"], "GOCSPX-TESTONLY");

      const entra = await saveOidcSignIn(t.dir, { preset: "entra", tenant: "6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c", client_id: "app-id", client_secret: "s", admin_email: "ana@acme.test" }, t.env, g, discover);
      assert.equal(entra.oidc?.issuer, "https://login.microsoftonline.com/6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c/v2.0");
      assert.deepEqual(entra.membership?.static, [{ id: "ana@acme.test", roles: ["admin", "engineering_lead"] }], "the Admin is listed once");

      const github = saveGithubSignIn(t.dir, { client_id: "Iv1.abc", client_secret: "s", organizations: "acme" }, t.env);
      const both = await saveOidcSignIn(t.dir, { preset: "okta", domain: "acme.okta.com", client_id: "0oa1", client_secret: "s", keep_current: true }, t.env, github, discover);
      assert.deepEqual([both.provider, both.additional_provider, both.oidc?.issuer, both.membership?.source], ["github", "oidc", "https://acme.okta.com", "git_host_teams"]);
      const back = saveGithubSignIn(t.dir, { client_id: "Iv1.abc", client_secret: "s", organizations: "acme", keep_current: true }, t.env, entra);
      assert.deepEqual([back.provider, back.additional_provider, back.membership?.source], ["oidc", "github", "idp_groups"]);
    } finally {
      t.cleanup();
    }
  });

  it("keeps a GitHub App only once GitHub takes it, and nothing when GitHub refuses", async () => {
    const t = tmp();
    try {
      const input = { app_id: "123", installation_id: "456", private_key: PEM };
      await assert.rejects(saveGithubApp(t.dir, { ...input, app_id: "abc" }, t.env, async () => ({})), FirstRunError);
      await assert.rejects(saveGithubApp(t.dir, { ...input, private_key: "not a key" }, t.env, async () => ({})), FirstRunError);
      await assert.rejects(saveGithubApp(t.dir, input, t.env, async () => { throw new Error("401 bad credentials"); }), (e: unknown) => e instanceof FirstRunError && e.failure_mode === "first_run.test_failed" && /401/.test(e.message));
      assert.equal(existsSync(join(t.dir, "server-secrets.enc")), false, "nothing kept after a refusal");
      assert.equal(t.env["GITHUB_APP_ID"], undefined);
      let tested: NodeJS.ProcessEnv | undefined;
      const saved = await saveGithubApp(t.dir, input, { ...t.env, GITHUB_APP_PRIVATE_KEY_PATH: "/old.pem" }, async (env) => { tested = env; return { account: "acme" }; });
      assert.deepEqual(saved, { account: "acme" });
      assert.equal(tested?.["GITHUB_APP_ID"], "123");
      assert.equal(tested?.["GITHUB_APP_PRIVATE_KEY_PATH"], "", "the entered key is tested, not an older key file");
      const restarted: NodeJS.ProcessEnv = { TERA_CREDENTIALS_KEY: t.env["TERA_CREDENTIALS_KEY"] };
      assert.deepEqual(loadServerSecrets(t.dir, restarted), ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY"]);
    } finally {
      t.cleanup();
    }
  });
});

describe("a Team Server's first run: over HTTP", () => {
  async function start(t: ReturnType<typeof tmp>, projects: HubProject[] = [], roots: { name: string; root: string }[] = []) {
    const identity = { provider: "local" as const, membership: { source: "static" as const, static: [{ id: "local-admin", roles: ["admin" as const, "engineering_lead" as const] }, { id: "aud", roles: ["auditor" as const] }] } };
    const auth = new FloorAuth({ identity, publicUrl: "http://127.0.0.1", secure: false });
    const code = issueSetupCode(t.dir, NOW);
    auth.requireSetupCode((c) => setupCodeValid(t.dir, c, NOW));
    const clientDir = join(t.dir, "client");
    mkdirSync(join(clientDir, "assets"), { recursive: true });
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>floor</title>");
    const hub = createHub({
      auth, projects: () => projects, clientDir,
      serverRoutes: (req, res, url, who) => routeServerSetup(req, res, url, who, { dataDir: t.dir, auth, env: t.env, now: () => NOW, projects: () => roots, testGithubApp: async () => ({ account: "acme" }), discoverOidc: async (issuer) => { if (issuer.includes("unreachable")) throw new Error("fetch failed"); } }),
    });
    const server = createServer(hub);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const signIn = async (user: string, withCode: string | null) => {
      const r = await raw(port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `user=${user}${withCode === null ? "" : `&code=${encodeURIComponent(withCode)}`}` });
      return { status: r.status, cookie: String(r.headers["set-cookie"] ?? "").split(";")[0]! };
    };
    const call = (path: string, cookie: string, body?: unknown) => raw(port, path, { method: body === undefined ? "GET" : "POST", headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { auth, code, port, signIn, call, close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
  }

  it("signs the first Admin in with the setup code only, and opens on the first run", async () => {
    const t = tmp();
    const s = await start(t);
    try {
      assert.match((await raw(s.port, "/auth/login")).body, /Setup code <input name="code"/);
      assert.equal((await s.signIn("local-admin", null)).status, 401);
      assert.equal((await s.signIn("local-admin", "0".repeat(30))).status, 401);
      const admin = await s.signIn("local-admin", s.code);
      assert.equal(admin.status, 303);
      assert.equal((await raw(s.port, "/healthz")).status, 200, "healthy with no project");
      assert.equal((await raw(s.port, "/server-setup")).status, 302, "the page asks for sign-in first");
      assert.equal((await raw(s.port, "/server-setup", { headers: { cookie: admin.cookie } })).status, 200);
      const me = JSON.parse((await s.call("/api/me", admin.cookie)).body);
      assert.equal(me.server_setup, true);
      assert.match(me.banner, /setup code as local-admin\. Set up sign-in for your team/);
      assert.equal(me.actions.connect, true);
      const setup = JSON.parse((await s.call("/api/server/setup", admin.cookie)).body);
      assert.deepEqual(setup.steps.map((x: { id: string; done: boolean }) => [x.id, x.done]).slice(0, 3), [["sign_in", false], ["git_host", false], ["project", false]]);
      assert.equal(setup.started_at, NOW.toISOString(), "the first run's clock starts at the first look");
      assert.equal(setup.finished_at, null);
    } finally {
      await s.close();
      t.cleanup();
    }
  });

  it("lets only an Admin set up sign-in and the App; sign-in then moves to GitHub and the setup code stops working", async () => {
    const t = tmp();
    const s = await start(t);
    try {
      const aud = await s.signIn("aud", s.code);
      assert.equal((await s.call("/api/server/setup", aud.cookie)).status, 403);
      assert.equal((await s.call("/api/server/sign-in", aud.cookie, { client_id: "x", client_secret: "y", organizations: "acme" })).status, 403);
      assert.equal((await s.call("/api/server/github-app", aud.cookie, { app_id: "1", installation_id: "2", private_key: PEM })).status, 403);
      const admin = await s.signIn("local-admin", s.code);
      assert.equal((await s.call("/api/server/sign-in", admin.cookie, { client_id: "Iv1.abc", organizations: "acme" })).status, 400, "no secret");
      const app = await s.call("/api/server/github-app", admin.cookie, { app_id: "123", installation_id: "456", private_key: PEM });
      assert.equal(app.status, 200);
      assert.equal(JSON.parse(app.body).account, "acme");
      const r = await s.call("/api/server/sign-in", admin.cookie, { client_id: "Iv1.abc", client_secret: "oauth-secret-TESTONLY", organizations: "acme" });
      assert.equal(r.status, 200, r.body);
      assert.equal(s.auth.provider, "github");
      assert.equal(readServerConfig(t.dir).identity?.provider, "github");
      assert.doesNotMatch(readFileSync(serverConfigPath(t.dir), "utf8"), /oauth-secret/, "server.yaml names the secret only");
      assert.equal(existsSync(join(t.dir, "setup-code.json")), false);
      assert.equal((await s.call("/api/me", admin.cookie)).status, 401, "everyone signs in again, with GitHub");
      const steps = onboarding({ dataDir: t.dir, auth: s.auth, env: t.env, projects: () => [], now: () => NOW }).steps;
      const admin2 = await s.signIn("local-admin", s.code);
      assert.equal(admin2.status, 401, "the setup code no longer signs anyone in");
      assert.deepEqual(steps.filter((x) => x.done).map((x) => x.id), ["sign_in", "git_host"]);
    } finally {
      await s.close();
      t.cleanup();
    }
  });
});

describe("a project set up from its setup screen on the server", () => {
  it("serves the setup screen first, then the project's floor, and starts its line", async () => {
    const t = tmp();
    try {
      const origin = join(t.dir, "origin", "app");
      mkdirSync(origin, { recursive: true });
      for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "init"]]) spawnSync("git", ["-c", "user.email=t@test", "-c", "user.name=T", ...args], { cwd: origin });
      const data = join(t.dir, "data");
      const started: string[] = [];
      const floors: string[] = [];
      let ctx: ProjectFloorContext | undefined;
      const deps: ServerDeps = {
        env: { ...t.env, TERA_SERVER_DATA: data, HOME: join(data, "home") }, now: () => NOW,
        clone: (repo, into) => ({ ok: spawnSync("git", ["clone", "-q", repo, into]).status === 0, detail: "" }),
        startLine: (root) => { started.push(root); return { ok: true }; },
        stopLine: async () => undefined, onStop: () => undefined, gitHostIdentity: async () => null,
        auth: async () => new FloorAuth({ identity: { provider: "local" }, publicUrl: "http://localhost", secure: false }),
        projectFloor: async (root, c) => {
          ctx = c;
          const setUp = existsSync(join(root, "agentic.config.yaml"));
          floors.push(setUp ? "floor" : "setup");
          return { handler: () => undefined };
        },
        listen: async () => {
          assert.deepEqual(floors, ["setup"], "a project not set up opens on its setup screen");
          assert.deepEqual(started, [], "no line before it is set up");
          const root = join(data, "repos", "app");
          writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: app\n");
          ctx!.setUp("app");
          await new Promise((r) => setTimeout(r, 20));
          assert.deepEqual(floors, ["setup", "floor"]);
          assert.deepEqual(started, [root]);
          return 0;
        },
        out: () => undefined, err: () => undefined,
      };
      assert.equal(await runServer(["--repo", origin], deps), 0);
    } finally {
      t.cleanup();
    }
  });
});
