// W3-RUNNER-005. Unit tests for the secret-redaction layer
// (cli/src/harness/redaction.ts) — the end-to-end "a real harness client
// actually redacts before writing to disk" proof lives in
// codex-client.test.ts and acp-client.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { Writable } from "node:stream";
import { collectKnownSecretValues, detectSecretKinds, installOutputRedaction, isSiteAddress, redactDeep, redactText, registerSecretValues } from "../../cli/src/harness/redaction.ts";

// Split so the CI secret-pattern grep never matches these fixtures; the AWS value is AWS's documented example key.
const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";
const GITHUB_SHAPED_TOKEN = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

describe("collectKnownSecretValues", () => {
  it("collects values of env vars whose name looks secret-holding", () => {
    const env = { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz012345", NODE_ENV: "production" };
    assert.deepEqual(collectKnownSecretValues(env), ["ghp_abcdefghijklmnopqrstuvwxyz012345"]);
  });

  it("ignores short values even when the name looks secret-holding (noise, not a real secret)", () => {
    const env = { API_KEY: "abc" };
    assert.deepEqual(collectKnownSecretValues(env), []);
  });

  it("ignores unset/empty values", () => {
    const env = { API_KEY: "" };
    assert.deepEqual(collectKnownSecretValues(env), []);
  });

  it("orders longest value first", () => {
    const env = { SHORT_TOKEN: "12345678", LONG_SECRET_KEY: "1234567890123456" };
    assert.deepEqual(collectKnownSecretValues(env), ["1234567890123456", "12345678"]);
  });
});

describe("registerSecretValues and site addresses", () => {
  it("does not treat a site's bare address from .env as a secret, but keeps a URL with a path, query or credentials secret", () => {
    for (const site of ["https://acme.atlassian.net/", "https://acme.atlassian.net", "http://localhost:8080/"]) assert.equal(isSiteAddress(site), true, site);
    for (const secret of ["https://hooks.slack.com/services/T0/B0/abcdefgh", "https://acme.test/?token=abcdefgh", "https://user:pass@acme.test/", "https://acme.test/#frag", "not a url at all"]) assert.equal(isSiteAddress(secret), false, secret);
    registerSecretValues(["https://acme-site.atlassian.net/", "https://hooks.slack.com/services/T0/B0/zyxwvuts"]);
    assert.equal(redactText("see https://acme-site.atlassian.net/browse/AW-1"), "see https://acme-site.atlassian.net/browse/AW-1");
    assert.equal(redactText("post to https://hooks.slack.com/services/T0/B0/zyxwvuts"), "post to [REDACTED]");
  });

  // ADR-097 (QA): the Jira account's email beside its token blanked the requester and approver on every card.
  it("does not treat an account's email address from .env as a secret, but keeps a value with a secret in it secret", () => {
    registerSecretValues(["ops.lead@acme-site.test", "token:ops.lead@acme-site.test"]);
    assert.equal(redactText("requested by ops.lead@acme-site.test"), "requested by ops.lead@acme-site.test");
    assert.equal(redactText("auth token:ops.lead@acme-site.test"), "auth [REDACTED]");
  });
});

describe("redactText", () => {
  it("redacts a known secret value wherever it appears verbatim", () => {
    const text = "Running with token sk-liveSuperSecretValue123 in the header";
    const out = redactText(text, ["sk-liveSuperSecretValue123"]);
    assert.equal(out, "Running with token [REDACTED] in the header");
    assert.ok(!out.includes("SuperSecret"));
  });

  it("redacts a GitHub-token-shaped string even when not a configured known value", () => {
    const out = redactText(`leaked: ${GITHUB_SHAPED_TOKEN}`, []);
    assert.equal(out, "leaked: [REDACTED]");
  });

  it("redacts an AWS access key ID shape", () => {
    const out = redactText(`key=${AWS_EXAMPLE_KEY}`, []);
    assert.equal(out, "key=[REDACTED]");
  });

  it("redacts a PEM private key block", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----";
    const out = redactText(`before ${pem} after`, []);
    assert.equal(out, "before [REDACTED] after");
  });

  it("redacts a Bearer authorization header", () => {
    const out = redactText("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789", []);
    assert.equal(out, "Authorization: [REDACTED]");
  });

  it("redacts a JWT or mixed-case Bearer token, and leaves a test's lowercase placeholder alone", () => {
    assert.equal(redactText("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", []), "[REDACTED]");
    assert.equal(redactText("Bearer AbcdefGhijklmnoPqrstuvWxyz", []), "[REDACTED]");
    const placeholder = 'headers={"Authorization": "Bearer not-a-valid-token-at-all"}';
    assert.equal(redactText(placeholder, []), placeholder);
    assert.deepEqual(detectSecretKinds(placeholder, []), []);
  });

  it("does not redact ordinary long identifiers like git SHAs (no blanket entropy heuristic)", () => {
    const sha = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
    const out = redactText(`commit ${sha} pushed`, []);
    assert.ok(out.includes(sha), "a git SHA must survive redaction — it is not a secret shape");
  });

  it("redacts every occurrence, not just the first", () => {
    const out = redactText("a=SECRETVALUE123 b=SECRETVALUE123", ["SECRETVALUE123"]);
    assert.equal(out, "a=[REDACTED] b=[REDACTED]");
  });
});

describe("secret-store values and structured redaction (W12-AUDIT-002)", () => {
  it("redacts registered values whatever their env var is called, ignoring values too short to be secrets", () => {
    registerSecretValues(["registered-store-value-91", "short"]);
    const known = collectKnownSecretValues({});
    assert.ok(known.includes("registered-store-value-91"));
    assert.equal(known.includes("short"), false);
    assert.equal(redactText("url=registered-store-value-91"), "url=[REDACTED]");
  });

  it("redactDeep redacts every string in a document and preserves its shape", () => {
    const doc = { a: "x SECRETVALUE123 y", n: 3, ok: true, none: null, list: ["SECRETVALUE123", { deep: "SECRETVALUE123" }] };
    assert.deepEqual(redactDeep(doc, ["SECRETVALUE123"]), { a: "x [REDACTED] y", n: 3, ok: true, none: null, list: ["[REDACTED]", { deep: "[REDACTED]" }] });
  });

  it("installOutputRedaction redacts string writes to a stream and passes bytes through", () => {
    const chunks: unknown[] = [];
    const sink = new Writable({ write(chunk, _enc, cb) { chunks.push(chunk.toString()); cb(); } }) as unknown as NodeJS.WriteStream;
    installOutputRedaction([sink]);
    sink.write("token ghp_" + "A".repeat(36) + "\n");
    sink.write(Buffer.from("raw bytes"));
    assert.deepEqual(chunks, ["token [REDACTED]\n", "raw bytes"]);
  });
});
