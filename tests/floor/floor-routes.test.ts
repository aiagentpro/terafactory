// W6-FLOOR-001 floor view routes, client serving and the build.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";
import { createHash } from "node:crypto";

import { contractValidator, describeContractErrors } from "../../cli/src/schema/contracts.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { buildFloor } from "../../scripts/build-floor.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { startFloor, raw, type TestFloor } from "./helpers.ts";

function valid(state: unknown): void {
  const check = contractValidator().check("factory-state.schema.yaml", state);
  assert.equal(check.ok, true, check.ok ? "" : describeContractErrors(check.errors));
}

function firstFloorEvent(port: number, cookie: string, after: () => void): Promise<{ units: Record<string, unknown> }[]> {
  return new Promise((resolve, reject) => {
    const views: { units: Record<string, unknown> }[] = [];
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`floor stream sent ${views.length} views`)), 5000);
    const req = get({ host: "127.0.0.1", port, path: "/api/floor/stream", headers: { cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let end;
        while ((end = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!data) continue;
          views.push(JSON.parse(data));
          if (views.length === 1) after();
          if (views.length === 2) {
            clearTimeout(timer);
            req.destroy();
            resolve(views);
          }
        }
      });
    });
    req.on("error", (e) => (views.length === 2 ? undefined : reject(e)));
  });
}

describe("floor view routes", () => {
  let root: string;
  let clientDir: string;
  let floor: TestFloor;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-floor-view-"));
    seedSampleFloor(root);
    clientDir = join(root, "client");
    mkdirSync(join(clientDir, "assets"), { recursive: true });
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>floor</title>");
    writeFileSync(join(clientDir, "assets", "app.js"), "export {};");
    writeFileSync(join(root, "secret.txt"), "outside the client");
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [
      { id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }, { id: "eng", roles: ["engineer"] }, { id: "rev", roles: ["reviewer"] }, { id: "opmgr", roles: ["admin", "engineering_lead", "executive"] },
    ] } }, { pollMs: 20, clientDir, wipLimits: { Building: 4 } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the operator every unit, with gate outcomes but never evidence ids", async () => {
    await floor.signIn("op");
    const view = JSON.parse((await floor.call("/api/floor")).body);
    valid(view);
    assert.equal(Object.keys(view.units).length, 11);
    const gates = view.units["KT-196"].gates as Record<string, { outcome: string; evidence_id?: string }>;
    assert.ok(Object.values(gates).every((g) => g.outcome && g.evidence_id === undefined));
    assert.ok(view.agents, "operators hold routing_telemetry");
    // One of the sample's three building units has finished its turn and is being tested (ADR-098).
    assert.deepEqual(view.wip.Building, { active: 2, limit: 4 }, "the project's WIP limits reach the board");
  });

  it("gives an aggregate-only manager the numbers and no units", async () => {
    await floor.signIn("mgr");
    const view = JSON.parse((await floor.call("/api/floor")).body);
    valid(view);
    assert.deepEqual(view.units, {});
    assert.deepEqual(view.runs, {});
    assert.equal(view.throughput.certified_per_day, 4);
    assert.ok(view.agents, "managers hold routing_telemetry");
  });

  it("shows gate outcomes to an operator who is also a manager: a role added takes nothing away (ADR-113)", async () => {
    await floor.signIn("opmgr");
    const view = JSON.parse((await floor.call("/api/floor")).body);
    assert.notDeepEqual(view.units["KT-196"].gates, {});
  });

  it("refuses the floor to a role that sees no run and no aggregate", async () => {
    await floor.signIn("rev");
    const r = await floor.call("/api/floor");
    assert.equal(r.status, 403);
    assert.equal(JSON.parse(r.body).failure_mode, "authz.denied");
  });

  it("pushes a new view on the stream when the line changes", async () => {
    await floor.signIn("op");
    const runDir = join(root, ".terafactory", "runtime", "runs", "RUN-NEW");
    const views = await firstFloorEvent(floor.port, floor.cookie, () => {
      RunRegistry.create(runDir, "tracker:jira:KT-300", { kind: "system", component: "intake" }, undefined, { runId: "RUN-NEW" }).transitionUnit("KT-300", "planned", { kind: "system", component: "scheduler" });
    });
    assert.equal(views[0]!.units["KT-300"], undefined);
    assert.ok(views[1]!.units["KT-300"], "the new unit arrives without a reload");
  });

  it("sends a signed-out visitor to sign in and serves the page once signed in", async () => {
    const out = await raw(floor.port, "/");
    assert.equal(out.status, 302);
    assert.equal(out.headers.location, "/auth/login");
    await floor.signIn("op");
    const page = await floor.call("/units/KT-196");
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>floor<\/title>/);
  });

  it("serves assets from the client folder only, with security headers on every response", async () => {
    const js = await raw(floor.port, "/assets/app.js");
    assert.equal(js.status, 200);
    assert.match(String(js.headers["content-type"]), /javascript/);
    assert.match(String(js.headers["content-security-policy"]), /default-src 'self'/);
    assert.equal(js.headers["x-content-type-options"], "nosniff");
    assert.equal(js.headers["strict-transport-security"], "max-age=31536000", "browsers use HTTPS only (KT-820)");
    // Revalidated, never downloaded again while unchanged, and compressed when the browser asks.
    assert.equal(js.headers["cache-control"], "no-cache");
    assert.equal(js.body, "export {};");
    const again = await raw(floor.port, "/assets/app.js", { headers: { "if-none-match": String(js.headers.etag) } });
    assert.deepEqual([again.status, again.body], [304, ""]);
    const zipped = await raw(floor.port, "/assets/app.js", { headers: { "accept-encoding": "gzip, br" } });
    assert.deepEqual([zipped.status, zipped.headers["content-encoding"], zipped.headers.vary], [200, "gzip", "Accept-Encoding"]);
    assert.equal((await raw(floor.port, "/assets/..%2f..%2fsecret.txt")).status, 404);
    assert.equal((await raw(floor.port, "/assets/../secret.txt")).status, 404);
  });

  it("explains, rather than breaks, when the client has not been built", async () => {
    const bare = await startFloor(root, { provider: "local" }, { clientDir: join(root, "missing") });
    await bare.signIn("local-admin");
    const r = await bare.call("/");
    assert.equal(r.status, 503);
    assert.match(r.body, /npm run build:floor/);
    await bare.close();
  });
});

describe("floor client build", () => {
  it("is deterministic and ships its fonts and licence notices", async () => {
    const a = mkdtempSync(join(tmpdir(), "tera-build-a-"));
    const b = mkdtempSync(join(tmpdir(), "tera-build-b-"));
    await buildFloor(a);
    await buildFloor(b);
    const digest = (dir: string): string => {
      const h = createHash("sha256");
      const walk = (d: string): void => {
        for (const f of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
          const p = join(d, f.name);
          if (f.isDirectory()) walk(p);
          else h.update(p.slice(dir.length)).update(readFileSync(p));
        }
      };
      walk(dir);
      return h.digest("hex");
    };
    assert.equal(digest(a), digest(b));
    for (const f of ["index.html", "assets/app.js", "assets/app.css", "assets/fonts/geist.woff2", "assets/fonts/jetbrains-mono-latin.woff2", "assets/brand/terafactory-primary.svg", "assets/brand/favicon-32.png", "assets/THIRD_PARTY_NOTICES.txt"]) {
      assert.ok(existsSync(join(a, f)), `built ${f}`);
    }
    const notices = readFileSync(join(a, "assets", "THIRD_PARTY_NOTICES.txt"), "utf8");
    assert.match(notices, /SIL Open Font License/);
    assert.match(notices, /JetBrains Mono/);
    assert.match(notices, /MIT License|Permission is hereby granted/);
    assert.doesNotMatch(readFileSync(join(a, "index.html"), "utf8"), /https?:\/\//, "no CDN");
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  });
});
