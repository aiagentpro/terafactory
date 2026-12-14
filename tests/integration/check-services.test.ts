// AC2 against a real Docker daemon: a check that needs a Redis the
// CI declares runs with terafactory starting it, answering on loopback, and
// the container is gone afterwards. Gated like every integration suite;
// skipped, never faked, without Docker.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { runCommandGates } from "../../cli/src/evidence/command-gate.ts";
import { dockerServices } from "../../cli/src/runtime/runner/services.ts";
import { BASE, COMMIT, newStore, POLICY_DIGEST, tempRepo, TREE } from "../evidence/helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const ENABLED = process.env["TERA_INTEGRATION"] === "1";
const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
const skip = !ENABLED ? "set TERA_INTEGRATION=1 (npm run test:integration)" : docker.status !== 0 ? "no Docker daemon reachable" : false;
const IMAGE = process.env["TERA_IT_REDIS_IMAGE"] ?? "redis:7-alpine";

describe("services a check needs, started with a real Docker (KT-200 AC2)", () => {
  it("starts the CI's Redis for the check, which passes against it, and removes it after", { skip, timeout: 600_000 }, async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const ping = `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}; printf "PING\\r\\n" >&3; head -c 7 <&3 | grep -q PONG'`;
    const config = await loadConfigFromText(`project:\n  name: it\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      run: ${JSON.stringify(ping)}\n      needs: [{ name: cache, host: 127.0.0.1, port: ${port}, image: "${IMAGE}", container_port: 6379 }]\ncertify:\n  required_gates: [command.backend]\n`, REPO_ROOT);
    const repo = tempRepo("tera-it-services-");
    const unitId = `IT-${process.pid}`;
    try {
      const [r] = await runCommandGates({ store: newStore(repo), policy: { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config }, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId, attemptNo: 1, timeoutMs: 60_000, services: dockerServices({ unitId }) });
      assert.equal(r!.outcome, "PASS", JSON.stringify(r!.summary));
      assert.deepEqual(r!.summary?.["services_started"], ["cache"]);
      const left = spawnSync("docker", ["ps", "-aq", "--filter", `label=tera.unit=${unitId}`], { encoding: "utf8" }).stdout.trim();
      assert.equal(left, "", "the service container was removed after the check");
    } finally {
      // Whatever the check left, by its label: the name carries the host and a counter.
      for (const id of spawnSync("docker", ["ps", "-aq", "--filter", `label=tera.unit=${unitId}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-f", id], { encoding: "utf8" });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
