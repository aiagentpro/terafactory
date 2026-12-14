// (W6-FLOOR-004): `terafactory stop`, `recover` and `add` call the
// same services as the floor, with the same refusals. design.md §8.5;
// FR-FLOOR-04; PRD §9.5 (enter work from the floor or CLI).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runAddCommand, runRecoverCommand, runStopCommand } from "../../cli/src/cli/control.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { seedSampleFloor } from "../floor/sample-floor.ts";

const state = (root: string, id: string): string | undefined => projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[id]?.state;

/** Runs `fn` with stdout and stderr captured. */
async function captured<T>(fn: () => T | Promise<T>): Promise<{ result: T; out: string; err: string }> {
  const [ow, ew] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  let out = "";
  let err = "";
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  try {
    return { result: await fn(), out, err };
  } finally {
    process.stdout.write = ow;
    process.stderr.write = ew;
  }
}

describe("terafactory stop / recover", () => {
  it("stops a unit, refuses with the typed reason, and resumes the line", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-cli-stop-"));
    try {
      seedSampleFloor(root);
      const stop = await captured(() => runStopCommand(["KT-203", "--reason", "hold"], root));
      assert.equal(stop.result, 0);
      assert.equal(stop.out, "Stopped KT-203.\n");
      assert.equal(state(root, "KT-203"), "halted");

      const again = await captured(() => runStopCommand(["KT-203"], root));
      assert.equal(again.result, 1);
      assert.match(again.err, /^control\.not_stoppable: /);

      assert.equal((await captured(() => runStopCommand([], root))).result, 2, "no unit and no --line is a usage error");
      const resume = await captured(() => runRecoverCommand(["--line"], root));
      assert.equal(resume.result, 0);
      assert.equal(resume.out, "Resumed KT-203.\n");
      assert.equal(state(root, "KT-203"), "building");
      assert.equal((await captured(() => runRecoverCommand(["KT-201", "approve"], root))).result, 2, "only the five typed recoveries");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("terafactory add", () => {
  it("adds a card to kanban.md, and needs WORKFLOW.md to know where", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-cli-add-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      assert.equal((await captured(() => runAddCommand(["Export", "CSV"], root))).result, 2);
      writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}.\n");
      writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-4] First\n");
      const add = await captured(() => runAddCommand(["Export", "CSV"], root));
      assert.equal(add.result, 0);
      assert.equal(add.out, "Added DEMO-5. The line picks it up on its next poll.\n");
      assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), "## Ready\n- [DEMO-4] First\n- [DEMO-5] Export CSV\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
