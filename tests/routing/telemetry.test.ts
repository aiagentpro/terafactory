// (FR-ROUTE-01): outcome telemetry by ticket class and agent — pass
// rate, first-pass rate, attempts and cost per certified change — derived
// only from the repository's own provenance records and certificates.
// Real loop, none adapters, a scripted agent attributed as codex.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { AGENT_HALTS, agentAloneOf, PLATFORM_HALTS } from "../../cli/src/routing/halt-class.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { computeTelemetry, telemetryWindow } from "../../cli/src/routing/telemetry.ts";
import { globToRegExp, ticketClassOf } from "../../cli/src/routing/ticket-class.ts";
import { runTelemetryCommand } from "../../cli/src/cli/telemetry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
const CLASSES = [{ name: "ui", labels: ["ui"], files: [] }, { name: "api", labels: [], files: ["src/api/**"] }];

describe("ticket class (KT-92)", () => {
  it("is the first class whose labels or files match, else default", () => {
    assert.equal(ticketClassOf({ labels: ["UI"] }, CLASSES), "ui");
    assert.equal(ticketClassOf({ labels: [], predictedFiles: ["src/api/v1/items.ts"] }, CLASSES), "api");
    assert.equal(ticketClassOf({ labels: ["ui"], predictedFiles: ["src/api/x.ts"] }, CLASSES), "ui", "order decides");
    assert.equal(ticketClassOf({ labels: ["docs"], predictedFiles: ["README.md"] }, CLASSES), "default");
    assert.ok(globToRegExp("src/*.ts").test("src/a.ts") && !globToRegExp("src/*.ts").test("src/a/b.ts"));
    assert.ok(globToRegExp("**/*.test.ts").test("test/a.test.ts") && globToRegExp("**/*.test.ts").test("a.test.ts"));
  });
});

describe("outcome telemetry from provenance and certificates (KT-92)", () => {
  it("counts pass rate, first pass, attempts and cost per certified change by class and agent, and ignores the event log", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Button #ui\n- [CERT-2] Endpoint\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex") + "routing:\n  ticket_classes:\n    - { name: ui, labels: [ui] }\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");

      // CERT-1 passes first time; CERT-2's first attempt fails its check, the second passes. Each attempt reports $0.50.
      // Units run one at a time here (max_concurrent 1), so a resume continues the last unit run.
      const none = new NoneHarnessClient();
      const attempts = new Map<string, number>();
      let current = { unit: "", worktree: "" };
      const turn = async (attempt: () => ReturnType<NoneHarnessClient["run"]>) => {
        const n = (attempts.get(current.unit) ?? 0) + 1;
        attempts.set(current.unit, n);
        writeFileSync(join(current.worktree, "built.txt"), current.unit === "CERT-2" && n === 1 ? "bad\n" : "ok\n");
        return { ...(await attempt()), cost: { tokens_in: 100, tokens_out: 10, usd: 0.5 } };
      };
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { current = { unit: u, worktree: w }; return turn(() => none.run(u, w, p, d)); },
        resume: async (i, p) => turn(() => none.resume(i, p)),
        stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });

      const window = telemetryWindow(new Date(Date.now() + 60_000), 30);
      const t = computeTelemetry(f.root, window);
      // Session time is wall clock, so only its presence is fixed: a certified unit has a median, measured in minutes.
      assert.deepEqual(t.statistics.map((s) => ({ ...s, recency_days: undefined, median_minutes_to_certified: typeof s.median_minutes_to_certified })), [
        { ticket_class: "default", agent: "codex", candidate: "codex", sample_size: 1, platform_halts: 0, certified: 1, pass_rate: 1, first_pass_rate: 0, mean_attempts: 2, cost_per_certified_usd: 1, usd_source: "reported", recency_days: undefined, median_minutes_to_certified: "number" },
        { ticket_class: "ui", agent: "codex", candidate: "codex", sample_size: 1, platform_halts: 0, certified: 1, pass_rate: 1, first_pass_rate: 1, mean_attempts: 1, cost_per_certified_usd: 0.5, usd_source: "reported", recency_days: undefined, median_minutes_to_certified: "number" },
      ]);

      // An attempt the factory caused, the inspector's proofs revised, is not the builder's first attempt failing.
      const runs = join(runtimeDir(f.root), "runs");
      const cert2 = readdirSync(runs).find((r) => existsSync(join(runs, r, "attempts", "CERT-2")))!;
      RunRegistry.resume(join(runs, cert2)).recordUnitEvent("CERT-2", "attempt.feedback", { reason: "proofs_revised", next_attempt_no: 2, text: "the inspector revised its proofs" }, { kind: "system", component: "loop" }, 1);
      assert.equal(computeTelemetry(f.root, window).statistics.find((s) => s.ticket_class === "default")!.first_pass_rate, 1);

      // Derived only from the records: without any event log the numbers are the same.
      for (const r of readdirSync(runs)) rmSync(join(runs, r, "events.jsonl"), { force: true });
      assert.deepEqual(computeTelemetry(f.root, window), t);

      // A window that ended before the work holds nothing.
      assert.deepEqual(computeTelemetry(f.root, telemetryWindow(new Date(Date.now() - 86_400_000), 1)).statistics, []);

      const out: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
      try {
        assert.equal(await runTelemetryCommand([], f.root, () => new Date(Date.now() + 60_000)), 0);
      } finally {
        process.stdout.write = write;
      }
      assert.match(out.join(""), /ui\s+codex\s+1\s+100%\s+100%\s+1\.0\s+\$0\.50/);
    } finally {
      f.cleanup();
    }
  });
});

describe("halts the agent did not cause (KT-239)", () => {
  it("counts a unit an account limit stopped apart from the agent's record, and the agent's own failures against it", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [P-1] Limited\n- [P-2] Fails\n- [P-3] Passes\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex"));
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      // P-1's account refuses its turn after working; P-2 builds wrong every attempt; P-3 builds right.
      const none = new NoneHarnessClient();
      let current = { unit: "", worktree: "" };
      const turn = async (attempt: () => ReturnType<NoneHarnessClient["run"]>) => {
        writeFileSync(join(current.worktree, "built.txt"), current.unit === "P-2" ? "bad\n" : "ok\n");
        const result = { ...(await attempt()), cost: { tokens_in: 100, tokens_out: 10, usd: 0.5 } };
        return current.unit === "P-1" ? { ...result, exit_code: 1, terminal_state: "refused", failure_kind: "usage_limit" as const, final_message: "usage limit reached" } : result;
      };
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { current = { unit: u, worktree: w }; return turn(() => none.run(u, w, p, d)); },
        resume: async (i, p) => turn(() => none.resume(i, p)),
        stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });

      const [stat] = computeTelemetry(f.root, telemetryWindow(new Date(Date.now() + 60_000), 30)).statistics;
      assert.deepEqual([stat!.sample_size, stat!.platform_halts, stat!.certified, stat!.pass_rate], [2, 1, 1, 0.5], "P-1 is a platform halt; P-2's failure and P-3's pass are the agent's");
    } finally {
      f.cleanup();
    }
  });

  it("classes every unit HALT in factory/guardrails.md as the agent's or the platform's, and never both", () => {
    const text = readFileSync(join(REPO_ROOT, "factory", "guardrails.md"), "utf8");
    const section = text.slice(text.indexOf("## 3. HALT codes"), text.indexOf("\n## 4."));
    // Dotted codes are subsystem failures (certify.*, floor.*, control.*), not a unit's HALT.
    const codes = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]!);
    assert.ok(codes.length > 10);
    assert.deepEqual(codes.filter((c) => !AGENT_HALTS.has(c) && !PLATFORM_HALTS.has(c)), [], "a new HALT code must be classed in cli/src/routing/halt-class.ts");
    assert.deepEqual([...AGENT_HALTS].filter((c) => PLATFORM_HALTS.has(c)), []);
    // ADR-097: every stop says whether the agent alone would have finished; only the agent's own shortfalls are unknown.
    assert.deepEqual(codes.filter((c) => agentAloneOf(c) === "unknown" && !AGENT_HALTS.has(c)), [], "a platform stop must say whether an agent alone would have finished");
    assert.equal(agentAloneOf("git_error"), "would_finish");
    assert.equal(agentAloneOf("agent_limit"), "would_stop_too");
    assert.equal(agentAloneOf("operator_stop"), "not_applicable");
  });
});

describe("a unit more than one agent worked (KT-273)", () => {
  it("credits each agent with its own attempts and certificate, and a hand-over at a limit to neither agent's failures", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [HO-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex").replace("  max_attempts: 2", "  max_attempts: 2\n  fallback: [claude-code]"));
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      const none = new NoneHarnessClient();
      // Codex's account is at its limit; Claude Code takes the ticket over and builds it right.
      const codex: HarnessClient = {
        run: async (u, w, p, d) => ({ ...(await none.run(u, w, p, d)), exit_code: 1, failure_kind: "usage_limit" as const, final_message: "You've hit your usage limit. Try again at 2:32 PM." }),
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      const claude: HarnessClient = {
        run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex, "claude-code": claude }, inspectorHarness: new NoneHarnessClient() });

      const stats = computeTelemetry(f.root, telemetryWindow(new Date(Date.now() + 60_000), 30)).statistics;
      assert.deepEqual(stats.map((s) => [s.agent, s.sample_size, s.platform_halts, s.certified, s.first_pass_rate, s.mean_attempts]), [
        ["claude-code", 1, 0, 1, 1, 1],
        ["codex", 0, 1, 0, 0, 0],
      ], "the certificate is Claude Code's, on its first attempt; Codex's limit is not held against it");
    } finally {
      f.cleanup();
    }
  });
});
