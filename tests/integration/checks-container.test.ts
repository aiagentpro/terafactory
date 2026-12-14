// R2 against a real Docker daemon: a check runs in the pinned
// python:3.12-slim image with the toolchain this machine may lack, reaches
// PyPI through the egress proxy, and cannot reach any other host. Gated like
// every integration suite; skipped, never faked, without Docker.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dockerChecks } from "../../cli/src/runtime/runner/docker.ts";

const ENABLED = process.env["TERA_INTEGRATION"] === "1";
const daemon = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
const skip = !ENABLED ? "set TERA_INTEGRATION=1 (npm run test:integration)" : daemon.status !== 0 ? "no Docker daemon reachable" : false;

/** The image pulled and pinned by digest, as setup pins it. */
function pinned(image: string): string {
  assert.equal(spawnSync("docker", ["pull", "-q", image], { encoding: "utf8", timeout: 600_000 }).status, 0, `docker pull ${image}`);
  return spawnSync("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", image], { encoding: "utf8" }).stdout.trim();
}

describe("checks in a real container (KT-200 R2)", () => {
  it("runs the check with the image's toolchain, reaches PyPI through the proxy, and nothing else", { skip, timeout: 900_000 }, async () => {
    const cc = dockerChecks(`it-${process.pid}`, { image: pinned("python:3.12-slim"), proxy_image: pinned("node:22-alpine"), egress: [], cache: true });
    const dir = mkdtempSync(join(tmpdir(), "tera-it-checks-"));
    const ws = cc.attach({ kind: "local", id: "w", path: dir } as never);
    try {
      const version = await cc.exec(ws, "python3 -c 'import sys; print(sys.version_info[:2]); assert sys.version_info[:2] == (3, 12)'", dir, 120_000, process.env);
      assert.equal(version.exitCode, 0, version.output);
      const pypi = await cc.exec(ws, "pip download --no-deps --quiet -d /tmp/dl six && ls /tmp/dl", dir, 300_000, process.env);
      assert.equal(pypi.exitCode, 0, pypi.output);
      assert.match(pypi.output, /six-.*\.whl/);
      const other = await cc.exec(ws, "python3 -c \"import urllib.request; urllib.request.urlopen('https://example.com', timeout=10)\"", dir, 120_000, process.env);
      assert.notEqual(other.exitCode, 0, "a host not allowlisted is not reachable");
    } finally {
      cc.detach(ws);
      spawnSync("docker", ["volume", "rm", "-f", `tera-cache-it-${process.pid}`]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
