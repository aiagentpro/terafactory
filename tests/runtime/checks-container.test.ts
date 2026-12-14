// R2 — checks in a container while the agent runs here. The docker
// runner's isolation (pinned image, worktree the only mount, capabilities
// dropped, fixed privileges), outbound only through the egress proxy to the
// package registries and the listed hosts, a cache volume per project. A
// fake docker records the calls; for `run ... sh -c <command>` it runs the
// command here, so the loop's own gates are seen going through it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { cacheVolumeFor, checkoutRootOf, dockerChecks, PACKAGE_REGISTRIES, containerId } from "../../cli/src/runtime/runner/docker.ts";
import { RunnerUnsupportedError } from "../../cli/src/runtime/runner/runner.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const IMAGE = `python:3.12-slim@sha256:${"a".repeat(64)}`;
const PROXY = `node:22-alpine@sha256:${"b".repeat(64)}`;
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** A docker that logs each call and, for a `run` ending in `sh -c <command>`, runs the command here. */
function fakeDocker(): { dir: string; calls: () => string[][]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-checks-"));
  const log = join(dir, "calls.jsonl");
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "version") { process.stdout.write("29.0.0\\n"); process.exit(0); }
if (args[0] === "inspect") { process.stdout.write("172.30.0.2\\n"); process.exit(0); }
if (args[0] === "volume" && args[1] === "inspect") { process.stdout.write("/var/lib/docker/volumes/" + args.at(-1) + "/_data\\n"); process.exit(0); }
if (args[0] === "info") { process.stdout.write(JSON.stringify({ runc: {}, runsc: {} }) + "\\n"); process.exit(0); }
if (args[0] === "logs") { process.stdout.write(${JSON.stringify('{"event":"egress.listening","port":3128}\n{"event":"egress.refused","host":"N8N-QA.example.com"}\nnot an event\n{"event":"egress.refused","host":"n8n-qa.example.com"}\n{"event":"egress.refused","host":"api.other.test"}\n')}); process.exit(0); }
const sh = args.lastIndexOf("-c");
if (args[0] === "run" && sh > 0 && args[sh - 1] === "sh" && !args.includes("-d")) {
  const r = spawnSync("sh", ["-c", args[sh + 1]], { stdio: "inherit" });
  process.exit(r.status === null ? 1 : r.status);
}
`);
  chmodSync(join(dir, "docker"), 0o755);
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("what the sandbox refused is read from its proxy (KT-454)", () => {
  it("lists the hosts the egress proxy refused, once each in lower case, from its own log", () => {
    const d = fakeDocker();
    try {
      const cc = dockerChecks("/repo", { image: IMAGE, proxy_image: PROXY, egress: ["api.example.com"], cache: false }, join(d.dir, "docker"));
      const ws = cc.attach({ kind: "local", id: "w", path: "/repo/.worktrees/demo-1" } as never);
      assert.deepEqual(cc.refusedHosts!(ws), ["api.other.test", "n8n-qa.example.com"]);
      assert.ok(d.calls().some((c) => c[0] === "logs" && c[1]!.endsWith("-egress")), "the unit's own proxy's log is read");
      cc.detach(ws);
    } finally {
      d.cleanup();
    }
  });
});

describe("dockerChecks (KT-200 R2)", () => {
  it("runs a check isolated, reaching only the package registries and listed hosts through the proxy, with a cache per project", async () => {
    const d = fakeDocker();
    try {
      const cc = dockerChecks("/repo", { image: IMAGE, proxy_image: PROXY, egress: ["api.example.com"], cache: true }, join(d.dir, "docker"));
      const ws = cc.attach({ kind: "local", id: "w", path: "/repo/.worktrees/demo-1" } as never);
      const ran = await cc.exec(ws, "echo checked", "/tmp", 10_000, process.env);
      cc.detach(ws);
      assert.equal(ran.exitCode, 0);
      const calls = d.calls();
      assert.ok(calls.some((c) => c[0] === "volume" && c[1] === "create" && c.at(-1) === cacheVolumeFor("/repo")), "the checkout's cache volume");
      const proxy = calls.find((c) => c.includes("/egress-proxy.mjs"))!;
      assert.equal(proxy.at(-2), [...PACKAGE_REGISTRIES, "api.example.com"].join(","), "the registries and the listed host, nothing else");
      const run = calls.find((c) => c[0] === "run" && c.includes("--rm") && c.includes("echo checked"))!;
      for (const flag of ["--cap-drop", "--security-opt", "--network"]) assert.ok(run.includes(flag), flag);
      assert.equal(run[run.indexOf("--network") + 1], `${containerId({ path: "/repo/.worktrees/demo-1" })}-checks-net`, "an internal network whose only way out is the proxy");
      const cacheMount = run.find((a, i) => run[i - 1] === "-v" && a.endsWith(":/tera-cache"))!;
      assert.match(cacheMount, /^tera-depsov-tera-[0-9a-f]{12}-g\d+-\d+-cache:\/tera-cache$/, "the check reads a fresh overlay of the project's cache, never what an agent wrote there (KT-461)");
      assert.ok(run.includes("HOME=/tmp") && run.includes("PIP_CACHE_DIR=/tera-cache/pip"), "downloads cached, HOME the session's own");
      assert.ok(calls.some((c) => c[0] === "volume" && c[1] === "rm" && c.includes(cacheMount.split(":")[0]!) && c.includes(`${cacheMount.split(":")[0]!}-rw`)), "and its overlays go when the pass ends (KT-464)");
      assert.ok(run.includes(IMAGE));
      assert.ok(calls.some((c) => c[0] === "network" && c[1] === "rm" && c[2] === `${containerId({ path: "/repo/.worktrees/demo-1" })}-checks-net`), "removed after");
    } finally {
      d.cleanup();
    }
  });

  it("under a host's sandbox, runs a check with its runtime and limits, and the proxy refuses private addresses (BOOT.12)", async () => {
    const d = fakeDocker();
    try {
      const cc = dockerChecks("/repo", { image: IMAGE, proxy_image: PROXY, egress: [], cache: false }, join(d.dir, "docker"), process.env, { runtime: "runsc", denyPrivate: true, limits: { cpus: 2, memory: "4g" } });
      const ws = cc.attach({ kind: "local", id: "w", path: "/repo/.worktrees/boot" } as never);
      await cc.exec(ws, "echo sandboxed", "/tmp", 10_000, process.env);
      cc.detach(ws);
      const calls = d.calls();
      const run = calls.find((c) => c[0] === "run" && c.includes("echo sandboxed"))!;
      assert.equal(run[run.indexOf("--runtime") + 1], "runsc", "the platform's runtime, never the host's kernel");
      assert.equal(run[run.indexOf("--memory") + 1], "4g");
      assert.equal(run[run.indexOf("--cpus") + 1], "2");
      assert.ok(calls.find((c) => c.includes("/egress-proxy.mjs"))!.includes("deny-private"), "no private address is reachable");
    } finally {
      d.cleanup();
    }
  });

  it("mounts the whole checkout for a command run in its subfolder, so it reads files above it (KT-370)", async () => {
    const d = fakeDocker();
    const root = mkdtempSync(join(tmpdir(), "tera-checkout-"));
    try {
      mkdirSync(join(root, "cli", "validate"), { recursive: true });
      writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
      const cc = dockerChecks("/repo", { image: IMAGE, proxy_image: PROXY, egress: [], cache: false }, join(d.dir, "docker"));
      const ws = cc.attach({ kind: "local", id: "w", path: root } as never);
      await cc.exec(ws, "echo sub", join(root, "cli", "validate"), 10_000, process.env);
      cc.detach(ws);
      const run = d.calls().find((c) => c[0] === "run" && c.includes("echo sub"))!;
      assert.equal(run[run.indexOf("-v") + 1], `${root}:${root}`, "the checkout, not only the subfolder");
      assert.equal(run[run.indexOf("-w") + 1], join(root, "cli", "validate"), "run where the command runs");
      assert.equal(checkoutRootOf(join(root, "cli")), root);
    } finally {
      d.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an image or proxy image not pinned by digest, naming the key", () => {
    const d = fakeDocker();
    try {
      assert.throws(() => dockerChecks("p", { image: "python:3.12-slim", proxy_image: PROXY, egress: [], cache: false }, join(d.dir, "docker")), (e: unknown) => e instanceof RunnerUnsupportedError && /runner\.checks_container\.image must be pinned/.test(e.message));
      assert.throws(() => dockerChecks("p", { image: IMAGE, proxy_image: "node:22", egress: [], cache: false }, join(d.dir, "docker")), /runner\.checks_container\.proxy_image pinned by digest/);
    } finally {
      d.cleanup();
    }
  });
});

describe("the loop runs a unit's checks in the container (KT-200 R2)", () => {
  it("runs the gates through docker, and certifies on them", async () => {
    const repo = fixtureRepo(PROJECT);
    const d = fakeDocker();
    try {
      const config = join(repo.root, "agentic.config.yaml");
      writeFileSync(config, `${readFileSync(config, "utf8")}runner:\n  checks_container:\n    image: "${IMAGE}"\n    proxy_image: "${PROXY}"\n    cache: false\n`);
      spawnSync("git", ["commit", "-qam", "checks in a container"], { cwd: repo.root });
      const none = new NoneHarnessClient();
      const agent: HarnessClient = { run: async (u, w, p, dg) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, dg); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent, env: { ...process.env, PATH: `${d.dir}:${process.env["PATH"]}` } });
      const unit = dispatched[0]!;
      assert.deepEqual(unit.kind === "verifying" ? unit.certification : unit, { kind: "decided", verdict: "CERTIFIED" });
      assert.ok(d.calls().some((c) => c[0] === "run" && c.includes(IMAGE) && c.some((a) => a.includes("grep -qx ok built.txt"))), "the gate ran in the container");
    } finally {
      d.cleanup();
      repo.cleanup();
    }
  });

  it("starts a database a check needs on the checks container's own network, where the check reaches it (ADR-095)", async () => {
    const repo = fixtureRepo(PROJECT);
    const d = fakeDocker();
    try {
      const config = join(repo.root, "agentic.config.yaml");
      const text = readFileSync(config, "utf8").replace(`    test_unit: "test ! -e built.txt || grep -qx ok built.txt"`, `    test_unit:\n      run: "test ! -e built.txt || grep -qx ok built.txt"\n      needs: [{ name: postgres, host: localhost, port: 5432, image: "postgres:16" }]`);
      writeFileSync(config, `${text}runner:\n  checks_container:\n    image: "${IMAGE}"\n    proxy_image: "${PROXY}"\n    cache: false\n`);
      spawnSync("git", ["commit", "-qam", "a check that needs a database"], { cwd: repo.root });
      const none = new NoneHarnessClient();
      const agent: HarnessClient = { run: async (u, w, p, dg) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, dg); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent, env: { ...process.env, PATH: `${d.dir}:${process.env["PATH"]}` } });
      const networkOf = (c: string[]): string | undefined => c[c.indexOf("--network") + 1];
      const database = d.calls().find((c) => c[0] === "run" && c.includes("postgres:16"));
      assert.ok(database, "the database was started, not left for the check to miss");
      const checksRun = d.calls().find((c) => c[0] === "run" && c.includes(IMAGE));
      assert.ok(checksRun && checksRun.includes("--network"), "the checks container is on a network of its own");
      assert.equal(networkOf(database), networkOf(checksRun), "on the checks container's network, not this machine's loopback");
    } finally {
      d.cleanup();
      repo.cleanup();
    }
  });
});
