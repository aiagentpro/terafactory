// W8-INTAKE-002, FR-INTAKE-02: with credentials supplied, each
// shipped tracker's intake read is repeatable against the real tracker —
// two consecutive `tera_tracker_list_assigned` calls validate against the
// contract and name the same tickets. Gated by TERA_INTEGRATION=1 plus the
// tracker's own credentials and an assignee (principle D.6); a tracker
// whose credentials are absent is skipped, never faked.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const ajv = buildAjv();
const validate = compileContract(ajv, "tracker-assigned.schema.yaml");
const validateAvailable = compileContract(ajv, "tracker-available.schema.yaml");
const ENABLED = process.env["TERA_INTEGRATION"] === "1";

const TRACKERS: readonly { impl: string; credentials: readonly string[]; assigneeVar: string }[] = [
  { impl: "jira", credentials: ["JIRA_BASE_URL", "JIRA_USER_EMAIL", "JIRA_API_TOKEN"], assigneeVar: "TERA_IT_JIRA_ASSIGNEE" },
  { impl: "linear", credentials: ["LINEAR_API_KEY"], assigneeVar: "TERA_IT_LINEAR_ASSIGNEE" },
  { impl: "github", credentials: ["GH_REPO"], assigneeVar: "TERA_IT_GITHUB_ASSIGNEE" },
];

function skipReason(credentials: readonly string[], assigneeVar: string): string | false {
  if (!ENABLED) return "set TERA_INTEGRATION=1 (npm run test:integration)";
  const missing = [...credentials, assigneeVar].filter((v) => !process.env[v]);
  return missing.length > 0 ? `credentials not supplied: ${missing.join(", ")}` : false;
}

describe("tracker intake against real trackers (credentialed, repeatable)", () => {
  for (const t of TRACKERS) {
    it(`${t.impl}: list_assigned validates and is repeatable`, { skip: skipReason(t.credentials, t.assigneeVar) }, async () => {
      const dir = mkdtempSync(join(tmpdir(), `tera-it-${t.impl}-`));
      try {
        writeFileSync(join(dir, "agentic.config.yaml"), `project:\n  name: it\n  languages: [typescript]\n  default_base: main\n  tracker: ${t.impl}\n  git_host: none\n`);
        const call = () => callAdapter({ category: "tracker", impl: t.impl, fn: "tera_tracker_list_assigned", args: [process.env[t.assigneeVar]!], repoRoot: dir });
        const first = (await call()).parsed;
        assert.ok(validate(first), `${JSON.stringify(first)}\n${JSON.stringify(validate.errors)}`);
        const second = (await call()).parsed;
        assert.ok(validate(second), JSON.stringify(validate.errors));
        const keys = (v: unknown) => (v as { issues: { key: string }[] }).issues.map((i) => i.key).sort();
        assert.deepEqual(keys(second), keys(first));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // Read-only: assign is not exercised against a real tracker, since it would change real tickets.
    it(`${t.impl}: list_available validates, never lists the account's own tickets, and is repeatable (KT-131)`, { skip: skipReason(t.credentials, t.assigneeVar) }, async () => {
      const dir = mkdtempSync(join(tmpdir(), `tera-it-${t.impl}-available-`));
      try {
        writeFileSync(join(dir, "agentic.config.yaml"), `project:\n  name: it\n  languages: [typescript]\n  default_base: main\n  tracker: ${t.impl}\n  git_host: none\n`);
        const project = process.env["TERA_IT_TRACKER_PROJECT"] ?? "";
        const states = process.env["TERA_IT_BACKLOG_STATES"] ?? "To Do";
        const assignee = process.env[t.assigneeVar]!;
        const call = (fn: string, args: string[]) => callAdapter({ category: "tracker", impl: t.impl, fn, args, repoRoot: dir });
        const first = (await call("tera_tracker_list_available", [project, states, assignee])).parsed;
        assert.ok(validateAvailable(first), `${JSON.stringify(first)}\n${JSON.stringify(validateAvailable.errors)}`);
        const second = (await call("tera_tracker_list_available", [project, states, assignee])).parsed;
        const keys = (v: unknown) => (v as { issues: { key: string }[] }).issues.map((i) => i.key).sort();
        assert.deepEqual(keys(second), keys(first));
        const held = new Set(keys((await call("tera_tracker_list_assigned", [assignee])).parsed));
        assert.deepEqual(keys(first).filter((k) => held.has(k)), [], "a ticket the factory already holds is never offered again");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("tracker links against real Jira (credentialed, KT-212)", () => {
  const skip = !ENABLED ? "set TERA_INTEGRATION=1 (npm run test:integration)"
    : ["JIRA_BASE_URL", "JIRA_USER_EMAIL", "JIRA_API_TOKEN", "TERA_IT_JIRA_LINK_FROM", "TERA_IT_JIRA_LINK_TO"].filter((v) => !process.env[v]).map((v) => `credentials not supplied: ${v}`)[0] ?? false;

  it("jira: depends_on records the second issue as blocking the first, and is repeatable", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-it-link-"));
    try {
      writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: it\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
      const from = process.env["TERA_IT_JIRA_LINK_FROM"]!;
      const to = process.env["TERA_IT_JIRA_LINK_TO"]!;
      for (let i = 0; i < 2; i++) {
        const linked = (await callAdapter({ category: "tracker", impl: "jira", fn: "tera_tracker_link_issues", args: [from, to, "depends_on"], repoRoot: dir })).parsed as { ok: boolean };
        assert.equal(linked.ok, true, JSON.stringify(linked));
      }
      // Read back the way the loop reads blockers: the backlog listing's blocked_by.
      const listed = (await callAdapter({ category: "tracker", impl: "jira", fn: "tera_tracker_list_available", args: [from.split("-")[0]!, process.env["TERA_IT_BACKLOG_STATES"] ?? "To Do", ""], repoRoot: dir })).parsed as { issues: { key: string; blocked_by: string[] }[] };
      const issue = listed.issues.find((i) => i.key === from);
      assert.ok(issue, `${from} must be waiting in a backlog state for this test`);
      assert.deepEqual(issue.blocked_by.filter((k) => k === to), [to], "one Blocks link, however often it is asked for");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
