// AC2 — dockerServices starts a check's CI services with Docker, on
// loopback only, with the service's environment and the unit's label, waits
// for them to answer, and removes them after; one that cannot start is named.
// A fake docker records the calls; tests/integration/check-services.test.ts
// runs a real one.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { dockerServices } from "../../cli/src/runtime/runner/services.ts";
import type { CheckNeed } from "../../cli/src/config/config-loader.ts";

const DB: CheckNeed = { name: "db", host: "localhost", port: 5434, image: "postgres:16", container_port: 5432, env: { POSTGRES_PASSWORD: "app" } };
const PLAIN: CheckNeed = { name: "legacy", host: "localhost", port: 7000 };

/** A docker that logs each call as one JSON line and fails `run` for images named in FAIL_IMAGES. */
function fakeDocker(): { bin: string; calls: () => string[][]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "run" && (process.env.FAIL_IMAGES || "").split(",").includes(args.at(-1))) { process.stderr.write("pull access denied\\n"); process.exit(125); }
process.stdout.write(args[0] === "run" ? "c0ffee\\n" : "");
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("dockerServices (KT-200 AC2)", () => {
  it("starts only needs that name an image, fresh on the need's loopback port with their environment and the unit's label, waits for them, and removes them after", async () => {
    const d = fakeDocker();
    try {
      let probes = 0;
      const services = dockerServices({ unitId: "AW-11", docker: d.bin, readyMs: 5000 });
      // The service answers on the second probe, as a database does once it has started.
      const started = await services.start([DB, PLAIN], async (needs) => (++probes < 2 ? [...needs] : []));
      assert.deepEqual([started.started, started.failed], [["db"], []]);
      assert.equal(probes, 2);
      const [run] = d.calls();
      const host = hostname().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40) || "x";
      const name = `tera-svc-aw-11-db-${host}-${process.pid}-1`;
      assert.deepEqual(run, ["run", "-d", "--rm", "--name", name, "--label", "tera.unit=AW-11", "--label", "tera.service=1", "--label", `tera.pid=${process.pid}`, "--label", `tera.host=${hostname()}`, "-p", "127.0.0.1:5434:5432", "-e", "POSTGRES_PASSWORD=app", "postgres:16"]);
      assert.deepEqual(started.needs, [DB], "on the need's own port, where the check's commands and files reach it");
      started.stop();
      assert.deepEqual(d.calls().at(-1), ["rm", "-f", name]);
    } finally {
      d.cleanup();
    }
  });

  it("names a service it cannot start, and has nothing to remove for it", async () => {
    const d = fakeDocker();
    const env = { ...process.env, FAIL_IMAGES: "postgres:16" };
    try {
      const started = await dockerServices({ unitId: "U-1", docker: d.bin, env, readyMs: 100 }).start([DB], async (needs) => [...needs]);
      assert.deepEqual(started.started, []);
      assert.deepEqual(started.failed, [{ name: "db", detail: "docker could not start postgres:16: pull access denied" }]);
      started.stop();
      assert.equal(d.calls().filter((c) => c[0] === "rm").length, 0);
    } finally {
      d.cleanup();
    }
  });

  it("joins the unit's own network in a sandbox, by the need's host or as svc-<need> for a loopback one, and points the check there", async () => {
    const d = fakeDocker();
    try {
      const named: CheckNeed = { name: "redis", host: "cache", port: 6379, image: "redis:7" };
      const started = await dockerServices({ unitId: "U-2", docker: d.bin, network: "u-2-net", readyMs: 100 }).start([DB, named], async () => []);
      const runs = d.calls().filter((c) => c[0] === "run");
      assert.ok(runs[0]!.includes("--network") && runs[0]!.includes("u-2-net") && runs[0]![runs[0]!.indexOf("--network-alias") + 1] === "svc-db");
      assert.equal(runs[1]![runs[1]!.indexOf("--network-alias") + 1], "cache");
      assert.ok(!runs.some((r) => r.includes("-p")), "nothing is published on this machine");
      assert.deepEqual(started.needs.map((n) => [n.host, n.port]), [["svc-db", 5432], ["cache", 6379]]);
      assert.equal(started.env({ DATABASE_URL: "postgres://app@localhost:5434/app" })["DATABASE_URL"], "postgres://app@svc-db:5432/app");
    } finally {
      d.cleanup();
    }
  });
  it("gives a role's services names of their own beside the checks', and points every address of them there (KT-508)", async () => {
    const d = fakeDocker();
    try {
      const named: CheckNeed = { name: "redis", host: "cache", port: 6379, image: "redis:7" };
      const started = await dockerServices({ unitId: "U-3", docker: d.bin, network: "u-3-net", role: "builder", readyMs: 100 }).start([DB, named], async () => []);
      const runs = d.calls().filter((c) => c[0] === "run");
      assert.deepEqual(runs.map((r) => r[r.indexOf("--network-alias") + 1]), ["svc-db-builder", "svc-redis-builder"], "never svc-db or cache, which a check's own services answer to");
      const env = started.env({ DATABASE_URL: "postgres://app@localhost:5434/app", REDIS_URL: "redis://cache:6379/0" });
      assert.deepEqual([env["DATABASE_URL"], env["REDIS_URL"]], ["postgres://app@svc-db-builder:5432/app", "redis://svc-redis-builder:6379/0"]);
    } finally {
      d.cleanup();
    }
  });
});
