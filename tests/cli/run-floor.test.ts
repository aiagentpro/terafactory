// `terafactory run` in a terminal opens the floor and runs the line behind it; with no terminal, with
// --once, --no-ui or --interval it is still the bare loop that scripts and CI rely on.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { opensFloor } from "../../cli/src/cli/run.ts";
import { runFloorCommand } from "../../cli/src/cli/floor.ts";

const BIN = resolve(import.meta.dirname, "..", "..", "cli", "bin", "terafactory.mjs");
const CONFIG = `project:
  name: run-floor-test
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
`;

describe("when terafactory run opens the floor", () => {
  it("does so for a person at a terminal, and only then", () => {
    assert.equal(opensFloor([], true, {}), true);
    assert.equal(opensFloor([], false, {}), false, "no terminal: the line alone, as under a script or the floor's own start");
    assert.equal(opensFloor([], true, { CI: "true" }), false, "CI");
    assert.equal(opensFloor(["--once"], true, {}), false);
    assert.equal(opensFloor(["--no-ui"], true, {}), false);
    assert.equal(opensFloor(["--interval", "5"], true, {}), false);
  });

  it("stays the headless loop with no terminal: an unset repository is refused, not served", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-run-floor-"));
    try {
      const r = spawnSync(process.execPath, [BIN, "run"], { cwd: dir, encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /no agentic\.config\.yaml here/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves the floor and, with no agent chosen, says the line is not started and why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-run-floor-"));
    writeFileSync(join(dir, "agentic.config.yaml"), CONFIG);
    const cwd = process.cwd();
    const out: string[] = [];
    const write = process.stdout.write;
    process.chdir(dir);
    process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
    try {
      const done = runFloorCommand(["--bind", "127.0.0.1:0", "--no-open"], { withLine: true });
      for (let i = 0; i < 100 && !/not started/.test(out.join("")); i++) await new Promise((r) => setTimeout(r, 50));
      process.emit("SIGINT");
      assert.equal(await done, 0);
    } finally {
      process.stdout.write = write;
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
    const text = out.join("");
    assert.match(text, /Floor running at http:\/\/127\.0\.0\.1:\d+/);
    assert.match(text, /The line is not started: No agent is chosen/);
  });
});
