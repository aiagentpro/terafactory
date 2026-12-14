// (FR-ROUTE-01, ADR-059, NFR-DETERMINISM-01, design.md §11.8):
// harness: auto picks the cheapest agent that reliably certifies the
// ticket's class, from this repository's own telemetry; the choice, the
// candidates and every score are recorded as routing.decided, and the same
// window reproduces the same choice. Pure rules first, then the real loop
// routing a ticket to fake Codex and ACP agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { route, routingReason, RoutingConfigError } from "../../cli/src/routing/route.ts";
import { CandidateError, candidateModel, pairKey, parseCandidate } from "../../cli/src/routing/candidate.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { computeTelemetry, telemetryWindow, type OutcomeStatistic, type Telemetry } from "../../cli/src/routing/telemetry.ts";
import type { RoutingConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce, OrchestratorConfigError } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const WINDOW = { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" };
const POLICY: RoutingConfig = { window_days: 30, ticket_classes: [], candidates: ["claude-code", "codex"], min_samples: 3, min_pass_rate: 0.8, explore: false };
const stat = (agent: OutcomeStatistic["agent"], over: Partial<OutcomeStatistic> = {}): OutcomeStatistic => ({
  ticket_class: "default", agent, candidate: agent, sample_size: 10, platform_halts: 0, certified: 9, pass_rate: 0.9, first_pass_rate: 0.7, mean_attempts: 1.3, cost_per_certified_usd: 2, usd_source: "reported", recency_days: 1, median_minutes_to_certified: null, ...over,
});
const telemetry = (...statistics: OutcomeStatistic[]): Telemetry => ({ window: WINDOW, statistics, daily: [] });

describe("route (KT-93)", () => {
  it("with no telemetry, takes the first candidate in policy order and says it was a tie", () => {
    const d = route("KT-1", "default", telemetry(), POLICY);
    assert.equal(d.choice, "claude-code");
    assert.equal(d.tie_broken_by_policy_order, true);
    assert.deepEqual(d.candidates, ["claude-code", "codex"]);
    assert.deepEqual(d.scores["codex"], { pass_rate: 0, mean_attempts: 0, cost_per_certified_usd: 0, recency_days: 30, score: 0 });
    assert.deepEqual(d.telemetry_window, WINDOW);
  });

  it("prefers the cheaper of two agents that both reliably certify the class", () => {
    const d = route("KT-1", "default", telemetry(stat("claude-code", { cost_per_certified_usd: 3.1 }), stat("codex", { cost_per_certified_usd: 1.4 })), POLICY);
    assert.equal(d.choice, "codex");
    assert.equal(d.tie_broken_by_policy_order, false);
    assert.ok(d.scores["codex"]!.score > d.scores["claude-code"]!.score);
  });

  it("never prefers a cheap agent that does not reliably certify over one that does", () => {
    const unreliable = stat("codex", { pass_rate: 0.5, certified: 5, cost_per_certified_usd: 0.2 });
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code", { cost_per_certified_usd: 5 }), unreliable), POLICY).choice, "claude-code");
    const tooFew = stat("codex", { sample_size: 2, platform_halts: 0, certified: 2, pass_rate: 1, cost_per_certified_usd: 0.2 });
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code", { cost_per_certified_usd: 5 }), tooFew), POLICY).choice, "claude-code", "two units are not a record");
  });

  it("with nobody trusted, takes the best record; and honours the cost ceiling", () => {
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code", { pass_rate: 0.4 }), stat("codex", { pass_rate: 0.6 })), POLICY).choice, "codex");
    const ceiling = { ...POLICY, max_cost_per_certified_usd: 2 };
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code", { cost_per_certified_usd: 1.5 }), stat("codex", { cost_per_certified_usd: 1 })), ceiling).choice, "codex");
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code", { cost_per_certified_usd: 1.5 }), stat("codex", { cost_per_certified_usd: 2.5 })), { ...POLICY, candidates: ["codex", "claude-code"], max_cost_per_certified_usd: 2 }).choice, "claude-code", "over the ceiling is not trusted");
  });

  it("reads only the ticket's own class, and refuses a policy with no candidates", () => {
    const other = stat("codex", { ticket_class: "migrations", cost_per_certified_usd: 0.1 });
    assert.equal(route("KT-1", "default", telemetry(stat("claude-code"), other), POLICY).choice, "claude-code");
    assert.throws(() => route("KT-1", "default", telemetry(), { ...POLICY, candidates: [] }), RoutingConfigError);
  });
});

describe("agent-and-model candidates (KT-229 AC5)", () => {
  const PAIRS: RoutingConfig = { ...POLICY, candidates: ["claude-code@opus", "claude-code@sonnet"] };
  it("reads each pair's own record and chooses between them by the rule it uses between agents", () => {
    const d = route("T-1", "default", telemetry(stat("claude-code", { candidate: "claude-code@opus", cost_per_certified_usd: 4 }), stat("claude-code", { candidate: "claude-code@sonnet", cost_per_certified_usd: 1 }), stat("claude-code", { cost_per_certified_usd: 0.1 })), PAIRS);
    assert.deepEqual([d.choice, d.candidate, d.scores["claude-code@opus"]!.cost_per_certified_usd, d.scores["claude-code@sonnet"]!.cost_per_certified_usd], ["claude-code", "claude-code@sonnet", 4, 1], "the cheaper pair that reliably certifies; the bare agent's record stands for neither");
    assert.match(routingReason(d), /^claude-code@sonnet: cheapest that reliably certifies default \(\$1\.00 per change/);
  });
  it("keys a candidate by what it asks for, policy's model folded in, so a bare agent reads the record of its policy model", () => {
    const d = route("T-1", "default", telemetry(stat("codex", { candidate: "codex:medium", cost_per_certified_usd: 2 }), stat("codex", { cost_per_certified_usd: 9 })), { ...POLICY, candidates: ["codex"], keys: { codex: "codex:medium" } });
    assert.deepEqual([d.choice, d.candidate, d.scores["codex"]!.cost_per_certified_usd], ["codex", undefined, 2], "a bare agent is no pair: no candidate field");
  });
  it("reads candidates as written, and refuses one naming no agent", () => {
    assert.deepEqual(parseCandidate("codex@gpt-5.5:medium"), { id: "codex@gpt-5.5:medium", agent: "codex", model: { model: "gpt-5.5", reasoning_effort: "medium" } });
    assert.deepEqual(parseCandidate("claude-code@opus[1m]"), { id: "claude-code@opus[1m]", agent: "claude-code", model: { model: "opus[1m]" } });
    assert.deepEqual(parseCandidate("codex:low"), { id: "codex:low", agent: "codex", model: { reasoning_effort: "low" } });
    assert.deepEqual(parseCandidate("codex"), { id: "codex", agent: "codex" });
    assert.throws(() => parseCandidate("gpt@x"), CandidateError);
    assert.equal(pairKey("codex", { name: "gpt-5.5", reasoning_effort: "medium" }), "codex@gpt-5.5:medium");
    assert.equal(pairKey("codex"), "codex");
    assert.deepEqual(candidateModel(parseCandidate("codex@gpt-5.5"), { reasoning_effort: "medium" }, { model: "gpt-6" }), { model: "gpt-5.5", reasoning_effort: "medium" }, "the candidate's own model over the station's, policy's effort kept");
    assert.equal(candidateModel(parseCandidate("codex"), undefined, undefined), undefined);
  });
});

describe("exploration before a record (KT-214)", () => {
  const EXPLORE: RoutingConfig = { ...POLICY, explore: true };
  const worked = (agent: OutcomeStatistic["agent"], units: number, over: Partial<OutcomeStatistic> = {}) => stat(agent, { ticket_class: "backend", sample_size: units, platform_halts: 0, certified: units, pass_rate: 1, ...over });

  it("with no history, six backend tickets take turns in policy order, each recorded as exploration (AC1, AC3)", () => {
    const counts: Record<string, number> = { "claude-code": 0, codex: 0 };
    const choices: string[] = [];
    for (let i = 0; i < 6; i++) {
      const t = telemetry(...(Object.entries(counts).filter(([, n]) => n > 0).map(([a, n]) => worked(a as OutcomeStatistic["agent"], n))));
      const d = route(`KAN-${i}`, "backend", t, EXPLORE);
      assert.equal(d.exploration, true);
      assert.deepEqual(route(`KAN-${i}`, "backend", t, EXPLORE), d, "the same inputs give the same choice");
      choices.push(d.choice);
      counts[d.choice]! += 1;
    }
    assert.deepEqual(choices, ["claude-code", "codex", "claude-code", "codex", "claude-code", "codex"]);
    const first = route("KT-0", "backend", telemetry(), EXPLORE);
    assert.deepEqual(first.samples_needed, { "claude-code": 3, codex: 3 });
    assert.equal(routingReason(first), "claude-code: exploring backend, taking turns until each agent has a record there (claude-code needs 3 more units)");
  });

  it("sends the class to whichever candidate still needs units", () => {
    const d = route("KT-9", "backend", telemetry(worked("claude-code", 3), worked("codex", 1)), EXPLORE);
    assert.deepEqual([d.choice, d.exploration, d.samples_needed], ["codex", true, { "claude-code": 0, codex: 2 }]);
  });

  it("once each has min_samples, routes on the record: the cheaper trusted agent (AC2)", () => {
    const d = route("KT-7", "backend", telemetry(worked("claude-code", 3, { cost_per_certified_usd: 3 }), worked("codex", 3, { cost_per_certified_usd: 1.2 })), EXPLORE);
    assert.deepEqual([d.choice, d.exploration, d.samples_needed], ["codex", undefined, undefined]);
  });

  it("with explore: false keeps routing as before: the first candidate without a record (AC4)", () => {
    const d = route("KT-1", "backend", telemetry(), POLICY);
    assert.deepEqual([d.choice, d.exploration, d.tie_broken_by_policy_order], ["claude-code", undefined, true]);
  });
});

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const FAKE_ACP = resolve(import.meta.dirname, "../harness/fake-acp-agent.mjs");

function autoProject(commands: string, candidates = "[claude-code, codex]"): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: auto") + `routing:\n  candidates: ${candidates}\n`);
  const workflow = join(f.root, "WORKFLOW.md");
  writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n${commands}tracker:\n`));
  spawnSync("git", ["add", "-A"], { cwd: f.root });
  spawnSync("git", ["commit", "-q", "-m", "setup"], { cwd: f.root });
  return f;
}

describe("harness: auto in the loop (KT-93)", () => {
  it("records routing.decided, runs the chosen agent, attributes the attempt to it, and replays from the recorded window", async () => {
    const f = autoProject(`    codex: ${process.execPath} ${FAKE_CODEX}\n    claude-code: ${process.execPath} ${FAKE_ACP}\n`);
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });
      const runs = join(runtimeDir(f.root), "runs");
      const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
      const decided = events.find((e) => e.type === "routing.decided")!;
      assert.equal(decided.actor.id, "router");
      const payload = decided.payload as unknown as ReturnType<typeof route>;
      assert.equal(payload.ticket, "CERT-1");
      assert.equal(payload.class, "default");
      assert.equal(payload.choice, "claude-code");
      const started = events.find((e) => e.type === "attempt.started")!;
      assert.deepEqual([started.actor.kind, started.actor.id], ["harness", "claude-code"], "the attempt is the routed agent's");
      const provenance = readdirSync(runs).flatMap((r) => {
        const dir = join(runs, r, "attempts", "CERT-1", "1");
        return readdirSync(dir).filter((x) => x.startsWith("provenance-attempt-")).map((x) => JSON.parse(readFileSync(join(dir, x), "utf8")) as { agent?: { id: string } });
      });
      assert.equal(provenance[0]?.agent?.id, "claude-code", "provenance names the routed agent, not auto");

      // NFR-DETERMINISM-01: the same window gives the same decision.
      const replayed = route("CERT-1", "default", computeTelemetry(f.root, payload.telemetry_window), { window_days: 30, ticket_classes: [], candidates: ["claude-code", "codex"], min_samples: 3, min_pass_rate: 0.8, explore: true });
      assert.deepEqual(replayed, payload);
    } finally {
      f.cleanup();
    }
  });

  it("routes between two models of one agent as between agents, runs the chosen one on its model, and keeps each pair's record apart (KT-229 AC5)", async () => {
    const f = autoProject(`    claude-code: ${process.execPath} ${FAKE_ACP}\n`, "[claude-code@sonnet, claude-code@haiku]");
    const env = { FAKE_ACP_CONFIG: process.env.FAKE_ACP_CONFIG, FAKE_ACP_LOG: process.env.FAKE_ACP_LOG };
    process.env.FAKE_ACP_CONFIG = "claude";
    process.env.FAKE_ACP_LOG = join(f.root, "..", `${basename(f.root)}-acp.log`);
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });
      const runs = join(runtimeDir(f.root), "runs");
      const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
      const payload = events.find((e) => e.type === "routing.decided")!.payload as unknown as ReturnType<typeof route>;
      assert.deepEqual([payload.candidates, payload.choice, payload.candidate, payload.exploration], [["claude-code@sonnet", "claude-code@haiku"], "claude-code", "claude-code@sonnet", true]);
      assert.match(routingReason(payload), /^claude-code@sonnet: exploring default/);
      assert.match(readFileSync(process.env.FAKE_ACP_LOG, "utf8"), /set_config_option model=sonnet/, "the session ran on the candidate's model");
      const record = readdirSync(runs).flatMap((r) => {
        const dir = join(runs, r, "attempts", "CERT-1", "1");
        return readdirSync(dir).filter((x) => x.startsWith("provenance-attempt-")).map((x) => JSON.parse(readFileSync(join(dir, x), "utf8")) as { model_asked?: { name?: string } });
      })[0];
      assert.deepEqual(record?.model_asked, { name: "sonnet" });
      const now = telemetryWindow(new Date(Date.now() + 60_000), 30);
      const telemetry = computeTelemetry(f.root, now, { pairs: true });
      assert.deepEqual(telemetry.statistics.map((x) => [x.candidate, x.agent, x.sample_size]), [["claude-code@sonnet", "claude-code", 1]], "the pair's record, apart from the agent's");
      assert.deepEqual(computeTelemetry(f.root, now).statistics.map((x) => x.candidate), ["claude-code"], "without pairs, one record per agent, as sharing reads it");
      const config = await loadConfig(f.root, REPO_ROOT);
      assert.deepEqual(route("CERT-2", "default", telemetry, config.routing).candidate, "claude-code@haiku", "the next ticket explores the pair with no record yet");
    } finally {
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      f.cleanup();
    }
  });

  it("fails the pass before any ticket when a candidate has no agent command", async () => {
    // Claude Code runs the adapter terafactory ships; cline still needs the project's own command.
    const f = autoProject(`    codex: ${process.execPath} ${FAKE_CODEX}\n`, "[cline, codex]");
    try {
      await assert.rejects(runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT }), (err: unknown) => err instanceof OrchestratorConfigError && /cline needs WORKFLOW\.md agent\.commands\.cline/.test(err.message));
      assert.equal(existsSync(join(runtimeDir(f.root), "runs")), false, "no run was started");
    } finally {
      f.cleanup();
    }
  });
});
