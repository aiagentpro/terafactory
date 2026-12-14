// AC1: the floor's event cache reads only what was appended, yet
// returns what loadFactoryEvents would after any change to a run's log:
// an append, a line still being written, an in-place rewrite of the same
// or a different length, and a replaced file.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cachedEventLoader, loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { runEventsPath } from "../../cli/src/audit/event-chain.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";

const SCHEDULER = { kind: "system" as const, component: "scheduler" };

describe("the floor's cached event loader", () => {
  it("matches loadFactoryEvents through appends, partial lines, rewrites and replacement", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-cache-"));
    try {
      const registry = RunRegistry.create(join(runtimeDir(root), "runs", "RUN-1"), "unit/U1", SCHEDULER, "sha256:" + "1".repeat(64), { runId: "RUN-1" });
      const load = cachedEventLoader();
      const same = (why: string) => assert.deepEqual(load(root), loadFactoryEvents(root), why);
      same("first read");
      registry.transitionUnit("U1", "planned", SCHEDULER);
      same("after an append");
      const path = runEventsPath(root, "RUN-1");
      const whole = readFileSync(path, "utf8");
      const last = whole.trimEnd().split("\n").at(-1)!;
      appendFileSync(path, last.slice(0, 20));
      assert.equal(load(root).length, loadFactoryEvents(root).length, "a line still being written is not an event yet");
      writeFileSync(path, whole);
      same("the unfinished line is gone again");
      writeFileSync(path, whole.replace('"planned"', '"halted" '));
      same("a rewrite of a different length");
      writeFileSync(path, whole.replace('"planned"', '"stalled"'));
      utimesSync(path, new Date(), new Date(Date.now() + 5_000));
      same("a rewrite of the same length");
      writeFileSync(`${path}.new`, whole);
      renameSync(`${path}.new`, path);
      same("a replaced file");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
