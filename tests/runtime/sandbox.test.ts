// sandboxes per ticket on a Team Server. Each session and gate
// container carries the policy's limits; under the host's Docker a session
// mounts only its own folder of the data volume; dependency caches are keyed
// by the project's lockfiles; containers a crashed loop left are reaped; and
// on a Team Server sessions a project would run on the server itself run in
// the server's sandbox instead.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { cacheVolumeFor, dockerRunner, dockerTime, markCachesDeleted, mountOf, reapDeletedCaches, reapOrphans } from "../../cli/src/runtime/runner/docker.ts";
import { serverSandbox } from "../../cli/src/runtime/runner/runner.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const IMAGE = `node@sha256:${"a".repeat(64)}`;
const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });

/** A docker that logs argv and answers `ps`/`network ls` with the rows given. */
function fakeDocker(rows: { ps?: string; networks?: string; volumes?: string; created?: Record<string, string>; busy?: readonly string[] } = {}): { bin: string; calls: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");
if(a[0]==="version")console.log("29.4.1");
if(a[0]==="ps"&&a.includes("label=tera.pid"))process.stdout.write(${JSON.stringify(rows.ps ?? "")});
if(a[0]==="network"&&a[1]==="ls")process.stdout.write(${JSON.stringify(rows.networks ?? "")});
if(a[0]==="volume"&&a[1]==="ls")process.stdout.write(${JSON.stringify(rows.volumes ?? "")});
if(a[0]==="volume"&&a[1]==="inspect")console.log(a.includes("{{.Mountpoint}}")?"/var/lib/docker/volumes/"+a.at(-1)+"/_data":(${JSON.stringify(rows.created ?? {})})[a.at(-1)]??"");
if(a[0]==="volume"&&a[1]==="rm"&&(${JSON.stringify(rows.busy ?? [])}).includes(a[2]))process.exit(1);
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
}

const argvOf = (line: string): string[] => spawnSync("bash", ["-c", `printf '%s\\n' ${line.slice(line.indexOf(" ") + 1)}`], { encoding: "utf8" }).stdout.trim().split("\n");

describe("sandboxes per ticket (KT-313)", () => {
  it("gives each session the policy's CPU, memory, process and disk limits, and a cache keyed by the lockfiles", () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const docker = fakeDocker();
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, cpus: 2, memory: "4g", pids_limit: 512, disk: "20g", cache: true }), docker.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const argv = argvOf(runner.launch(ws, "agent"));
      const pair = (k: string, v: string): boolean => argv.some((a, i) => a === k && argv[i + 1] === v);
      for (const [k, v] of [["--cpus", "2"], ["--memory", "4g"], ["--memory-swap", "4g"], ["--pids-limit", "512"], ["--storage-opt", "size=20g"], ["--label", `tera.host=${hostname()}`]] as const) assert.ok(pair(k, v), `${k} ${v}`);
      const cacheMount = argv.find((a, i) => argv[i - 1] === "-v" && a.endsWith(":/tera-cache"))!;
      assert.match(cacheMount, /^tera-depsov-tera-[0-9a-f]{12}-cache:\/tera-cache$/, "the project's lockfile-keyed cache is mounted through the ticket's own overlay (KT-461)");
      assert.ok(docker.calls().some((c) => c.includes("type=overlay") && c.includes(`tera.deps-lower=${cacheVolumeFor(repo.root)}`)), "the shared cache is the overlay's lower: read, never written by a ticket");
      // the cache holds downloads only. the session's home is the unit's own, kept across its attempts so a retry resumes the session, and removed with its workspace.
      const home = join(tmpdir(), "tera-home", ws.id);
      assert.ok(pair("-e", "HOME=/tera-home") && pair("-v", `${home}:/tera-home`) && pair("-e", "PIP_CACHE_DIR=/tera-cache/pip") && pair("-e", "npm_config_cache=/tera-cache/npm"));
      assert.ok(existsSync(home), "made before the session starts");
      const created = docker.calls().find((c) => c[0] === "volume" && c[1] === "create")!;
      assert.ok(created.includes(`tera.root=${resolve(repo.root)}`), "the cache volume names its checkout, so it goes with it");
      runner.destroy(ws);
      assert.ok(!existsSync(home), "the agent's history goes with the unit's workspace");
    } finally {
      repo.cleanup();
    }
  });

  it("lowers its CPU weight and raises its out-of-memory rank when the sandbox says so (KT-452)", () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const docker = fakeDocker();
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, cpus: 2, memory: "4g", cpu_shares: 512, oom_score_adj: 500 }), docker.bin);
      const ws = runner.prepare("CERT-2", "main", "tera/CERT-2", false);
      const argv = argvOf(runner.launch(ws, "agent"));
      const pair = (k: string, v: string): boolean => argv.some((a, i) => a === k && argv[i + 1] === v);
      assert.ok(pair("--cpu-shares", "512") && pair("--oom-score-adj", "500"));
      runner.destroy(ws);
      const plain = dockerRunner(repo.root, policy({ image: IMAGE, cpus: 2 }), docker.bin);
      const other = plain.prepare("CERT-3", "main", "tera/CERT-3", false);
      const bare = argvOf(plain.launch(other, "agent"));
      assert.ok(!bare.includes("--cpu-shares") && !bare.includes("--oom-score-adj"), "a runner with no sandbox sets neither");
      plain.destroy(other);
    } finally {
      repo.cleanup();
    }
  });

  it("keys the cache by the lockfiles: the same while they agree, another when one changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-cache-key-"));
    try {
      writeFileSync(join(dir, "package-lock.json"), "{\"v\":1}");
      const first = cacheVolumeFor(dir);
      assert.equal(cacheVolumeFor(dir), first);
      writeFileSync(join(dir, "package-lock.json"), "{\"v\":2}");
      assert.notEqual(cacheVolumeFor(dir), first);
      assert.match(first, /^tera-cache-tera-cache-key-[a-z0-9]+-[0-9a-f]{12}$/);
      // two organizations' projects of the same name and lockfile never share a cache.
      mkdirSync(join(dir, "org-a", "web"), { recursive: true });
      mkdirSync(join(dir, "org-b", "web"), { recursive: true });
      assert.notEqual(cacheVolumeFor(join(dir, "org-a", "web")), cacheVolumeFor(join(dir, "org-b", "web")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mounts only a session's own folder of the data volume under the host's Docker", () => {
    const env = { TERA_DOCKER_VOLUME: "terafactory-data", TERA_SERVER_DATA: "/data" };
    assert.deepEqual(mountOf("/data/repos/app/.terafactory/worktrees/U1", env), ["--mount", "type=volume,src=terafactory-data,dst=/data/repos/app/.terafactory/worktrees/U1,volume-subpath=repos/app/.terafactory/worktrees/U1"]);
    assert.deepEqual(mountOf("/data", env), ["-v", "/data:/data"], "never the whole volume as a subpath of itself");
    assert.deepEqual(mountOf("/srv/work", env), ["-v", "/srv/work:/srv/work"]);
    assert.deepEqual(mountOf("/data/x", {}), ["-v", "/data/x:/data/x"]);
  });

  it("reaps the containers and networks a loop on this host left when it died, and only those", () => {
    const f = fakeDocker({
      ps: `dead1\ttera.pid=99999999,tera.host=${hostname()},tera.unit=U1\nlive1\ttera.pid=${process.pid},tera.host=${hostname()}\nelse1\ttera.pid=99999999,tera.host=another-host\n`,
      networks: `net1\ttera.host=${hostname()},tera.pid=99999999\n`,
    });
    assert.equal(reapOrphans(f.bin), 2);
    const calls = f.calls();
    assert.ok(calls.some((c) => c.join(" ") === "rm -f -v dead1"), "with its anonymous volumes, so a dead loop's engine leaves no image store behind (KT-474)");
    assert.ok(!calls.some((c) => c[0] === "rm" && (c.includes("live1") || c.includes("else1"))));
    assert.ok(calls.some((c) => c.join(" ") === "network rm net1"));
  });

  it("removes what a worker stopped by a restart left, though the new worker has its pid, and keeps what this one made and another stack's (KT-758)", () => {
    const host = hostname();
    // As on QA: the restarted worker is pid 6 again; the stopped one's egress proxies stayed up for an hour.
    const before = "2020-01-01 00:00:00 +0000 UTC";
    const after = "2999-01-01 00:00:00 +0000 UTC";
    const f = fakeDocker({
      ps: `stale1\ttera.pid=${process.pid},tera.host=${host},tera.unit=tera-w-1-checks\t${before}\nmine1\ttera.pid=${process.pid},tera.host=${host}\t${after}\nprod1\ttera.pid=${process.pid},tera.host=another-stack-worker\t${before}\n`,
      networks: `stalenet\ttera.host=${host},tera.pid=${process.pid}\t2020-01-01 00:00:00.123456789 +0000 UTC\n`,
    });
    assert.equal(reapOrphans(f.bin), 2);
    const calls = f.calls();
    assert.ok(calls.some((c) => c.join(" ") === "rm -f -v stale1"));
    assert.ok(!calls.some((c) => c[0] === "rm" && (c.includes("mine1") || c.includes("prod1"))), "this worker's own sandbox and another stack's are never touched");
    assert.ok(calls.some((c) => c.join(" ") === "network rm stalenet"));
    assert.ok(Number.isNaN(dockerTime("")), "a time it cannot read never counts as older");
    assert.equal(dockerTime("2026-11-02 13:43:57 +0000 UTC"), Date.parse("2026-11-02T13:43:57Z"));
  });

  it("removes the package cache of a checkout that is gone (an organization deleted), and keeps the rest (KT-365)", () => {
    const kept = mkdtempSync(join(tmpdir(), "tera-kept-"));
    try {
      const f = fakeDocker({ volumes: `gone-cache\ttera.host=${hostname()},tera.root=/nonexistent/orgs/x/repos/web\nkept-cache\ttera.host=${hostname()},tera.root=${kept}\nother-host\ttera.host=another-host,tera.root=/nonexistent/y\n` });
      assert.equal(reapOrphans(f.bin), 1);
      const removed = f.calls().filter((c) => c[0] === "volume" && c[1] === "rm").map((c) => c[2]);
      assert.deepEqual(removed, ["gone-cache"]);
    } finally {
      rmSync(kept, { recursive: true, force: true });
    }
  });

  it("removes a deleted project's caches made before it was deleted, on any host, even once it is set up again (KT-437)", () => {
    const data = mkdtempSync(join(tmpdir(), "tera-deleted-caches-"));
    try {
      const web = join(data, "orgs", "o1", "repos", "web");
      mkdirSync(web, { recursive: true });
      markCachesDeleted(data, web, new Date("2026-10-11T10:17:00Z"));
      const volumes = `old\ttera.host=another-host,tera.root=${web}\nbusy\ttera.host=x,tera.root=${web}\nnew\ttera.host=x,tera.root=${web}\nweb2\ttera.host=x,tera.root=${web}-2\napi\ttera.host=x,tera.root=${join(data, "orgs", "o1", "repos", "api")}\n`;
      const created = { old: "2026-10-10T23:21:05Z", busy: "2026-10-10T23:21:05Z", new: "2026-10-11T10:30:00Z", web2: "2026-10-10T23:21:05Z", api: "2026-10-10T23:21:05Z" };
      const first = fakeDocker({ volumes, created, busy: ["busy"] });
      assert.equal(reapDeletedCaches(data, first.bin), 1);
      const removed = (f: ReturnType<typeof fakeDocker>) => f.calls().filter((c) => c[0] === "volume" && c[1] === "rm").map((c) => c[2]);
      assert.deepEqual(removed(first), ["old", "busy"], "the project set up again keeps its new cache; another project's are not looked at");
      assert.equal(readdirSync(join(data, "runner", "deleted")).length, 1, "a cache still in use keeps the note for the next pass");
      const second = fakeDocker({ volumes: `busy\ttera.host=x,tera.root=${web}\n`, created });
      assert.equal(reapDeletedCaches(data, second.bin), 1);
      assert.deepEqual(readdirSync(join(data, "runner", "deleted")), []);
      const idle = fakeDocker();
      assert.equal(reapDeletedCaches(data, idle.bin), 0);
      assert.equal(existsSync(join(idle.bin, "..", "calls.jsonl")), false, "with nothing deleted Docker is not asked");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it("moves a project's local sessions into the server's sandbox on a Team Server, and nothing else", () => {
    const base = policy({ env: ["OPENAI_API_KEY"], egress: ["pypi.org"] });
    const sandbox = JSON.stringify({ image: IMAGE, proxy_image: IMAGE, egress: ["api.anthropic.com"], memory: "8g" });
    const placed = serverSandbox("local", base, { TERA_SERVER_SANDBOX: sandbox });
    assert.equal(placed.kind, "docker");
    assert.equal(placed.runner.docker.image, IMAGE);
    assert.equal(placed.runner.docker.memory, "8g");
    assert.deepEqual(placed.runner.docker.egress, ["api.anthropic.com", "pypi.org"]);
    assert.deepEqual(placed.runner.docker.env, ["OPENAI_API_KEY"]);
    assert.deepEqual(serverSandbox("kubernetes", base, { TERA_SERVER_SANDBOX: sandbox }), { kind: "kubernetes", runner: base });
    assert.deepEqual(serverSandbox("local", base, {}), { kind: "local", runner: base });
  });
});
