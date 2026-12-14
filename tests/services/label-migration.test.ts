// ADR-100: a GitHub project that took issues by assignment before intake
// moved to the label keeps the issues it took. The real GitHub adapter runs;
// only gh is a fake on PATH.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { labelTakenIssues } from "../../cli/src/services/backlog.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const FAKE_BIN = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
const issue = (number: number, assignees: string[]) => ({ number, title: `Issue ${number}`, body: "", state: "OPEN", labels: [], url: `https://github.com/o/r/issues/${number}`, updatedAt: null, assignees: assignees.map((login) => ({ login })) });

describe("moving a GitHub project's taken issues to the label (ADR-100)", () => {
  it("labels only the open issues the factory took that are assigned to its old account", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-label-migration-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: github\n  git_host: none\n");
      const log = join(root, "requests.log");
      const routes = join(root, "routes.json");
      writeFileSync(log, "");
      writeFileSync(routes, JSON.stringify([
        { match: "issue list", body: [issue(1, ["old-bot"]), issue(2, ["old-bot"]), issue(3, ["alice"]), issue(4, ["old-bot", "alice"])] },
        { match: "issue edit", body: "" },
      ]));
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_GH_ROUTES: routes, GH_REPO: "o/r" };
      const moved = await labelTakenIssues(root, { kind: "github", account: "old-bot", taken: new Set(["1", "3", "4"]), env, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(moved, { labelled: ["1", "4"] }, "#2 was never taken and #3 is a person's");
      const edits = readFileSync(log, "utf8").trim().split("\n").filter((l) => l.startsWith("issue edit"));
      assert.deepEqual(edits, ["issue edit 1 --repo o/r --add-label terafactory", "issue edit 4 --repo o/r --add-label terafactory"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says why when the tracker cannot be read, labelling nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-label-migration-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: github\n  git_host: none\n");
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_GH_FAIL: "1", GH_REPO: "o/r" };
      const moved = await labelTakenIssues(root, { kind: "github", account: "old-bot", taken: new Set(["1"]), env, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(moved.labelled, []);
      assert.match(moved.error ?? "", /gh_issue_list_failed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
