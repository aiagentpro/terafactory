// (FR-ROUTE-02, FR-REG-06): opt-in telemetry
// sharing. After a real loop builds units whose tickets carry a person's
// email, file paths, code and a private class name, the export that leaves
// holds only the aggregate contract's fields: the private class is "other",
// small samples stay home, nothing from the tickets, prompts or transcripts
// appears, and what is sent is exactly the copy kept in the repository.
// Sharing is refused, typed, when off, insecure or outside allowed regions.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { buildTelemetryExport, shareDestination, shareTelemetry, TelemetryShareError } from "../../cli/src/routing/share.ts";
import { telemetryWindow } from "../../cli/src/routing/telemetry.ts";
import { runTelemetryCommand } from "../../cli/src/cli/telemetry.ts";
import type { TelemetryConfig } from "../../cli/src/config/config-loader.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
// What must never leave: a person, the code, the paths, the private class and the ticket keys.
const PRIVATE = ["alice@example.com", "Alice Moreau", "chargeCard(", "src/payments", "acme-payments", "CERT-1", "CERT-2", "built.txt"];
const policy = (over: Partial<TelemetryConfig> = {}): TelemetryConfig => ({ share: true, endpoint: "https://telemetry.example.test/v1", share_classes: [], min_sample_size: 1, ...over });

describe("opt-in telemetry sharing (KT-94)", () => {
  let root = "";
  let cleanup = () => {};
  const window = () => telemetryWindow(new Date(Date.now() + 60_000), 30);
  before(async () => {
    const f = fixtureRepo(PROJECT);
    root = f.root;
    cleanup = f.cleanup;
    writeFileSync(join(root, "kanban.md"), "## Ready\n- [CERT-1] Refund for Alice Moreau alice@example.com #acme-payments\n  Fix chargeCard( in src/payments/charge.ts\n- [CERT-2] Tidy README\n\n## Done\n");
    const config = join(root, "agentic.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex") + "routing:\n  ticket_classes:\n    - { name: acme-payments, labels: [acme-payments] }\n");
    spawnSync("git", ["add", "-A"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "setup"], { cwd: root });
    const none = new NoneHarnessClient();
    const agent: HarnessClient = {
      run: async (u, w, p, d) => {
        writeFileSync(join(w, "built.txt"), "ok\n");
        return { ...(await none.run(u, w, p, d)), cost: { tokens_in: 100, tokens_out: 10, usd: 0.4 } };
      },
      resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
    };
    await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });
  });
  after(() => cleanup());

  it("exports only the aggregate contract: unlisted classes as other, nothing from tickets, prompts or code", () => {
    const doc = buildTelemetryExport(root, policy(), window());
    assert.equal(contractValidator().check("telemetry.schema.yaml", doc).ok, true);
    assert.deepEqual(doc.statistics.map((s) => [s.ticket_class, s.agent, s.sample_size, s.pass_rate]).sort(), [["default", "codex", 1, 1], ["other", "codex", 1, 1]]);
    const text = JSON.stringify(doc);
    for (const p of PRIVATE) assert.ok(!text.includes(p), `${p} left the repository`);
    assert.deepEqual(Object.keys(doc).sort(), ["schema_version", "statistics", "window"]);
    for (const s of doc.statistics) assert.deepEqual(Object.keys(s).sort(), ["agent", "cost_per_certified_usd", "mean_attempts", "pass_rate", "sample_size", "ticket_class"]);
    // A class the project chose to share keeps its name.
    assert.ok(buildTelemetryExport(root, policy({ share_classes: ["acme-payments"] }), window()).statistics.some((s) => s.ticket_class === "acme-payments"));
  });

  it("keeps small samples home", () => {
    assert.deepEqual(buildTelemetryExport(root, policy({ min_sample_size: 2 }), window()).statistics, []);
  });

  it("sends exactly what it keeps, to the endpoint, and refuses what policy does not allow", async () => {
    let received = "";
    const server: Server = createServer((req, res) => {
      req.on("data", (c) => (received += c));
      req.on("end", () => res.writeHead(202).end());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      const { sent, path } = await shareTelemetry(root, policy({ endpoint }), window());
      assert.equal(received, JSON.stringify(sent));
      assert.equal(readFileSync(path, "utf8"), `${received}\n`, "the repository keeps exactly what left");
      for (const p of PRIVATE) assert.ok(!received.includes(p));
    } finally {
      server.close();
    }
    const refused = (p: TelemetryConfig, mode: string) => assert.throws(() => shareDestination(p), (e: unknown) => e instanceof TelemetryShareError && e.failure_mode === mode);
    refused(policy({ share: false }), "telemetry.share_off");
    refused({ share: true, share_classes: [], min_sample_size: 1 }, "telemetry.no_endpoint");
    refused(policy({ endpoint: "http://telemetry.example.test/v1" }), "telemetry.endpoint_insecure");
    refused(policy({ allowed_regions: ["eu"], region: "us" }), "telemetry.region_not_allowed");
    refused(policy({ allowed_regions: ["eu"] }), "telemetry.region_not_allowed");
    assert.equal(shareDestination(policy({ allowed_regions: ["eu"], region: "eu" })).host, "telemetry.example.test");
    await assert.rejects(shareTelemetry(root, policy(), window(), async () => new Response("no", { status: 500 })), (e: unknown) => e instanceof TelemetryShareError && e.failure_mode === "telemetry.send_failed");
  });

  it("the CLI shares nothing while telemetry.share is off, and --dry-run shows what would leave", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const [o, e] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
    process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
    process.stderr.write = ((s: string) => (err.push(s), true)) as typeof process.stderr.write;
    try {
      assert.equal(await runTelemetryCommand(["share"], root), 1);
      assert.match(err.join(""), /telemetry\.share_off/);
      assert.equal(await runTelemetryCommand(["share", "--dry-run"], root), 0);
    } finally {
      process.stdout.write = o;
      process.stderr.write = e;
    }
    // The test runner writes its own output through the same stream while it is swapped out: keep only the command's JSON.
    const printed = JSON.parse(out.find((s) => typeof s === "string" && s.startsWith("{"))!) as { statistics: unknown[] };
    assert.equal(printed.statistics.length, 0, "the project's default min_sample_size (5) keeps these two units home");
  });
});
