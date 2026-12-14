// a server configured as a GitHub App calls GitHub on the App's
// short-lived installation token, never a person's sign-in. The token is
// minted through the git adapter, cached in memory, renewed before it
// expires, injected into every GitHub adapter call, and redacted; a revoked
// or uninstalled App is a typed error naming its fix. Commits name who sent
// the ticket beside the agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appTokenCache, appTokenFrom, githubAppConfigured, GithubAppError, type AppToken } from "../../cli/src/adapters/github-app.ts";
import { AdapterError, callAdapter, usePlatformGithubApp } from "../../cli/src/adapters/loader.ts";
import { redactText } from "../../cli/src/harness/redaction.ts";
import { githubAppSignIn } from "../../cli/src/services/github-sign-in.ts";
import { onePemLine } from "../../cli/src/services/connections.ts";
import { sessionTrailers } from "../../cli/src/loop/run-until-merged.ts";

const token = (expires: string, t = "ghs_TESTONLY_a"): AppToken => ({ token: t, expires_at: expires, app: "acme-terafactory", account: "acme", repository_selection: "selected", permissions: { contents: "write" } });

/** A package root whose git/github adapter mints `ghs_TESTONLY_<n>` (or refuses) and echoes the GH_TOKEN any other call sees. */
function fakePackage(answer: string): { readonly root: string; readonly mints: string } {
  const root = mkdtempSync(join(tmpdir(), "tera-app-pkg-"));
  mkdirSync(join(root, "factory", "adapters", "git"), { recursive: true });
  const mints = join(root, "mints.log");
  writeFileSync(mints, "");
  const script = join(root, "factory", "adapters", "git", "github.sh");
  writeFileSync(script, `#!/usr/bin/env bash
case "$1" in
  tera_git_app_token) echo x >> "${mints}"; n=$(wc -l < "${mints}" | tr -d ' '); printf '${answer}\\n' "$n" ;;
  *) printf '{"ok":true,"saw":"%s"}\\n' "\${GH_TOKEN:-}" ;;
esac
`);
  chmodSync(script, 0o755);
  return { root, mints };
}

const APP_ENV = { GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY: "pem", PATH: process.env["PATH"] };

describe("GitHub App identity", () => {
  it("is configured only with the App ID, its installation and its key", () => {
    assert.equal(githubAppConfigured(APP_ENV), true);
    assert.equal(githubAppConfigured({ ...APP_ENV, GITHUB_APP_PRIVATE_KEY: "", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" }), true);
    assert.equal(githubAppConfigured({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "pem" }), false);
  });

  it("reads the adapter's answer as a token, redacted from then on, or a typed refusal with its fix", () => {
    const t = appTokenFrom({ ok: true, token: "ghs_TESTONLY_redact_me", expires_at: "2026-10-05T13:00:00Z", app: "a", account: "acme", repository_selection: "all", permissions: {} });
    assert.equal(t.account, "acme");
    assert.equal(redactText("token ghs_TESTONLY_redact_me").includes("ghs_TESTONLY_redact_me"), false);
    assert.throws(() => appTokenFrom({ ok: false, reason: "app_revoked" }), (e: unknown) => e instanceof GithubAppError && e.failure_mode === "git_host.app_revoked" && /new private key/.test(e.message));
    assert.throws(() => appTokenFrom({ ok: false, reason: "app_not_installed" }), (e: unknown) => e instanceof GithubAppError && e.failure_mode === "git_host.app_not_installed" && /install it/.test(e.message));
    assert.throws(() => appTokenFrom({ ok: false, reason: "app_token_failed", status: "500" }), (e: unknown) => e instanceof GithubAppError && e.failure_mode === "git_host.app_unreachable");
  });

  it("reuses a token until ten minutes before it expires, and mints once for concurrent callers", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z");
    let minted = 0;
    const cache = appTokenCache(async () => token("2026-10-05T13:00:00Z", `ghs_TESTONLY_${++minted}`), () => now);
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    assert.equal(minted, 1);
    assert.equal(a.token, b.token);
    now = Date.parse("2026-10-05T12:49:00Z");
    assert.equal((await cache.get()).token, "ghs_TESTONLY_1");
    now = Date.parse("2026-10-05T12:51:00Z");
    assert.equal((await cache.get()).token, "ghs_TESTONLY_2");
  });

  it("mints with the platform's registered App for a project whose connections name an installation, and an App in the environment still wins (KT-352)", async () => {
    const pkg = fakePackage('{"ok":true,"token":"ghs_TESTONLY_platform_%s","expires_at":"2999-01-01T00:00:00Z","app":"tf","account":"acme","repository_selection":"selected","permissions":{}}');
    // The compose file sets GITHUB_APP_ID empty when the host has no App of its own.
    const project = { GITHUB_APP_ID: "", GITHUB_APP_INSTALLATION_ID: "77", PATH: process.env["PATH"] };
    try {
      const before = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_create", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: project });
      assert.deepEqual(before.parsed, { ok: true, saw: "" }, "no App, no token");
      usePlatformGithubApp({ appId: "registered-77", privateKey: "-----BEGIN RSA PRIVATE KEY-----\nTESTONLY\n-----END RSA PRIVATE KEY-----", apiUrl: "https://api.github.test" });
      const after = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_create", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: project });
      assert.deepEqual(after.parsed, { ok: true, saw: "ghs_TESTONLY_platform_1" });
      const hosts = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_create", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: { ...project, GITHUB_APP_ID: "hosts-own", GITHUB_APP_PRIVATE_KEY: "pem" } });
      assert.deepEqual(hosts.parsed, { ok: true, saw: "ghs_TESTONLY_platform_2" }, "an App the host names is not overridden: it mints under its own id, a separate token");
    } finally {
      usePlatformGithubApp(null);
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });

  it("gives every GitHub adapter call the App's token, minting it once", async () => {
    const pkg = fakePackage('{"ok":true,"token":"ghs_TESTONLY_inject_%s","expires_at":"2999-01-01T00:00:00Z","app":"acme-terafactory","account":"acme","repository_selection":"selected","permissions":{"contents":"write","pull_requests":"write"}}');
    const before = process.env["GH_TOKEN"];
    try {
      const env = { ...APP_ENV, GITHUB_APP_ID: "inject" };
      const first = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_list", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: { ...env, GH_TOKEN: "a-person's-token" } });
      assert.deepEqual(first.parsed, { ok: true, saw: "ghs_TESTONLY_inject_1" }, "the App's token replaces any person's");
      await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_view", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env });
      assert.equal(readFileSync(pkg.mints, "utf8").split("\n").filter(Boolean).length, 1, "cached for the process");
      assert.equal(process.env["GH_TOKEN"], "ghs_TESTONLY_inject_1", "the process's own git and gh calls use it too");
      const plain = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_list", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: { PATH: process.env["PATH"], GH_TOKEN: "own" } });
      assert.deepEqual(plain.parsed, { ok: true, saw: "own" }, "without an App, the person's sign-in as before");
    } finally {
      if (before === undefined) delete process.env["GH_TOKEN"];
      else process.env["GH_TOKEN"] = before;
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });

  it("refuses the call, typed, when GitHub refuses the App", async () => {
    const pkg = fakePackage('{"ok":false,"reason":"app_revoked","status":"401"}');
    try {
      await assert.rejects(callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_list", args: [], repoRoot: pkg.root, terafactoryRoot: pkg.root, env: { ...APP_ENV, GITHUB_APP_ID: "revoked" } }),
        (e: unknown) => e instanceof AdapterError && /git_host\.app_revoked/.test(e.message));
    } finally {
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });

  it("shows Connections the App, its account and permissions instead of a person", async () => {
    const pkg = fakePackage('{"ok":true,"token":"ghs_TESTONLY_view_%s","expires_at":"2999-01-01T00:00:00Z","app":"acme-terafactory","account":"acme","repository_selection":"selected","permissions":{"pull_requests":"write","contents":"write","checks":"read"}}');
    try {
      const view = await githubAppSignIn(pkg.root, { ...APP_ENV, GITHUB_APP_ID: "view" }, pkg.root);
      assert.equal(view?.source, "app");
      assert.equal(view?.ok, true);
      assert.equal(view?.account, "acme-terafactory[bot]");
      assert.equal(view?.installed_on, "acme", "the account whose login issues are assigned to");
      assert.equal(view?.lacks_issues, true, "an installation without Issues cannot be a tracker");
      assert.match(view!.detail, /GitHub App acme-terafactory, installed on acme \(chosen repositories; checks read, contents read and write, pull requests read and write\)/);
      const refused = fakePackage('{"ok":false,"reason":"app_not_installed","status":"404"}');
      const down = await githubAppSignIn(refused.root, { ...APP_ENV, GITHUB_APP_ID: "view-refused" }, refused.root);
      assert.equal(down?.ok, false);
      assert.match(down!.detail, /not installed .* install it on the repository/);
      rmSync(refused.root, { recursive: true, force: true });
    } finally {
      rmSync(pkg.root, { recursive: true, force: true });
    }
    assert.equal(await githubAppSignIn(tmpdir(), { PATH: process.env["PATH"] }), null);
  });

  it("shows Connections the platform's registered App for a project that names only its installation, not a missing gh sign-in (KT-352)", async () => {
    const pkg = fakePackage('{"ok":true,"token":"ghs_TESTONLY_hosted_%s","expires_at":"2999-01-01T00:00:00Z","app":"tf-qa","account":"acme-web","repository_selection":"selected","permissions":{"contents":"write"}}');
    const project = { GITHUB_APP_ID: "", GITHUB_APP_INSTALLATION_ID: "169", PATH: process.env["PATH"] };
    try {
      assert.equal(await githubAppSignIn(pkg.root, project, pkg.root), null, "no App registered: the person's sign-in is asked");
      usePlatformGithubApp({ appId: "registered-169", privateKey: "-----BEGIN RSA PRIVATE KEY-----\nTESTONLY\n-----END RSA PRIVATE KEY-----", apiUrl: "https://api.github.test" });
      const view = await githubAppSignIn(pkg.root, project, pkg.root);
      assert.deepEqual([view?.source, view?.ok, view?.account], ["app", true, "tf-qa[bot]"]);
      assert.match(view!.detail, /GitHub App tf-qa, installed on acme-web/);
    } finally {
      usePlatformGithubApp(null);
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });

  it("keeps a pasted .pem as one .env line, however the field delivered it", () => {
    const body = "A".repeat(100);
    const expected = `-----BEGIN RSA PRIVATE KEY-----\\n${"A".repeat(64)}\\n${"A".repeat(36)}\\n-----END RSA PRIVATE KEY-----`;
    assert.equal(onePemLine(`-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(50)}\n${"A".repeat(50)}\n-----END RSA PRIVATE KEY-----\n`), expected);
    assert.equal(onePemLine(`-----BEGIN RSA PRIVATE KEY-----${body}-----END RSA PRIVATE KEY-----`), expected);
    assert.equal(onePemLine(expected), expected);
    assert.throws(() => onePemLine("ghp_not_a_key"), /\.pem private key/);
  });

  it("names who sent the ticket in every commit's trailers, on one line", () => {
    assert.equal(sessionTrailers("KT-1", "r1", undefined, "Asha Rao\n(PO)"), "Tera-Unit: KT-1\nTera-Run: r1\nTera-Requested-By: Asha Rao (PO)");
    assert.equal(sessionTrailers("KT-1", "r1"), "Tera-Unit: KT-1\nTera-Run: r1");
  });
});
