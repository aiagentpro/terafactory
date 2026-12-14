// (FR-CONTEXT-01, ADR-060, design.md §11.9): declared context
// providers reach the agent through its own mechanism — mcpServers on an ACP
// session, mcp_servers config on a Codex thread — and a provider that cannot
// be started is a non-fatal context.unavailable, never a failed unit. The
// provenance record names the providers the session had.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import * as AjvNs from "ajv";

import { acpMcpServers, codexMcpConfig, resolveContextProviders, splitCommand } from "../../cli/src/harness/context-providers.ts";
import { AcpClient } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { FAKE_CODEX, PROJECT, binWithServer, withEnv } from "../helpers/context-fixtures.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

type AjvInstance = { compile: (schema: object) => ((data: unknown) => boolean) & { errors?: unknown } };
const AjvCtor = ((AjvNs as unknown as { default?: unknown }).default ?? AjvNs) as new (opts: object) => AjvInstance;
const CODEX_SCHEMA = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/codex-app-server/v0.154.0.schema.json"), "utf8")) as { definitions: Record<string, object> };
const FAKE_ACP = resolve(import.meta.dirname, "fake-acp-agent.mjs");

const DECLARED = [
  { id: "codebase-memory", kind: "mcp" as const, command: "memory-mcp --root '.' --mode \"read only\"" },
  { id: "docs-index", kind: "mcp" as const, url: "https://docs.example.test/mcp" },
  { id: "gone", kind: "mcp" as const, command: "not-installed-mcp-server-xyz" },
  { id: "empty", kind: "mcp" as const },
];

describe("context providers (KT-87)", () => {
  it("resolves what this machine can start and says why it cannot start the rest", () => {
    const bin = binWithServer();
    try {
      const r = resolveContextProviders(DECLARED, { PATH: bin });
      assert.deepEqual(r.available, [
        { id: "codebase-memory", command: "memory-mcp", args: ["--root", ".", "--mode", "read only"] },
        { id: "docs-index", url: "https://docs.example.test/mcp" },
      ]);
      assert.deepEqual(r.unavailable, [{ id: "gone", reason: "command_not_found" }, { id: "empty", reason: "no_command_or_url" }]);
      assert.deepEqual(resolveContextProviders([{ id: "q", kind: "mcp", command: "memory-mcp 'open" }], { PATH: bin }).unavailable, [{ id: "q", reason: "command_unparseable" }]);
      assert.deepEqual(splitCommand("  a  'b c'  \"\" d "), ["a", "b c", "", "d"]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("gives an ACP session its providers, the pass's and its unit's own (KT-586), as mcpServers", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-ctx-acp-"));
    try {
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      const log = join(cwd, "acp.log");
      const providers = [{ id: "codebase-memory", command: "memory-mcp", args: ["--root", "."] }, { id: "docs-index", url: "https://docs.example.test/mcp" }];
      const client = new AcpClient({ command: `${process.execPath} ${FAKE_ACP}`, agent: "claude-code", policy: { autonomy: "high", allowedCommands: [] }, consumerRoot: cwd, contextProviders: providers.slice(0, 1), unitContextProviders: (unit) => (unit === "U1" ? providers.slice(1) : []) });
      await withEnv({ FAKE_ACP_MCP_LOG: log }, () => client.run("U1", cwd, join(cwd, "prompt.md"), "sha256:0"));
      const line = readFileSync(log, "utf8").split("\n").find((l) => l.startsWith("new mcpServers="))!;
      assert.deepEqual(JSON.parse(line.slice("new mcpServers=".length)), acpMcpServers(providers));
      assert.deepEqual(acpMcpServers(providers), [
        { name: "codebase-memory", command: "memory-mcp", args: ["--root", "."], env: [] },
        { type: "http", name: "docs-index", url: "https://docs.example.test/mcp", headers: [] },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("gives a Codex thread its providers, the pass's and its unit's own (KT-586), as mcp_servers config, valid for codex-cli 0.154", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-ctx-codex-"));
    try {
      writeFileSync(join(cwd, "p1.md"), "start");
      writeFileSync(join(cwd, "p2.md"), "continue");
      const log = join(cwd, "requests.jsonl");
      const providers = [{ id: "codebase-memory", command: "memory-mcp", args: [] }, { id: "docs-index", url: "https://docs.example.test/mcp" }];
      const client = new CodexAppServerClient({ command: `${process.execPath} ${FAKE_CODEX}`, policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: cwd, contextProviders: providers.slice(0, 1), unitContextProviders: (unit) => (unit === "U1" ? providers.slice(1) : []) });
      await withEnv({ FAKE_CODEX_REQUEST_LOG: log }, async () => {
        const first = await client.run("U1", cwd, join(cwd, "p1.md"), "sha256:0");
        await client.resume(first.session_id, join(cwd, "p2.md"));
      });
      const requests = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: { config?: unknown } });
      const ajv = new AjvCtor({ strict: false, allErrors: true });
      for (const [method, def] of [["thread/start", "ThreadStartParams"], ["thread/resume", "ThreadResumeParams"]] as const) {
        const r = requests.find((x) => x.method === method)!;
        assert.deepEqual(r.params.config, codexMcpConfig(providers), method);
        const validate = ajv.compile({ ...CODEX_SCHEMA.definitions[def], definitions: CODEX_SCHEMA.definitions });
        assert.ok(validate(r.params), `${method}: ${JSON.stringify(validate.errors)}`);
      }
      assert.deepEqual(codexMcpConfig(providers), { mcp_servers: { "codebase-memory": { command: "memory-mcp", args: [] }, "docs-index": { url: "https://docs.example.test/mcp" } } });
      assert.equal(codexMcpConfig([]), undefined, "nothing declared: the thread is started exactly as before");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runs a unit without a missing provider, records context.unavailable, and names the ones it had in provenance", async () => {
    const f = fixtureRepo(PROJECT);
    const bin = binWithServer();
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex")
        + "context:\n  providers:\n    - { id: codebase-memory, kind: mcp, command: memory-mcp }\n    - { id: gone, kind: mcp, command: not-installed-mcp-server-xyz }\n");
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\ntracker:\n`));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-q", "-m", "setup"], { cwd: f.root });
      const log = join(f.root, "..", `${f.root.split("/").at(-1)}-requests.jsonl`);

      await withEnv({ FAKE_CODEX_REQUEST_LOG: log }, () => runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }));

      const runs = join(runtimeDir(f.root), "runs");
      const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
      assert.deepEqual(events.filter((e) => e.type === "context.unavailable").map((e) => e.payload), [{ provider_id: "gone", reason: "command_not_found" }]);
      assert.ok(events.some((e) => e.type === "attempt.finished"), "the unit's attempt still ran");
      const start = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: { config?: unknown } }).find((r) => r.method === "thread/start")!;
      assert.deepEqual(start.params.config, { mcp_servers: { "codebase-memory": { command: "memory-mcp", args: [] } } });
      const record = readdirSync(runs).flatMap((r) => {
        const p = join(runs, r, "attempts", "CERT-1", "1", "provenance-attempt-1.json");
        return existsSync(p) ? [JSON.parse(readFileSync(p, "utf8")) as { inputs: { context_providers?: unknown } }] : [];
      })[0]!;
      assert.deepEqual(record.inputs.context_providers, [{ id: "codebase-memory" }]);
      rmSync(log, { force: true });
    } finally {
      rmSync(bin, { recursive: true, force: true });
      f.cleanup();
    }
  });
});
