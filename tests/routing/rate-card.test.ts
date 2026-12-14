// (FR-ROUTE-01, W15, design.md §11.8): cost for every agent. A
// session that reports tokens and no dollars is priced from policy's rate
// card and marked rate_card, never as reported; with no card it stays not
// reported; reported dollars always win. Real loop, none adapters, a
// scripted agent attributed as codex that reports tokens only.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { combinedSource, priceCost, rateFor, usdSourceOf, type RateCard } from "../../cli/src/routing/rate-card.ts";
import { computeTelemetry, telemetryWindow } from "../../cli/src/routing/telemetry.ts";
import { buildReport, renderReportMarkdown } from "../../cli/src/certify/report.ts";
import { budgetLimitsFromConfig, foldBudgetLedgers } from "../../cli/src/runtime/budget.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
// Synthetic prices: not any vendor's.
const CARD: RateCard = [
  { agent: "codex", usd_per_million_input: 2, usd_per_million_output: 8 },
  { agent: "codex", model: "model-b", usd_per_million_input: 1, usd_per_million_output: 4 },
];
const TOKENS_ONLY = { tokens_in: 1_000_000, tokens_out: 100_000, usd: 0, usd_reported: false };

describe("pricing a session's tokens from the rate card (KT-254)", () => {
  it("AC1: tokens with no dollars are priced from the card and marked rate_card, not reported", () => {
    assert.deepEqual(priceCost(TOKENS_ONLY, CARD, "codex"), { ...TOKENS_ONLY, usd: 2.8, usd_reported: false, usd_source: "rate_card" });
    // The model's own entry wins over the agent's.
    assert.equal(priceCost(TOKENS_ONLY, CARD, "codex", "model-b").usd, 1.4);
    assert.equal(rateFor(CARD, "codex", "model-c"), CARD[0], "an unlisted model takes the agent's entry");
  });

  it("AC2: with no card, or none for the agent, the cost stays not reported", () => {
    assert.deepEqual(priceCost(TOKENS_ONLY, [], "codex"), TOKENS_ONLY);
    assert.deepEqual(priceCost(TOKENS_ONLY, CARD, "claude-code"), TOKENS_ONLY);
    assert.deepEqual(priceCost(TOKENS_ONLY, CARD, undefined), TOKENS_ONLY);
    assert.equal(usdSourceOf(TOKENS_ONLY), null);
  });

  it("AC3: a reported cost wins over the card", () => {
    const reported = { tokens_in: 1_000_000, tokens_out: 100_000, usd: 0.5, usd_reported: true };
    assert.deepEqual(priceCost(reported, CARD, "codex"), { ...reported, usd_source: "reported" });
    // A cost recorded before usd_reported existed counts as reported when it states dollars.
    assert.equal(usdSourceOf({ usd: 0.5 }), "reported");
  });

  it("a sum is priced when any part is, and not reported when any part is not", () => {
    assert.equal(combinedSource(["reported", "reported"]), "reported");
    assert.equal(combinedSource(["reported", "rate_card"]), "rate_card");
    assert.equal(combinedSource(["rate_card", null]), null);
    assert.equal(combinedSource([]), null);
  });
});

/** Runs one certifiable ticket through the real loop with a codex-attributed agent reporting `cost`, under `rateCard` policy. */
async function runWith(cost: { tokens_in: number; tokens_out: number; usd: number; usd_reported?: boolean }, rateCard: string) {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Button\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", `  harness: codex${rateCard}`));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  const none = new NoneHarnessClient();
  const agent: HarnessClient = {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return { ...(await none.run(u, w, p, d)), cost }; },
    resume: async (i, p) => ({ ...(await none.resume(i, p)), cost }),
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
  await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });
  const runs = join(runtimeDir(f.root), "runs");
  const run = readdirSync(runs)[0]!;
  const events = readEventLog(join(runs, run, "events.jsonl"));
  return { f, runDir: join(runs, run), events, telemetry: computeTelemetry(f.root, telemetryWindow(new Date(Date.now() + 60_000), 30)) };
}

const CARD_YAML = "\n  rate_card:\n    - { agent: codex, usd_per_million_input: 2, usd_per_million_output: 8 }";

describe("priced cost through the loop, telemetry, report and budget (KT-254)", () => {
  it("AC1: a codex attempt reporting tokens is priced where it is recorded, and telemetry marks it rate_card", async () => {
    const { f, runDir, events, telemetry } = await runWith(TOKENS_ONLY, CARD_YAML);
    try {
      const finished = events.find((e) => e.type === "attempt.finished")!;
      assert.deepEqual((finished.payload as { cost: unknown }).cost, { tokens_in: 1_000_000, tokens_out: 100_000, usd: 2.8, usd_reported: false, usd_source: "rate_card" });
      assert.deepEqual(telemetry.statistics.map((s) => [s.agent, s.certified, s.cost_per_certified_usd, s.usd_source]), [["codex", 1, 2.8, "rate_card"]]);
      assert.equal(telemetry.daily[0]!.usd_source, "rate_card");
      // The report shows the priced dollars as priced; budgets spend them.
      const report = buildReport(f.root, runDir, "CERT-1", events.filter((e) => e.unit_id === "CERT-1"));
      assert.equal(report.usd, 2.8);
      assert.equal(report.usd_source, "rate_card");
      assert.match(renderReportMarkdown(report), /\$2\.80 \(priced from the rate card\)/);
      assert.equal(foldBudgetLedgers(events, budgetLimitsFromConfig(undefined), new Date()).run.spent.usd, 2.8);
    } finally {
      f.cleanup();
    }
  });

  it("AC2: with no rate card the same attempt's cost stays not reported", async () => {
    const { f, runDir, events, telemetry } = await runWith(TOKENS_ONLY, "");
    try {
      const finished = events.find((e) => e.type === "attempt.finished")!;
      assert.deepEqual((finished.payload as { cost: unknown }).cost, { tokens_in: 1_000_000, tokens_out: 100_000, usd: 0, usd_reported: false });
      assert.deepEqual(telemetry.statistics.map((s) => [s.agent, s.cost_per_certified_usd, s.usd_source]), [["codex", 0, null]]);
      const report = buildReport(f.root, runDir, "CERT-1", events.filter((e) => e.unit_id === "CERT-1"));
      assert.equal(report.usd, undefined);
      assert.match(renderReportMarkdown(report), /1,100,000 tokens/);
    } finally {
      f.cleanup();
    }
  });

  it("AC3: a reported cost wins when a rate card also exists", async () => {
    const { f, events, telemetry } = await runWith({ ...TOKENS_ONLY, usd: 0.5, usd_reported: true }, CARD_YAML);
    try {
      const finished = events.find((e) => e.type === "attempt.finished")!;
      assert.deepEqual((finished.payload as { cost: unknown }).cost, { tokens_in: 1_000_000, tokens_out: 100_000, usd: 0.5, usd_reported: true, usd_source: "reported" });
      assert.deepEqual(telemetry.statistics.map((s) => [s.cost_per_certified_usd, s.usd_source]), [[0.5, "reported"]]);
    } finally {
      f.cleanup();
    }
  });
});
