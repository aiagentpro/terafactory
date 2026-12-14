// (FR-RUNNER-01..02, design.md §11.7): the container runner, without a
// Docker daemon. A fake `docker` on PATH records every call, so the policy the
// runner applies is asserted exactly: a pinned image, the worktree as the only
// host mount, env var names never values, no capabilities, no network or only
// an internal one behind the egress proxy, and everything labelled and removed
// on destroy. A policy it cannot honour HALTs the unit. The egress proxy runs
// on the host against local servers. The real-Docker test is
// tests/integration/docker-runner.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";

import { dockerRunner, EGRESS_PROXY_SCRIPT } from "../../cli/src/runtime/runner/docker.ts";
import { RunnerUnsupportedError } from "../../cli/src/runtime/runner/runner.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import { feedbackFiles } from "../../cli/src/loop/feedback-files.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const IMAGE = `node@sha256:${"a".repeat(64)}`;
const PROXY_IMAGE = `node@sha256:${"b".repeat(64)}`;

/** A `docker` that logs each call's argv as a JSON line; `version` fails when `up` is false. */
function fakeDocker(up = true, runtimes: readonly string[] = ["runc"]): { bin: string; log: string; calls: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+"\\n");\nif(process.argv[2]==="version"){if(${up ? "false" : "true"}){console.error("Cannot connect to the Docker daemon");process.exit(1)}console.log("29.4.1")}\nif(process.argv[2]==="inspect")console.log("172.30.0.2");\nif(process.argv[2]==="info")console.log(${JSON.stringify(JSON.stringify(Object.fromEntries(runtimes.map((r) => [r, {}]))))});\n`);
  chmodSync(bin, 0o755);
  return { bin, log, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
}

const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });

describe("the container runner's policy (KT-89)", () => {
  it("refuses what it cannot honour: an unpinned image, an unenforceable allowlist, no daemon", () => {
    const f = fakeDocker();
    const refuses = (p: RunnerConfig, docker: string, why: RegExp) => assert.throws(() => dockerRunner("/repo", p, docker), (e: unknown) => e instanceof RunnerUnsupportedError && e.failure_mode === "runner_policy_unsupported" && why.test(e.message));
    refuses(policy({ image: "node:22-alpine" }), f.bin, /pinned by digest/);
    refuses(policy({}), f.bin, /pinned by digest/);
    refuses(policy({ image: IMAGE, egress: ["api.anthropic.com"] }), f.bin, /proxy_image pinned by digest/);
    refuses(policy({ image: IMAGE }), fakeDocker(false).bin, /Docker daemon is not reachable/);
  });

  it("runs the agent in a pinned image with the worktree as the only working mount, env names only, no capabilities, and only the unit's own internal network", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, env: ["ANTHROPIC_API_KEY"] }), f.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      assert.deepEqual([ws.kind, ws.image], ["docker", IMAGE]);
      assert.match(ws.id, /^tera-cert-1-[0-9a-f]{12}$/, "the ticket's key and a digest of its worktree's path: unique on a host many checkouts share");
      const line = runner.launch(ws, "npx agent --acp");
      const argv = spawnSync("bash", ["-c", `printf '%s\\n' ${line.slice(line.indexOf(" ") + 1)}`], { encoding: "utf8" }).stdout.trim().split("\n");
      assert.equal(argv[0], "run");
      for (const flag of [["--network", `${ws.id}-net`], ["--cap-drop", "ALL"], ["--security-opt", "no-new-privileges"], ["-v", `${ws.path}:${ws.path}`], ["-w", ws.path], ["-e", "ANTHROPIC_API_KEY"], ["--label", `tera.unit=${ws.id}`]]) {
        const i = argv.indexOf(flag[0]!, 0);
        assert.ok(argv.some((a, j) => a === flag[0] && argv[j + 1] === flag[1]), `${flag.join(" ")} in ${argv.join(" ")}`);
        assert.ok(i >= 0);
      }
      const gitDir = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: ws.path, encoding: "utf8" }).stdout.trim();
      const own = `${gitDir}/worktrees/${ws.path.split("/").at(-1)}`;
      assert.deepEqual(argv.flatMap((a, j) => (a === "-v" ? [argv[j + 1]] : [])), [`${ws.path}:${ws.path}`, `${gitDir}:${gitDir}:ro`, `${own}:${own}`, `${join(tmpdir(), "tera-home", ws.id)}:/tera-home`], "the worktree, its repository's git read-only and its own git folder so git works (KT-381), and the unit's own home that terafactory made empty (KT-370): nothing else of the host");
      assert.ok(!argv.some((a) => a.includes("=") && a.startsWith("ANTHROPIC_API_KEY=")), "a secret's value never appears");
      assert.deepEqual(argv.slice(-4), [IMAGE, "sh", "-c", "npx agent --acp"], "the pinned image, then the agent command");
      assert.ok(f.calls().some((c) => c[0] === "network" && c[1] === "create" && c.includes("--internal") && c.at(-1) === `${ws.id}-net`), "the unit's network is internal: no way out without an allowlist");
      runner.destroy(ws);
      assert.ok(f.calls().some((c) => c[0] === "ps" && c.includes(`label=tera.unit=${ws.id}`)), "destroy finds everything the unit started by label");
      assert.ok(f.calls().some((c) => c[0] === "network" && c[1] === "rm" && c.at(-1) === `${ws.id}-net`));
    } finally {
      repo.cleanup();
    }
  });

  it("confines an allowlisted unit to an internal network whose only way out is the egress proxy, and removes both", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, egress: ["api.anthropic.com", "*.github.com"], proxy_image: PROXY_IMAGE }), f.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const calls = f.calls();
      assert.ok(calls.some((c) => c.join(" ").startsWith(`network create --internal --label tera.unit=${ws.id} --label tera.pid=`) && c.at(-1) === `${ws.id}-net`), "the unit's network, labelled with its owner so a crash's leftovers are reaped");
      const proxy = calls.find((c) => c[0] === "run" && c.includes("-d"))!;
      assert.ok(proxy.includes(PROXY_IMAGE) && proxy.includes(`${EGRESS_PROXY_SCRIPT}:/egress-proxy.mjs:ro`) && proxy.at(-2) === "api.anthropic.com,*.github.com" && proxy.at(-1) === "relay=/relay");
      assert.ok(calls.some((c) => c.join(" ") === `network connect ${ws.id}-net ${ws.id}-egress`));
      const line = runner.launch(ws, "agent");
      assert.ok(line.includes(`'--network' '${ws.id}-net'`));
      assert.ok(line.includes(`'HTTPS_PROXY=http://${ws.id}-egress:3128'`));
      // A test that starts a local server and curls it must not go through the allowlist, which refuses loopback.
      assert.ok(line.includes(`'NO_PROXY=localhost,127.0.0.1,::1,${ws.id}-egress'`) && line.includes(`'no_proxy=localhost,127.0.0.1,::1,${ws.id}-egress'`), "loopback and the proxy itself are never proxied");
      // ADR-097 (acme-site #3): Java reads no proxy variable, so a Gradle wrapper could not download Gradle.
      assert.ok(line.includes(`'JAVA_TOOL_OPTIONS=-Dhttps.proxyHost=${ws.id}-egress -Dhttps.proxyPort=3128 -Dhttp.proxyHost=${ws.id}-egress -Dhttp.proxyPort=3128 -Dhttp.nonProxyHosts=localhost|127.0.0.1|::1|${ws.id}-egress'`), "the JVM is told the proxy itself");
      assert.ok(line.includes(`'--add-host' '${ws.id}-egress:172.30.0.2'`), "the proxy by a hosts entry: under gVisor the embedded DNS does not answer");
      const proxyRun = calls.find((c) => c[0] === "run" && c.includes("-d"))!;
      assert.ok(proxyRun.includes("relay=/relay"));
      // the agent's API key is written where only the proxy reads it; the sandbox gets a placeholder and the relay's address.
      const keyed = runner.launch(ws, "agent", ["ANTHROPIC_API_KEY", "GH_TOKEN"], { ANTHROPIC_API_KEY: "sk-ant-secret", GH_TOKEN: "ghs_x" });
      assert.ok(!keyed.includes("sk-ant-secret"), "the key never on the sandbox's command line");
      assert.ok(!keyed.includes("'-e' 'ANTHROPIC_API_KEY'"), "nor passed in from the session's environment");
      assert.ok(keyed.includes("'-e' 'ANTHROPIC_API_KEY=relayed-by-terafactory'") && keyed.includes(`'-e' 'ANTHROPIC_BASE_URL=http://${ws.id}-egress:3129'`) && keyed.includes(`'-e' 'NO_PROXY=${ws.id}-egress'`));
      assert.ok(keyed.includes("'-e' 'GH_TOKEN'"), "a variable the proxy does not relay is passed as before");
      // the builder's own services' addresses go in as given values.
      const served = runner.launch(ws, "agent", [], {}, { DATABASE_URL: "postgres://app@svc-db-builder:5432/app" });
      assert.ok(served.includes("'-e' 'DATABASE_URL=postgres://app@svc-db-builder:5432/app'"));
      const keyFile = join(tmpdir(), "tera-relay", ws.id, "ANTHROPIC_API_KEY");
      assert.equal(readFileSync(keyFile, "utf8"), "sk-ant-secret");
      assert.equal(statSync(keyFile).mode & 0o777, 0o600);
      runner.destroy(ws);
      const after = f.calls().slice(calls.length);
      assert.ok(after.some((c) => c.join(" ") === `rm -f ${ws.id}-egress`) && after.some((c) => c.join(" ") === `network rm ${ws.id}-net`));
      assert.ok(!existsSync(join(tmpdir(), "tera-relay", ws.id)), "the relayed key is removed with the unit");
    } finally {
      repo.cleanup();
    }
  });

  it("gives every container of the unit its running services as hosts entries, since under gVisor Docker's DNS does not answer (KT-489)", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    const dir = mkdtempSync(join(tmpdir(), "tera-fake-svc-"));
    const up = join(dir, "up");
    // A docker that lists one service, svc-postgres at 172.30.0.9, on the network named in `up` while that file exists.
    const bin = join(dir, "docker");
    writeFileSync(bin, `#!/usr/bin/env bash\nif [ "$1" = ps ] && [ -f ${up} ] && [ "$*" = "ps -q --filter network=$(cat ${up}) --filter label=tera.service=1" ]; then echo 0123456789ab; exit 0; fi\nif [ "$1" = inspect ] && [ "$4" = 0123456789ab ]; then echo "svc-postgres 0123456789ab |172.30.0.9"; exit 0; fi\nexec ${f.bin} "$@"\n`);
    chmodSync(bin, 0o755);
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE }), bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      assert.ok(!runner.launch(ws, "make test").includes("--add-host"), "no service, no entry");
      writeFileSync(up, `${ws.id}-net`);
      const line = runner.launch(ws, "make test");
      assert.ok(line.includes("'--add-host' 'svc-postgres:172.30.0.9'"), "the service by the name it joined the unit's network with");
      assert.ok(!line.includes("0123456789ab:"), "never the container's id, which Docker lists among its aliases");
      writeFileSync(up, "another-unit-net");
      assert.ok(!runner.launch(ws, "make test").includes("svc-postgres"), "another unit's services are never given");
      rmSync(up);
      assert.ok(!runner.launch(ws, "make test").includes("svc-postgres"), "a removed service's entry goes with it");
      runner.destroy(ws);
      const behindProxy = dockerRunner(repo.root, policy({ image: IMAGE, egress: ["pypi.org"], proxy_image: PROXY_IMAGE }), bin);
      const proxied = behindProxy.prepare("CERT-1", "main", "tera/CERT-1", false);
      writeFileSync(up, `${proxied.id}-net`);
      assert.ok(behindProxy.launch(proxied, "make test").includes(`'NO_PROXY=localhost,127.0.0.1,::1,${proxied.id}-egress,svc-postgres'`), "a service is reached directly, never through the proxy");
      behindProxy.destroy(proxied);
    } finally {
      repo.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a check's container the check's own variables by name, and none of the worker's (KT-491)", async () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE }), f.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const before = f.calls().length;
      await runner.exec(ws, "make migrate", ws.path, 10_000, { ...process.env, DATABASE_URL: "postgres://svc-postgres:5432/app", TERA_PLATFORM_KEY: "k" }, ["DATABASE_URL", "APP_ENV"]);
      const call = f.calls().slice(before).find((c) => c[0] === "run")!;
      assert.ok(call.some((a, i) => a === "-e" && call[i + 1] === "DATABASE_URL"), "the check's variable, by name");
      assert.ok(!call.includes("APP_ENV"), "a name with no value is not passed");
      assert.ok(!call.some((a) => a.startsWith("TERA_PLATFORM_KEY")) && !call.some((a) => a.includes("svc-postgres:5432")), "neither the worker's variables nor any value on the command line");
      runner.destroy(ws);
    } finally {
      repo.cleanup();
    }
  });

  it("halts a docker unit runner_policy_unsupported when Docker is not reachable, before its agent starts", async () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker(false);
    try {
      const config = join(repo.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none\n", "  harness: none\n  runner: docker\n") + `runner:\n  docker:\n    image: ${IMAGE}\n`);
      spawnSync("git", ["commit", "-qam", "docker"], { cwd: repo.root });
      let ran = false;
      const none = new NoneHarnessClient();
      const agent = { ...none, run: async (...a: Parameters<NoneHarnessClient["run"]>) => { ran = true; return none.run(...a); }, resume: none.resume.bind(none), stop: none.stop.bind(none), events: none.events.bind(none) };
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent, env: { ...process.env, PATH: `${join(f.bin, "..")}:${process.env.PATH}` } });
      assert.equal(dispatched[0]!.kind, "halted");
      assert.deepEqual(haltLogCodes(repo.root), ["runner_policy_unsupported"]);
      assert.equal(ran, false);
    } finally {
      repo.cleanup();
    }
  });
});

describe("the platform's sandbox runtime (KT-332)", () => {
  it("gives two checkouts' tickets with the same key sandboxes of their own, and clearing one leaves the other", () => {
    const a = fixtureRepo(PROJECT);
    const b = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const wa = dockerRunner(a.root, policy({ image: IMAGE }), f.bin).prepare("CERT-1", "main", "tera/CERT-1", false);
      const wb = dockerRunner(b.root, policy({ image: IMAGE }), f.bin).prepare("CERT-1", "main", "tera/CERT-1", false);
      assert.notEqual(wa.id, wb.id, "two organizations' KT-1, or production's and QA's, on one Docker");
      const cleared = f.calls().filter((c) => c[0] === "ps" && c.some((x) => x.startsWith("label=tera.unit="))).map((c) => c.find((x) => x.startsWith("label=tera.unit="))!);
      assert.deepEqual(cleared, [`label=tera.unit=${wa.id}`, `label=tera.unit=${wb.id}`], "each start clears only its own leftovers");
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it("runs every container of a unit under the sandbox's runtime, and its proxy, locked down, refusing private addresses", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker(true, ["runc", "sysbox-runc"]);
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, egress: ["api.anthropic.com"], proxy_image: PROXY_IMAGE, runtime: "sysbox-runc", deny_private_networks: true }), f.bin);
      assert.equal(runner.containerRuntime, "sysbox-runc", "its services run under it too");
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const proxy = f.calls().find((c) => c[0] === "run" && c.includes("-d"))!;
      assert.ok(!proxy.includes("--runtime"), "the proxy, terafactory's own script, on the default runtime: gVisor never sees a network added to a running container");
      assert.ok(["--read-only", "--cap-drop", "no-new-privileges"].every((a) => proxy.includes(a)));
      assert.deepEqual(proxy.slice(-2), ["deny-private", "relay=/relay"]);
      assert.match(runner.launch(ws, "agent"), /'--runtime' 'sysbox-runc'/);
      assert.ok(!runner.launch(ws, "agent").includes("docker.sock"), "never the host's Docker socket");
      runner.destroy(ws);
    } finally {
      repo.cleanup();
    }
  });

  it("refuses a host whose Docker lacks the runtime, never running on the default one instead", () => {
    const f = fakeDocker(true, ["runc"]);
    assert.throws(() => dockerRunner("/repo", policy({ image: IMAGE, runtime: "sysbox-runc" }), f.bin), (e: unknown) => e instanceof RunnerUnsupportedError && /no sysbox-runc runtime/.test(e.message));
  });
});

describe("a unit's second session, its inspector's (KT-469, ADR-092)", () => {
  it("runs in the unit's sandbox, on its network and proxy, in its own checkout with a home of its own, and goes with the unit", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE, env: ["ANTHROPIC_API_KEY"] }), f.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const checkout = join(repo.root, ".terafactory", "runtime", "inspection-worktrees", "CERT-1");
      // A checkout of the unit's own, as the inspection's git worktree is.
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, ".git"), "gitdir: /nowhere/worktrees/CERT-1\n");
      const line = runner.launchAt!(ws, checkout, "inspector", "npx agent --acp");
      const argv = spawnSync("bash", ["-c", `printf '%s\\n' ${line.slice(line.indexOf(" ") + 1)}`], { encoding: "utf8" }).stdout.trim().split("\n");
      const pair = (k: string, v: string): boolean => argv.some((a, i) => a === k && argv[i + 1] === v);
      assert.ok(pair("--network", `${ws.id}-net`), "the unit's own network, whose only way out is its proxy");
      assert.ok(pair("--label", `tera.unit=${ws.id}`), "labelled the unit's, so the unit's end removes it");
      assert.ok(pair("-v", `${checkout}:${checkout}`) && pair("-w", checkout), "its own checkout");
      const home = join(tmpdir(), "tera-home", `${ws.id}-inspector`);
      assert.ok(pair("-v", `${home}:/tera-home`), "a home of its own: never the builder's sessions (independence, ADR-083)");
      assert.ok(!pair("-v", `${join(tmpdir(), "tera-home", ws.id)}:/tera-home`));
      assert.ok(argv[argv.indexOf("--name") + 1]!.startsWith(`${ws.id}-inspector-`));
      assert.ok(existsSync(home));
      runner.destroy(ws);
      assert.ok(!existsSync(home), "its home goes with the unit");
    } finally {
      repo.cleanup();
    }
  });

  it("keeps a retry's feedback files in the builder's home, seen at /tera-home, never in the inspector's (KT-480)", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fakeDocker();
    try {
      const runner = dockerRunner(repo.root, policy({ image: IMAGE }), f.bin);
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const checkout = join(repo.root, ".terafactory", "runtime", "inspection-worktrees", "CERT-1");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, ".git"), "gitdir: /nowhere/worktrees/CERT-1\n");
      runner.launch(ws, "agent");
      runner.launchAt!(ws, checkout, "inspector", "agent");
      // Synthetic, built at runtime so no scanner reads it as a key.
      const token = "ghp_" + "Q".repeat(36);
      const seen = feedbackFiles(runner.feedbackHome!(ws)).write(2, "command.test_unit", `the log\ntoken ${token}\n`);
      assert.equal(seen, "/tera-home/feedback/2/command.test_unit", "the path the builder's session sees, not this host's");
      const builderHome = join(tmpdir(), "tera-home", ws.id);
      const written = readFileSync(join(builderHome, "feedback", "2", "command.test_unit"), "utf8");
      assert.ok(written.includes("the log") && !written.includes(token), "redacted before it is written");
      const inspectorHome = join(tmpdir(), "tera-home", `${ws.id}-inspector`);
      assert.ok(existsSync(inspectorHome) && !existsSync(join(inspectorHome, "feedback")), "the inspector's home has none of it (ADR-083)");
      runner.destroy(ws);
      assert.ok(!existsSync(join(builderHome, "feedback")), "the files go with the unit's workspace");
    } finally {
      repo.cleanup();
    }
  });
});

describe("the egress proxy (KT-89)", () => {
  it("forwards to allowlisted hosts only, for plain HTTP and CONNECT tunnels", async () => {
    const target = createServer((_req, res) => res.end("reached"));
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
    const port = (target.address() as AddressInfo).port;
    const proxyPort = 20_000 + Math.floor(Math.random() * 20_000);
    const proxy = spawn(process.execPath, [EGRESS_PROXY_SCRIPT, String(proxyPort), "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((r) => proxy.stdout.once("data", () => r()));
      const get = (host: string, via = proxyPort) => new Promise<{ status: number; body: string }>((res, rej) => {
        const req = request({ host: "127.0.0.1", port: via, path: `http://${host}:${port}/`, headers: { host: `${host}:${port}` } }, (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => res({ status: r.statusCode ?? 0, body }));
        });
        req.on("error", rej);
        req.end();
      });
      assert.deepEqual(await get("127.0.0.1"), { status: 200, body: "reached" });
      assert.equal((await get("localhost")).status, 403, "not on the allowlist, though it is the same machine");
      const https = await new Promise<number>((res, rej) => {
        const req = request({ host: "127.0.0.1", port: proxyPort, path: `https://127.0.0.1:${port}/` }, (r) => { r.resume(); res(r.statusCode ?? 0); });
        req.on("error", rej);
        req.end();
      });
      assert.equal(https, 400, "HTTPS goes through a CONNECT tunnel; a proxy request for it is refused, and the proxy stays up");
      assert.deepEqual(await get("127.0.0.1"), { status: 200, body: "reached" });
      const tunnel = (host: string, via = proxyPort) => new Promise<string>((res) => {
        const s = connect(via, "127.0.0.1", () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
        s.once("data", (d) => {
          res(d.toString().split("\r\n")[0]!);
          s.destroy();
        });
      });
      assert.equal(await tunnel("127.0.0.1"), "HTTP/1.1 200 Connection Established");
      assert.equal(await tunnel("example.com"), "HTTP/1.1 403 Forbidden by terafactory: egress to example.com is not on this project's allowlist", "a refusal says why, so the agent reads it instead of retrying blindly (KT-469)");
      // A client that resets a refused tunnel (Claude Code's telemetry, on qa) ends that tunnel, never the proxy.
      await new Promise<void>((r) => { const s = connect(proxyPort, "127.0.0.1", () => { s.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n`); s.resetAndDestroy(); r(); }); });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await get("127.0.0.1"), { status: 200, body: "reached" }, "the proxy is still up");
      // On the platform an allowlisted name that leads to a private address is refused too: the database, object storage, another sandbox.
      const strictPort = proxyPort + 1;
      const strict = spawn(process.execPath, [EGRESS_PROXY_SCRIPT, String(strictPort), "127.0.0.1,localhost", "deny-private"], { stdio: ["ignore", "pipe", "pipe"] });
      try {
        await new Promise<void>((r) => strict.stdout.once("data", () => r()));
        assert.equal((await get("127.0.0.1", strictPort)).status, 403);
        assert.equal((await get("localhost", strictPort)).status, 403, "a name resolving to loopback");
        assert.equal(await tunnel("localhost", strictPort), "HTTP/1.1 403 Forbidden by terafactory: egress to localhost leads to a private address, which no sandbox may reach");
      } finally {
        strict.kill();
      }
      // The open internet (ADR-092): * is any host; with deny-private, never a private address.
      const openPort = proxyPort + 2;
      const open = spawn(process.execPath, [EGRESS_PROXY_SCRIPT, String(openPort), "*"], { stdio: ["ignore", "pipe", "pipe"] });
      const openStrict = spawn(process.execPath, [EGRESS_PROXY_SCRIPT, String(openPort + 1), "*", "deny-private"], { stdio: ["ignore", "pipe", "pipe"] });
      try {
        await Promise.all([open, openStrict].map((p) => new Promise<void>((r) => p.stdout.once("data", () => r()))));
        assert.deepEqual(await get("localhost", openPort), { status: 200, body: "reached" }, "any host");
        assert.equal(await tunnel("localhost", openPort + 1), "HTTP/1.1 403 Forbidden by terafactory: egress to localhost leads to a private address, which no sandbox may reach", "never the platform's own hosts or another sandbox");
      } finally {
        open.kill();
        openStrict.kill();
      }
    } finally {
      proxy.kill();
      target.close();
    }
  });

  it("relays the agent's API calls with the key only it holds, dropping the agent's placeholder (KT-364)", async () => {
    const seen: { key?: string; auth?: string; path?: string }[] = [];
    const vendor = createServer((req, res) => { seen.push({ key: req.headers["x-api-key"] as string, auth: req.headers["authorization"] as string, path: req.url! }); res.end("answered"); });
    await new Promise<void>((r) => vendor.listen(0, "127.0.0.1", r));
    const relayDir = mkdtempSync(join(tmpdir(), "tera-relay-test-"));
    const proxyPort = 20_000 + Math.floor(Math.random() * 20_000);
    const relayPort = proxyPort + 2;
    const proxy = spawn(process.execPath, [EGRESS_PROXY_SCRIPT, String(proxyPort), "example.com", `relay=${relayDir}`], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TERA_RELAY_PORT: String(relayPort), TERA_RELAY_UPSTREAM: `http://127.0.0.1:${(vendor.address() as AddressInfo).port}` } });
    const logs: string[] = [];
    proxy.stdout.on("data", (d: Buffer) => logs.push(d.toString()));
    try {
      await new Promise<void>((r) => { const wait = () => (logs.join("").includes("relay.listening") ? r() : setTimeout(wait, 20)); wait(); });
      const call = () => new Promise<{ status: number; body: string }>((res, rej) => {
        const req = request({ host: "127.0.0.1", port: relayPort, path: "/v1/messages", method: "POST", headers: { "x-api-key": "relayed-by-terafactory", authorization: "Bearer placeholder" } }, (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => res({ status: r.statusCode ?? 0, body }));
        });
        req.on("error", rej);
        req.end("{}");
      });
      assert.equal((await call()).status, 503, "no key written yet: nothing relayed");
      writeFileSync(join(relayDir, "ANTHROPIC_API_KEY"), "sk-ant-real\n", { mode: 0o600 });
      assert.deepEqual(await call(), { status: 200, body: "answered" });
      assert.deepEqual(seen, [{ key: "sk-ant-real", auth: undefined, path: "/v1/messages" }], "the real key, never the agent's placeholder or its bearer");
      assert.ok(!logs.join("").includes("sk-ant-real"), "the key is never logged");
    } finally {
      proxy.kill();
      vendor.close();
      rmSync(relayDir, { recursive: true, force: true });
    }
  });
});
