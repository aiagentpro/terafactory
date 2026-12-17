// the credentials the product asks for are one list that
// the doctor, the Connections page, the env template and docs/credentials.md
// all read, so none can drift from what the adapters actually use.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { GIT_HOST_ENV_REQS, TRACKER_ENV_REQS } from "../../cli/src/config/adapter-env.ts";
import { credentialsMarkdown } from "../../cli/src/config/credentials-reference.ts";
import { AGENT_CREDENTIAL_KINDS } from "../../cli/src/harness/agent-credentials.ts";
import { runInit } from "../../cli/src/cli/init.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dirname, "../..");
const impls = (category: string): string[] => readdirSync(join(ROOT, "factory", "adapters", category)).filter((f) => f.endsWith(".sh")).map((f) => f.replace(/\.sh$/, ""));

describe("the credentials reference", () => {
  it("is docs/credentials.md, written from the tables the doctor and Connections read", () => {
    assert.equal(readFileSync(join(ROOT, "docs", "credentials.md"), "utf8"), `${credentialsMarkdown()}\n`, "run npm run docs:credentials");
  });

  it("separates running locally on the agent's own sign-in from a Team Server's saved credentials, with no claim that a sign-in is never used", () => {
    const page = readFileSync(join(ROOT, "docs", "credentials.md"), "utf8");
    assert.match(page, /^### Running locally$/m);
    assert.match(page, /^### On a Team Server$/m);
    for (const cmd of ["claude auth status", "claude auth login", "codex login status", "codex login", "opencode auth login"]) assert.ok(page.includes(`\`${cmd}\``), cmd);
    assert.match(page, /that vendor's terms/);
    assert.doesNotMatch(page, /A person's subscription sign-in is not used/);
    assert.doesNotMatch(page, /Developing the engine on a laptop/);
  });

  it("says for every secret where to get it and what it may do, and for every agent credential where its key is", () => {
    for (const reqs of [...Object.values(TRACKER_ENV_REQS), ...Object.values(GIT_HOST_ENV_REQS)]) {
      for (const r of reqs ?? []) {
        if (r.secret === true && r.optional !== true) {
          assert.ok(r.url, `${r.var} has no link`);
          assert.ok(r.permissions, `${r.var} has no permissions`);
        }
      }
    }
    for (const kinds of Object.values(AGENT_CREDENTIAL_KINDS)) for (const k of kinds) assert.ok(k.help?.url, `${k.label} has no link`);
    const jira = TRACKER_ENV_REQS["jira"]!.find((r) => r.var === "JIRA_API_TOKEN")!;
    assert.match(jira.permissions!, /account only the factory uses/);
    assert.match(jira.permissions!, /Browse projects, Edit issues, Transition issues, Add comments and Assign issues/);
    const gh = GIT_HOST_ENV_REQS["github"]!.find((r) => r.var === "GH_TOKEN")!;
    assert.doesNotMatch(gh.hint + gh.permissions!, /pull_requests/, "a fine-grained permission is not a classic scope");
  });

  it("names only the git hosts and trackers there is an adapter for", () => {
    const schema = parseYaml(readFileSync(join(ROOT, "factory", "schema", "agentic.config.schema.yaml"), "utf8")) as { properties: { project: { properties: { git_host: { enum: string[] }; tracker: { enum: string[] } } } } };
    assert.deepEqual([...schema.properties.project.properties.git_host.enum].sort(), impls("git").sort());
    for (const t of schema.properties.project.properties.tracker.enum) assert.ok(t === "custom" || impls("tracker").includes(t), `tracker ${t} has no adapter`);
    assert.deepEqual(Object.keys(GIT_HOST_ENV_REQS).sort(), ["github"]);
  });

  it("covers every variable the tracker and git-host adapters read", () => {
    const known = new Set([...Object.values(TRACKER_ENV_REQS), ...Object.values(GIT_HOST_ENV_REQS)].flatMap((rs) => (rs ?? []).map((r) => r.var)));
    const INTERNAL = new Set(["GITHUB_API_URL", "GITHUB_APP_PRIVATE_KEY_PATH"]);
    for (const [category, names] of [["tracker", impls("tracker")], ["git", impls("git")]] as const) {
      for (const impl of names) {
        const text = readFileSync(join(ROOT, "factory", "adapters", category, `${impl}.sh`), "utf8");
        for (const m of text.matchAll(/\$\{?((?:JIRA|LINEAR|GH|GITHUB)_[A-Z_]+)/g)) {
          assert.ok(known.has(m[1]!) || INTERNAL.has(m[1]!), `${category}/${impl}.sh reads ${m[1]}, which adapter-env.ts does not list`);
        }
      }
    }
  });

  it("writes an env template that lists each variable, with no model provider that is not there", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-envtpl-"));
    try {
      runInit({ cwd: dir, projectName: "x" });
      const template = readFileSync(join(dir, ".env.example.tera"), "utf8");
      for (const v of ["GH_TOKEN", "JIRA_API_TOKEN", "JIRA_BASE_URL", "JIRA_USER_EMAIL", "LINEAR_API_KEY", "LINEAR_TEAM_ID", "TERA_SIGNING_SSH_KEY"]) assert.match(template, new RegExp(`^${v}=`, "m"), v);
      assert.doesNotMatch(template, /llm\.provider|GITLAB|BITBUCKET|DATADOG|SMTP/);
      assert.match(template, /docs\/credentials\.md/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
