// AC1/AC2/AC5 against a real Docker daemon: the Team Server image
// builds from the packed artifact, runs the account-free reference project
// (NFR-INSTALL-01), and a server container replaced on the same volume
// keeps its events and starts its line again. Gated by TERA_INTEGRATION=1
// and a reachable Docker daemon.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DOCKER = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 10_000 }).status === 0;
const ENABLED = process.env["TERA_INTEGRATION"] === "1" && DOCKER;
// Pulling the base image and installing the agent CLIs on a cold cache.
const BUILD_TIMEOUT_MS = 900_000;
const RUN_TIMEOUT_MS = 120_000;
const TAG = "terafactory-server:integration";
// How long the server may take to answer /healthz after starting.
const READY_POLLS = 60;

function sh(cmd: string, args: readonly string[], timeout = RUN_TIMEOUT_MS, cwd = REPO_ROOT): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

// The app target of the one compose file every image is built from, tagged as TAG.
function buildApp(ctx: string): void {
  const r = spawnSync("docker", ["compose", "-f", join(REPO_ROOT, "factory", "server", "build.compose.yaml"), "build", "app"], { cwd: REPO_ROOT, encoding: "utf8", timeout: BUILD_TIMEOUT_MS, env: { ...process.env, TERA_IMAGE_CONTEXT: ctx, TERA_IMAGE_TAG: TAG.split(":")[1] } });
  assert.equal(r.status, 0, `docker compose build app\n${r.stdout}\n${r.stderr}`);
}

const SEED = `set -e; cp -r "$(npm root -g)/@terafactory/terafactory/examples/demo-spec" /data/repos/demo && cd /data/repos/demo && python3 -c '
s=open("agentic.config.yaml").read()
s=s.replace("    provider: local\\n","    provider: oidc\\n    oidc:\\n      issuer: https://accounts.example.com\\n      client_id: tera\\n      client_secret_env: TERA_OIDC_SECRET\\n",1)
open("agentic.config.yaml","w").write(s)' && git init -q -b main && git -c user.email=ci@t -c user.name=CI add -A && git -c user.email=ci@t -c user.name=CI commit -qm ref`;

function startServer(volume: string, name: string): void {
  sh("docker", ["run", "-d", "--name", name, "--hostname", "terafactory", "-e", "TERA_PUBLIC_URL=https://factory.example", "-e", "TERA_OIDC_SECRET=stub", "-v", `${volume}:/data`, TAG]);
  for (let i = 0; i < READY_POLLS; i++) {
    const r = spawnSync("docker", ["exec", name, "node", "-e", "fetch('http://127.0.0.1:7433/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"], { timeout: 10_000 });
    if (r.status === 0) return;
    spawnSync("sleep", ["1"]);
  }
  assert.fail(`the server did not answer /healthz\n${spawnSync("docker", ["logs", name], { encoding: "utf8" }).stderr}`);
}

describe("Team Server image (KT-310)", { skip: ENABLED ? false : "set TERA_INTEGRATION=1 with a Docker daemon" }, () => {
  it("builds from the packed artifact, runs the reference project, and survives being replaced", () => {
    const ctx = mkdtempSync(join(tmpdir(), "tera-server-ctx-"));
    const volume = `tera-it-${process.pid}`;
    const name = `tera-it-${process.pid}`;
    try {
      sh("bash", [join(REPO_ROOT, "scripts", "image-context.sh"), ctx], BUILD_TIMEOUT_MS);
      assert.ok(readdirSync(ctx).some((f) => f.endsWith(".tgz")));
      buildApp(ctx);

      const reference = sh("docker", ["run", "--rm", TAG, "bash", "-lc", `set -e; cp -r "$(npm root -g)/@terafactory/terafactory/examples/demo-spec" /tmp/demo && cd /tmp/demo && git init -q -b main && git -c user.email=ci@t -c user.name=CI add -A && git -c user.email=ci@t -c user.name=CI commit -qm ref && export GIT_AUTHOR_NAME=CI GIT_AUTHOR_EMAIL=ci@t GIT_COMMITTER_NAME=CI GIT_COMMITTER_EMAIL=ci@t && terafactory run --once`]);
      assert.match(reference, /^DEMO-1\s+verifying/m);

      sh("docker", ["volume", "create", volume]);
      sh("docker", ["run", "--rm", "-v", `${volume}:/data`, TAG, "bash", "-lc", SEED]);
      startServer(volume, name);
      sh("docker", ["stop", "-t", "30", name]);
      assert.equal(sh("docker", ["inspect", "-f", "{{.State.ExitCode}}", name]).trim(), "0", "the server stops cleanly");
      sh("docker", ["rm", name]);
      startServer(volume, name);
      const volumeRecord = JSON.parse(sh("docker", ["exec", name, "cat", "/data/server.json"])) as { starts: unknown[] };
      assert.equal(volumeRecord.starts.length, 2, "the volume recorded both containers' starts");
      sh("docker", ["exec", name, "test", "-s", "/data/repos/demo/.terafactory/runtime/events.jsonl"]);
      const lineLog = sh("docker", ["exec", name, "cat", "/data/repos/demo/.terafactory/runtime/line.log"]);
      assert.equal(lineLog.match(/the line is running/g)?.length, 2, "the line started in each container");
      assert.match(lineLog, /the line stopped/, "the first container stopped its line");
    } finally {
      spawnSync("docker", ["rm", "-f", name]);
      spawnSync("docker", ["volume", "rm", volume]);
      rmSync(ctx, { recursive: true, force: true });
    }
  });
});
