// Unit tests for tera_tracker_create_issue body-building logic in jira.sh.
//
// These tests override _jira_curl to capture the request body that would
// be sent to Jira, without making any real HTTP calls. They verify:
//   - customfield_10011 (Epic Name) is included for epic creates
//   - parent:{key} is included for non-epic creates when parent_key is provided
//   - epics never receive a parent field
//   - the classic fallback (retry without parent, then PUT customfield_10014)
//     fires when Jira rejects the parent field
//
// Real Jira integration tests live in tests/integration/ and are gated by env.

import { describe, it, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TERAFACTORY_ROOT = resolve(__dirname, "../..");
const JIRA_SH = resolve(TERAFACTORY_ROOT, "factory/adapters/tracker/jira.sh");

const FAKE_ENV: NodeJS.ProcessEnv = {
  JIRA_BASE_URL: "https://fake.atlassian.net",
  JIRA_USER_EMAIL: "test@example.com",
  JIRA_API_TOKEN: "fake-token-never-used",
};

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "jira-create-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  }
});

/**
 * Sources jira.sh, overrides _jira_curl to capture the first POST body to a
 * temp file and return a successful fake Jira response, then calls
 * tera_tracker_create_issue with the given positional args.
 *
 * Returns the parsed fields object from the captured request body.
 */
function captureCreateFields(
  projectKey: string,
  logicalType: string,
  summary: string,
  description: string,
  parentKey: string = "",
  extraEnv: NodeJS.ProcessEnv = {},
): Record<string, unknown> {
  const tmp = makeTmp();
  const bodyFile = join(tmp, "body.json");

  const result = spawnSync(
    "bash",
    [
      "-c",
      // _jira_curl captures the POST body to a file and returns a valid Jira
      // create-issue response so tera_tracker_create_issue completes cleanly.
      `source "${JIRA_SH}" 2>/dev/null
BODY_FILE="${bodyFile}"
_jira_curl() {
  if [ "$1" = "POST" ]; then
    printf '%s' "$3" > "$BODY_FILE"
    printf '{"id":"10001","key":"FAKE-1","self":"https://fake.atlassian.net/rest/api/3/issue/10001"}'
    return 0
  fi
  return 0
}
tera_tracker_create_issue "$1" "$2" "$3" "$4" "$5" >/dev/null`,
      "--",
      projectKey,
      logicalType,
      summary,
      description,
      parentKey,
    ],
    { env: { ...process.env, ...FAKE_ENV, ...extraEnv }, encoding: "utf8" },
  );

  if (result.error) throw result.error;
  if (!existsSync(bodyFile)) {
    throw new Error(
      `_jira_curl was never called with POST — stderr: ${result.stderr}\n` +
      `stdout: ${result.stdout}`,
    );
  }

  const body = JSON.parse(readFileSync(bodyFile, "utf8")) as { fields: Record<string, unknown> };
  return body.fields;
}

describe("jira.sh — tera_tracker_create_issue body: Epic Name field", () => {
  it("includes customfield_10011 equal to summary when creating an epic", () => {
    const fields = captureCreateFields("TEST", "epic", "My Epic Title", "Some description");
    assert.equal(fields["customfield_10011"], "My Epic Title");
  });

  it("includes customfield_10011 when using a custom epic type name", () => {
    const fields = captureCreateFields(
      "TEST", "epic", "Initiative Title", "Desc",
      "", { TERA_TRACKER_TYPE_EPIC: "Initiative" },
    );
    assert.equal(fields["customfield_10011"], "Initiative Title");
    assert.deepEqual(fields["issuetype"], { name: "Initiative" });
  });

  it("does not include customfield_10011 for non-epic types", () => {
    const fields = captureCreateFields("TEST", "story", "Story Title", "AC body");
    assert.strictEqual(fields["customfield_10011"], undefined);
  });

  it("does not include customfield_10011 for task type", () => {
    const fields = captureCreateFields("TEST", "task", "Task Title", "Task body");
    assert.strictEqual(fields["customfield_10011"], undefined);
  });
});

describe("jira.sh — tera_tracker_create_issue body: parent field", () => {
  it("includes parent:{key} when parent_key provided for story", () => {
    const fields = captureCreateFields("TEST", "story", "Story Title", "AC body", "TEST-1");
    assert.deepEqual(fields["parent"], { key: "TEST-1" });
  });

  it("includes parent:{key} when parent_key provided for task", () => {
    const fields = captureCreateFields("TEST", "task", "Task Title", "Task body", "TEST-2");
    assert.deepEqual(fields["parent"], { key: "TEST-2" });
  });

  it("does not include parent field when no parent_key provided", () => {
    const fields = captureCreateFields("TEST", "story", "Story Title", "AC body");
    assert.strictEqual(fields["parent"], undefined);
  });

  it("does not include parent field on epic create even when parent_key passed", () => {
    // Epics are never children of other issues.
    const fields = captureCreateFields("TEST", "epic", "Epic Title", "Desc", "TEST-99");
    assert.strictEqual(fields["parent"], undefined);
  });
});

describe("jira.sh — tera_tracker_create_issue: classic Jira fallback", () => {
  it("retries without parent and sets customfield_10014 when Jira rejects parent field", () => {
    const tmp = makeTmp();
    // Each POST body is appended to bodies.ndjson; PUT body is appended separately.
    const bodiesFile = join(tmp, "bodies.ndjson");
    const putFile = join(tmp, "put.json");

    const result = spawnSync(
      "bash",
      [
        "-c",
        `source "${JIRA_SH}" 2>/dev/null
BODIES_FILE="${bodiesFile}"
PUT_FILE="${putFile}"
CALL_COUNT=0
_curl_call_file="${tmp}/call_n.txt"
printf '0' > "$_curl_call_file"

_jira_curl() {
  local method="$1"
  # The parent's own lookup (a story's children go under its epic): an epic-level parent is kept.
  if [ "$method" = "GET" ]; then printf '{"fields":{"issuetype":{"hierarchyLevel":1}}}'; return 0; fi
  local n
  n=$(cat "$_curl_call_file")
  n=$((n + 1))
  printf '%s' "$n" > "$_curl_call_file"

  if [ "$method" = "POST" ] && [ "$n" = "1" ]; then
    # First POST: Jira rejects the parent field (classic company-managed project).
    printf '%s' "$3" >> "$BODIES_FILE"
    printf '\\n' >> "$BODIES_FILE"
    printf '{"errorMessages":[],"errors":{"parent":"Field parent cannot be set. You must choose a valid issue."}}'
    return 1
  fi
  if [ "$method" = "POST" ] && [ "$n" = "2" ]; then
    # Second POST (retry without parent): succeeds.
    printf '%s' "$3" >> "$BODIES_FILE"
    printf '\\n' >> "$BODIES_FILE"
    printf '{"id":"10002","key":"TEST-7","self":"https://fake.atlassian.net/rest/api/3/issue/10002"}'
    return 0
  fi
  if [ "$method" = "PUT" ]; then
    # Classic epic link update.
    printf '%s' "$3" > "$PUT_FILE"
    return 0
  fi
}
tera_tracker_create_issue "TEST" "story" "Story Title" "AC body" "TEST-1" >/dev/null`,
      ],
      { env: { ...process.env, ...FAKE_ENV }, encoding: "utf8" },
    );

    if (result.error) throw result.error;

    const bodies = readFileSync(bodiesFile, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { fields: Record<string, unknown> });

    assert.equal(bodies.length, 2, "should have made exactly 2 POST calls");

    // First POST must have included the parent field.
    assert.deepEqual(bodies[0]!.fields["parent"], { key: "TEST-1" });

    // Second POST (retry) must NOT include the parent field.
    assert.strictEqual(bodies[1]!.fields["parent"], undefined);

    // After the retry, a PUT must have set customfield_10014 (classic Epic Link).
    assert.ok(existsSync(putFile), "classic epic link PUT must have been called");
    const putBody = JSON.parse(readFileSync(putFile, "utf8")) as { fields: Record<string, unknown> };
    assert.equal(putBody.fields["customfield_10014"], "TEST-1");
  });
});

describe("jira.sh — tera_tracker_create_issue: next-gen customfield_10011 fallback", () => {
  it("retries without customfield_10011 when next-gen Jira rejects it", () => {
    // next-gen / team-managed projects (e.g. TER on terafactory.atlassian.net) return:
    //   {"errors":{"customfield_10011":"Field 'customfield_10011' cannot be set..."}}
    // The adapter must strip the field and retry.
    const tmp = makeTmp();
    const bodiesFile = join(tmp, "bodies.ndjson");

    const result = spawnSync(
      "bash",
      [
        "-c",
        `source "${JIRA_SH}" 2>/dev/null
BODIES_FILE="${bodiesFile}"
CALL_FILE="${tmp}/calls.txt"
printf '0' > "$CALL_FILE"

_jira_curl() {
  local method="$1"
  local n
  n=$(cat "$CALL_FILE")
  n=$((n + 1))
  printf '%s' "$n" > "$CALL_FILE"

  if [ "$method" = "POST" ] && [ "$n" = "1" ]; then
    # First POST: next-gen Jira rejects customfield_10011.
    printf '%s' "$3" >> "$BODIES_FILE"
    printf '\\n' >> "$BODIES_FILE"
    printf '{"errorMessages":[],"errors":{"customfield_10011":"Field customfield_10011 cannot be set. It is not on the appropriate screen, or unknown."}}'
    return 1
  fi
  if [ "$method" = "POST" ] && [ "$n" = "2" ]; then
    # Second POST (retry without customfield_10011): succeeds.
    printf '%s' "$3" >> "$BODIES_FILE"
    printf '\\n' >> "$BODIES_FILE"
    printf '{"id":"10005","key":"TER-3","self":"https://fake.atlassian.net/rest/api/3/issue/10005"}'
    return 0
  fi
}
tera_tracker_create_issue "TER" "epic" "Workstream Title" "Description"`,
      ],
      { env: { ...process.env, ...FAKE_ENV, TERA_TRACKER_TYPE_EPIC: "Workstream" }, encoding: "utf8" },
    );

    if (result.error) throw result.error;

    const bodies = readFileSync(bodiesFile, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { fields: Record<string, unknown> });

    assert.equal(bodies.length, 2, "should have made exactly 2 POST calls");

    // First POST included customfield_10011 (always sent for logical type=epic).
    assert.equal(bodies[0]!.fields["customfield_10011"], "Workstream Title");
    assert.deepEqual(bodies[0]!.fields["issuetype"], { name: "Workstream" });

    // Second POST (retry) must NOT include customfield_10011.
    assert.strictEqual(bodies[1]!.fields["customfield_10011"], undefined);
    assert.deepEqual(bodies[1]!.fields["issuetype"], { name: "Workstream" });

    // Final output must be ok with the key from the second attempt.
    const out = JSON.parse(result.stdout.trim() || "{}") as { ok: boolean; issue_key: string };
    assert.equal(out.ok, true);
    assert.equal(out.issue_key, "TER-3");
  });
});
