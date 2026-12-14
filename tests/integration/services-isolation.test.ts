// against a real Docker daemon: two units whose
// checks need the same service each get a fresh container of their own, one
// after the other on the need's own port (the second never sees the first's
// data), and on their own unit networks both at once by the need's name.
// Gated by TERA_INTEGRATION=1 and a reachable Docker daemon.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dockerServices } from "../../cli/src/runtime/runner/services.ts";
import { connect } from "node:net";
import { unreachableNeeds, withServicePorts } from "../../cli/src/evidence/command-gate.ts";
import type { CheckNeed } from "../../cli/src/config/config-loader.ts";

const DOCKER = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 10_000 }).status === 0;
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : DOCKER ? false : "no Docker daemon";
const NEED: CheckNeed = { name: "cache", host: "127.0.0.1", port: 6391, image: "redis:7-alpine", container_port: 6379 };
const probe = (needs: readonly CheckNeed[]): Promise<CheckNeed[]> => unreachableNeeds(needs, tmpdir(), process.env);
const redis = (port: number, cmd: string): Promise<string> => new Promise((resolve) => {
  const c = connect(port, "127.0.0.1", () => c.write(`${cmd}\r\n`));
  c.setTimeout(3000, () => c.destroy());
  c.once("data", (d) => { resolve(d.toString()); c.end(); });
  c.once("error", (e) => resolve(String(e)));
});

describe("each unit's services are its own (KT-224, KT-296, KT-313)", { skip }, () => {
  it("gives two units' checks a fresh service each, in turn on the need's port: the second never sees the first's data", { timeout: 300_000 }, async () => {
    const order: string[] = [];
    const check = (unit: string, write: boolean) => withServicePorts([NEED], async () => {
      const s = await dockerServices({ unitId: unit }).start([NEED], probe);
      try {
        assert.deepEqual(s.started, ["cache"], JSON.stringify(s.failed));
        order.push(`${unit} start`);
        if (write) await redis(NEED.port, "SET seen yes");
        return await redis(NEED.port, "GET seen");
      } finally {
        s.stop();
        order.push(`${unit} stop`);
      }
    });
    const [first, second] = await Promise.all([check("IT-A", true), check("IT-B", false)]);
    assert.match(first, /yes/);
    assert.doesNotMatch(second, /yes/, "a fresh service: the other unit's data is not there");
    assert.deepEqual(order, ["IT-A start", "IT-A stop", "IT-B start", "IT-B stop"], "one check at a time on the port");
    assert.equal(spawnSync("docker", ["ps", "-aq", "--filter", "label=tera.unit=IT-A"], { encoding: "utf8" }).stdout.trim(), "", "removed after its check");
  });
});
