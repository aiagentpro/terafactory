// (FR-ROUTE, FR-EXEC, W15): an agent whose account hits its usage
// limit hands the ticket to the next ready agent policy names, instead of
// halting the line. On the testbed Codex hit its limit on AW-100 ("try again
// at 2:32 PM") and a person had to switch agents by hand.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { handedTo, OrchestratorConfigError, runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { EXHAUSTED_COOLDOWN_MINUTES, limitedAgents, limitUntil, markLimited } from "../../cli/src/routing/agent-limits.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { savePreference } from "../../cli/src/audit/people-notify.ts";
import { storedFor } from "../../cli/src/provenance/record.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, writeFiles } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const LIMIT = "You've hit your usage limit. Upgrade to Pro or try again at 2:32 PM.";

/** An agent that builds, or whose account is at its limit; counts its sessions. */
function agent(o: { limited?: boolean; message?: string; build?: (w: string) => void }): HarnessClient & { sessions: number } {
  const none = new NoneHarnessClient();
  const client = {
    sessions: 0,
    run: async (u: string, w: string, p: string, d: string) => {
      client.sessions++;
      const result = await none.run(u, w, p, d);
      if (o.limited) return { ...result, exit_code: 1, failure_kind: "usage_limit" as const, final_message: o.message ?? LIMIT };
      o.build?.(w);
      return result;
    },
    resume: (i: string, p: string) => none.resume(i, p), stop: (i: string) => none.stop(i), events: (i: string) => none.events(i),
  };
  return client;
}

function project(policy: string, kanban = "## Ready\n- [HO-1] Build it\n\n## Done\n") {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  // These tickets are about the builder's agent; a policy that declares no inspector turns inspection off, so the implicit one (ADR-083) asks no account.
  const stations = policy.includes("stations:") ? "" : "\n  stations:\n    schema_version: 1\n    inspector:\n      harness: none";
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex").replace("  max_attempts: 2", `  max_attempts: 1\n${policy}${stations}`));
  spawnSync("git", ["add", "-A"], { cwd: f.root });
  spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-q", "-m", "setup"], { cwd: f.root });
  return f;
}

const limited = (root: string) => eventsOf(root).filter((e) => e.type === "agent.limited").map((e) => e.payload as { agent: string; station: string; handed_to: string | null });
const verdict = (d: Awaited<ReturnType<typeof runOnce>>["dispatched"][number]) => (d.kind === "verifying" && d.certification.kind === "decided" ? d.certification.verdict : d.kind === "halted" ? `halted ${d.reason}` : d.kind);

describe("when an agent's account is at its limit (KT-262)", () => {
  it("reads when the agent is free from its own message, else the policy's cooldown", () => {
    const now = new Date(2026, 9, 2, 10, 18);
    assert.equal(limitUntil(LIMIT, now, 60).getTime(), new Date(2026, 9, 2, 14, 32).getTime());
    assert.equal(limitUntil("limit reached, resets in 3 hours", now, 60).getTime(), now.getTime() + 3 * 3_600_000);
    assert.equal(limitUntil("Claude AI usage limit reached|1759420800", now, 60).getTime(), 1759420800_000 > now.getTime() ? 1759420800_000 : now.getTime() + 3_600_000);
    assert.equal(limitUntil("usage limit", now, 45).getTime(), now.getTime() + 45 * 60_000, "no time named: the cooldown");
    assert.equal(limitUntil("Quota exceeded. Check your plan and billing details.", now, 45, true).getTime(), now.getTime() + EXHAUSTED_COOLDOWN_MINUTES * 60_000, "a spent account: asked again only after the long wait");
    assert.equal(limitUntil("resets in 3 hours", now, 45, true).getTime(), now.getTime() + 3 * 3_600_000, "a time it names still wins");
    assert.equal(limitUntil("try again at 9:00 AM", now, 60).getTime(), new Date(2026, 9, 3, 9, 0).getTime(), "a time already past today is tomorrow");
  });

  it("hands the builder's ticket to the next ready agent on the same attempt, which certifies it (AC1)", async () => {
    const f = project("  fallback: [claude-code]");
    try {
      const codex = agent({ limited: true });
      const claude = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex, "claude-code": claude } });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED", "one attempt allowed, and the limit did not spend it");
      assert.deepEqual(limited(f.root), [{ agent: "codex", station: "builder", until: limited(f.root)[0]!["until" as never], handed_to: "claude-code" }]);
      assert.equal(limitedAgents(f.root, new Date()).has("codex"), true, "codex is set aside for the next tickets");
      const runs = join(runtimeDir(f.root), "runs");
      const agents = readdirSync(runs).flatMap((r) => storedFor(join(runs, r), "HO-1").map((x) => (x.record.agent as { id: string } | undefined)?.id));
      assert.deepEqual(agents, ["codex", "claude-code"], "provenance names the agent of each attempt: the one cut short, and the one that took over");
    } finally {
      f.cleanup();
    }
  });

  it("starts a ticket on the next agent while its own is still limited, never asking it (AC3)", async () => {
    const f = project("  fallback: [claude-code]");
    try {
      markLimited(f.root, { agent: "codex", until: new Date(Date.now() + 3_600_000).toISOString(), station: "builder", reason: LIMIT }, new Date());
      const codex = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const claude = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex, "claude-code": claude } });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED");
      assert.equal(codex.sessions, 0, "a limited agent is not asked");
      assert.equal(claude.sessions, 1);
      assert.equal(limited(f.root)[0]!.handed_to, "claude-code");
    } finally {
      f.cleanup();
    }
  });

  it("halts agent_limit naming each agent and when it is free when every one is limited (AC4)", async () => {
    const f = project("  fallback: [claude-code]");
    try {
      const until = new Date(Date.now() + 3_600_000).toISOString();
      markLimited(f.root, { agent: "claude-code", until, station: "builder", reason: "usage limit" }, new Date());
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: agent({ limited: true }), "claude-code": agent({}) } });
      assert.equal(verdict(dispatched[0]!), "halted agent_limit");
      assert.deepEqual(limited(f.root).map((l) => [l.agent, l.handed_to]), [["codex", null]]);
      // The next pass says who is limited and until when, before any session.
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [HO-2] Build another\n\n## Done\n");
      spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qam", "another"], { cwd: f.root });
      const next = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: agent({}), "claude-code": agent({}) } });
      const ho2 = next.dispatched.find((d) => d.identifier === "HO-2")!;
      assert.match(ho2.kind === "halted" ? ho2.detail : "", /every agent the policy names is at its usage limit: .*claude-code until .*codex until|every agent the policy names is at its usage limit: .*codex until .*claude-code until/);
    } finally {
      f.cleanup();
    }
  });

  it("on a server hands an inspector at its limit to the builder's own agent in a separate session before one that runs whichever model it was given (ADR-095, QA 2026-10-15)", async () => {
    const policy = "  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-4] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    const before = process.env["TERA_SERVER_DATA"];
    process.env["TERA_SERVER_DATA"] = f.root;
    try {
      // Codex both builds and, in its own inspection worktree, writes the hidden test.
      const codex = agent({ build: (w) => writeFiles(w.includes("inspection-worktrees") ? { "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" } : { "built.txt": "ok\n" })(w) });
      const opencode = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex, opencode }, inspectorHarness: agent({ limited: true }) });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED", "an inspector whose account is out of quota no longer ends the ticket");
      assert.deepEqual(limited(f.root).map((l) => [l.agent, l.station, l.handed_to]), [["claude-code", "inspector", "codex"]]);
      assert.equal(opencode.sessions, 0, "an agent with no model of its own is asked only when no other is ready");
    } finally {
      if (before === undefined) delete process.env["TERA_SERVER_DATA"];
      else process.env["TERA_SERVER_DATA"] = before;
      f.cleanup();
    }
  });

  // (QA 2026-11-08): Claude Code taken for limited, the fallback handed SAMPLEAPP-5 to Codex, which had no model there,
  // so starting its session threw, the job died and the ticket was queued again every 30 s.
  it("on a server never hands a ticket to an agent with no model to run on there: it halts agent_limit as with no other agent ready", async () => {
    const f = project("  fallback: [codex]");
    writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace("  harness: codex", "  harness: claude-code"));
    spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-q", "-am", "claude builds"], { cwd: f.root });
    const before = process.env["TERA_SERVER_DATA"];
    process.env["TERA_SERVER_DATA"] = f.root;
    try {
      const claude = agent({ limited: true });
      markLimited(f.root, { agent: "claude-code", until: new Date(Date.now() + 3_600_000).toISOString(), station: "builder", reason: "usage limit" }, new Date());
      // Codex is signed in here (its key saved), but no model is named for it and none can be chosen without its list.
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { "claude-code": claude }, readiness: () => true });
      assert.equal(verdict(dispatched[0]!), "halted agent_limit", "stopped with its reason, the job not dead");
      assert.deepEqual(limited(f.root).map((l) => [l.agent, l.handed_to]), [["claude-code", null]], "handed to no one");
      assert.equal(claude.sessions, 0, "the limited agent is not asked either");
    } finally {
      if (before === undefined) delete process.env["TERA_SERVER_DATA"];
      else process.env["TERA_SERVER_DATA"] = before;
      f.cleanup();
    }
  });

  it("stops a ticket whose agent's session cannot start with harness_unavailable and its reason, to repair and resume, never leaving it building", async () => {
    const f = project("  fallback: [codex]\n  models:\n    codex:\n      model: gpt-test");
    writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace("  harness: codex", "  harness: claude-code"));
    spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-q", "-am", "claude builds"], { cwd: f.root });
    try {
      markLimited(f.root, { agent: "claude-code", until: new Date(Date.now() + 3_600_000).toISOString(), station: "builder", reason: "usage limit" }, new Date());
      // Codex is ready, but its session fails to start on a setting: the test's stand-in for any configuration error at that point.
      let asked = 0;
      const agents = new Proxy({ "claude-code": agent({ limited: true }) } as Record<string, HarnessClient>, {
        get: (t, k) => {
          if (k !== "codex") return t[k as string];
          if (++asked > 1) throw new OrchestratorConfigError("codex cannot start: its setting is wrong");
          return undefined;
        },
      });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents, readiness: () => true });
      assert.equal(verdict(dispatched[0]!), "halted harness_unavailable");
      assert.match(dispatched[0]!.kind === "halted" ? dispatched[0]!.detail : "", /codex cannot start/);
    } finally {
      f.cleanup();
    }
  });

  // (QA 2026-11-08): Anthropic answered "Invalid API key" to acme-site's inspector; it was set aside as at a usage limit
  // for an hour, told as one, and the inspection handed to Codex, while the key needed reconnecting.
  it("halts a unit whose inspector's credential is refused agent_signin, setting nothing aside and handing nothing on", async () => {
    const policy = "  fallback: [claude-code]\n  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-9] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const none = new NoneHarnessClient();
      const refused: HarnessClient = {
        run: async (u: string, w: string, p: string, d: string) => ({ ...(await none.run(u, w, p, d)), exit_code: 1, failure_kind: "unauthorized" as const, final_message: "Invalid API key · Fix external API key" }),
        resume: (i: string, p: string) => none.resume(i, p), stop: (i: string) => none.stop(i), events: (i: string) => none.events(i),
      };
      const codex = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex }, inspectorHarness: refused });
      assert.equal(verdict(dispatched[0]!), "halted agent_signin");
      assert.match(dispatched[0]!.kind === "halted" ? dispatched[0]!.detail : "", /^claude-code's credential was refused: Invalid API key · Fix external API key\. Reconnect it/);
      assert.deepEqual(limited(f.root), [], "no agent.limited: nothing set aside, nothing handed on");
      assert.equal(limitedAgents(f.root, new Date()).size, 0);
    } finally {
      f.cleanup();
    }
  });

  it("names the agent a station is handed to its own model, keeping the station's effort (QA 2026-10-15)", () => {
    const station = { id: "inspector", role: "inspector", harness: "codex", skill: null, autonomy: "medium", allowed_commands: [], write_scope: ["holdout/**"], output: "holdout_tests", test_command: null, model: { model: "gpt-test", reasoning_effort: "high" } } as unknown as Parameters<typeof handedTo>[0];
    assert.deepEqual(handedTo(station, "opencode").model, { reasoning_effort: "high" }, "codex's model is never asked of opencode");
    assert.equal(handedTo(station, "opencode").harness, "opencode");
    assert.deepEqual(handedTo(station, "codex").model, { model: "gpt-test", reasoning_effort: "high" });
  });

  it("hands an inspector at its limit to a ready agent other than the builder (AC2)", async () => {
    const policy = "  fallback: [claude-code, opencode]\n  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-3] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const builder = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const opencode = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: builder, opencode }, inspectorHarness: agent({ limited: true }) });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED");
      assert.deepEqual(limited(f.root).map((l) => [l.agent, l.station, l.handed_to]), [["claude-code", "inspector", "opencode"]], "not codex: the builder");
      const finished = eventsOf(f.root).filter((e) => e.type === "inspection.finished").map((e) => (e.payload as { agent?: string; result: string }));
      assert.deepEqual(finished.map((i) => [i.agent, i.result]), [["claude-code", "failed"], ["opencode", "written"]]);
    } finally {
      f.cleanup();
    }
  });

  it("puts proofs an inspector left proving nothing on the base to a second agent, whose sound proof certifies the change (QA 2026-10-16)", async () => {
    const policy = "  fallback: [claude-code, opencode]\n  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-6] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const builder = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      // Its proof passes before any change, and its correction turns leave it so.
      const weak = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "true\n" }) });
      const opencode = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" }) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: builder, opencode }, inspectorHarness: weak });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED");
      const finished = eventsOf(f.root).filter((e) => e.type === "inspection.finished").map((e) => e.payload as { agent?: string; result: string; objection?: string });
      assert.deepEqual(finished.map((i) => [i.agent, i.result, i.objection]), [["claude-code", "written", undefined], ["opencode", "written", "unsound"]]);
    } finally {
      f.cleanup();
    }
  });

  it("keeps the first inspection's proofs when the second agent writes none (QA 2026-10-16)", async () => {
    const policy = "  fallback: [claude-code, opencode]\n  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-7] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const builder = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const weak = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "true\n" }) });
      const spent = agent({ limited: true, message: "Quota exceeded. Check your plan and billing details." });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: builder, opencode: spent }, inspectorHarness: weak });
      // The first proof still stands and is judged as before: it proves nothing, so the criterion is not certified, and nothing breaks.
      assert.equal(dispatched[0]!.kind === "halted" || dispatched[0]!.kind === "verifying", true);
      const criteria = (evidenceOf(f.root, "holdout.acceptance").at(-1)!.summary as { criteria: { ac_id: string; outcome: string }[] }).criteria;
      assert.deepEqual(criteria.map((c) => c.ac_id), ["AC-1"], "the first inspection's proof was judged, not lost");
    } finally {
      f.cleanup();
    }
  });

  it("tells people once when an agent's account is spent, sets it aside for the long wait, and shows the handover on the unit (QA 2026-10-15)", async () => {
    const policy = "  fallback: [claude-code, opencode]\n  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      test_command: sh {file}";
    const f = project(policy, "## Ready\n- [HO-5] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const builder = agent({ build: writeFiles({ "built.txt": "ok\n" }) });
      const opencode = agent({ build: writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" }) });
      const spent = agent({ limited: true, message: "Quota exceeded. Check your plan and billing details." });
      // An admin who chose email on their profile: a spent account is a credential failing, theirs to hear of.
      savePreference(f.root, { id: "admin-1", roles: ["admin"] }, { via: "email", address: "admin@example.test", events: ["connection_failed"] });
      const started = Date.now();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, agents: { codex: builder, opencode }, inspectorHarness: spent });
      assert.equal(verdict(dispatched[0]!), "CERTIFIED");
      const held = limitedAgents(f.root, new Date()).get("claude-code")!;
      assert.equal(held.exhausted, true);
      assert.ok(Date.parse(held.until) - started >= (EXHAUSTED_COOLDOWN_MINUTES - 1) * 60_000, "asked again only after the long wait");
      const told = eventsOf(f.root).filter((e) => (e.type === "notify.sent" || e.type === "notify.failed") && (e.payload as { notification: string }).notification === "agent_limit");
      assert.equal(told.length, 1, "told once, whichever way delivery went");
      const people = eventsOf(f.root).filter((e) => (e.type === "notify.sent" || e.type === "notify.failed") && (e.payload as { notification: string }).notification === "person").map((e) => (e.payload as { to: string; subject?: string }).to);
      assert.deepEqual(people, ["admin-1"], "and the admin by their own channel, even with the project's notify none (QA 2026-10-16)");
    } finally {
      f.cleanup();
    }
  });
});
