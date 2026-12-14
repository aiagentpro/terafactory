// on the floor: the latest activity line reaches the card only for
// roles that read the redacted transcript, the read is audited first, the
// hooks CLI refuses anything untyped, and the caret stops under reduced motion.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderToString } from "preact-render-to-string";

import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { runHooksCommand } from "../../cli/src/cli/hooks.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { startFloor, type TestFloor } from "./helpers.ts";

const SCHED = { kind: "system" as const, component: "scheduler" };
const AGENT = { kind: "harness" as const, component: "claude-code" };
// QA sees every unit it owns checks for, but not the transcript (factory/schema/authz-matrix.yaml).
const USERS = [{ id: "op", roles: ["admin" as Persona, "engineering_lead" as Persona] }, { id: "qa", roles: ["qa" as Persona], owns_checks: ["*"] }];
const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

describe("live activity on the floor (KT-127)", () => {
  let root: string;
  let floor: TestFloor;
  const runDir = () => join(runtimeDir(root), "runs", "RUN-ACT");
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-activity-floor-"));
    const r = RunRegistry.create(runDir(), "tracker:kanban:ACT-1", SCHED, undefined, { runId: "RUN-ACT" });
    r.transitionUnit("ACT-1", "planned", SCHED);
    r.transitionUnit("ACT-1", "building", SCHED);
    r.recordUnitEvent("ACT-1", "harness.activity", { kind: "command", text: "npm test" }, AGENT);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: USERS } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  const reads = () => readEventLog(eventsPath(runDir())).filter((e) => e.type === "operator.sensitive_read");

  it("sends the line to a role that reads the transcript, recording the read first", async () => {
    await floor.signIn("op");
    const view = JSON.parse((await floor.call("/api/floor")).body) as FactoryState;
    assert.deepEqual({ ...view.units["ACT-1"]!.activity, at: undefined }, { kind: "command", text: "npm test", at: undefined });
    const read = reads().find((e) => e.actor.id === "op");
    assert.deepEqual((read?.payload as { field_class: string }).field_class, "transcript");
  });

  it("never sends it to a role without the transcript, and records no read for it", async () => {
    await floor.signIn("qa");
    const before = reads().filter((e) => e.actor.id === "qa").length;
    const reply = await floor.call("/api/floor");
    assert.equal(reply.status, 200, reply.body);
    const view = JSON.parse(reply.body) as FactoryState;
    assert.ok(view.units["ACT-1"], "QA still sees the unit");
    assert.equal(view.units["ACT-1"]!.activity, undefined);
    assert.equal(reads().filter((e) => e.actor.id === "qa").length, before);
  });

  it("hooks ingest appends a typed, redacted event, and refuses an untyped one with nothing written", async () => {
    const cwd = process.cwd();
    process.chdir(root);
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
    try {
      const count = () => readEventLog(eventsPath(runDir())).length;
      const n = count();
      assert.equal(await runHooksCommand(["ingest", "--run", "RUN-ACT", "--unit", "ACT-1", "--agent", "claude-code", "--hook", "PostToolUse"], () => JSON.stringify({ text: `ran with ${AWS_EXAMPLE_KEY}` })), 0);
      const hook = readEventLog(eventsPath(runDir())).at(-1)!;
      assert.equal(hook.type, "harness.hook");
      assert.doesNotMatch(JSON.stringify(hook.payload), new RegExp(AWS_EXAMPLE_KEY));
      assert.equal(await runHooksCommand(["ingest", "--run", "RUN-ACT", "--unit", "ACT-1", "--agent", "claude-code"], () => JSON.stringify({ kind: "telepathy", text: "x" })), 2);
      assert.equal(await runHooksCommand(["ingest", "--run", "RUN-ACT", "--unit", "ACT-1", "--agent", "claude-code"], () => "not json"), 2);
      assert.equal(count(), n + 1, "refused events are not written");
      assert.match(out.join(""), /"failure_mode":"audit\.invalid_event"/);
      assert.equal(await runHooksCommand(["ingest"], () => "{}"), 64);
    } finally {
      process.stdout.write = write;
      process.chdir(cwd);
    }
  });

  it("shows the line on the card with a caret that stops under reduced motion", () => {
    const state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
    const card = boardView(state).columns.find((c) => c.station === "Building")!.cards[0]!;
    const html = renderToString(<Card card={card} />);
    assert.match(html, /class="card__activity"[^>]*>.*npm test.*class="caret" aria-hidden="true"/s);
    const css = readFileSync(resolve(import.meta.dirname, "../../floor-client/src/styles.css"), "utf8");
    assert.match(css, /\.caret \{[^}]*animation: caret-blink/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \*, \*::before, \*::after \{ animation: none !important;/, "the floor-wide rule stops the caret too");
  });
});

