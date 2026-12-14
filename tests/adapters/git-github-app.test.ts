// (golden): tera_git_app_token signs a JWT with the GitHub App's
// private key and exchanges it for an installation token; a stub curl on
// PATH plays GitHub (no network, no account). Every failure is typed: not
// configured, a key that cannot sign, a revoked App, an App not installed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ADAPTER = resolve(import.meta.dirname, "../../factory/adapters/git/github.sh");
const NONE = resolve(import.meta.dirname, "../../factory/adapters/git/none.sh");

// curl stub: logs its arguments, answers the installation and token endpoints with the status STUB_TOKEN_STATUS names.
const CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_LOG"
url="\${@: -1}"
case "$url" in
  */access_tokens) status="\${STUB_TOKEN_STATUS:-201}"
    if [ "$status" = 201 ]; then printf '{"token":"ghs_TESTONLY0123456789","expires_at":"2026-10-05T13:00:00Z","permissions":{"contents":"write","pull_requests":"write"},"repository_selection":"selected"}'; else printf '{"message":"Bad credentials"}'; fi
    printf '\\n%s' "$status" ;;
  */app/installations/*) printf '{"app_slug":"acme-terafactory","account":{"login":"acme"}}\\n200' ;;
  *) printf '{}\\n404' ;;
esac
`;

function setup(): { root: string; env: NodeJS.ProcessEnv; log: string; publicKey: string } {
  const root = mkdtempSync(join(tmpdir(), "tera-gh-app-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "curl"), CURL);
  chmodSync(join(bin, "curl"), 0o755);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const log = join(root, "curl.log");
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env["PATH"]}`, HOME: root, STUB_LOG: log,
    GITHUB_APP_ID: "12345", GITHUB_APP_INSTALLATION_ID: "678",
    // As .env keeps it: one line with \n escapes.
    GITHUB_APP_PRIVATE_KEY: pem.trim().replace(/\n/g, "\\n"),
  };
  return { root, env, log, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

function call(script: string, env: NodeJS.ProcessEnv, cwd: string): { status: number | null; json: Record<string, unknown>; stderr: string } {
  const r = spawnSync("bash", [script, "tera_git_app_token"], { env, cwd, encoding: "utf8" });
  return { status: r.status, json: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>, stderr: r.stderr };
}

describe("git=github adapter — GitHub App token (golden)", () => {
  it("mints an installation token with a JWT the App's key signs", () => {
    const { root, env, log, publicKey } = setup();
    try {
      const r = call(ADAPTER, env, root);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.json, { ok: true, operation: "app_token", token: "ghs_TESTONLY0123456789", expires_at: "2026-10-05T13:00:00Z", app: "acme-terafactory", account: "acme", repository_selection: "selected", permissions: { contents: "write", pull_requests: "write" } });
      const calls = readFileSync(log, "utf8");
      assert.match(calls, /-X POST .*https:\/\/api\.github\.com\/app\/installations\/678\/access_tokens/);
      const jwt = /Authorization: Bearer (\S+)/.exec(calls)![1]!;
      const [h, p, s] = jwt.split(".");
      assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url")), "the JWT verifies with the App's public key");
      const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { iss: string; iat: number; exp: number };
      assert.equal(claims.iss, "12345");
      assert.ok(claims.exp - claims.iat <= 600, "GitHub accepts at most ten minutes");
      assert.doesNotMatch(r.stderr, /ghs_/, "the token is never logged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the key from a file too, and from GitHub Enterprise's API", () => {
    const { root, env, log } = setup();
    try {
      const path = join(root, "app.pem");
      writeFileSync(path, env["GITHUB_APP_PRIVATE_KEY"]!.replace(/\\n/g, "\n"));
      const { GITHUB_APP_PRIVATE_KEY: _drop, ...rest } = env;
      void _drop;
      const r = call(ADAPTER, { ...rest, GITHUB_APP_PRIVATE_KEY_PATH: path, GITHUB_API_URL: "https://ghe.acme.test/api/v3" }, root);
      assert.equal(r.json["ok"], true);
      assert.match(readFileSync(log, "utf8"), /https:\/\/ghe\.acme\.test\/api\/v3\/app\/installations\/678\/access_tokens/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("types every refusal", () => {
    const { root, env } = setup();
    try {
      assert.equal(call(ADAPTER, { ...env, GITHUB_APP_ID: "" }, root).json["reason"], "not_configured");
      assert.equal(call(ADAPTER, { ...env, GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\\nnotakey\\n-----END RSA PRIVATE KEY-----" }, root).json["reason"], "app_key_invalid");
      assert.equal(call(ADAPTER, { ...env, STUB_TOKEN_STATUS: "401" }, root).json["reason"], "app_revoked");
      assert.equal(call(ADAPTER, { ...env, STUB_TOKEN_STATUS: "404" }, root).json["reason"], "app_not_installed");
      const other = call(ADAPTER, { ...env, STUB_TOKEN_STATUS: "500" }, root).json;
      assert.deepEqual([other["reason"], other["status"]], ["app_token_failed", "500"]);
      assert.equal(call(NONE, env, root).json["reason"], "not_configured");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
