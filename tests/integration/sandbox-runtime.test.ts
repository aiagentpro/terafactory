// AC4 on a worker host with the platform's sandbox runtime (gVisor's
// runsc, ADR-081; or Sysbox): two tickets' sandboxes, made for each and
// removed after. A sandbox runs on gVisor's kernel (or, under Sysbox, its
// root is not the host's); no sandbox has
// the host's Docker socket; a sandbox has no route out but its egress proxy,
// which refuses even an allowlisted name that leads to a private address
// (the database's host, here this host); and one sandbox cannot reach
// another. Gated by TERA_INTEGRATION=1 and a host whose Docker lists the
// runtime in TERA_IT_SANDBOX_RUNTIME (runsc by default;
// factory/platform/host/install-gvisor.sh).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { dockerRunner, pinImage, PROXY_IMAGE } from "../../cli/src/runtime/runner/docker.ts";
import type { Runner, WorkspaceRef } from "../../cli/src/runtime/runner/runner.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { fixtureRepo, type FixtureRepo } from "../examples/fixture-repo.ts";

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 180_000 });
const runtimes = docker("info", "--format", "{{json .Runtimes}}").stdout ?? "";
const RUNTIME = process.env["TERA_IT_SANDBOX_RUNTIME"] ?? "runsc";
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : !runtimes.includes(`"${RUNTIME}"`) ? `this host's Docker has no ${RUNTIME} runtime` : false;
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
// A command in a sandbox: a cold container under Sysbox starts in seconds.
const EXEC_MS = 120_000;
// The bridge gateway: how a container would reach this host, and so the platform's database on it.
const hostAddress = (): string => docker("network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}").stdout.trim();

describe(`a fresh ${RUNTIME} sandbox per ticket (KT-332)`, { skip }, () => {
  const tickets: { repo: FixtureRepo; runner: Runner; ws: WorkspaceRef }[] = [];
  let host: Server;
  let port = 0;
  let gateway = "";

  before(async () => {
    host = createServer((_req, res) => res.end("the platform's database"));
    await new Promise<void>((r) => host.listen(0, "0.0.0.0", r));
    port = (host.address() as AddressInfo).port;
    gateway = hostAddress();
    const image = pinImage("node:22-alpine");
    const proxy = pinImage(PROXY_IMAGE);
    assert.ok(image && proxy, "node:22-alpine pulled and pinned");
    for (const unit of ["SBX-1", "SBX-2"]) {
      const repo = fixtureRepo(PROJECT);
      // An operator's mistake on purpose: this host's address allowlisted. The proxy must refuse it anyway.
      const policy: RunnerConfig = { by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { image, proxy_image: proxy, env: [], egress: ["registry.npmjs.org", gateway], runtime: RUNTIME, deny_private_networks: true }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } };
      const runner = dockerRunner(repo.root, policy);
      tickets.push({ repo, runner, ws: runner.prepare(unit, "main", `tera/${unit}`, false) });
    }
  });
  after(async () => {
    for (const t of tickets) {
      t.runner.destroy(t.ws);
      t.repo.cleanup();
    }
    await new Promise<void>((r) => host.close(() => r()));
  });

  const run = (i: number, command: string) => tickets[i]!.runner.exec(tickets[i]!.ws, command, tickets[i]!.ws.path, EXEC_MS, process.env);

  it("gives a sandbox a kernel of its own, or a root of its own, and no Docker socket of the host's", async () => {
    if (RUNTIME === "runsc") {
      const kernel = await run(0, "dmesg 2>&1 | head -3");
      assert.match(kernel.output, /gVisor/i, `the sandbox's kernel is gVisor's: ${kernel.output}`);
    } else {
      const map = await run(0, "cat /proc/self/uid_map");
      assert.equal(map.exitCode, 0, map.output);
      const [inside, outside] = map.output.trim().split(/\s+/);
      assert.ok(!(inside === "0" && outside === "0"), `uid 0 inside maps to ${outside} on the host`);
    }
    assert.notEqual((await run(0, "test -S /var/run/docker.sock")).exitCode, 0);
  });

  it("reaches the internet only through its proxy, which refuses this host however it is allowlisted", async () => {
    const direct = await run(0, `env -u http_proxy -u HTTP_PROXY wget -T 5 -qO- http://${gateway}:${port}/`);
    assert.notEqual(direct.exitCode, 0, "no route out of the ticket's network");
    const proxied = await run(0, `wget -T 5 -qO- http://${gateway}:${port}/ 2>&1`);
    assert.notEqual(proxied.exitCode, 0);
    assert.match(proxied.output, /403/);
    assert.doesNotMatch(proxied.output, /the platform's database/);
    const npm = await run(0, "npm ping --registry https://registry.npmjs.org/ 2>&1 && echo reached");
    assert.match(npm.output, /reached/, `an allowlisted public host is reached: ${npm.output}`);
  });

  it("cannot reach another ticket's sandbox", async () => {
    const other = `tera-it-listen-${process.pid}`;
    assert.equal(docker("run", "-d", "--rm", "--name", other, "--runtime", RUNTIME, "--network", tickets[1]!.runner.serviceNetwork!(tickets[1]!.ws), tickets[1]!.ws.image!, "node", "-e", "require('http').createServer((q,s)=>s.end('other')).listen(8080)").status, 0);
    try {
      const ip = docker("inspect", other, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}").stdout.trim();
      assert.ok(ip);
      const reach = await run(0, `env -u http_proxy -u HTTP_PROXY wget -T 5 -qO- http://${ip}:8080/`);
      assert.notEqual(reach.exitCode, 0);
      assert.notEqual((await run(0, `wget -T 5 -qO- http://${ip}:8080/ 2>&1`)).exitCode, 0, "nor through its proxy");
    } finally {
      docker("rm", "-f", other);
    }
  });

  it("removes everything a ticket started when it is destroyed", () => {
    const t = tickets.pop()!;
    t.runner.destroy(t.ws);
    t.repo.cleanup();
    assert.equal(docker("ps", "-aq", "--filter", `label=tera.unit=${t.ws.id}`).stdout.trim(), "");
    assert.equal(docker("network", "ls", "-q", "--filter", `name=${t.ws.id}-net`).stdout.trim(), "");
  });
});
