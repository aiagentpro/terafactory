// FR-INSTALL-01, NFR-INSTALL-01, design.md §13.5: an empty folder or
// repository starts with the example project from the setup screen. The
// reference project is committed on the default branch naming who chose it,
// with the chosen agent and signing on; a folder with anyone's files, or an
// agent that cannot work here, is refused with nothing written.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { terafactoryRoot } from "../../cli/src/adapters/loader.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import type { AgentReadiness } from "../../cli/src/harness/readiness.ts";
import { EXAMPLE_GITIGNORE, exampleStatus, runExampleSetup, type ExampleStatus, type SetupError } from "../../cli/src/services/setup.ts";
import { SetupPage } from "../../floor-client/src/components/SetupPage.tsx";
import { startFloor, type TestFloor } from "./helpers.ts";

const PACKAGE = terafactoryRoot();
const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const] };
const ready = (agent: string): AgentReadiness => (agent === "claude-code" ? { agent, installed: true, version: "2.1.0", signedIn: true, ready: true } : { agent, installed: false, ready: false, fix: "Install Codex: npm install -g @openai/codex" });
const deps = { readiness: ready };
const git = (cwd: string, ...args: string[]): string => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

// The commits need an identity (CI has no global one) and signing writes its key under HOME: both kept inside the test.
const saved: Record<string, string | undefined> = {};
const ENV = { HOME: "", GIT_AUTHOR_NAME: "CI", GIT_AUTHOR_EMAIL: "ci@test", GIT_COMMITTER_NAME: "CI", GIT_COMMITTER_EMAIL: "ci@test" };
let home: string;
before(() => {
  home = mkdtempSync(join(tmpdir(), "tera-example-home-"));
  for (const [k, v] of Object.entries({ ...ENV, HOME: home })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("start with the example project (KT-183)", () => {
  it("in an empty folder: becomes a repository on main, commits the reference project with the agent and signing, naming who chose it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    try {
      assert.equal(exampleStatus(dir, PACKAGE, deps).allowed, true);
      const r = await runExampleSetup(dir, PACKAGE, OP, { agent: "claude-code", sign: true }, deps);
      assert.equal(r.committed, true);
      assert.match(r.signing_key ?? "", /^demo-\d{8}$/);
      assert.equal(git(dir, "branch", "--show-current"), "main");
      assert.equal(git(dir, "status", "--porcelain"), "", "everything the setup wrote is committed");
      const log = git(dir, "log", "--format=%s%n%b");
      assert.match(log, /Start with the example project \(terafactory floor\)\nTera-Operator: op\nTera-Roles: admin, engineering_lead/);
      assert.match(log, /Turn on certificate signing/);
      for (const f of ["agentic.config.yaml", "WORKFLOW.md", "AGENTS.md", "kanban.md", "PRD.md", "src/operation.ts", "test/operation.test.ts"]) assert.ok(existsSync(join(dir, f)), f);
      assert.equal(existsSync(join(dir, "node_modules")), false, "a source checkout's build output is never copied");
      const config = await loadConfig(dir, PACKAGE);
      assert.equal(config.factory.harness, "claude-code");
      assert.equal(config.signing.provider, "ssh");
      assert.match(readFileSync(join(dir, "kanban.md"), "utf8"), /## Ready\n- \[DEMO-1\]/);
      assert.ok(readdirSync(join(home, ".config", "terafactory", "keys")).some((k) => k.startsWith("demo-")), "the private key is outside the repository");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the example's .gitignore even from an installed package, which never holds one", async () => {
    assert.equal(EXAMPLE_GITIGNORE, readFileSync(join(PACKAGE, "examples", "demo-spec", ".gitignore"), "utf8"), "the copy setup writes matches the example's own");
    const pkg = mkdtempSync(join(tmpdir(), "tera-example-pkg-"));
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    try {
      // The example as npm packs it: every file but the .gitignore.
      cpSync(join(PACKAGE, "examples"), join(pkg, "examples"), { recursive: true, filter: (src) => !/(\.gitignore|node_modules|test-results\.xml|\.env)$/.test(src) });
      await runExampleSetup(dir, pkg, OP, { agent: "none", sign: false }, deps);
      assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), EXAMPLE_GITIGNORE);
      assert.ok(git(dir, "ls-files").split("\n").includes(".gitignore"));
    } finally {
      rmSync(pkg, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("in an empty folder inside another repository: gets a repository of its own and never touches the outer one", async () => {
    const outer = mkdtempSync(join(tmpdir(), "tera-example-outer-"));
    try {
      git(outer, "init", "-q", "-b", "main");
      writeFileSync(join(outer, "theirs.txt"), "theirs\n");
      git(outer, "add", "-A");
      git(outer, "commit", "-qm", "outer");
      const dir = join(outer, "try");
      spawnSync("mkdir", [dir]);
      const s = exampleStatus(dir, PACKAGE, deps);
      assert.deepEqual([s.allowed, s.init], [true, true]);
      await runExampleSetup(dir, PACKAGE, OP, { agent: "none", sign: false }, deps);
      assert.equal(git(outer, "log", "--format=%s"), "outer", "nothing committed to the outer repository");
      assert.equal(git(dir, "rev-parse", "--show-toplevel"), realpathSync(dir));
      assert.match(git(dir, "log", "--format=%s"), /Start with the example project/);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("in an empty repository on another branch: records that branch as the default base", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    try {
      git(dir, "init", "-q", "-b", "trunk");
      const r = await runExampleSetup(dir, PACKAGE, OP, { agent: "none", sign: false }, deps);
      assert.deepEqual([r.committed, r.signing_key], [true, null]);
      const config = await loadConfig(dir, PACKAGE);
      assert.deepEqual([config.project.default_base, config.factory.harness], ["trunk", "none"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a folder with anyone's files and an agent that cannot work here, writing nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "notes.txt"), "mine\n");
      const s = exampleStatus(dir, PACKAGE, deps);
      assert.equal(s.allowed, false);
      assert.match(s.reason!, /empty folder or repository/);
      await assert.rejects(runExampleSetup(dir, PACKAGE, OP, { agent: "claude-code", sign: false }, deps), (e: SetupError) => e.failure_mode === "setup.not_empty");
      rmSync(join(dir, "notes.txt"));
      await assert.rejects(runExampleSetup(dir, PACKAGE, OP, { agent: "codex", sign: false }, deps), (e: SetupError) => e.failure_mode === "setup.agent_not_ready" && /npm install -g @openai\/codex/.test(e.message));
      assert.deepEqual(readdirSync(dir), [".git"], "nothing written");
      assert.equal(exampleStatus(dir, join(dir, "no-package"), deps).available, false, "an installation without the example says so");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is not offered on the hosted platform, whose projects start from an idea, a repository or legacy code (KT-658)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      const s = exampleStatus(dir, PACKAGE, { ...deps, hosted: true });
      assert.deepEqual([s.available, s.allowed, s.reason], [false, false, "on terafactory a project starts from an idea, a repository or legacy code"]);
      await assert.rejects(runExampleSetup(dir, PACKAGE, OP, { agent: "none", sign: true }, { ...deps, hosted: true }), (e: SetupError) => e.failure_mode === "setup.example_unavailable");
      assert.deepEqual(readdirSync(dir), [".git"], "nothing written");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("on a server, checks the agents against the credentials saved there, never a sign-in to the server's own CLIs (KT-658)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-example-"));
    const was = process.env["TERA_SERVER_DATA"];
    try {
      git(dir, "init", "-q", "-b", "main");
      process.env["TERA_SERVER_DATA"] = dir;
      const agents = exampleStatus(dir, PACKAGE).agents;
      for (const a of agents) assert.doesNotMatch(a.fix ?? "", /auth login|codex login/, `${a.agent} is never fixed by a terminal on the server`);
    } finally {
      if (was === undefined) delete process.env["TERA_SERVER_DATA"];
      else process.env["TERA_SERVER_DATA"] = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the setup screen offers the example project (KT-183)", () => {
  let root: string;
  let floor: TestFloor;
  let done = 0;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-example-floor-"));
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "rev", roles: ["reviewer"] }] } }, { setup: { onDone: () => (done += 1), terafactoryRoot: PACKAGE, example: deps } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown) => floor.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("only to a role that may configure policy, with a closed set of agents", async () => {
    await floor.signIn("rev");
    assert.equal((await post("/api/actions/setup-example", { agent: "claude-code", sign: false })).status, 403);
    await floor.signIn("op");
    const bad = await post("/api/actions/setup-example", { agent: "gpt-rogue", sign: false });
    assert.deepEqual([bad.status, JSON.parse(bad.body).failure_mode], [400, "floor.bad_request"]);
    assert.deepEqual(readdirSync(root), [], "nothing written");
  });

  it("says an empty folder can start with it, then sets it up and lands on the board", async () => {
    await floor.signIn("op");
    const status = JSON.parse((await floor.call("/api/setup")).body) as { git: boolean; example: ExampleStatus };
    assert.equal(status.git, false);
    assert.equal(status.example.allowed, true);
    assert.deepEqual(status.example.agents.map((a) => [a.agent, a.ready]), [["claude-code", true], ["codex", false], ["opencode", false]]);
    const r = await post("/api/actions/setup-example", { agent: "claude-code", sign: false });
    assert.equal(r.status, 202, r.body);
    assert.equal(JSON.parse(r.body).next, "/");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, 1, "the full floor takes over");
    assert.match(git(root, "log", "-1", "--format=%B"), /Tera-Operator: op/);
  });

  it("renders the example first in an empty folder, and says why an agent cannot be chosen", () => {
    const example: ExampleStatus = { available: true, allowed: true, reason: null, init: true, agents: [ready("claude-code"), ready("codex")] };
    const empty = renderToString(<SetupPage initial={{ git: false, configured: false, name: "try", branch: null, dirty: [], writes: [], example }} />);
    assert.match(empty, /<h1 id="setup-title">Start here<\/h1>/);
    assert.match(empty, /Start with the example project/);
    assert.match(empty, /value="claude-code" checked\/>/);
    assert.match(empty, /value="codex"[^>]*disabled[\s\S]*not ready: Install Codex/);
    assert.match(empty, /type="checkbox" checked\/>Sign them/);
    assert.doesNotMatch(empty, /Set up this repository<\/button>/, "an empty folder has nothing of its own to set up");
    assert.doesNotMatch(empty, /Connect the tracker/, "the example lands on the board, so the own-repository steps are not shown");
    const nested = renderToString(<SetupPage initial={{ git: true, configured: false, name: "try", branch: "main", dirty: ["../other/file"], writes: ["agentic.config.yaml"], example }} />);
    assert.doesNotMatch(nested, /Set up this repository<\/button>/, "a folder inside another repository is not offered the outer one's setup");
    const repo = renderToString(<SetupPage initial={{ git: true, configured: false, name: "try", branch: "main", dirty: [], writes: ["agentic.config.yaml"], example: { ...example, init: false } }} />);
    assert.match(repo, /Start with the example project[\s\S]*Or set up this repository as it is[\s\S]*Set up this repository<\/button>/);
    const own = renderToString(<SetupPage initial={{ git: true, configured: false, name: "billing", branch: "main", dirty: [], writes: ["agentic.config.yaml"], example: { ...example, allowed: false, reason: "not empty" } }} />);
    assert.doesNotMatch(own, /Start with the example project/, "a repository with its own files is set up as it is");
  });
});
