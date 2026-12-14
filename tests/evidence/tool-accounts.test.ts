// ADR-117 D4: a scanner on an account runs on the client's own when the
// project's secrets hold all its credentials, else on the platform's own,
// else on none; never a mix, so a client's token never reaches the
// platform's server, and never the platform's for a tool nobody chose.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { accountEnv, platformOffers } from "../../cli/src/evidence/tool-accounts.ts";

const secrets = (held: Record<string, string>) => (names: readonly string[]) => Object.fromEntries(names.filter((n) => n in held).map((n) => [n, held[n]!]));
const PLATFORM = { TERA_SONAR_URL: "https://sonar.platform.test", TERA_SONAR_TOKEN: "platform-token", TERA_SNYK_TOKEN: "platform-snyk", TERA_SNYK_ORG: "tf-org" };

describe("whose account a scanner runs on (ADR-117 D4)", () => {
  it("is the client's when the project's secrets hold every credential", () => {
    assert.deepEqual(accountEnv("sonar", secrets({ SONAR_HOST_URL: "https://sonar.client.test", SONAR_TOKEN: "client-token" }), PLATFORM), { env: { SONAR_HOST_URL: "https://sonar.client.test", SONAR_TOKEN: "client-token", SONAR_ORGANIZATION: "" }, owner: "client" });
    assert.equal(accountEnv("sonar", secrets({ SONAR_HOST_URL: "https://sonarcloud.io", SONAR_TOKEN: "client-token", SONAR_ORGANIZATION: "acme" }), PLATFORM).env["SONAR_ORGANIZATION"], "acme", "an optional credential comes with the rest");
  });

  it("is the platform's when the client has none of its own, and never a mix of the two", () => {
    assert.deepEqual(accountEnv("sonar", secrets({}), PLATFORM), { env: { SONAR_HOST_URL: "https://sonar.platform.test", SONAR_TOKEN: "platform-token", SONAR_ORGANIZATION: "" }, owner: "platform" });
    assert.equal(accountEnv("sonar", secrets({ SONAR_ORGANIZATION: "acme" }), PLATFORM).env["SONAR_ORGANIZATION"], "", "the client's organization never goes to the platform's server");
    const half = accountEnv("sonar", secrets({ SONAR_TOKEN: "client-token" }), PLATFORM);
    assert.equal(half.owner, "platform");
    assert.ok(!Object.values(half.env).includes("client-token"), "a client's token never goes to the platform's server");
  });

  it("is none when neither is whole, so the adapter says it is not configured; and Semgrep has no platform account", () => {
    assert.deepEqual(accountEnv("sonar", secrets({}), { TERA_SONAR_URL: "https://sonar.platform.test" }), { env: { SONAR_HOST_URL: "", SONAR_TOKEN: "", SONAR_ORGANIZATION: "" }, owner: "none" });
    assert.equal(accountEnv("semgrep", secrets({}), PLATFORM).owner, "none");
    assert.equal(accountEnv("semgrep", secrets({ SEMGREP_APP_TOKEN: "client" }), PLATFORM).owner, "client");
    assert.deepEqual(accountEnv("gitleaks", secrets({}), PLATFORM), { env: {}, owner: "none" }, "a scanner with no account gets no credential at all");
  });

  it("says which tools the platform offers its own account for", () => {
    assert.equal(platformOffers("sonar", PLATFORM), true);
    assert.equal(platformOffers("snyk", { TERA_SNYK_TOKEN: "x" }), false, "every stand-in, or none");
    assert.equal(platformOffers("semgrep", PLATFORM), false);
  });
});
