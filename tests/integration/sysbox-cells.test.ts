// on a host with Sysbox: two companies' cells, each on its own
// network and volume, each with a Docker engine of its own. A cell's root is
// not the host's; a cell runs its sandboxes on its own engine; neither cell
// sees the other's containers, nor the host's, nor reaches the other on the
// network; and no cell has the host's Docker socket. Gated by
// TERA_INTEGRATION=1, a host whose Docker lists the sysbox-runc runtime
// (factory/server/host/install-sysbox.sh), and TERA_IT_CELL_IMAGE (the cell
// image, factory/server/cell.Dockerfile).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 180_000 });
const runtimes = docker("info", "--format", "{{json .Runtimes}}").stdout;
const image = process.env["TERA_IT_CELL_IMAGE"];
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : !runtimes.includes("sysbox-runc") ? "this host's Docker has no sysbox-runc runtime" : !image ? "set TERA_IT_CELL_IMAGE" : false;
// A cell's engine is ready within a minute on a small VPS.
const READY_TRIES = 90;

describe("companies' cells under Sysbox (KT-332)", { skip }, () => {
  const id = String(process.pid);
  const cells = ["acme", "globex"].map((c) => ({ name: `tera-it-cell-${c}-${id}`, net: `tera-it-net-${c}-${id}`, vol: `tera-it-vol-${c}-${id}` }));
  const inCell = (cell: (typeof cells)[number], ...args: string[]) => docker("exec", cell.name, ...args);

  before(() => {
    for (const c of cells) {
      assert.equal(docker("network", "create", c.net).status, 0);
      const r = docker("run", "-d", "--name", c.name, "--runtime", "sysbox-runc", "--network", c.net, "-v", `${c.vol}:/data`, "-e", "TERA_CREDENTIALS_KEY=" + Buffer.alloc(32, c.name.length).toString("base64"), image!);
      assert.equal(r.status, 0, r.stderr);
    }
    for (const c of cells) {
      let ready = false;
      for (let i = 0; i < READY_TRIES && !ready; i++) {
        ready = docker("logs", c.name).stderr.includes("cell.engine_ready") || docker("logs", c.name).stdout.includes("cell.engine_ready");
        if (!ready) spawnSync("sleep", ["1"]);
      }
      assert.ok(ready, `${c.name}'s engine came up: ${docker("logs", c.name).stderr.slice(-500)}`);
    }
  });

  after(() => {
    for (const c of cells) {
      docker("rm", "-f", c.name);
      docker("network", "rm", c.net);
      docker("volume", "rm", "-f", c.vol);
    }
  });

  it("gives each cell a user namespace: its root is an unprivileged user on the host", () => {
    for (const c of cells) {
      const map = inCell(c, "cat", "/proc/self/uid_map").stdout.trim().split(/\s+/);
      assert.equal(map[0], "0");
      assert.notEqual(map[1], "0", "root in the cell is not root on the host");
    }
  });

  it("runs each company's sandboxes on its own engine, invisible to the other company and to the host", () => {
    const [acme, globex] = cells as [(typeof cells)[number], (typeof cells)[number]];
    assert.equal(inCell(acme, "docker", "run", "--rm", "alpine:3.20", "echo", "acme-ok").stdout.trim(), "acme-ok");
    assert.equal(inCell(acme, "docker", "run", "-d", "--name", "acme-sandbox", "alpine:3.20", "sleep", "300").status, 0);
    assert.deepEqual(inCell(acme, "docker", "ps", "--format", "{{.Names}}").stdout.trim().split("\n"), ["acme-sandbox"]);
    assert.equal(inCell(globex, "docker", "ps", "-a", "--format", "{{.Names}}").stdout.trim(), "", "globex's engine knows nothing of acme's sandboxes");
    assert.ok(!docker("ps", "-a", "--format", "{{.Names}}").stdout.split("\n").includes("acme-sandbox"), "the host's engine does not run them either");
    assert.notEqual(inCell(globex, "docker", "rm", "-f", "acme-sandbox").stdout.trim(), "acme-sandbox");
    assert.equal(inCell(acme, "docker", "inspect", "--format", "{{.State.Running}}", "acme-sandbox").stdout.trim(), "true");
  });

  it("never mounts the host's Docker socket, and keeps each cell off the other's network", () => {
    const [acme, globex] = cells as [(typeof cells)[number], (typeof cells)[number]];
    for (const c of cells) assert.notEqual(inCell(c, "test", "-S", "/var/run/docker.sock").status, 0, `${c.name} has no host socket`);
    const globexIp = docker("inspect", "--format", `{{(index .NetworkSettings.Networks "${globex.net}").IPAddress}}`, globex.name).stdout.trim();
    assert.ok(globexIp, "globex has an address on its own network");
    const reach = inCell(acme, "node", "-e", `require("net").connect({ host: "${globexIp}", port: 7433, timeout: 3000 }).on("connect", () => process.exit(0)).on("error", () => process.exit(1)).on("timeout", () => process.exit(1))`);
    assert.notEqual(reach.status, 0, "acme cannot reach globex's floor");
  });
});
