// (ADR-092 point 6): a project whose tests start containers gets a
// container engine of its own per ticket, in its own gVisor sandbox on the
// ticket's network, reached as DOCKER_HOST; never under the host's kernel and
// never the host's Docker. Proven on the platform's host
// (docs/benchmarks/docker-in-gvisor.md); here without a daemon, a fake
// `docker` recording every call.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { ENGINE_ARGS, ENGINE_HOST, needsContainers } from "../../cli/src/runtime/runner/engine.ts";
import { dockerRunner } from "../../cli/src/runtime/runner/docker.ts";
import { RunnerUnsupportedError } from "../../cli/src/runtime/runner/runner.ts";
import { TOOL_VERSIONS, toolchainDockerfile, toolchainOf, usesPlaywright } from "../../cli/src/runtime/runner/toolchain.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";

const IMAGE = `node@sha256:${"a".repeat(64)}`;
const ENGINE = `docker@sha256:${"e".repeat(64)}`;

const tree = (files: Record<string, string>): { root: string; cleanup: () => void } => {
  const root = mkdtempSync(join(tmpdir(), "tera-engine-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

/** A git checkout with `files`, so the runner can make a unit's worktree in it. */
const repo = (files: Record<string, string>): { root: string; cleanup: () => void } => {
  const t = tree(files);
  const git = (...a: string[]): void => void spawnSync("git", a, { cwd: t.root });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
  return t;
};

function fakeDocker(): { bin: string; calls: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-engine-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");\nif(a[0]==="version")console.log("29.4.1");\nif(a[0]==="inspect")console.log("172.30.0.9");\nif(a[0]==="info")console.log(JSON.stringify({runc:{},runsc:{}}));\n`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
}

const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });

describe("which projects start containers in their tests (KT-474)", () => {
  it("is a compose file at the root, or a testcontainers dependency in a manifest near it", () => {
    const cases: [Record<string, string>, boolean][] = [
      [{ "compose.yaml": "services: {}\n" }, true],
      [{ "package.json": JSON.stringify({ devDependencies: { testcontainers: "^10" } }) }, true],
      [{ "api/pyproject.toml": "[project]\ndependencies = [\"testcontainers[postgres]\"]\n" }, true],
      [{ "service/core/pom.xml": "<artifactId>testcontainers</artifactId>" }, true],
      [{ "package.json": JSON.stringify({ devDependencies: { vitest: "^3" } }) }, false],
      [{ "node_modules/x/package.json": JSON.stringify({ dependencies: { testcontainers: "1" } }) }, false],
    ];
    for (const [files, expected] of cases) {
      const t = tree(files);
      try {
        assert.equal(needsContainers(t.root), expected, Object.keys(files).join(","));
      } finally {
        t.cleanup();
      }
    }
  });

  it("gives such a project the Docker CLI and Compose, and a Playwright one a browser's libraries, each pinned", () => {
    const t = tree({ "compose.yml": "services: {}\n", "web/package.json": JSON.stringify({ devDependencies: { "@playwright/test": "^1.55.0" } }) });
    try {
      const tc = toolchainOf(t.root);
      assert.deepEqual([tc.containers, tc.browsers, usesPlaywright(t.root)], [true, true, true]);
      const file = toolchainDockerfile(IMAGE, tc);
      assert.match(file, new RegExp(`docker-${TOOL_VERSIONS.docker}\\.tgz" && echo "\\$cli  /tmp/docker\\.tgz" \\| sha256sum -c -`), "the CLI only after its checksum is checked");
      assert.match(file, new RegExp(`compose/releases/download/v${TOOL_VERSIONS.compose}/docker-compose-linux-\\$a" && echo "\\$compose `));
      assert.match(file, new RegExp(`playwright@${TOOL_VERSIONS.playwright} install-deps chromium`));
      assert.match(file, /\nUSER node\n$/);
    } finally {
      t.cleanup();
    }
  });
});

describe("a unit's own container engine (KT-474)", () => {
  it("runs dockerd in its own gVisor sandbox on the unit's network, the worktree read-only, and points the agent at it", () => {
    const r = repo({ "compose.yaml": "services: {}\n" });
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc", engine_image: ENGINE }), f.bin);
      const ws = runner.prepare("PAY-9", "main", "tera/PAY-9", false);
      const engine = f.calls().find((c) => c[0] === "run" && c.includes(ENGINE))!;
      const pair = (argv: readonly string[], k: string, v: string): boolean => argv.some((a, i) => a === k && argv[i + 1] === v);
      assert.ok(pair(engine, "--runtime", "runsc") && pair(engine, "--network", `${ws.id}-net`) && pair(engine, "--entrypoint", "dockerd"), "its own gVisor sandbox on the unit's internal network");
      assert.ok(pair(engine, "-v", `${ws.path}:${ws.path}:ro`), "the worktree read-only: nothing it runs writes the ticket's files");
      assert.deepEqual(engine.slice(-ENGINE_ARGS.length), [...ENGINE_ARGS]);
      assert.ok(!engine.some((a) => a.includes("docker.sock")), "never the host's Docker");
      const line = runner.launch(ws, "agent");
      assert.ok(line.includes(`${ENGINE_HOST}:172.30.0.9`) && line.includes(`DOCKER_HOST=tcp://${ENGINE_HOST}:2375`) && line.includes("TESTCONTAINERS_RYUK_DISABLED=true"), "the agent and its tests reach it as DOCKER_HOST");
      runner.destroy(ws);
    } finally {
      r.cleanup();
    }
  });

  it("is never started under the host's kernel, nor for a project whose tests start no containers", () => {
    const withCompose = repo({ "compose.yaml": "services: {}\n" });
    const plain = repo({ "package.json": "{}\n" });
    try {
      for (const [root, runtime] of [[withCompose.root, undefined], [withCompose.root, "runc"], [plain.root, "runsc"]] as const) {
        const f = fakeDocker();
        const runner = dockerRunner(root, policy({ image: IMAGE, ...(runtime ? { runtime } : {}), engine_image: ENGINE }), f.bin);
        const ws = runner.prepare("PAY-10", "main", "tera/PAY-10", false);
        assert.ok(!f.calls().some((c) => c.includes(ENGINE)), `${runtime ?? "default"} runtime, ${root === plain.root ? "no containers" : "compose"}`);
        assert.ok(!runner.launch(ws, "agent").includes("DOCKER_HOST"));
        runner.destroy(ws);
      }
    } finally {
      withCompose.cleanup();
      plain.cleanup();
    }
  });

  it("refuses an engine image that is not pinned", () => {
    const r = repo({ "compose.yaml": "services: {}\n" });
    try {
      assert.throws(() => dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc", engine_image: "docker:27-dind" }), fakeDocker().bin), (e: unknown) => e instanceof RunnerUnsupportedError && /pinned by digest/.test(e.message));
    } finally {
      r.cleanup();
    }
  });
});
