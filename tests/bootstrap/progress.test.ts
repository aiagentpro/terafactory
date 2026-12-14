// BOOT.10: `terafactory bootstrap` shows the proof as it happens, in lines a
// person reads; the raw events only with --events.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { duration, progressLine } from "../../cli/src/bootstrap/progress.ts";
import { runBootstrapCommand } from "../../cli/src/cli/bootstrap.ts";
import { makeProject, repo } from "./helpers.ts";

const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\nbootstrap:\n  repair: false\n";

// Only stderr is captured: the test runner reports on this process's stdout.
async function capture(run: () => Promise<number>): Promise<{ code: number; err: string }> {
  const write = process.stderr.write.bind(process.stderr);
  let err = "";
  process.stderr.write = ((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: await run(), err };
  } finally {
    process.stderr.write = write;
  }
}

describe("progress lines (BOOT.10)", () => {
  it("reads durations the way a person says them", () => {
    assert.equal(duration(850), "850ms");
    assert.equal(duration(12_340), "12.3s");
    assert.equal(duration(245_000), "4m05s");
  });

  it("says what was read, including where each version came from", () => {
    const l = progressLine("bootstrap.discovered", { workspaces: [{ dir: ".", stack: "typescript" }, { dir: "services/api", stack: "python" }], toolchains: [{ name: "node", version: "20.11.1", source: ".nvmrc" }], services: [{ name: "db", image: "postgres:16" }] })!;
    assert.match(l, /2 workspaces \(\(root\) typescript, services\/api python\)/);
    assert.match(l, /node 20\.11\.1 from \.nvmrc/);
    assert.match(l, /services db \(postgres:16\)/);
  });

  it("one line per finished step: passing with its tests, failing with why, skipped with why", () => {
    assert.equal(progressLine("bootstrap.step_finished", { step: "test", workspace: ".", class: "pass", duration_ms: 62_000, tests: { total: 412, failed: 0 }, purpose: "probe" }), "  ✓ test (root): 412/412 tests pass, 1m02s");
    assert.equal(progressLine("bootstrap.step_finished", { step: "install", workspace: "api", class: "environment", duration_ms: 300, signature: "pg_config: not found", purpose: "probe" }), "  ✗ install api: environment: pg_config: not found (300ms)");
    assert.match(progressLine("bootstrap.step_finished", { step: "build", workspace: ".", class: "skipped", purpose: "probe" })!, /skipped, an earlier step did not pass/);
    assert.match(progressLine("bootstrap.step_finished", { step: "test", workspace: ".", class: "tests_failed", duration_ms: 1000, tests: { total: 10, failed: 2 }, purpose: "probe" })!, /2 of 10 tests fail on the base/);
    assert.equal(progressLine("bootstrap.step_started", { step: "test" }), null, "a start is not a line");
  });

  it("a repair names what it fixes and what it changed", () => {
    const l = progressLine("bootstrap.repair_proposed", { iteration: 1, source: "known_tool", ops: ["add system package libpq-dev"], addressing: [{ workspace: "api", step: "install", signature: "pg_config: not found" }] })!;
    assert.equal(l, "  ↻ repair 1 (known tool) for install in api: add system package libpq-dev");
  });
});

describe("terafactory bootstrap in the terminal (BOOT.10)", () => {
  it("prints readable progress on stderr and no JSON there", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      const r = await capture(() => runBootstrapCommand(["--no-holdout", "--json"], fx.root));
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /^proving [0-9a-f]{12} on this machine/m);
      assert.match(r.err, /✓ test \(root\)/);
      assert.ok(!r.err.split("\n").some((l) => l.startsWith("{")), "no JSON on stderr without --events");
      assert.match(r.err, /^✓ proven: green/m);
    } finally {
      fx.cleanup();
    }
  });

  it("with --events prints every event as one JSON line instead", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      const r = await capture(() => runBootstrapCommand(["--no-holdout", "--events", "--json"], fx.root));
      const lines = r.err.trim().split("\n");
      assert.ok(lines.length > 3);
      for (const l of lines) assert.ok(typeof JSON.parse(l).event === "string", l);
      assert.equal(JSON.parse(lines.at(-1)!).event, "bootstrap.finished");
    } finally {
      fx.cleanup();
    }
  });
});

describe("a sampled step is a line, and its progress is not (KT-439)", () => {
  it("says it ran as a sample, how far, and nothing for each progress tick", () => {
    assert.equal(progressLine("bootstrap.step_progress", { step: "test", workspace: ".", done: 12, unit: "files" }), null);
    const line = progressLine("bootstrap.step_finished", { step: "test", workspace: ".", class: "unfinished", duration_ms: 300_000, signature: "tests did not finish within the 5-minute sample; 118 files had finished" });
    assert.equal(line, "  ✓ test (root): ran as a sample for 5m00s, not the whole suite (tests did not finish within the 5-minute sample; 118 files had finished)");
  });
});
