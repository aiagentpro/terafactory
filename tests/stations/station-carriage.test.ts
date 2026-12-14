// (FR-STATION-01, ADR-065): a unit's work says which station did it.
// Through the real loop and the real Codex client (fake app-server), the
// builder's id is on attempt.started, in the attempt transcript and in the
// learn entry; with an agent that builds, on every evidence record.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const CLI = resolve(import.meta.dirname, "../../cli/bin/terafactory.mjs");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function recordFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? recordFiles(join(dir, e.name)) : e.name.endsWith(".yaml") ? [join(dir, e.name)] : []));
}

describe("station ids through the run (KT-163)", () => {
  it("names the builder on the attempt, its transcript and its lesson", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex"));
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\ntracker:\n`));
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");

      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });

      const runs = join(runtimeDir(f.root), "runs");
      const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
      const started = events.filter((e) => e.type === "attempt.started");
      assert.ok(started.length > 0);
      for (const e of started) assert.equal((e.payload as { station?: string }).station, "builder");

      const transcripts = readdirSync(runs).flatMap((r) => {
        const t = join(runs, r, "attempts", "CERT-1", "1", "transcript");
        return existsSync(t) ? [readFileSync(t, "utf8")] : [];
      });
      assert.equal(transcripts.length, 1);
      assert.equal(transcripts[0]!.split("\n")[1], "[station] builder");

      assert.match(readFileSync(join(f.root, "AGENTS.memory.md"), "utf8"), /Station: builder/);
    } finally {
      f.cleanup();
    }
  });

  it("stamps the builder on every evidence record its commit produced", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      const none = new NoneHarnessClient();
      // Writes what the certifiable fixture's gate checks for, so the gates run and pass.
      const agent: HarnessClient = {
        run: async (unitId, w, promptPath, digest) => {
          writeFileSync(join(w, "built.txt"), "ok\n");
          return none.run(unitId, w, promptPath, digest);
        },
        resume: (id, promptPath) => none.resume(id, promptPath),
        stop: (id) => none.stop(id),
        events: (id) => none.events(id),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(dispatched[0]?.kind, "verifying");
      const records = recordFiles(join(f.root, ".terafactory", "evidence")).map((p) => parseYaml(readFileSync(p, "utf8")) as { gate_id?: string; station?: string }).filter((r) => typeof r.gate_id === "string");
      assert.ok(records.length > 0, "the certifiable fixture's gates wrote evidence");
      for (const r of records) assert.equal(r.station, "builder", r.gate_id);
    } finally {
      f.cleanup();
    }
  });

  it("record-outcome --station writes the station into the lesson", () => {
    const f = fixtureRepo(PROJECT);
    try {
      const r = spawnSync(CLI, ["record-outcome", "--workflow", "unit", "--trace", "station-test-1", "--outcome", "PASS", "--date", "2026-09-27", "--station", "inspector", "--notes", "holdout tests written"], { cwd: f.root, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(readFileSync(join(f.root, "AGENTS.memory.md"), "utf8"), /station-test-1[\s\S]*Station: inspector/);
    } finally {
      f.cleanup();
    }
  });
});
