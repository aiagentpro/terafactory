// (FR-FLOOR-02, FR-CERT-04, UX-DR1..3, ADR-065): the floor shows a
// unit worked by two stations. After a real loop run with a builder and an
// inspector: the read model and the card name both agents and the station
// each filled; the Inspection tab carries the holdout gate per criterion,
// what was observed only for full evidence readers, and never a holdout
// test, served through the real floor server's authorization.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail } from "../../cli/src/floor/unit-detail.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import { NOTHING_ALLOWED } from "../../floor-client/src/components/Controls.tsx";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { startFloor } from "../floor/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const MARKER = "HOLDOUT-SOURCE-MARKER-9c1e";
const HOLDOUT_TEST = `# ${MARKER}\necho "extra.txt says: $(cat extra.txt 2>&1)"\ngrep -qx yes extra.txt\n`;
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function agent(turns: readonly Record<string, string>[]): HarnessClient {
  const none = new NoneHarnessClient();
  let n = 0;
  let worktree = "";
  const turn = () => {
    for (const [path, body] of Object.entries(turns[Math.min(n++, turns.length - 1)]!)) {
      mkdirSync(join(worktree, path, ".."), { recursive: true });
      writeFileSync(join(worktree, path), body);
    }
  };
  return {
    run: async (unitId, w, promptPath, digest) => {
      worktree = w;
      turn();
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => {
      turn();
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

async function twoStationRun(): Promise<ReturnType<typeof fixtureRepo>> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8")
    .replace("  harness: none\n", "  harness: claude-code\n")
    .replace("  max_attempts: 2\n", "  max_attempts: 2\n  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      test_command: sh {file}\n"));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  // The builder misses the criterion once, then meets it: the holdout gate fails, then passes.
  await runOnce({
    repoRoot: f.root, terafactoryRoot: REPO_ROOT,
    harness: agent([{ "built.txt": "ok\n" }, { "built.txt": "ok\n", "extra.txt": "yes\n" }]),
    inspectorHarness: agent([{ "holdout/AC-1.test.sh": HOLDOUT_TEST }]),
  });
  return f;
}

describe("the floor with two stations (KT-166)", () => {
  it("names both agents and their stations on the card, and serves the Inspection tab without the tests", async () => {
    const f = await twoStationRun();
    try {
      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      const u = state.units["CERT-1"]!;
      assert.equal(u.agent, "claude-code");
      assert.deepEqual(u.inspector, { station: "inspector", agent: "codex", result: "written" });
      assert.equal(u.gates?.["holdout.acceptance"]?.outcome, "PASS");

      // (1) Both badges, each with the station it filled.
      const card = boardView(state).columns.flatMap((c) => c.cards).find((c) => c.unitId === "CERT-1")!;
      assert.equal(card.inspector, "codex");
      const html = renderToString(<Card card={card} />);
      assert.match(html, /Claude Code<\/span><span class="card__role">builder<\/span>/);
      assert.match(html, /Codex<\/span><span class="card__role">inspector<\/span>/);

      // (2) The Inspection section, per criterion, gated per role on the server.
      const detail = (roles: Parameters<typeof buildUnitDetail>[1]["roles"], subject = {}) => buildUnitDetail("CERT-1", { consumerRoot: f.root, state, roles, subject, audit: () => {} })!;
      const full = detail(["engineering_lead"]);
      assert.equal(full.sections.inspection.status, "available");
      assert.equal(full.sections.inspection.agent, "codex");
      assert.equal(full.sections.inspection.outcome, "PASS");
      assert.deepEqual(full.sections.inspection.criteria, [{ ac_id: "AC-1", outcome: "PASS" }]);
      assert.ok(full.sections.inspection.evidence_id);
      const summary = detail(["stakeholder"], { own: true });
      assert.equal(summary.sections.inspection.status, "available");
      assert.equal(summary.sections.inspection.evidence_id, undefined, "outcomes only for a summary reader");
      assert.equal(detail(["executive"]).sections.inspection.status, "withheld");

      const page = renderToString(<UnitPage detail={{ ...full, sections: { ...full.sections } } as UnitDetail} allowed={NOTHING_ALLOWED} initialTab="inspection" />);
      assert.match(page, /codex inspected this unit/);
      assert.match(page, /Holdout tests: passed/);
      assert.match(page, /never shown here/);

      // Never a holdout test, to any role, through the real server — not even to one that reads the builder's transcript.
      const floor = await startFloor(f.root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "eng", roles: ["engineer"] }] } });
      try {
        for (const who of ["op", "eng"]) {
          await floor.signIn(who);
          for (const path of ["/api/floor", "/api/units/CERT-1", "/api/views/qa"]) {
            const r = await floor.call(path);
            assert.ok(!r.body.includes(MARKER) && !r.body.includes("grep -qx yes extra.txt"), `${who} ${path} carries a holdout test`);
          }
        }
        await floor.signIn("op");
        const served = JSON.parse((await floor.call("/api/units/CERT-1")).body) as UnitDetail;
        assert.equal(served.sections.inspection.agent, "codex");
      } finally {
        await floor.close();
      }
    } finally {
      f.cleanup();
    }
  });

  it("shows what a failing holdout test observed to a full evidence reader only", () => {
    const base = { status: "available" as const, station: "inspector", agent: "codex", result: "written" as const, drafted_criteria: true, outcome: "FAIL" as const };
    const detail = (inspection: UnitDetail["sections"]["inspection"]): UnitDetail => ({
      schema_version: 1, unit_id: "U1", run_id: "R1", source: null,
      unit: { run_id: "R1", state: "building", station: "Building", entered_at: "2026-09-27T10:00:00Z", time_in_state_s: 0, attempts: [], retries: 0, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, gates: {}, certificate_id: null, signed: false, pr: null },
      sections: {
        report: { status: "withheld" }, spec: { status: "not_recorded" }, inspection, gates: { status: "not_recorded" }, timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" }, diff: { status: "not_recorded" },
        evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "not_recorded" }, memory: { status: "not_recorded" },
      },
    } as unknown as UnitDetail);
    const full = renderToString(<UnitPage detail={detail({ ...base, criteria: [{ ac_id: "AC-1", outcome: "FAIL", observed: "extra.txt says: missing" }] })} allowed={NOTHING_ALLOWED} initialTab="inspection" />);
    assert.match(full, /extra\.txt says: missing/);
    assert.match(full, /the inspector drafted them/);
    const summary = renderToString(<UnitPage detail={detail({ ...base, criteria: [{ ac_id: "AC-1", outcome: "FAIL" }] })} allowed={NOTHING_ALLOWED} initialTab="inspection" />);
    assert.match(summary, /Hidden for your role/);
    const none = renderToString(<UnitPage detail={detail({ status: "not_recorded" })} allowed={NOTHING_ALLOWED} initialTab="inspection" />);
    assert.match(none, /No inspector station worked this unit/);
  });
});

describe("Spec & ACs while the inspector drafts the criteria (boutique #20)", () => {
  it("says the inspector is drafting them between its session's start and its finish, and never asks the person to write them then", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { draftingNow } = await import("../../cli/src/floor/unit-detail.ts");
    const runDir = mkdtempSync(join(tmpdir(), "tera-drafting-"));
    try {
      const empty = { status: "available" as const, description: "Sort the currencies", criteria: [] };
      assert.equal(draftingNow(empty, runDir, "20", []).inspector_drafting, undefined, "no session yet");
      mkdirSync(join(runDir, "inspection", "20"), { recursive: true });
      assert.equal(draftingNow(empty, runDir, "20", []).inspector_drafting, true);
      assert.equal(draftingNow(empty, runDir, "20", [{ unit_id: "20", type: "inspection.finished" }] as never).inspector_drafting, undefined, "finished: its criteria are shown");
      const html = renderToString(<UnitPage detail={{
        schema_version: 1, unit_id: "20", run_id: "R1", source: null,
        unit: { run_id: "R1", state: "building", station: "Building", entered_at: "2026-10-17T10:00:00Z", time_in_state_s: 0, attempts: [], retries: 0, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, gates: {}, certificate_id: null, signed: false, pr: null },
        sections: {
          report: { status: "withheld" }, spec: { ...empty, inspector_drafting: true }, inspection: { status: "not_recorded" }, gates: { status: "not_recorded" }, timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" }, diff: { status: "not_recorded" },
          evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "not_recorded" }, memory: { status: "not_recorded" },
        },
      } as unknown as UnitDetail} allowed={NOTHING_ALLOWED} initialTab="spec" />);
      assert.match(html, /the inspector is drafting them from the ticket now/);
      assert.doesNotMatch(html, /Write them in the ticket/);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
