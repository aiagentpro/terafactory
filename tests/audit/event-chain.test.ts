// W12-AUDIT-001, FR-AUDIT-01, design.md §14.5 — the per-run
// audit chain: deletion, insertion and mutation anywhere are detected,
// including at either end and inside nested fields.

import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expiredRuns, exportRunJsonl, listRuns, runEventsPath, verifyEventChain } from "../../cli/src/audit/event-chain.ts";
import { computeContentHash, eventLogLockPath, headPath } from "../../cli/src/loop/event-log.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { runAuditCommand } from "../../cli/src/cli/audit.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";

const SCHEDULER = { kind: "system" as const, component: "scheduler" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };

/** A consumer root with one run whose chain spans run, unit, gate, certify and terminal events. */
function chainedRun(): { root: string; runId: string; path: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-audit-"));
  const runDir = join(runtimeDir(root), "runs", "RUN-1");
  const registry = RunRegistry.create(runDir, "unit/U1", SCHEDULER, "sha256:" + "1".repeat(64), { runId: "RUN-1" });
  for (const s of ["planned", "building", "verifying"] as const) registry.transitionUnit("U1", s, SCHEDULER);
  registry.recordUnitEvent("U1", "gate.finished", { gate_id: "test.unit", outcome: "PASS", evidence_id: "EVID-1" }, SCHEDULER);
  registry.recordUnitEvent("U1", "certify.decided", { verdict: "CERTIFIED", certificate_id: "CERT-1", self_certified: true }, CERTIFIER);
  registry.transitionUnit("U1", "certified", CERTIFIER);
  registry.transitionUnit("U1", "halted", SCHEDULER);
  registry.endRun("halted", SCHEDULER);
  const path = runEventsPath(root, "RUN-1");
  return { root, runId: "RUN-1", path, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function lines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l !== "");
}

function write(path: string, ls: readonly string[]): void {
  writeFileSync(path, ls.map((l) => `${l}\n`).join(""));
}

function edit(path: string, index: number, change: (e: EventEnvelope) => EventEnvelope): void {
  const ls = lines(path);
  ls[index] = JSON.stringify(change(JSON.parse(ls[index]!) as EventEnvelope));
  write(path, ls);
}

function kinds(path: string): string[] {
  return verifyEventChain(path).breaks.map((b) => `${b.kind}@${b.line}`);
}

describe("verifyEventChain", () => {
  it("accepts an intact chain across every event family", () => {
    const r = chainedRun();
    try {
      const v = verifyEventChain(r.path);
      assert.equal(v.ok, true, JSON.stringify(v.breaks));
      const types = lines(r.path).map((l) => (JSON.parse(l) as EventEnvelope).type);
      for (const t of ["run.created", "unit.state_changed", "gate.finished", "certify.decided", "run.terminal"]) assert.ok(types.includes(t), t);
    } finally {
      r.cleanup();
    }
  });

  it("detects mutation of a nested payload field (a halted unit rewritten as certified)", () => {
    const r = chainedRun();
    try {
      const last = lines(r.path).length - 2;
      edit(r.path, last, (e) => ({ ...e, payload: { ...e.payload, to: "released" } }));
      assert.deepEqual(kinds(r.path), [`mutation@${last + 1}`]);
    } finally {
      r.cleanup();
    }
  });

  it("detects mutation of the actor and of the verdict", () => {
    const r = chainedRun();
    try {
      edit(r.path, 3, (e) => ({ ...e, actor: { kind: "operator", id: "someone" } }));
      const i = lines(r.path).findIndex((l) => l.includes("certify.decided"));
      edit(r.path, i, (e) => ({ ...e, payload: { ...e.payload, verdict: "FAILED" } }));
      assert.deepEqual(kinds(r.path), ["mutation@4", `mutation@${i + 1}`]);
    } finally {
      r.cleanup();
    }
  });

  it("detects a mutation that re-hashes the event: the successor's link breaks", () => {
    const r = chainedRun();
    try {
      edit(r.path, 2, (e) => {
        const forged = { ...e, payload: { from: "planned", to: "certified" } };
        const { content_hash: _old, ...unhashed } = forged;
        void _old;
        return { ...forged, content_hash: computeContentHash(unhashed) };
      });
      assert.deepEqual(kinds(r.path), ["deletion@4"]);
    } finally {
      r.cleanup();
    }
  });

  it("detects deletion in the middle, of the first event, and of the last event", () => {
    for (const [index, expected] of [[3, ["deletion@4"]], [0, ["deletion@1"]]] as const) {
      const r = chainedRun();
      try {
        const ls = lines(r.path);
        ls.splice(index, 1);
        write(r.path, ls);
        assert.deepEqual(kinds(r.path).filter((k) => !k.endsWith("@0")), expected);
        assert.ok(kinds(r.path).includes("deletion@0"), "the head anchor also records the missing event");
      } finally {
        r.cleanup();
      }
    }
    const r = chainedRun();
    try {
      write(r.path, lines(r.path).slice(0, -1));
      assert.deepEqual(kinds(r.path), ["deletion@0"]);
    } finally {
      r.cleanup();
    }
  });

  it("detects insertion of a correctly hashed event in the middle and at the tail", () => {
    const r = chainedRun();
    try {
      const ls = lines(r.path);
      const prev = JSON.parse(ls[2]!) as EventEnvelope;
      const forged = { ...prev, event_id: "forged", prev_hash: prev.content_hash ?? null, payload: { from: "building", to: "certified" } };
      const { content_hash: _p, ...unhashed } = forged;
      void _p;
      ls.splice(3, 0, JSON.stringify({ ...forged, content_hash: computeContentHash(unhashed) }));
      write(r.path, ls);
      assert.deepEqual(kinds(r.path), ["insertion@4", "insertion@0"]);
    } finally {
      r.cleanup();
    }
    const t = chainedRun();
    try {
      const ls = lines(t.path);
      const last = JSON.parse(ls.at(-1)!) as EventEnvelope;
      const tail = { ...last, event_id: "tail", prev_hash: last.content_hash ?? null };
      const { content_hash: _t, ...unhashed } = tail;
      void _t;
      appendFileSync(t.path, `${JSON.stringify({ ...tail, content_hash: computeContentHash(unhashed) })}\n`);
      assert.deepEqual(kinds(t.path), ["insertion@0"]);
    } finally {
      t.cleanup();
    }
  });

  it("detects reordering and a removed head anchor", () => {
    const r = chainedRun();
    try {
      const ls = lines(r.path);
      [ls[2], ls[3]] = [ls[3]!, ls[2]!];
      write(r.path, ls);
      assert.equal(verifyEventChain(r.path).ok, false);
      unlinkSync(headPath(r.path));
      assert.ok(kinds(r.path).includes("head_missing@0"));
    } finally {
      r.cleanup();
    }
  });

  it("reports an unparseable line, but tolerates a crash-truncated final line the head never counted", () => {
    const r = chainedRun();
    try {
      appendFileSync(r.path, '{"schema_version":1,"event_id":"half');
      const v = verifyEventChain(r.path);
      assert.equal(v.ok, true, JSON.stringify(v.breaks));
      assert.equal(v.truncatedTail, true);
      const ls = lines(r.path);
      ls[2] = "{not json";
      write(r.path, ls);
      assert.ok(kinds(r.path).includes("unparseable@3"));
    } finally {
      r.cleanup();
    }
  });

  it("reads the log and its head as one snapshot while another process is mid-append (KT-203)", async () => {
    const r = chainedRun();
    try {
      // A writer holds the lock between appending its event and writing the head that counts it.
      const head = readFileSync(headPath(r.path), "utf8");
      const ls = lines(r.path);
      const previous = JSON.parse(ls.at(-2)!) as EventEnvelope;
      writeFileSync(headPath(r.path), JSON.stringify({ schema_version: 1, count: ls.length - 1, content_hash: previous.content_hash }));
      writeFileSync(eventLogLockPath(r.path), "writer");
      const writer = spawn(process.execPath, ["-e", `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(headPath(r.path))}, ${JSON.stringify(head)}); require("node:fs").rmSync(${JSON.stringify(eventLogLockPath(r.path))}); }, 300)`]);
      const exited = new Promise((resolve) => writer.on("exit", resolve));
      const v = verifyEventChain(r.path);
      await exited;
      assert.equal(v.ok, true, JSON.stringify(v.breaks));
      assert.equal(v.events, ls.length);
    } finally {
      r.cleanup();
    }
  });
});

async function capture(fn: () => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (err.push(s), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

describe("terafactory audit", () => {
  it("verify exits 0 for an intact trail and 1 with the break for a tampered one", async () => {
    const r = chainedRun();
    try {
      const ok = await capture(() => runAuditCommand(["verify"], r.root));
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /run RUN-1: intact/);
      edit(r.path, 1, (e) => ({ ...e, payload: { ...e.payload, to: "certified" } }));
      const broken = await capture(() => runAuditCommand(["verify", "--run", "RUN-1"], r.root));
      assert.equal(broken.code, 1);
      assert.match(broken.out, /mutation at line 2/);
      assert.equal((await capture(() => runAuditCommand(["verify", "--run", "nope"], r.root))).code, 64);
    } finally {
      r.cleanup();
    }
  });

  it("export emits every chained event as a JSON line and fails if the chain is broken", async () => {
    const r = chainedRun();
    try {
      const out = await capture(() => runAuditCommand(["export", "--run", "RUN-1", "--format", "jsonl"], r.root));
      assert.equal(out.code, 0);
      assert.equal(out.out, exportRunJsonl(r.root, "RUN-1"));
      const exported = out.out.trim().split("\n").map((l) => JSON.parse(l) as EventEnvelope);
      assert.equal(exported.length, lines(r.path).length);
      assert.ok(exported.every((e) => e.content_hash?.startsWith("sha256:")));
      write(r.path, lines(r.path).slice(1));
      const broken = await capture(() => runAuditCommand(["export", "--run", "RUN-1"], r.root));
      assert.equal(broken.code, 1);
      assert.match(broken.err, /BROKEN/);
    } finally {
      r.cleanup();
    }
  });

  it("prune lists terminal runs past retention and deletes them only with --apply", async () => {
    const r = chainedRun();
    try {
      writeFileSync(join(r.root, "agentic.config.yaml"), "project:\n  name: demo\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\naudit:\n  retention_days: 30\n");
      const later = new Date(Date.now() + 31 * 86_400_000);
      assert.deepEqual(expiredRuns(r.root, 30, later), ["RUN-1"]);
      assert.deepEqual(expiredRuns(r.root, 30, new Date()), []);
      const dry = await capture(() => runAuditCommand(["prune"], r.root, later));
      assert.match(dry.out, /would delete run RUN-1/);
      assert.ok(existsSync(r.path));
      await capture(() => runAuditCommand(["prune", "--apply"], r.root, later));
      assert.equal(existsSync(r.path), false);
      assert.deepEqual(listRuns(r.root), []);
      writeFileSync(join(r.root, "agentic.config.yaml"), "audit: {retention_days: 0}\n");
      const bad = await capture(() => runAuditCommand(["prune"], r.root, later));
      assert.equal(bad.code, 2);
      assert.match(bad.err, /schema validation/);
    } finally {
      r.cleanup();
    }
  });
});

describe("the loop refuses to run on a broken audit trail", () => {
  it("assertAuditChainsIntact passes an intact trail and names every broken chain", async () => {
    const { assertAuditChainsIntact, AuditChainBrokenError } = await import("../../cli/src/audit/event-chain.ts");
    const r = chainedRun();
    try {
      assertAuditChainsIntact(r.root);
      edit(r.path, 1, (e) => ({ ...e, payload: { ...e.payload, to: "certified" } }));
      assert.throws(() => assertAuditChainsIntact(r.root), (e: unknown) =>
        e instanceof AuditChainBrokenError && e.failure_mode === "audit.chain_broken" && /run RUN-1 \(mutation\)/.test(e.message));
    } finally {
      r.cleanup();
    }
  });

  it("terafactory run stops before dispatching anything when a past run was tampered with", async () => {
    const { runOnce } = await import("../../cli/src/loop/orchestrator.ts");
    const { AuditChainBrokenError } = await import("../../cli/src/audit/event-chain.ts");
    const { fixtureRepo, REPO_ROOT } = await import("../examples/fixture-repo.ts");
    const repo = fixtureRepo(join(REPO_ROOT, "examples/seeded-failures/template-error"));
    try {
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      const [runId] = listRuns(repo.root);
      const path = runEventsPath(repo.root, runId!);
      edit(path, 0, (e) => ({ ...e, payload: { ...e.payload, source_key: "forged" } }));
      const before = readFileSync(path, "utf8");
      await assert.rejects(runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT }), AuditChainBrokenError);
      assert.equal(readFileSync(path, "utf8"), before, "nothing was recorded on top of the tampered trail");
      assert.deepEqual(listRuns(repo.root), [runId]);
    } finally {
      repo.cleanup();
    }
  });
});
