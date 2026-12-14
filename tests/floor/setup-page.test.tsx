// on the floor: in setup mode only setup is served, only a role that
// may configure policy may set the repository up (ADR-048), and the page says
// what it writes and why it cannot proceed; the steps lead to the board.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import type { SetupStatus } from "../../cli/src/services/setup.ts";
import { SetupPage, SetupSteps } from "../../floor-client/src/components/SetupPage.tsx";
import { startFloor, type TestFloor } from "./helpers.ts";

const STATUS: SetupStatus = { git: true, configured: false, name: "billing", branch: "main", dirty: [], writes: ["agentic.config.yaml", "WORKFLOW.md"] };

describe("setup mode (KT-175)", () => {
  let root: string;
  let floor: TestFloor;
  let done = 0;
  let home = "";
  let savedHome: string | undefined;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-setup-floor-"));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    // Repo-local identity: setup commits with plain `git commit`, and CI runners have no global identity.
    spawnSync("git", ["config", "user.name", "CI"], { cwd: root });
    spawnSync("git", ["config", "user.email", "ci@test"], { cwd: root });
    writeFileSync(join(root, "README.md"), "x\n");
    spawnSync("git", ["add", "-A"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "init"], { cwd: root });
    // Setup turns signing on: its key goes to a home of the test's own, and the machine's agents and gh are not asked.
    home = mkdtempSync(join(tmpdir(), "tera-setup-home-"));
    savedHome = process.env["HOME"];
    process.env["HOME"] = home;
    const defaults = { readiness: (agent: string) => ({ agent, installed: agent === "claude-code", ready: agent === "claude-code", version: "2.1.0" }), githubSignedIn: () => false };
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "rev", roles: ["reviewer"] }] } }, { setup: { onDone: () => (done += 1), defaults } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("lets only a role that may configure policy set the repository up", async () => {
    await floor.signIn("rev");
    assert.equal(JSON.parse((await floor.call("/api/me")).body).actions.configure, false);
    assert.equal((await floor.call("/api/setup")).status, 403);
    assert.equal((await floor.call("/api/actions/setup", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal(done, 0);
  });

  it("serves nothing but setup until it is done", async () => {
    await floor.signIn("op");
    for (const path of ["/api/floor", "/api/shell", "/api/settings", "/api/units/X"]) assert.equal((await floor.call(path)).status, 404, path);
    const r = await floor.call("/api/actions/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "billing" }) });
    assert.equal(r.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, 1, "the full floor is told to take over once the answer has left");
    const again = await floor.call("/api/actions/setup", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.deepEqual([again.status, JSON.parse(again.body).failure_mode], [409, "setup.already_set_up"]);
  });

  it("the page says what it writes, and why it cannot proceed on a dirty tree", () => {
    const html = renderToString(<SetupPage initial={STATUS} />);
    assert.match(html, /Set up this repository/);
    assert.match(html, /value="billing"/);
    assert.match(html, /Setup writes agentic\.config\.yaml, WORKFLOW\.md \(keeping any you already have\) and commits them on main/);
    const dirty = renderToString(<SetupPage initial={{ ...STATUS, dirty: ["src/a.ts"] }} />);
    assert.match(dirty, /role="alert">Commit or stash your changes first[^<]*src\/a\.ts/);
    assert.match(dirty, /<button type="submit"[^>]*disabled/);
    assert.match(renderToString(<SetupPage initial={{ ...STATUS, git: false }} />), /not a git repository/);
  });

  it("shows what setup will decide before anything is written (KT-188)", async () => {
    const view = renderToString(<SetupPage initial={{ ...STATUS, decisions: [{ setting: "Agent", value: "claude-code", why: "installed and signed in" }, { setting: "Checks", value: "command.install, command.test_unit", why: "the commands .github/workflows/ci.yml runs, each required to certify" }] }} />);
    assert.match(view, /What setup decides for you[\s\S]*<dt>Agent<\/dt><dd><strong>claude-code<\/strong> <span class="muted">installed and signed in<\/span>[\s\S]*<dt>Checks<\/dt>/);
  });

  it("on the hosted platform, offers no sample sign-ins and speaks of the organization, not this machine (KT-354)", () => {
    const local = renderToString(<SetupPage initial={{ ...STATUS, decisions: [{ setting: "Signing", value: "on", why: "x" }] }} />);
    assert.match(local, /sample sign-in for each role/);
    const hosted = renderToString(<SetupPage initial={{ ...STATUS, hosted: true, decisions: [{ setting: "Signing", value: "on", why: "x" }] }} />);
    assert.doesNotMatch(hosted, /sample sign-in/);
    assert.match(hosted, /your organization&#39;s connections|your organization's connections/);
  });

  it("offers origin's branches, and committing straight to the branch, with a pull request by default (KT-354)", () => {
    const html = renderToString(<SetupPage initial={{ ...STATUS, branch: "develop", branches: ["develop", "main"] }} />);
    assert.match(html, /<select id="setup-base"[^>]*>.*<option[^>]*value="develop"/);
    assert.match(html, /with a pull request into develop for you to review and merge/);
    assert.match(html, /Commit straight to develop, without a pull request\. If the branch is protected, a pull request is opened instead\./);
    assert.match(html, /<input type="checkbox"\/?>?/);
    const local = renderToString(<SetupPage initial={STATUS} />);
    assert.doesNotMatch(local, /setup-base|Commit straight/, "no remote: nothing to choose, nothing to push");
  });

  it("walks Connections and Settings to the board", () => {
    const html = renderToString(<SetupSteps at="connections" />);
    assert.match(html, /aria-current="step"[^>]*>Connect the tracker, git host and signing/);
    assert.match(html, /href="\/settings\?setup=1"[^>]*>Next: Choose the agent and checks/);
    assert.match(renderToString(<SetupSteps at="settings" />), /href="\/environment\?setup=1"[^>]*>Next: Prove the environment/);
    assert.match(renderToString(<SetupSteps at="prove" />), /href="\/"[^>]*>Next: Start the line on the board/);
  });
});
