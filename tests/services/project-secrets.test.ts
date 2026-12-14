// a project's secrets for its checks, managed in the browser. Kept
// sealed and never shown back; each check gets only the secrets it declares;
// every value is redacted; who set or removed which secret, and when, is
// recorded and the value never is; the CI's own secrets are named so setup
// can ask for them.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciSecretNames, describeSecrets, projectSecretsPath, ProjectSecretError, removeSecret, secretsAuditPath, secretsFor, setSecret } from "../../cli/src/services/project-secrets.ts";
import { redactText } from "../../cli/src/harness/redaction.ts";
import type { FloorSettings } from "../../cli/src/floor/server.ts";
import { startFloor } from "../floor/helpers.ts";

const VALUE = "pw-TEST-only-7c1e9a3b5d";
const NOW = new Date("2026-10-06T10:00:00Z");

async function withRoot(fn: (root: string, env: NodeJS.ProcessEnv) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tera-secrets-"));
  try {
    await fn(root, { HOME: join(root, "home"), TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("project secrets (KT-320)", () => {
  it("seals a secret, shows it back by name only, rotates and removes it, recording who and when but never the value", () => withRoot((root, env) => {
    setSecret(root, "TEST_DB_PASSWORD", VALUE, { id: "lead" }, NOW, env);
    assert.doesNotMatch(readFileSync(projectSecretsPath(root), "utf8"), new RegExp(`${VALUE}|TEST_DB_PASSWORD`));
    assert.deepEqual(describeSecrets(root, env).secrets, [{ name: "TEST_DB_PASSWORD", set_by: "lead", set_at: NOW.toISOString() }]);
    setSecret(root, "TEST_DB_PASSWORD", "rotated-TEST-only-1", { id: "lead2" }, NOW, env);
    assert.equal(secretsFor(root, ["TEST_DB_PASSWORD"], env)["TEST_DB_PASSWORD"], "rotated-TEST-only-1");
    assert.equal(removeSecret(root, "TEST_DB_PASSWORD", { id: "lead" }, NOW, env), true);
    assert.equal(removeSecret(root, "TEST_DB_PASSWORD", { id: "lead" }, NOW, env), false);
    const audit = readFileSync(secretsAuditPath(root), "utf8");
    assert.deepEqual(audit.trim().split("\n").map((l) => { const e = JSON.parse(l) as { by: string; action: string; name: string }; return [e.by, e.action, e.name]; }), [["lead", "set", "TEST_DB_PASSWORD"], ["lead2", "set", "TEST_DB_PASSWORD"], ["lead", "removed", "TEST_DB_PASSWORD"]]);
    assert.doesNotMatch(audit, /pw-TEST|rotated-TEST/, "the audit names, never values");
  }));

  it("gives a run only the secrets it declares, and redacts every value from then on", () => withRoot((root, env) => {
    setSecret(root, "STUB_API_KEY", VALUE, { id: "lead" }, NOW, env);
    setSecret(root, "OTHER", "other-TEST-only-99", { id: "lead" }, NOW, env);
    assert.deepEqual(secretsFor(root, ["STUB_API_KEY", "NOT_SET"], env), { STUB_API_KEY: VALUE });
    assert.deepEqual(secretsFor(root, [], env), {});
    assert.equal(redactText(`token ${VALUE}`).includes(VALUE), false);
  }));

  it("refuses a name that is not a variable's, and an empty value", () => withRoot((root, env) => {
    assert.throws(() => setSecret(root, "db password", VALUE, { id: "lead" }, NOW, env), (e: unknown) => e instanceof ProjectSecretError && e.failure_mode === "secrets.invalid");
    assert.throws(() => setSecret(root, "OK_NAME", "", { id: "lead" }, NOW, env), /needs a value/);
  }));

  it("names the secrets the CI's workflows read, the host's own token aside", () => withRoot((root) => {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), "env:\n  DB: ${{ secrets.TEST_DB_PASSWORD }}\n  T: ${{secrets.GITHUB_TOKEN}}\n  K: ${{ secrets.STUB_API_KEY }}\n");
    assert.deepEqual(ciSecretNames(root), ["STUB_API_KEY", "TEST_DB_PASSWORD"]);
  }));

  it("lets only an Engineering Lead change them on the floor, and never sends a value back", async () => withRoot(async (root, env) => {
    const before = process.env["TERA_CREDENTIALS_KEY"];
    process.env["TERA_CREDENTIALS_KEY"] = env["TERA_CREDENTIALS_KEY"];
    const settings = {
      describe: async () => ({}),
      save: async () => ({ changed: [], committed: false }),
      secrets: {
        describe: async () => describeSecrets(root),
        set: async (name: string, value: string, who: { id: string }) => setSecret(root, name, value, who, NOW),
        remove: async (name: string, who: { id: string }) => removeSecret(root, name, who, NOW),
      },
    } as unknown as FloorSettings;
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "lead", roles: ["engineering_lead"] }, { id: "eng", roles: ["engineer"] }] } }, { settings });
    try {
      const post = (body: unknown) => floor.call("/api/actions/secret", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      await floor.signIn("eng");
      assert.equal((await post({ name: "TEST_DB_PASSWORD", value: VALUE })).status, 403);
      assert.equal((await floor.call("/api/settings/secrets")).status, 403);
      await floor.signIn("lead");
      assert.equal((await post({ name: "TEST_DB_PASSWORD", value: VALUE })).status, 202);
      const view = await floor.call("/api/settings/secrets");
      assert.equal(view.status, 200);
      assert.doesNotMatch(view.body, new RegExp(VALUE));
      assert.match(view.body, /"name":"TEST_DB_PASSWORD"/);
      assert.equal(JSON.parse((await post({ name: "TEST_DB_PASSWORD", remove: true })).body).outcome, "secret_removed");
    } finally {
      await floor.close();
      if (before === undefined) delete process.env["TERA_CREDENTIALS_KEY"];
      else process.env["TERA_CREDENTIALS_KEY"] = before;
    }
  }));
});
