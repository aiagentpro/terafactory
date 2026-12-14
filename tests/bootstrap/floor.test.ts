// BOOT.3 / BOOT.4 on the floor: the environment panel's routes are
// configure_policy only, read the same state the terminal does, and every
// action is the one function the CLI calls.

import { afterEach, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";

import { readFindings, writeFindings, type Finding } from "../../cli/src/bootstrap/findings.ts";
import { floorBootstrap, whereItRuns } from "../../cli/src/services/bootstrap-control.ts";
import { appendBootstrapEvent, bootstrapRunState, projectBootstrap, readBootstrapLog } from "../../cli/src/bootstrap/stream.ts";
import { PERSONAS } from "../../cli/src/floor/authz.ts";
import type { FloorSettings } from "../../cli/src/floor/server.ts";
import { startFloor, type TestFloor } from "../floor/helpers.ts";
import { repo, type Fixture } from "./helpers.ts";
import { anyRoleGrants } from "../../cli/src/floor/authz.ts";

const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const finding = (over: Partial<Finding> = {}): Finding => ({
  id: "bf-0123456789ab", fingerprint: "fp", kind: "flaky_tests", severity: "medium", title: "Flaky tests", detail: "d", evidence: ["a :: b"],
  fix: { type: "repo_change", detail: "Make them deterministic.", auto_applicable: false }, status: "open", first_seen: "2026-10-10T00:00:00Z", last_seen: "2026-10-10T00:00:00Z", ...over,
});

describe("the environment routes of the floor (BOOT.3, BOOT.4)", () => {
  let fx: Fixture | undefined;
  let floor: TestFloor | undefined;
  afterEach(async () => {
    await floor?.close();
    fx?.cleanup();
    floor = undefined;
    fx = undefined;
  });

  const open = async (): Promise<{ fx: Fixture; floor: TestFloor }> => {
    fx = repo({ "agentic.config.yaml": CONFIG, "kanban.md": "## Backlog\n\n## Ready\n\n## Done\n" });
    writeFindings(fx.root, { schema_version: 1, findings: [finding()] });
    const bootstrap = floorBootstrap(fx.root, { trackerTarget: async () => ({ kind: "kanban", path: "kanban.md", keyPrefix: "APP" }) });
    const settings = { describe: async () => ({}), save: async () => ({ changed: [], committed: false }), bootstrap } as unknown as FloorSettings;
    floor = await startFloor(fx.root, { provider: "local", membership: { source: "static", static: PERSONAS.map((p) => ({ id: p, roles: [p] })) } }, { settings });
    return { fx, floor };
  };

  it("shows the proven state, the findings and the tracker to those who may configure policy, and refuses everyone else", async () => {
    const { floor: f } = await open();
    for (const persona of PERSONAS) {
      await f.signIn(persona);
      const r = await f.call("/api/bootstrap");
      const may = anyRoleGrants("configure_policy", [persona], {});
      assert.equal(r.status, may ? 200 : 403, persona);
      if (!may) assert.equal(JSON.parse(r.body).failure_mode, "authz.denied");
    }
    await f.signIn("engineering_lead");
    const v = JSON.parse((await f.call("/api/bootstrap")).body) as { recipe: { present: boolean }; findings: Finding[]; tracker: string; run: { state: string }; policy: { mode: string } };
    assert.equal(v.recipe.present, false);
    assert.equal(v.findings.length, 1);
    assert.equal(v.tracker, "kanban");
    assert.equal(v.run.state, "idle");
    assert.equal(v.policy.mode, "ask");
  });

  it("raises a finding as a card in Backlog once, then says it already has one", async () => {
    const { fx: x, floor: f } = await open();
    await f.signIn("engineering_lead");
    const post = (path: string, body: unknown) => f.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const first = await post("/api/actions/bootstrap-raise", { id: "bf-0123456789ab" });
    assert.equal(first.status, 200, first.body);
    assert.equal(JSON.parse(first.body).ticket, "APP-1");
    assert.match(readFileSync(join(x.root, "kanban.md"), "utf8"), /\[APP-1\] \[bootstrap\] Flaky tests/);
    assert.equal(readFindings(x.root).findings[0]!.ticket, "APP-1");
    const again = await post("/api/actions/bootstrap-raise", { id: "bf-0123456789ab" });
    assert.equal(again.status, 409);
    assert.match(JSON.parse(again.body).detail, /already APP-1/);
  });

  it("dismisses with a reason, and refuses without one or for a finding that is not there", async () => {
    const { fx: x, floor: f } = await open();
    await f.signIn("engineering_lead");
    const post = (path: string, body: unknown) => f.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("/api/actions/bootstrap-dismiss", { id: "bf-0123456789ab", reason: "  " })).status, 409);
    assert.equal((await post("/api/actions/bootstrap-dismiss", { id: "bf-nope", reason: "x" })).status, 409);
    assert.equal((await post("/api/actions/bootstrap-dismiss", { id: "bf-0123456789ab", reason: "known, tracked elsewhere" })).status, 200);
    const kept = readFindings(x.root).findings[0]!;
    assert.equal(kept.status, "dismissed");
    assert.equal(kept.dismissed!.reason, "known, tracked elsewhere");
    assert.equal(kept.dismissed!.by, "engineering_lead");
  });

  it("refuses an action from a role that may not configure policy, and changes nothing", async () => {
    const { fx: x, floor: f } = await open();
    await f.signIn("auditor");
    const r = await f.call("/api/actions/bootstrap-dismiss", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "bf-0123456789ab", reason: "x" }) });
    assert.equal(r.status, 403);
    assert.equal(readFindings(x.root).findings[0]!.status, "open");
  });

  it("a run whose log has no end and whose process is gone is failed, not running for ever (BOOT.6 AC4)", async () => {
    const { fx: x } = await open();
    const trace = "0192a000-0000-7000-8000-000000000009";
    appendBootstrapEvent(x.root, trace, "bootstrap.started", { base_revision: "abc", workspaces: 1, derived_by: "seed", execution: "host", repair: false, max_iterations: 6, max_wall_minutes: 45 });
    mkdirSync(join(x.root, ".terafactory", "runtime", "bootstrap"), { recursive: true });
    writeFileSync(join(x.root, ".terafactory", "runtime", "bootstrap", "run.json"), JSON.stringify({ pid: 2_147_483_000, trace_id: trace, started_at: "2026-10-10T00:00:00Z" }));
    const b = floorBootstrap(x.root, { trackerTarget: async () => ({ kind: "none" }) });
    const v = await b.describe();
    assert.equal(v.run.state, "failed");
    assert.match(v.run.detail!, /ended before it finished/);
    assert.equal(v.readiness.tone, "blocked");
  });

  it("a run whose process is alive is running, and the live view folds its log", async () => {
    const { fx: x } = await open();
    const trace = "0192a000-0000-7000-8000-00000000000a";
    appendBootstrapEvent(x.root, trace, "bootstrap.started", { base_revision: "abc", workspaces: 1, derived_by: "seed", execution: "host", repair: false, max_iterations: 6, max_wall_minutes: 45 });
    writeFileSync(join(x.root, ".terafactory", "runtime", "bootstrap", "run.json"), JSON.stringify({ pid: process.pid, trace_id: trace, started_at: "2026-10-10T00:00:00Z" }));
    const v = await floorBootstrap(x.root, { trackerTarget: async () => ({ kind: "none" }) }).describe();
    assert.equal(v.run.state, "running");
    assert.equal(v.live!.trace_id, trace);
    assert.equal(v.readiness.tone, "running");
    assert.equal(v.base, "main");
  });

  it("streams the view, and a new one when the bootstrap's log grows (BOOT.7 AC1)", async () => {
    const { fx: x, floor: f } = await open();
    await f.signIn("engineering_lead");
    const trace = "0192a000-0000-7000-8000-00000000000b";
    const views = await new Promise<{ live: { trace_id: string } | null }[]>((resolve, reject) => {
      const got: { live: { trace_id: string } | null }[] = [];
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`the stream sent ${got.length} views`)), 5000);
      const req = get({ host: "127.0.0.1", port: f.port, path: "/api/bootstrap/stream", headers: { cookie: f.cookie } }, (res) => {
        assert.equal(res.statusCode, 200);
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let end;
          while ((end = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, end);
            buf = buf.slice(end + 2);
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (!data) continue;
            got.push(JSON.parse(data));
            if (got.length === 1) appendBootstrapEvent(x.root, trace, "bootstrap.started", { base_revision: "abc", workspaces: 1, derived_by: "seed", execution: "host", repair: false, max_iterations: 6, max_wall_minutes: 45 });
            if (got.length === 2) {
              clearTimeout(timer);
              req.destroy();
              resolve(got);
            }
          }
        });
      });
      req.on("error", (e) => (got.length === 2 ? undefined : reject(e)));
    });
    assert.equal(views[0]!.live, null);
    assert.equal(views[1]!.live!.trace_id, trace);
  });

  it("refuses the stream to every role that may not configure policy (BOOT.7 AC4)", async () => {
    const { floor: f } = await open();
    for (const persona of PERSONAS.filter((p) => !anyRoleGrants("configure_policy", [p], {}))) {
      await f.signIn(persona);
      const r = await f.call("/api/bootstrap/stream");
      assert.equal(r.status, 403, persona);
    }
  });
});

describe("where a bootstrap runs, said before it starts (BOOT.7 AC3, BOOT.11)", () => {
  it("a container sandbox when one is configured", () => {
    assert.deepEqual(whereItRuns({ image: "node:20" }, {}), { execution: "container", can_start: true });
  });
  it("this machine when none is configured and none is required", () => {
    assert.deepEqual(whereItRuns(undefined, {}), { execution: "host", can_start: true });
  });
  it("on the platform, a worker in the organization's sandbox (BOOT.12)", () => {
    assert.deepEqual(whereItRuns(undefined, { TERA_PLATFORM_DATA: "/data" }, true), { execution: "container", can_start: true, worker: true });
  });
  it("a platform process with no queue runs nothing itself, whatever its config says (BOOT.12)", () => {
    for (const env of [{ TERA_PLATFORM_DATA: "/data" }, { TERA_PLATFORM_SANDBOX: "{}" }]) {
      const w = whereItRuns({ image: "node:20" }, env);
      assert.equal(w.can_start, false, JSON.stringify(env));
      assert.match(w.why_not!, /runs only on a worker/);
    }
  });
  it("nowhere on a server that requires a sandbox and has none", () => {
    const w = whereItRuns(undefined, { TERA_SERVER_SANDBOX: "1" });
    assert.equal(w.can_start, false);
    assert.match(w.why_not!, /runner\.checks_container/);
  });
  it("a start is refused with that reason, and nothing runs", async () => {
    const fx = repo({ "agentic.config.yaml": CONFIG });
    try {
      const b = floorBootstrap(fx.root, { trackerTarget: async () => ({ kind: "none" }), env: { TERA_PLATFORM_DATA: "/data" } });
      const r = await b.start(false, { id: "engineering_lead", roles: ["engineering_lead"] });
      assert.equal(r.started, false);
      assert.match(r.detail!, /hosted platform/);
      assert.equal((await b.describe()).live, null);
    } finally {
      fx.cleanup();
    }
  });
});

describe("on the platform a bootstrap is a worker's job (BOOT.12)", () => {
  const queueOf = (state: "queued" | "running" | null = null) => {
    const asked: { write: boolean; who: string }[] = [];
    let now = state;
    return { asked, queue: { enqueue: async (write: boolean, who: { id: string }) => { if (now) return false; asked.push({ write, who: who.id }); now = "queued"; return true; }, state: async () => now } };
  };

  it("starting one queues it and runs nothing in the floor's process; the view says it waits for a worker", async () => {
    const fx = repo({ "agentic.config.yaml": CONFIG });
    try {
      const q = queueOf();
      const b = floorBootstrap(fx.root, { trackerTarget: async () => ({ kind: "none" }), env: { TERA_PLATFORM_DATA: "/data" }, queue: q.queue });
      assert.deepEqual(await b.start(true, { id: "lead", roles: ["engineering_lead"] }), { started: true });
      assert.deepEqual(q.asked, [{ write: true, who: "lead" }]);
      const v = await b.describe();
      assert.equal(v.live, null, "nothing ran here: no log");
      assert.equal(v.run.state, "queued");
      assert.equal(v.readiness.tone, "running");
      assert.match(v.readiness.headline, /waiting for a worker/);
      assert.equal(v.where.worker, true);
      assert.equal((await b.start(true, { id: "lead", roles: ["engineering_lead"] })).started, false, "one at a time");
    } finally {
      fx.cleanup();
    }
  });

  it("a run on another host is alive while its heartbeat is fresh, and failed once it goes quiet", async () => {
    const fx = repo({ "agentic.config.yaml": CONFIG });
    try {
      const trace = "0192a000-0000-7000-8000-00000000000c";
      appendBootstrapEvent(fx.root, trace, "bootstrap.started", { base_revision: "abc", workspaces: 1, derived_by: "seed", execution: "container", repair: true, max_iterations: 6, max_wall_minutes: 45 });
      const mark = (at: string) => writeFileSync(join(fx.root, ".terafactory", "runtime", "bootstrap", "run.json"), JSON.stringify({ trace_id: trace, pid: 1, host: "terafactory-qa-worker", started_at: at, heartbeat_at: at }));
      const live = projectBootstrap(readBootstrapLog(fx.root, trace));
      const at = Date.parse("2026-10-10T12:00:00Z");
      mark("2026-10-10T12:00:00Z");
      assert.equal(bootstrapRunState(fx.root, live, { alive: () => false, host: "terafactory-qa-app", now: () => at + 20_000 }).state, "running");
      assert.equal(bootstrapRunState(fx.root, live, { alive: () => false, host: "terafactory-qa-app", now: () => at + 5 * 60_000 }).state, "failed");
    } finally {
      fx.cleanup();
    }
  });
});
