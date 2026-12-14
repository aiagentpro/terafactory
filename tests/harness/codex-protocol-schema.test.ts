// finding: the Codex client sent `approvalPolicy: "on-failure"`,
// which the real codex-cli 0.154 app-server rejects (-32600) — its
// AskForApproval is untrusted | on-request | never. This drift check
// captures every request the client actually sends, for every autonomy
// tier, and validates it against the schema `codex app-server
// generate-json-schema` produced for 0.154.0
// (tests/fixtures/codex-app-server/v0.154.0.schema.json).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as AjvNs from "ajv";

import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import type { AutonomyTier } from "../../cli/src/harness/permission-tier.ts";

type AjvInstance = { compile: (schema: object) => ((data: unknown) => boolean) & { errors?: unknown } };
const AjvCtor = ((AjvNs as unknown as { default?: unknown }).default ?? AjvNs) as new (opts: object) => AjvInstance;

const SCHEMA = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/codex-app-server/v0.154.0.schema.json"), "utf8")) as { definitions: Record<string, object> };
const PARAMS_FOR: Record<string, string> = { initialize: "InitializeParams", "thread/start": "ThreadStartParams", "thread/resume": "ThreadResumeParams", "turn/start": "TurnStartParams" };
const FIXTURE = resolve(import.meta.dirname, "fake-codex-app-server.mjs");

// The vendored schema is Codex's, not ours: validate structure, not its format/keyword conventions.
const ajv = new AjvCtor({ strict: false, allErrors: true });
const validators = Object.fromEntries(Object.entries(PARAMS_FOR).map(([method, def]) => [method, ajv.compile({ ...SCHEMA.definitions[def], definitions: SCHEMA.definitions })]));

describe("Codex client requests match codex-cli 0.154.0's app-server schema", () => {
  for (const autonomy of ["low", "medium", "high"] as const satisfies readonly AutonomyTier[]) {
    it(`autonomy ${autonomy}: initialize, thread/start, thread/resume and turn/start validate`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "tera-codex-schema-"));
      const requestLog = join(cwd, "requests.jsonl");
      const previous = process.env["FAKE_CODEX_REQUEST_LOG"];
      process.env["FAKE_CODEX_REQUEST_LOG"] = requestLog;
      try {
        writeFileSync(join(cwd, "p1.md"), "start");
        writeFileSync(join(cwd, "p2.md"), "continue");
        const client = new CodexAppServerClient({ command: `${process.execPath} ${FIXTURE}`, policy: { autonomy, allowedCommands: [] }, consumerRoot: cwd });
        const first = await client.run("U1", cwd, join(cwd, "p1.md"), "sha256:0");
        await client.resume(first.session_id, join(cwd, "p2.md"));

        const requests = readFileSync(requestLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: unknown });
        const checked = requests.filter((r) => r.method in validators);
        assert.deepEqual([...new Set(checked.map((r) => r.method))].sort(), ["initialize", "thread/resume", "thread/start", "turn/start"]);
        for (const r of checked) {
          const validate = validators[r.method]!;
          assert.ok(validate(r.params), `${r.method} ${JSON.stringify(r.params)}: ${JSON.stringify(validate.errors)}`);
        }
        // Codex sends reasoning items with an empty summary unless the turn asks for one.
        assert.ok(checked.filter((r) => r.method === "turn/start").every((r) => (r.params as { summary?: unknown }).summary === "auto"));
      } finally {
        if (previous === undefined) delete process.env["FAKE_CODEX_REQUEST_LOG"];
        else process.env["FAKE_CODEX_REQUEST_LOG"] = previous;
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
});

// finding: the client answered approvals with a bare "accept", which 0.154 cannot parse — the real agent waited forever.
const REPLY_FOR: Record<string, string> = { "item/commandExecution/requestApproval": "CommandExecutionRequestApprovalResponse", "item/fileChange/requestApproval": "FileChangeRequestApprovalResponse" };
const replyValidators = Object.fromEntries(Object.entries(REPLY_FOR).map(([method, def]) => [method, ajv.compile({ ...SCHEMA.definitions[def], definitions: SCHEMA.definitions })]));

describe("Codex client approval replies match codex-cli 0.154.0's app-server schema", () => {
  for (const prompt of ["REQUEST_APPROVAL", "REQUEST_APPROVAL_BOTH_VIOLATIONS"]) {
    it(`${prompt}: every command and file-change reply validates`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "tera-codex-schema-"));
      const replyLog = join(cwd, "replies.jsonl");
      const previous = process.env["FAKE_CODEX_REPLY_LOG"];
      process.env["FAKE_CODEX_REPLY_LOG"] = replyLog;
      try {
        writeFileSync(join(cwd, "p.md"), prompt);
        const client = new CodexAppServerClient({ command: `${process.execPath} ${FIXTURE}`, policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: cwd });
        assert.equal((await client.run("U1", cwd, join(cwd, "p.md"), "sha256:0")).terminal_state, "completed");

        const replies = readFileSync(replyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; reply: { result?: unknown } });
        assert.deepEqual(replies.map((r) => r.method).sort(), Object.keys(REPLY_FOR).sort());
        for (const r of replies) {
          const validate = replyValidators[r.method]!;
          assert.ok(validate(r.reply.result), `${r.method} reply ${JSON.stringify(r.reply)}: ${JSON.stringify(validate.errors)}`);
        }
      } finally {
        if (previous === undefined) delete process.env["FAKE_CODEX_REPLY_LOG"];
        else process.env["FAKE_CODEX_REPLY_LOG"] = previous;
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
});

describe("Codex client shuts the agent down when a request is rejected", () => {
  it("a rejected turn/start rejects run() and leaves no agent process behind", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-reject-"));
    const pidFile = join(cwd, "agent.pid");
    const saved = { reject: process.env["FAKE_CODEX_REJECT_TURN"], pid: process.env["FAKE_CODEX_PID_FILE"] };
    process.env["FAKE_CODEX_REJECT_TURN"] = "1";
    process.env["FAKE_CODEX_PID_FILE"] = pidFile;
    try {
      writeFileSync(join(cwd, "p.md"), "start");
      const client = new CodexAppServerClient({ command: `${process.execPath} ${FIXTURE}`, policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: cwd });
      await assert.rejects(client.run("U1", cwd, join(cwd, "p.md"), "sha256:0"), /-32600/);
      const pid = Number(readFileSync(pidFile, "utf8"));
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 40 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(), false, `agent process ${pid} still running after the rejected request`);
    } finally {
      for (const [k, v] of [["FAKE_CODEX_REJECT_TURN", saved.reject], ["FAKE_CODEX_PID_FILE", saved.pid]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("Codex client only follows its own thread (KT-41: sub-agents)", () => {
  it("a sub-agent's turn/completed on another thread does not end the turn; its messages are not ours", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-subagent-"));
    const saved = process.env["FAKE_CODEX_SUBAGENT"];
    process.env["FAKE_CODEX_SUBAGENT"] = "1";
    try {
      writeFileSync(join(cwd, "p.md"), "Fix the slugify tests");
      const client = new CodexAppServerClient({ command: `${process.execPath} ${FIXTURE}`, policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: cwd });
      const result = await client.run("U1", cwd, join(cwd, "p.md"), "sha256:0");
      assert.equal(result.terminal_state, "completed");
      assert.match(result.final_message ?? "", /^Done: Fix the slugify/, "the main agent's final message, not the sub-agent's");
      assert.deepEqual(result.files_written, ["src/index.ts", "tests/index.test.ts"], "file changes parsed from changes[].path, relative to the worktree");
      assert.deepEqual([result.cost.tokens_in, result.cost.tokens_out], [120, 34], "usage from thread/tokenUsage/updated");
      const transcript = readFileSync(result.transcript_path!, "utf8");
      assert.match(transcript, /\[command\] npm test status=completed exit=0/);
      assert.doesNotMatch(transcript, /sub-agent: No files changed/);
    } finally {
      if (saved === undefined) delete process.env["FAKE_CODEX_SUBAGENT"];
      else process.env["FAKE_CODEX_SUBAGENT"] = saved;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});


// the plan the fake sends has the shape codex-cli 0.154.0 declares (`codex app-server generate-json-schema`), so the client parses the real one.
describe("the fake's turn/plan/updated matches codex-cli 0.154.0's notification schema", () => {
  it("validates", async () => {
    const validate = ajv.compile(JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/codex-app-server/v0.154.0.turn-plan-updated.schema.json"), "utf8")) as object);
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-schema-"));
    try {
      writeFileSync(join(cwd, "p.md"), "SHOW_PLAN");
      const log = join(cwd, "wire.jsonl");
      const client = new CodexAppServerClient({ command: `${process.execPath} ${FIXTURE} | tee ${log}`, policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: cwd });
      await client.run("U1", cwd, join(cwd, "p.md"), "sha256:0");
      const plans = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: unknown }).filter((m) => m.method === "turn/plan/updated");
      assert.equal(plans.length, 2);
      for (const p of plans) assert.ok(validate(p.params), JSON.stringify(validate.errors));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
