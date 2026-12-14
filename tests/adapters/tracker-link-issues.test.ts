// FR-INTAKE-02 — tera_tracker_link_issues sends a link type the
// tracker accepts, with the ends the right way round. Jira names link types
// ("Blocks"), not their descriptions ("is blocked by"), and decomposition
// links children with depends_on, so a wrong name loses every dependency.
// _jira_curl and _linear_gql are replaced to capture the request.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const FAKE_ENV = { JIRA_BASE_URL: "https://fake.atlassian.net", JIRA_USER_EMAIL: "test@example.com", JIRA_API_TOKEN: "stub", LINEAR_API_KEY: "stub" };

const JIRA_LINK_TYPES = JSON.stringify({ issueLinkTypes: [
  { name: "Blocks", inward: "is blocked by", outward: "blocks" },
  { name: "Relates", inward: "relates to", outward: "relates to" },
] });

interface Called { readonly out: Record<string, unknown>; readonly status: number | null; readonly body: unknown }

/** Sources the adapter with its HTTP call replaced: GETs answer `getAnswer`, the POST body is captured. */
function link(adapter: "jira" | "linear", args: readonly string[], getAnswer = JIRA_LINK_TYPES): Called {
  const tmp = mkdtempSync(join(tmpdir(), "tera-link-"));
  try {
    const bodyFile = join(tmp, "body.json");
    const fake = adapter === "jira"
      ? `_jira_curl() { if [ "$1" = "GET" ]; then printf '%s' "$GET_ANSWER"; return 0; fi; printf '%s' "$3" > "$BODY_FILE"; printf '{}'; }`
      // The first GraphQL call resolves both identifiers; the second is the mutation.
      : `_linear_gql() { if [ -f "$BODY_FILE.resolved" ]; then printf '%s' "$1" > "$BODY_FILE"; printf '{"data":{"issueRelationCreate":{"success":true}}}'; else : > "$BODY_FILE.resolved"; printf '{"data":{"a":{"id":"id-from"},"b":{"id":"id-to"}}}'; fi; }`;
    const r = spawnSync("bash", ["-c", `source "${join(ROOT, `factory/adapters/tracker/${adapter}.sh`)}" 2>/dev/null\n${fake}\ntera_tracker_link_issues "$@"`, "--", ...args], {
      env: { ...process.env, ...FAKE_ENV, BODY_FILE: bodyFile, GET_ANSWER: getAnswer },
      encoding: "utf8",
    });
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
    return { out, status: r.status, body: existsSync(bodyFile) ? JSON.parse(readFileSync(bodyFile, "utf8")) : undefined };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("jira tera_tracker_link_issues (KT-212)", () => {
  it("depends_on is a Blocks link in which the second issue blocks the first", () => {
    const { out, body } = link("jira", ["KT-2", "KT-1", "depends_on"]);
    assert.equal(out.ok, true);
    assert.deepEqual(body, { type: { name: "Blocks" }, inwardIssue: { key: "KT-1" }, outwardIssue: { key: "KT-2" } });
  });

  it("blocks is a Blocks link in which the first issue blocks the second", () => {
    const { body } = link("jira", ["KT-1", "KT-2", "blocks"]);
    assert.deepEqual(body, { type: { name: "Blocks" }, inwardIssue: { key: "KT-1" }, outwardIssue: { key: "KT-2" } });
  });

  it("relates_to is a Relates link", () => {
    const { body } = link("jira", ["KT-1", "KT-2", "relates_to"]);
    assert.deepEqual((body as { type: unknown }).type, { name: "Relates" });
  });

  it("tested_by uses the site's own test link type", () => {
    const types = JSON.stringify({ issueLinkTypes: [{ name: "Blocks", inward: "is blocked by", outward: "blocks" }, { name: "Test", inward: "is tested by", outward: "tests" }] });
    const { body } = link("jira", ["KT-9", "KT-1", "tested_by"], types);
    assert.deepEqual(body, { type: { name: "Test" }, inwardIssue: { key: "KT-9" }, outwardIssue: { key: "KT-1" } });
  });

  it("tested_by on a site with no test link type is a typed failure, never a silent Relates", () => {
    const { out, status, body } = link("jira", ["KT-9", "KT-1", "tested_by"]);
    assert.equal(status, 1);
    assert.equal(out.reason, "link_type_unavailable");
    assert.equal(body, undefined);
  });

  it("an unknown link type is a usage error and sends nothing", () => {
    const { out, status, body } = link("jira", ["KT-1", "KT-2", "duplicates"]);
    assert.equal(status, 2);
    assert.equal(out.reason, "usage_error");
    assert.equal(body, undefined);
  });
});

describe("linear tera_tracker_link_issues (KT-212)", () => {
  const mutation = (body: unknown) => String((body as { query: string }).query).replace(/\s+/g, " ");

  it("depends_on is a blocks relation from the second issue to the first", () => {
    const { out, body } = link("linear", ["ENG-2", "ENG-1", "depends_on"]);
    assert.equal(out.ok, true);
    assert.match(mutation(body), /issueId: "id-to" relatedIssueId: "id-from" type: blocks \}/);
  });

  it("relates_to is a related relation, with the enum unquoted", () => {
    assert.match(mutation(link("linear", ["ENG-1", "ENG-2", "relates_to"]).body), /issueId: "id-from" relatedIssueId: "id-to" type: related \}/);
  });

  it("an unknown link type is a usage error", () => {
    const { out, status } = link("linear", ["ENG-1", "ENG-2", "duplicates"]);
    assert.equal(status, 2);
    assert.equal(out.reason, "usage_error");
  });
});
