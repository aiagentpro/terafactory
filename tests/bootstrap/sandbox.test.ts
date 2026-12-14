// NFR-BOOT-01: the project's code runs in the sandbox, or on this host only
// as its own checks already do here; and where a sandbox is required, its
// absence is a typed failure that runs nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { derivedDockerfile, installPackagesCommand, openSandbox, platformChecks } from "../../cli/src/bootstrap/sandbox.ts";
import { BootstrapError } from "../../cli/src/bootstrap/types.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import type { CheckContainer } from "../../cli/src/runtime/runner/docker.ts";
import type { WorkspaceRef } from "../../cli/src/runtime/runner/runner.ts";

const RUNNER: RunnerConfig = { by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "w.yml" }, kubernetes: { namespace: "t", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "t" } };
const WITH_CHECKS: RunnerConfig = { ...RUNNER, checks_container: { image: `node@sha256:${"a".repeat(64)}`, proxy_image: `node@sha256:${"b".repeat(64)}`, egress: [], cache: true } };

describe("where a bootstrap runs the project's commands (NFR-BOOT-01)", () => {
  it("refuses to run on this host when a sandbox is required and none is configured, naming what to configure", () => {
    assert.throws(() => openSandbox({ repoRoot: "/r", runner: RUNNER, requireSandbox: true }), (e: unknown) => e instanceof BootstrapError && e.failure_mode === "bootstrap.sandbox_unavailable" && /runner\.checks_container/.test(e.message));
  });

  it("without a checks container and no requirement, runs on this host and says so by its execution kind", () => {
    const s = openSandbox({ repoRoot: "/r", runner: RUNNER, requireSandbox: false });
    assert.equal(s.execution, "host");
    assert.equal(s.services, undefined);
  });

  it("with a checks container, every workspace runs in its own image, attached to the worktree and detached on close", async () => {
    const attached: string[] = [];
    const detached: string[] = [];
    const ran: string[] = [];
    const containerFor = (image: string): CheckContainer => ({
      image,
      attach: (ws: WorkspaceRef) => { attached.push(`${image}@${ws.path}`); return ws; },
      network: () => "tera-net",
      exec: async (_ws, command) => { ran.push(`${image}: ${command}`); return { exitCode: 0, timedOut: false, output: "" }; },
      detach: (ws: WorkspaceRef) => { detached.push(`${image}@${ws.path}`); },
    });
    const s = openSandbox({ repoRoot: "/r", runner: WITH_CHECKS, requireSandbox: true, containerFor, pin: (i) => `${i}@sha256:${"c".repeat(64)}`, derive: (b, p) => `${b}+${p.join(",")}`, servicesFor: () => undefined });
    assert.equal(s.execution, "container");
    const session = s.session("/wt/1", ["libpq-dev"]);
    await session.execFor({ dir: ".", stack: "node" })("echo a", "/wt/1", 1000, {});
    await session.execFor({ dir: "ios", stack: "swift", image: "swift:5.10" })("swift test", "/wt/1/ios", 1000, {});
    assert.equal(ran.length, 2);
    assert.match(ran[0]!, /^node@sha256:a+\+libpq-dev: echo a$/, "the default image, with the recipe's packages on top");
    assert.match(ran[1]!, /^swift:5\.10@sha256:c+\+libpq-dev: swift test$/, "a workspace's own image is pinned, then given the packages");
    assert.equal(attached.length, 2);
    session.close();
    assert.equal(detached.length, 2, "every container is detached");
  });

  it("an image that cannot be pinned is a typed failure, not a run on something else", () => {
    const s = openSandbox({ repoRoot: "/r", runner: WITH_CHECKS, requireSandbox: true, pin: () => null, containerFor: () => { throw new Error("not reached"); }, servicesFor: () => undefined });
    assert.throws(() => s.session("/wt", []).execFor({ dir: ".", stack: "swift", image: "swift:nope" }), (e: unknown) => e instanceof BootstrapError && e.failure_mode === "bootstrap.sandbox_unavailable");
  });

  it("installs packages with whichever package manager the image has, and returns to the image's own user", () => {
    const cmd = installPackagesCommand(["libpq-dev", "cmake"]);
    for (const m of ["apt-get install", "apk add", "dnf install", "yum install"]) assert.match(cmd, new RegExp(m));
    assert.match(cmd, /exit 1; fi$/, "an image with none fails loudly");
    assert.equal(derivedDockerfile("node@sha256:x", ["make"], "node"), `FROM node@sha256:x\nUSER root\nRUN ${installPackagesCommand(["make"])}\nUSER node\n`);
    assert.doesNotMatch(derivedDockerfile("alpine", ["make"], ""), /USER node/, "an image that runs as root stays root");
  });

  it("on the platform, runs in the platform's sandbox with its runtime, refusal of private addresses and limits, with no checks container configured (BOOT.12)", async () => {
    const sb = { image: `tera-session@sha256:${"d".repeat(64)}`, proxy_image: `node@sha256:${"e".repeat(64)}`, egress: ["api.anthropic.com"], runtime: "runsc", deny_private_networks: true, memory: "4g", cpus: 2 };
    assert.deepEqual(platformChecks(sb), {
      cfg: { image: sb.image, proxy_image: sb.proxy_image, egress: ["api.anthropic.com"], cache: true },
      isolation: { runtime: "runsc", denyPrivate: true, limits: { cpus: 2, memory: "4g" } },
    });
    const images: string[] = [];
    const s = openSandbox({ repoRoot: "/r", runner: RUNNER, requireSandbox: true, platform: sb, containerFor: (image) => { images.push(image); return { image, attach: (ws) => ws, network: () => "tera-net", exec: async () => ({ exitCode: 0, timedOut: false, output: "" }), detach: () => undefined }; }, servicesFor: () => undefined });
    assert.equal(s.execution, "container");
    await s.session("/wt", []).execFor({ dir: ".", stack: "node" })("true", "/wt", 1000, {});
    assert.deepEqual(images, [sb.image], "the platform's own session image");
  });
});
