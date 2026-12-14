// the tracker's own status follows the unit where WORKFLOW.md maps
// it. kanban.md cards move section; Jira tickets transition (by name or
// target status), already-there is fine; unmapped states leave the ticket
// alone; a refusal is a reported write-back error that never blocks the
// unit; a bad map is a configuration error before any ticket is touched.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce, OrchestratorConfigError, statusMapFrom } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { syncTrackerStatus } from "../../cli/src/services/tracker-status.ts";
import { TrackerWriteBackError } from "../../cli/src/services/writeback.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const agent = (): HarnessClient => {
  const none = new NoneHarnessClient();
  return { run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
};

function withStatusMap(root: string, map: string): void {
  const wf = join(root, "WORKFLOW.md");
  writeFileSync(wf, readFileSync(wf, "utf8").replace("  terminal_states: [Done]", `  terminal_states: [Done]\n  status_map: ${map}`));
  spawnSync("git", ["commit", "-qam", "status map"], { cwd: root });
}

describe("tracker status follows the unit (kanban.md)", () => {
  it("moves a certified card to Done, with its description", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "# Backlog\n\n## Ready\n- [CERT-1] Write built.txt\n  Done when built.txt says ok.\n\n## Done\n");
      withStatusMap(f.root, "{ certified: Done }");
      const s = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.equal(s.dispatched[0]!.kind, "verifying");
      assert.deepEqual(s.writebackErrors, []);
      assert.equal(readFileSync(join(f.root, "kanban.md"), "utf8"), "# Backlog\n\n## Ready\n\n## Done\n- [CERT-1] Write built.txt\n  Done when built.txt says ok.\n");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a status map with an unknown unit state before touching any ticket", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      withStatusMap(f.root, "{ shipped: Done }");
      await assert.rejects(runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() }), OrchestratorConfigError);
    } finally {
      f.cleanup();
    }
  });
});

// QA (2026-10-17): credit-decisions' merged issues stayed open on GitHub, its WORKFLOW.md mapping no status.
describe("a merged ticket moves to the first terminal state when nothing is mapped", () => {
  const workflow = (tracker: Record<string, unknown>) => ({ config: { tracker }, prompt_template: "" }) as unknown as Parameters<typeof statusMapFrom>[0];

  it("defaults only without a status_map", () => {
    assert.deepEqual(statusMapFrom(workflow({ active_states: ["Ready"], terminal_states: ["Done"] })), { merged: "Done" });
    assert.deepEqual(statusMapFrom(workflow({ active_states: ["Ready"], terminal_states: ["Done"], status_map: { certified: "In Review" } })), { certified: "In Review" }, "a person's map is kept as written");
  });

  it("closes the GitHub issue", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-status-github-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: github\n  git_host: none\n");
      writeFileSync(join(root, "response.json"), "");
      writeFileSync(join(root, "log"), "");
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${resolve(import.meta.dirname, "../adapters/fixtures/fake-bin")}:${process.env["PATH"] ?? ""}`, FAKE_LOG: join(root, "log"), FAKE_GH_RESPONSE: join(root, "response.json"), GH_REPO: "o/r" };
      const map = statusMapFrom(workflow({ active_states: ["Ready"], terminal_states: ["Done"] }));
      assert.equal(await syncTrackerStatus({ kind: "github", kanbanPath: "kanban.md", issueKey: "1", state: "merged", statusMap: map, repoRoot: root, env, terafactoryRoot: REPO_ROOT }), "Done");
      assert.match(readFileSync(join(root, "log"), "utf8"), /^issue close 1 --repo o\/r/m);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tracker status follows the unit (Jira through the adapter)", () => {
  const FAKE_BIN = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
  function jira(routes: unknown[]) {
    const root = mkdtempSync(join(tmpdir(), "tera-status-jira-"));
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    writeFileSync(join(root, "routes.json"), JSON.stringify(routes));
    writeFileSync(join(root, "log"), "");
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: join(root, "log"), FAKE_CURL_ROUTES: join(root, "routes.json"), JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub" };
    const calls = () => readFileSync(join(root, "log"), "utf8").trim().split("\n").filter(Boolean).map((l) => { const [u, , m] = l.split("\t"); return `${m} ${u!.replace("https://jira.example.test/rest/api/3", "")}`; });
    return { root, env, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  const base = (root: string, env: NodeJS.ProcessEnv) => ({ kind: "jira", kanbanPath: "kanban.md", issueKey: "KT-20", repoRoot: root, env, statusMap: { building: "In Progress", certified: "Done" } });

  it("transitions by the target status name, and treats already-there as done", async () => {
    const j = jira([
      { match: "GET /issue/KT-20/transitions", body: { transitions: [{ id: "21", name: "Start work", to: { name: "In Progress" } }] } },
      { match: "POST /issue/KT-20/transitions", status: 204, body: "" },
      { match: "GET /issue/KT-20?fields=status", body: { fields: { status: { name: "Done" } } } },
    ]);
    try {
      assert.equal(await syncTrackerStatus({ ...base(j.root, j.env), state: "building" }), "In Progress");
      assert.ok(j.calls().includes("POST /issue/KT-20/transitions"));
      assert.equal(await syncTrackerStatus({ ...base(j.root, j.env), state: "certified" }), "Done", "no transition to Done, but the ticket is already Done");
      assert.equal(await syncTrackerStatus({ ...base(j.root, j.env), state: "verifying" }), null, "an unmapped state leaves the ticket alone");
    } finally {
      j.cleanup();
    }
  });

  it("reports a refusal as a write-back error", async () => {
    const j = jira([
      { match: "GET /issue/KT-20/transitions", body: { transitions: [] } },
      { match: "GET /issue/KT-20?fields=status", body: { fields: { status: { name: "Backlog" } } } },
    ]);
    try {
      await assert.rejects(syncTrackerStatus({ ...base(j.root, j.env), state: "building" }), (e: unknown) => e instanceof TrackerWriteBackError && /transition_not_found/.test(e.message));
    } finally {
      j.cleanup();
    }
  });
});
