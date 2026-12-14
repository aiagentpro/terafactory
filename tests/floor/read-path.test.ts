// the floor's read path is measured and kept. The fold, a
// settled unit's page, a diff between commits and a halt's file are each done
// once; the tracker's backlog is answered from the last answer while it is
// asked again, by one call; and the response says where its time went.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { foldCache } from "../../cli/src/readmodel/fold-cache.ts";
import { prefetchDiff, readDiff, runGit, type GitRunner } from "../../cli/src/floor/git.ts";
import { buildUnitDetail, unitDetailCache, warmUnitDiffs } from "../../cli/src/floor/unit-detail.ts";
import { serverTiming } from "../../cli/src/floor/server-timing.ts";
import { backlogCache, BACKLOG_FRESH_MS, fileBacklogStore } from "../../cli/src/floor/backlog-cache.ts";
import { withoutTaken, type Backlog } from "../../cli/src/services/backlog.ts";
import { haltLogDir } from "../../cli/src/runtime/runtime-state.ts";

const git = (cwd: string, ...args: string[]): string => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).stdout.trim();
const NOW = new Date("2026-10-10T12:00:00Z");
const SCHED = { kind: "system" as const, component: "scheduler" };
const AGENT = { kind: "harness" as const, component: "codex" };

/** A repository with a base and one attempt commit, and a merged unit U1 whose attempt carries that commit. */
function seed(): { root: string; base: string; head: string; cleanup: () => void; registry: RunRegistry } {
  const root = mkdtempSync(join(tmpdir(), "tera-readpath-"));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "add.ts"), "export const add = (a: number, b: number) => a + b;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "U1 attempt 1");
  const head = git(root, "rev-parse", "HEAD");
  const runDir = join(root, ".terafactory", "runtime", "runs", "R1");
  mkdirSync(join(root, ".terafactory", "runtime", "runs"), { recursive: true });
  const r = RunRegistry.create(runDir, "none:R1", SCHED, undefined, { runId: "R1" });
  r.transitionUnit("U1", "planned", SCHED);
  r.transitionUnit("U1", "building", SCHED);
  r.recordUnitEvent("U1", "attempt.started", { attempt_no: 1, station: "builder" }, AGENT);
  r.recordAttempt("U1", { exitCode: 0, terminalState: "completed", cost: { tokensIn: 1, tokensOut: 1, usd: 0, usdReported: false }, durationMs: 1000 }, AGENT);
  r.transitionUnit("U1", "verifying", SCHED);
  r.recordUnitEvent("U1", "certify.decided", { verdict: "CERTIFIED", certificate_id: "C1", self_certified: false, signed: true, assurance: "independently inspected by claude-code", reasons: [] }, { kind: "system", component: "certifier" });
  r.transitionUnit("U1", "certified", { kind: "system", component: "certifier" });
  r.recordUnitEvent("U1", "merge.merged", { commit: head }, { kind: "system", component: "merge-queue" });
  const dir = join(runDir, "attempts", "U1", "1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript"), "[agent] done\n[file-change] add.ts\n");
  writeFileSync(join(dir, "provenance-attempt-1.json"), JSON.stringify({ station: "builder", execution: { commits: [{ sha: head }] } }));
  return { root, base, head, registry: r, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Server-Timing (KT-414)", () => {
  it("names what the time went to, adds repeated names, and keeps names to tokens", async () => {
    let t = 0;
    const timing = serverTiming(() => t);
    timing.time("fold", () => { t += 12; });
    timing.time("halt log", () => { t += 3; });
    timing.time("fold", () => { t += 8; });
    await timing.timeAsync("git", async () => { t += 40; });
    assert.equal(timing.header(), "fold;dur=20.0, halt-log;dur=3.0, git;dur=40.0");
    assert.equal(serverTiming().header(), "");
  });
});

describe("the fold between requests (KT-414)", () => {
  it("folds once for the same events, brings the age forward, and folds again when something is appended or the window has passed", () => {
    const s = seed();
    try {
      const fold = foldCache(5_000);
      const events = loadFactoryEvents(s.root);
      const a = fold(events, { now: NOW });
      const b = fold(events, { now: new Date(NOW.getTime() + 2_000) });
      assert.strictEqual(b.units, a.units, "the same fold, not another");
      assert.equal(b.projection.age_ms, a.projection.age_ms + 2_000, "its age is the clock's, not the first request's");
      const c = fold(events, { now: new Date(NOW.getTime() + 6_000) });
      assert.notStrictEqual(c.units, a.units, "past the window it is folded again");
      s.registry.recordUnitEvent("U2", "attempt.started", { attempt_no: 1, station: "builder" }, AGENT);
      const grown = fold(loadFactoryEvents(s.root), { now: new Date(NOW.getTime() + 6_500) });
      assert.notStrictEqual(grown.units, c.units, "an appended event is folded in");
      assert.deepEqual(a, projectFactoryState(events, { now: NOW }), "and a fold from the cache is the pure fold");
    } finally {
      s.cleanup();
    }
  });
});

describe("a diff between commits is read once (KT-414)", () => {
  it("runs git for a commit pair once, never for a branch name, and prefetches off the event loop", async () => {
    const s = seed();
    try {
      let runs = 0;
      const counting: GitRunner = (args, cwd) => { runs++; return runGit(args, cwd); };
      const first = readDiff(s.root, { base: s.base, head: s.head }, counting);
      assert.deepEqual(first?.files.map((f) => f.path), ["add.ts"]);
      const afterFirst = runs;
      assert.ok(afterFirst > 0);
      assert.deepEqual(readDiff(s.root, { base: s.base, head: s.head }, counting), first);
      assert.equal(runs, afterFirst, "the second read ran no git");
      readDiff(s.root, { base: "main", head: "HEAD" }, counting);
      const afterNames = runs;
      readDiff(s.root, { base: "main", head: "HEAD" }, counting);
      assert.ok(runs > afterNames, "a branch name moves, so it is read every time");
      const other: GitRunner = (args, cwd) => { runs++; return runGit(args, cwd); };
      const before = runs;
      await prefetchDiff(s.root, { commit: s.head }, other);
      assert.equal(runs, before, "the prefetch's git did not go through the synchronous runner");
      assert.deepEqual(readDiff(s.root, { commit: s.head }, other)?.files.map((f) => f.path), ["add.ts"]);
      assert.equal(runs, before, "and the read that follows ran none");
      await prefetchDiff(s.root, { commit: "0".repeat(40) }, other);
      assert.equal(readDiff(s.root, { commit: "0".repeat(40) }, other), undefined, "a commit not in this checkout is not recorded, as before");
    } finally {
      s.cleanup();
    }
  });
});

describe("a settled unit's page (KT-414)", () => {
  const roles = ["engineering_lead"] as never;
  const state = (root: string) => projectFactoryState(loadFactoryEvents(root), { now: NOW });

  it("is built once for the same run events and viewer, each read still audited, and again when the run changes or the viewer differs", async () => {
    const s = seed();
    try {
      let runs = 0;
      const counting: GitRunner = (args, cwd) => { runs++; return runGit(args, cwd); };
      const detail = unitDetailCache();
      const audited: string[] = [];
      const st = state(s.root);
      const events = loadFactoryEvents(s.root).filter((e) => e.run_id === "R1");
      const opts = { consumerRoot: s.root, state: st, runEvents: events, roles, subject: { own: true }, git: counting, audit: (c: string) => audited.push(c) } as never;
      await warmUnitDiffs(s.root, st, "U1", counting);
      const built = detail("U1", opts)!;
      const gitRuns = runs;
      const reads = audited.length;
      assert.ok(reads > 0, "the transcript and diff are sensitive reads");
      const again = detail("U1", opts)!;
      assert.strictEqual(again, built, "the same page");
      assert.equal(runs, gitRuns, "no git for the second");
      assert.equal(audited.length, reads * 2, "and its reads are recorded again, as the page was built");
      const other = detail("U1", { ...(opts as object), roles: ["engineer"], subject: { assigned: true } } as never)!;
      assert.notStrictEqual(other, built, "another viewer's page is its own");
      s.registry.recordUnitEvent("U1", "attempt.started", { attempt_no: 2, station: "builder" }, AGENT);
      const grown = detail("U1", { ...(opts as object), runEvents: loadFactoryEvents(s.root).filter((e) => e.run_id === "R1") } as never)!;
      assert.notStrictEqual(grown, built, "an event in the run builds it again");
      assert.deepEqual(built.sections.timeline.attempts?.[0]?.diff?.files.map((f) => f.path), ["add.ts"]);
      assert.equal(runs, 0, "the page's git was done by the prefetch, off the event loop");
    } finally {
      s.cleanup();
    }
  });

  it("builds a unit that is still working every time, since its files change between events", () => {
    const s = seed();
    try {
      s.registry.recordUnitEvent("U3", "attempt.started", { attempt_no: 1, station: "builder" }, AGENT);
      const st = state(s.root);
      assert.equal(st.units["U3"]?.state === "building" || st.units["U3"]?.state === "queued" || st.units["U3"]?.state === "planned", true, `U3 is ${st.units["U3"]?.state}`);
      const detail = unitDetailCache();
      const events = loadFactoryEvents(s.root).filter((e) => e.run_id === "R1");
      const opts = { consumerRoot: s.root, state: st, runEvents: events, roles, subject: { own: true }, audit: () => undefined } as never;
      assert.notStrictEqual(detail("U3", opts), detail("U3", opts));
    } finally {
      s.cleanup();
    }
  });

  it("reads each halt's file once, and a page finds its unit's halts among others", () => {
    const s = seed();
    try {
      const dir = haltLogDir(s.root);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-10-10T10-00-00Z-a.yaml"), "halt_id: H1\nfailure_mode: gate.failed\ntimestamp: 2026-10-10T10:00:00Z\ncontext:\n  unit_id: U1\n");
      writeFileSync(join(dir, "2026-10-10T10-01-00Z-b.yaml"), "halt_id: H2\nfailure_mode: gate.failed\ntimestamp: 2026-10-10T10:01:00Z\ncontext:\n  unit_id: U9\n");
      const detail = buildUnitDetail("U1", { consumerRoot: s.root, state: state(s.root), roles, subject: { own: true }, audit: () => undefined })!;
      assert.deepEqual(detail.sections.halt_log.entries?.map((e) => e.halt_id), ["H1"]);
      rmSync(join(dir, "2026-10-10T10-00-00Z-a.yaml"));
      writeFileSync(join(dir, "2026-10-10T10-00-00Z-a.yaml"), "not: [valid");
      const again = buildUnitDetail("U1", { consumerRoot: s.root, state: state(s.root), roles, subject: { own: true }, audit: () => undefined })!;
      assert.deepEqual(again.sections.halt_log.entries?.map((e) => e.halt_id), ["H1"], "a file already read is not parsed again");
    } finally {
      s.cleanup();
    }
  });
});

describe("the backlog kept for the floor (KT-415)", () => {
  const ok = (...keys: string[]): Backlog => ({ kind: "ok", tickets: keys.map((key) => ({ key, title: key, description: null, state: "Backlog", labels: [], priority: null, url: null })) });
  const keysOf = (b: Backlog): string[] => (b.kind === "ok" ? b.tickets.map((t) => t.key) : []);
  const flush = () => new Promise<void>((done) => setImmediate(done));

  it("asks the tracker once for concurrent first reads, serves the last answer past the fresh window, and refreshes behind it", async () => {
    let clock = 1_000_000;
    let calls = 0;
    let answer = ok("A-1");
    const c = backlogCache(() => clock, 60_000);
    try {
      const fetch = async () => { calls++; return answer; };
      const [x, y] = await Promise.all([c.get("k", fetch), c.get("k", fetch)]);
      assert.equal(calls, 1, "one call for two first readers");
      assert.deepEqual([keysOf(x.backlog), keysOf(y.backlog)], [["A-1"], ["A-1"]]);
      answer = ok("A-1", "A-2");
      clock += BACKLOG_FRESH_MS - 1;
      assert.deepEqual(keysOf((await c.get("k", fetch)).backlog), ["A-1"]);
      assert.equal(calls, 1, "within the fresh window the tracker is not asked");
      clock += 2;
      const stale = await c.get("k", fetch);
      assert.deepEqual(keysOf(stale.backlog), ["A-1"], "the last answer is given at once");
      await flush();
      assert.equal(calls, 2, "and the tracker is asked behind it");
      assert.deepEqual(keysOf((await c.get("k", fetch)).backlog), ["A-1", "A-2"]);
      assert.equal(calls, 2);
    } finally {
      c.close();
    }
  });

  it("makes the next read wait after an action, and gives an old answer at once with its age (KT-495)", async () => {
    let clock = 1_000_000;
    let answer = ok("A-1");
    const c = backlogCache(() => clock, 60_000);
    try {
      const fetch = async () => answer;
      await c.get("k", fetch);
      answer = ok("A-1", "A-3");
      c.dirty();
      assert.deepEqual(keysOf((await c.get("k", fetch)).backlog), ["A-1", "A-3"], "after an action, the answer is the tracker's");
      answer = ok("A-4");
      clock += 60 * 60_000;
      const old = await c.get("k", fetch);
      assert.deepEqual([keysOf(old.backlog), old.age_ms], [["A-1", "A-3"], 60 * 60_000], "an hour old, given at once with its age");
      await flush();
      assert.deepEqual(keysOf((await c.get("k", fetch)).backlog), ["A-4"], "and the tracker's answer next");
    } finally {
      c.close();
    }
  });

  it("answers a new process from the last good backlog kept on disk, and asks the tracker behind it (KT-495)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "backlog-store-"));
    const path = join(dir, "runtime", "backlog.json");
    let clock = 1_000_000;
    let calls = 0;
    let answer: Backlog = ok("A-1");
    const fetch = async () => { calls++; return answer; };
    const first = backlogCache(() => clock, 60_000, fileBacklogStore(path));
    try {
      await first.get("k", fetch);
    } finally {
      first.close();
    }
    answer = { kind: "error", failure_mode: "tracker.unavailable", detail: "down" };
    clock += 10 * 60_000;
    const second = backlogCache(() => clock, 60_000, fileBacklogStore(path));
    try {
      const restarted = await second.get("k", fetch);
      assert.deepEqual([keysOf(restarted.backlog), restarted.age_ms], [["A-1"], 10 * 60_000], "kept on disk, given before the tracker answers");
      await flush();
      assert.equal(calls, 2, "the tracker is asked behind it");
      assert.deepEqual(keysOf((await second.get("k", fetch)).backlog), ["A-1"], "a failure never replaces the good one");
    } finally {
      second.close();
    }
    writeFileSync(path, "{not json");
    const lines: string[] = [];
    assert.equal(fileBacklogStore(path, (l) => lines.push(l)).load("k"), undefined, "an unreadable file is no answer");
    assert.match(lines[0]!, /backlog.store_unreadable/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the last good backlog when the tracker fails, says why, and shows the tracker's answer once it is back", async () => {
    let clock = 1_000_000;
    let answer: Backlog = ok("A-1");
    const c = backlogCache(() => clock, 60_000);
    try {
      const fetch = async () => answer;
      await c.get("k", fetch);
      answer = { kind: "error", failure_mode: "tracker.unavailable", detail: "jira did not answer" };
      clock += BACKLOG_FRESH_MS + 1;
      await c.get("k", fetch);
      await flush();
      const held = await c.get("k", fetch);
      assert.deepEqual(keysOf(held.backlog), ["A-1"]);
      assert.equal(held.error, "jira did not answer");
      await flush();
      answer = ok("A-1", "A-5");
      clock += BACKLOG_FRESH_MS + 1;
      await c.get("k", fetch);
      await flush();
      const back = await c.get("k", fetch);
      assert.deepEqual(keysOf(back.backlog), ["A-1", "A-5"]);
      assert.equal(back.error, undefined);
    } finally {
      c.close();
    }
  });

  it("takes an emptied board's answer in place of the last good backlog, and keeps it on disk, since only a failure keeps the old one (KT-714)", async () => {
    let clock = 1_000_000;
    let answer: Backlog = ok("A-1", "A-2");
    const path = join(mkdtempSync(join(tmpdir(), "backlog-store-")), "backlog.json");
    const c = backlogCache(() => clock, 60_000, fileBacklogStore(path));
    try {
      const fetch = async () => answer;
      await c.get("k", fetch);
      answer = { kind: "not_set_up", detail: "no tracker yet" };
      c.dirty();
      assert.equal((await c.get("k", fetch)).backlog.kind, "not_set_up", "a discarded plan's stories are gone from the board");
      const restarted = backlogCache(() => clock, 60_000, fileBacklogStore(path));
      try {
        assert.equal((await restarted.get("k", fetch)).backlog.kind, "not_set_up", "and stay gone after a restart: the stale stories are no longer on disk to be served");
      } finally {
        restarted.close();
      }
    } finally {
      c.close();
    }
  });

  it("filters what the floor holds per request, from the fold, not from the kept answer", () => {
    assert.deepEqual(keysOf(withoutTaken(ok("A-1", "A-2", "A-3"), new Set(["A-2"]))), ["A-1", "A-3"]);
    const down: Backlog = { kind: "not_set_up", detail: "x" };
    assert.equal(withoutTaken(down, new Set(["A-1"])), down);
  });
});
