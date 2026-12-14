// W8-INTAKE-003, FR-INTAKE-03. When a unit's state changes, the
// source ticket shows the same unit and revision identifiers as the event
// log, and no status ever asks for approval. Round-trips through the
// shipped tracker=none adapter; every record validates against the
// tracker-status contract.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ApprovalRequestError, assertNoApprovalRequest, buildStatusRecord, renderStatusComment, STATUS_MARKER, stationOf, TrackerWriteBackError, writeBack, writeBackFailure } from "../../cli/src/services/writeback.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import type { UnitState } from "../../cli/src/types/generated/vocabulary.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ajv = buildAjv();
const validateRecord = compileContract(ajv, "tracker-status.schema.yaml");
const validateEvent = compileContract(ajv, "events/intake-writeback.schema.yaml");
const WRITER = { kind: "system" as const, component: "scheduler" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };

function withRun(body: (root: string, registry: RunRegistry) => Promise<void> | void): Promise<void> | void {
  const root = mkdtempSync(join(tmpdir(), "tera-writeback-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  const registry = RunRegistry.create(join(root, "run"), "tracker:kanban:DEMO-1", WRITER);
  const done = () => rmSync(root, { recursive: true, force: true });
  try {
    const r = body(root, registry);
    if (r instanceof Promise) return r.finally(done);
    done();
  } catch (err) {
    done();
    throw err;
  }
}

describe("status record (FR-INTAKE-03)", () => {
  it("maps every unit state to its station; a halted unit shows where it halted; superseded has none", () => {
    const expected: Record<Exclude<UnitState, "halted">, string | null> = { queued: "Backlog", planned: "Planned", building: "Building", verifying: "Testing", certified: "Certified", releasing: "Releasing", released: "Released", superseded: null };
    for (const [state, station] of Object.entries(expected)) assert.equal(stationOf(state as UnitState, null), station, state);
    assert.equal(stationOf("halted", "building"), "Building");
    assert.equal(stationOf("halted", null), "Backlog");
  });

  it("carries the same unit, run, trace and event identifiers as the event log", () =>
    withRun((root, registry) => {
      for (const s of ["planned", "building"] as const) registry.transitionUnit("DEMO-1", s, WRITER);
      const record = buildStatusRecord({ registry, unitId: "DEMO-1", branch: "tera/DEMO-1", commit: "a".repeat(40) });
      assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
      const events = readEventLog(eventsPath(join(root, "run")));
      assert.equal(record.run_id, events[0]!.run_id);
      assert.equal(record.trace_id, events[0]!.trace_id);
      assert.equal(record.event_id, events.at(-1)!.event_id);
      assert.equal(record.state, "building");
      assert.equal(record.station, "Building");
      assert.deepEqual(record.revision, { branch: "tera/DEMO-1", pr_url: null, commit: "a".repeat(40) });
    }));

  it("a halted unit's record names its HALT code; the terminal state follows the run", () =>
    withRun((_root, registry) => {
      for (const s of ["planned", "building", "halted"] as const) registry.transitionUnit("DEMO-1", s, WRITER);
      const record = buildStatusRecord({ registry, unitId: "DEMO-1", haltCode: "attempts_exhausted" });
      assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
      assert.deepEqual(record.halt, { code: "attempts_exhausted" });
      assert.equal(record.station, "Building");
      registry.endRun("halted", WRITER);
      assert.equal(buildStatusRecord({ registry, unitId: "DEMO-1", haltCode: "attempts_exhausted" }).terminal_state, "halted");
    }));
});

describe("status comment — never a request for approval", () => {
  it("renders marker, facts and the machine-readable record for every station without approval language", () =>
    withRun((_root, registry) => {
      const path: [UnitState, typeof WRITER][] = [
        ["planned", WRITER],
        ["building", WRITER],
        ["verifying", WRITER],
        ["certified", CERTIFIER],
      ];
      for (const [state, writer] of path) {
        registry.transitionUnit("DEMO-1", state, writer);
        const record = buildStatusRecord({ registry, unitId: "DEMO-1", branch: "tera/DEMO-1", prUrl: "https://example.test/pr/7", certificateUrl: "https://example.test/cert/1" });
        const text = renderStatusComment(record, "DEMO-1");
        assert.equal(text.split("\n")[0], `${STATUS_MARKER} · DEMO-1`);
        assert.match(text, new RegExp(`Station: ${record.station}`));
        assert.deepEqual(JSON.parse(text.split("```json\n")[1]!.split("\n```")[0]!), record);
      }
    }));

  it("carries a report that says what waits on whom, or quotes the ticket's own words, where the status lines may not (ADR-095)", () =>
    withRun((_root, registry) => {
      registry.transitionUnit("DEMO-1", "planned", WRITER);
      const record = buildStatusRecord({ registry, unitId: "DEMO-1" });
      const report = "## Criteria\n\n- DEMO-1-AC1: undecided — drafted criteria wait for a Product Owner or an Engineering Lead to approve them.\n- DEMO-1-AC2: given an approver, when they sign off, then the order ships.";
      const text = renderStatusComment(record, "DEMO-1", report);
      assert.match(text, /wait for a Product Owner or an Engineering Lead to approve them/);
    }));

  it("the guard rejects approval requests but not identifiers that merely contain the word", () => {
    for (const text of ["Please review and approve this change.", "Waiting for your sign-off.", "LGTM?"]) assert.throws(() => assertNoApprovalRequest(text), ApprovalRequestError, text);
    assert.doesNotThrow(() => assertNoApprovalRequest("Branch: `tera/approve-flow`"));
    assert.doesNotThrow(() => assertNoApprovalRequest("```json\n{\"station\":\"approval-queue\"}\n```"));
  });
});

describe("writeBack — through the tracker adapter", () => {
  it("upserts one status per ticket via tracker=none and records intake.writeback with the event it reflects", () =>
    withRun(async (root, registry) => {
      registry.transitionUnit("DEMO-1", "planned", WRITER);
      const first = buildStatusRecord({ registry, unitId: "DEMO-1" });
      await writeBack({ trackerImpl: "none", issueKey: "DEMO-1", identifier: "DEMO-1", record: first, registry, writer: WRITER, repoRoot: root, terafactoryRoot: REPO_ROOT, env: { ...process.env, TERA_ROOT: root } });
      registry.transitionUnit("DEMO-1", "building", WRITER);
      const second = buildStatusRecord({ registry, unitId: "DEMO-1", branch: "tera/DEMO-1" });
      await writeBack({ trackerImpl: "none", issueKey: "DEMO-1", identifier: "DEMO-1", record: second, registry, writer: WRITER, repoRoot: root, terafactoryRoot: REPO_ROOT, env: { ...process.env, TERA_ROOT: root } });

      const statusDir = join(root, ".terafactory", "artifacts", "tracker", "status");
      assert.deepEqual(readdirSync(statusDir), ["DEMO-1.md"], "one status per ticket, overwritten");
      const shown = readFileSync(join(statusDir, "DEMO-1.md"), "utf8");
      assert.match(shown, /Station: Building/);
      assert.match(shown, new RegExp(second.event_id));

      const writebacks = readEventLog(eventsPath(join(root, "run"))).filter((e) => e.type === "intake.writeback");
      assert.equal(writebacks.length, 2);
      for (const e of writebacks) assert.ok(validateEvent(e.payload), JSON.stringify(validateEvent.errors));
      assert.deepEqual(writebacks[1]!.payload, { issue_key: "DEMO-1", station: "Building", reflects_event_id: second.event_id });
    }));

  it("a tracker that refuses the write is a typed tracker_error and records no writeback event", () =>
    withRun(async (root, registry) => {
      const record = buildStatusRecord({ registry, unitId: "DEMO-1" });
      await assert.rejects(
        writeBack({ trackerImpl: "custom", issueKey: "DEMO-1", identifier: "DEMO-1", record, registry, writer: WRITER, repoRoot: root, terafactoryRoot: REPO_ROOT }),
        (err: unknown) => err instanceof TrackerWriteBackError && err.failureMode === "tracker_error",
      );
      assert.equal(readEventLog(eventsPath(join(root, "run"))).some((e) => e.type === "intake.writeback"), false);
      assert.equal(existsSync(join(root, ".terafactory", "artifacts", "tracker", "status")), false);
    }));
});

// ADR-097: the tracker's own words for a refused write-back were dropped, leaving "gh_comment_create_failed" and nothing to act on.
describe("a refused write-back says why (ADR-097)", () => {
  it("names what the GitHub App needs when the token may not write, and keeps the tracker's words, redacted", () => {
    const token = "ghp_" + "N".repeat(36);
    const words = writeBackFailure("github", "gh_comment_create_failed", `gh: Resource not accessible by integration (HTTP 403) token ${token}`);
    assert.match(words, /^gh_comment_create_failed: the GitHub App needs Issues: Read & write on this repository \(gh: Resource not accessible by integration \(HTTP 403\)/);
    assert.ok(!words.includes(token));
  });
  it("says it for another tracker in its own terms, and keeps any other failure's words as they are", () => {
    assert.match(writeBackFailure("jira", "jira_comment_failed", "HTTP 403 Forbidden"), /^jira_comment_failed: the jira account may not comment on or move this ticket \(HTTP 403 Forbidden\)$/);
    assert.equal(writeBackFailure("github", "gh_comments_failed", "HTTP 502: Bad Gateway"), "gh_comments_failed (HTTP 502: Bad Gateway)");
    assert.equal(writeBackFailure("github", undefined, undefined), "unparseable output");
  });
});
