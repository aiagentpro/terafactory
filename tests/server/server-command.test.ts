// `terafactory server` prepares the volume, checks out each
// project server.yaml lists (TERA_SERVER_REPO added once), keeps each
// project's line running across container restarts unless a person stopped
// it, serves one floor over all of them, and stops every line with the
// container.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseServerArgs, runServer, serverProjects, type ServerDeps } from "../../cli/src/cli/server.ts";
import { checkoutProject, projectName, ServerProjectError } from "../../cli/src/server/project.ts";
import { serverConfigPath } from "../../cli/src/server/server-config.ts";
import { linePath } from "../../cli/src/loop/line.ts";
import { floorStatusPath } from "../../cli/src/runtime/process-status.ts";
import { recordOperatorAction } from "../../cli/src/floor/audit.ts";
import { FloorAuth } from "../../cli/src/floor/auth.ts";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=t@test", "-c", "user.name=T", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function repoAt(dir: string, setUp: boolean): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (setUp) writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: demo\n");
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

interface Recorded { listened?: { bind: string; provider: string; setupCode: boolean }; served: string[]; started: string[]; stopped: string[]; stop?: () => void; err: string; refuseIdentity?: string; floors: string[] }

/** A clone that copies a local origin; any other URL fails like an unreachable host. */
const localClone = (repo: string, into: string): { ok: boolean; detail: string } => {
  if (!existsSync(repo)) return { ok: false, detail: "could not resolve host" };
  const r = spawnSync("git", ["clone", "-q", repo, into], { encoding: "utf8" });
  return { ok: r.status === 0, detail: r.stderr };
};

function deps(env: NodeJS.ProcessEnv, rec: Recorded, onListen: () => void = () => undefined): ServerDeps {
  return {
    env,
    now: () => new Date("2026-10-05T10:00:00Z"),
    clone: localClone,
    startLine: (root) => { rec.started.push(root); return { ok: true }; },
    stopLine: async (root) => { rec.stopped.push(root); },
    onStop: (stop) => { rec.stop = stop; },
    gitHostIdentity: async () => rec.refuseIdentity ?? null,
    auth: async () => new FloorAuth({ identity: { provider: "local" }, publicUrl: "http://localhost", secure: false }),
    projectFloor: async (root) => {
      rec.floors.push(root);
      return existsSync(join(root, "agentic.config.yaml")) ? { handler: () => undefined } : { detail: "not set up yet" };
    },
    listen: async (_handler, bind, provider, setupCode) => { rec.listened = { bind, provider, setupCode }; onListen(); return 0; },
    out: () => undefined,
    err: (t) => { rec.err += t; },
  };
}

const fresh = (): Recorded => ({ served: [], started: [], stopped: [], err: "", floors: [] });

function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tera-server-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("terafactory server", () => {
  it("reads flags over the environment, with the image's defaults", () => {
    assert.deepEqual(parseServerArgs([], {}), { data: "/data", bind: "0.0.0.0:7433" });
    assert.deepEqual(parseServerArgs(["--repo", "https://x/a.git"], { TERA_SERVER_REPO: "https://x/b.git", TERA_PUBLIC_URL: "https://f.example", TERA_SERVER_DATA: "/v" }), { data: "/v", bind: "0.0.0.0:7433", repo: "https://x/a.git", publicUrl: "https://f.example" });
    assert.throws(() => parseServerArgs(["--yolo"], {}), /unknown flag/);
    assert.throws(() => parseServerArgs(["--repo"], {}), /needs a value/);
  });

  it("names a checkout after its repository", () => {
    assert.equal(projectName("https://github.com/acme/app.git"), "app");
    assert.equal(projectName("git@github.com:acme/app.git"), "app");
    assert.equal(projectName("/srv/repos/app/"), "app");
    assert.throws(() => projectName("https://x/.."), ServerProjectError);
  });

  it("clones a project once and reuses its checkout, refusing with what to do otherwise", () => withTmp(async (dir) => {
    const origin = join(dir, "origin", "app");
    repoAt(origin, true);
    const repos = join(dir, "repos");
    mkdirSync(repos);
    const first = checkoutProject(repos, "app", origin, localClone);
    assert.ok(existsSync(join(first, "agentic.config.yaml")));
    let cloned = false;
    assert.equal(checkoutProject(repos, "app", origin, () => { cloned = true; return { ok: true, detail: "" }; }), first);
    assert.equal(cloned, false);
    assert.throws(() => checkoutProject(repos, "web", "https://example.invalid/acme/web.git", localClone), (e: unknown) => e instanceof ServerProjectError && e.failure_mode === "server.clone_failed" && /could not resolve host/.test(e.message));
    mkdirSync(join(repos, "loose"));
    assert.throws(() => checkoutProject(repos, "loose", origin, localClone), (e: unknown) => e instanceof ServerProjectError && e.failure_mode === "server.not_a_repository");
  }));

  it("adds TERA_SERVER_REPO to server.yaml once, and adopts the checkouts a server before server.yaml left", () => withTmp(async (dir) => {
    const data = join(dir, "data");
    mkdirSync(join(data, "repos"), { recursive: true });
    assert.deepEqual(serverProjects(data, join(data, "repos"), "https://github.com/acme/app.git").projects, [{ name: "app", repo: "https://github.com/acme/app.git" }]);
    assert.deepEqual(serverProjects(data, join(data, "repos"), "https://github.com/acme/app.git").projects.length, 1);
    const legacy = join(dir, "legacy");
    repoAt(join(legacy, "repos", "old"), true);
    assert.deepEqual(serverProjects(legacy, join(legacy, "repos"), undefined).projects.map((p) => p.name), ["old"]);
    assert.ok(existsSync(serverConfigPath(legacy)));
  }));

  it("serves every project behind the proxy, starts each set-up line, and clears the replaced container's records", () => withTmp(async (dir) => {
    const data = join(dir, "data");
    const app = join(dir, "origin", "app");
    const web = join(dir, "origin", "web");
    const draft = join(dir, "origin", "draft");
    repoAt(app, true);
    repoAt(web, true);
    repoAt(draft, false);
    mkdirSync(data, { recursive: true });
    writeFileSync(serverConfigPath(data), `projects:\n  - { repo: ${app} }\n  - { name: web, repo: ${web}, team: payments }\n  - { repo: ${draft} }\nmax_concurrent: 3\nsandbox: { image: "terafactory-server@sha256:${"c".repeat(64)}", memory: 4g }\n`);
    // A pid from the container this one replaced: in a new container it may be anyone's.
    const appRoot = join(data, "repos", "app");
    repoAt(appRoot, true);
    mkdirSync(join(appRoot, ".terafactory", "runtime"), { recursive: true });
    writeFileSync(linePath(appRoot), JSON.stringify({ schema_version: 1, pid: process.pid, host: "terafactory" }));
    const rec = fresh();
    const env: NodeJS.ProcessEnv = { TERA_SERVER_DATA: data, HOME: join(data, "home") };
    assert.equal(await runServer([], deps(env, rec)), 0);
    assert.deepEqual(rec.listened, { bind: "0.0.0.0:7433", provider: "local", setupCode: true });
    assert.deepEqual(rec.started.sort(), [join(data, "repos", "app"), join(data, "repos", "web")], "a project not set up starts no line");
    assert.equal(rec.floors.length, 3);
    assert.ok(!existsSync(linePath(appRoot)) || JSON.parse(readFileSync(linePath(appRoot), "utf8")).pid !== process.pid);
    assert.ok(!existsSync(floorStatusPath(join(data, "repos", "web"))), "each project's floor record is removed when the server stops");
    assert.equal(env["TERA_SERVER_MAX_CONCURRENT"], "3", "every line holds the server's own limit");
    assert.deepEqual(JSON.parse(env["TERA_SERVER_SANDBOX"]!), { image: `terafactory-server@sha256:${"c".repeat(64)}`, memory: "4g" }, "every line runs local sessions in the server's sandbox");
    assert.equal(rec.err, "");
  }));

  it("leaves a line stopped when a person stopped it", () => withTmp(async (dir) => {
    const data = join(dir, "data");
    const root = join(data, "repos", "app");
    repoAt(root, true);
    recordOperatorAction(root, { id: "op", roles: ["engineering_lead"], provider: "local" }, { runId: "run-1", action: "stop_line", target: "line", outcome: "stopped 1" });
    const rec = fresh();
    await runServer([], deps({ TERA_SERVER_DATA: data, HOME: join(data, "home") }, rec));
    assert.deepEqual(rec.started, []);
  }));

  it("stops every project's line before it exits when the container is stopped", () => withTmp(async (dir) => {
    const data = join(dir, "data");
    repoAt(join(data, "repos", "app"), true);
    repoAt(join(data, "repos", "web"), true);
    const rec = fresh();
    await runServer([], deps({ TERA_SERVER_DATA: data, HOME: join(data, "home") }, rec, () => rec.stop?.()));
    assert.deepEqual(rec.stopped.sort(), [join(data, "repos", "app"), join(data, "repos", "web")]);
  }));

  it("starts with no project, its first sign-in behind a setup code it prints (KT-315)", () => withTmp(async (dir) => {
    const empty = join(dir, "empty");
    const none = fresh();
    let out = "";
    const d = deps({ TERA_SERVER_DATA: empty, HOME: join(empty, "home") }, none);
    assert.equal(await runServer([], { ...d, out: (t) => { out += t; } }), 0);
    assert.deepEqual(none.listened, { bind: "0.0.0.0:7433", provider: "local", setupCode: true });
    assert.match(out, /No project yet/);
    assert.match(out, /First sign-in: open the floor\/auth\/login and enter the setup code [0-9a-f]{10}-[0-9a-f]{10}-[0-9a-f]{10}/);
    assert.equal(existsSync(join(empty, "setup-code.json")), true);
    assert.doesNotMatch(readFileSync(join(empty, "setup-code.json"), "utf8"), new RegExp(/code ([0-9a-f-]{32})/.exec(out)![1]!), "only the code's hash is kept");
  }));

  it("refuses with a code of its own: a newer volume, the App refused, server.yaml invalid", () => withTmp(async (dir) => {

    const data = join(dir, "data");
    repoAt(join(data, "repos", "app"), false);
    const warned = fresh();
    await runServer([], deps({ TERA_SERVER_DATA: data, HOME: join(dir, "elsewhere") }, warned));
    assert.match(warned.err, /HOME .* is not on the data volume/);

    const app = fresh();
    app.refuseIdentity = "GitHub refused the App's key (401) (git_host.app_revoked)";
    assert.equal(await runServer(["--repo", "https://example.invalid/acme/new.git"], deps({ TERA_SERVER_DATA: data, HOME: join(data, "home") }, app)), 4);
    assert.equal(existsSync(join(data, "repos", "new")), false, "nothing is cloned before the App signs in");

    writeFileSync(serverConfigPath(data), "projects:\n  - { name: 'bad name!', repo: x }\n");
    const invalid = fresh();
    assert.equal(await runServer([], deps({ TERA_SERVER_DATA: data, HOME: join(data, "home") }, invalid)), 5);
    assert.match(invalid.err, /server\.config_invalid/);

    writeFileSync(join(data, "server.json"), JSON.stringify({ schema_version: 99, created_at: "2026-01-01T00:00:00Z", starts: [] }));
    const newer = fresh();
    assert.equal(await runServer([], deps({ TERA_SERVER_DATA: data }, newer)), 3);
    assert.match(newer.err, /server\.volume_newer/);
    assert.equal(newer.listened, undefined);
  }));

  it("records a project it cannot clone, and serves the rest", () => withTmp(async (dir) => {
    const data = join(dir, "data");
    const app = join(dir, "origin", "app");
    repoAt(app, true);
    mkdirSync(data, { recursive: true });
    writeFileSync(serverConfigPath(data), `projects:\n  - { repo: ${app} }\n  - { repo: https://example.invalid/acme/gone.git }\n`);
    const rec = fresh();
    assert.equal(await runServer([], deps({ TERA_SERVER_DATA: data, HOME: join(data, "home") }, rec)), 0);
    assert.match(rec.err, /gone: could not clone/);
    assert.deepEqual(rec.started, [join(data, "repos", "app")]);
    assert.deepEqual((parseYaml(readFileSync(serverConfigPath(data), "utf8")) as { projects: unknown[] }).projects.length, 2, "the project stays listed for the next start");
  }));
});
