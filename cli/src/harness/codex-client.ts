// Codex app-server harness client (W3-RUNNER-001, FR-EXEC-01). Design:
// docs/design.md §11.1, §16.9; interface: cli/src/harness/CONTRACT.md.
// Protocol built against the real Codex app-server wire format (newline-
// delimited JSON-RPC, no "jsonrpc" envelope field, method names like
// thread/start, turn/start, item/*): Symphony SPEC.md §10 explicitly
// defers protocol shape to "the targeted Codex app-server version"
// rather than prescribing one, so implementation-defined choices here
// are recorded in docs/symphony-conformance.md, not guessed silently.

import { liveTranscript } from "./transcript.ts";
import { codexMcpConfig, type ContextProvider } from "./context-providers.ts";
import { codexFailureKind, messageFailureKind, type AgentFailureKind } from "./agent-failure.ts";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordingAgentStderr } from "./agent-output.ts";
import { codexPlan, planLine, reasoningLine } from "./plan.ts";
import { JsonRpcStdioSession, RpcRemoteError, type RpcNotification } from "./jsonrpc-stdio.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";
import { HarnessPolicyUnsupportedError, translateForCodex, type CodexApprovalPolicy, type CodexSandboxPolicy, type FactoryExecPolicy, type SessionBoundary } from "./permission-tier.ts";
import type { AgentModel } from "../config/stations.ts";
import { modelAsked } from "./acp-client.ts";
import { checkCommandExecution, worktreeRelative, checkFileChange, type AllowlistViolation } from "./allowlist.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import { redactText } from "./redaction.ts";
import type { SessionCredentials } from "./agent-credentials.ts";
import { UnknownSessionError, stoppable, type CatalogChoice, type HarnessClient, type ModelCatalog } from "./harness-client.ts";

export interface CodexClientOptions {
  readonly command?: string; // default "codex app-server"
  readonly readTimeoutMs?: number; // default 5000, per SPEC.md §10.6 codex.read_timeout_ms
  readonly turnTimeoutMs?: number; // default 3_600_000, per §10.6 codex.turn_timeout_ms
  /** factory.autonomy + factory.allowed_commands, resolved by the caller from the trusted policy the `policyDigest` argument identifies. */
  readonly policy: FactoryExecPolicy;
  /** Repo root under which .terafactory/runtime/halt-log/ lives, for auditing a blocked command/file-change (W3-RUNNER-004). */
  readonly consumerRoot: string;
  /** Each transcript line of a unit's attempt, as it happens, for the floor's live activity. */
  readonly onActivity?: (unitId: string, line: string) => void;
  /** Extra environment for the agent process of a unit: where its own hooks forward to. */
  readonly hookEnv?: (unitId: string) => Readonly<Record<string, string>>;
  /** The station this client runs for; written into each transcript. */
  readonly station?: string;
  /** Wraps the agent command so it starts where the unit's runner runs sessions; unwrapped when absent. */
  readonly launch?: (unitId: string, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>) => string;
  /** The agent's own saved credential for every session: set in its environment, every other credential unset. */
  readonly credentials?: SessionCredentials;
  /** The declared context providers this machine can start, given to every session. */
  readonly contextProviders?: readonly ContextProvider[];
  /** The providers one unit's sessions get on top of those, such as an extension's graph where the unit's runner put it. */
  readonly unitContextProviders?: (unitId: string) => readonly ContextProvider[];
  /** The model and reasoning effort policy asks for (factory.models), set on the thread and every turn; absent: Codex's own default. */
  readonly model?: AgentModel;
  /** Whether a unit's session runs inside a sandbox the runner enforces, where Codex works at full strength (ADR-092); on the host when absent. */
  readonly sandboxed?: (unitId: string) => boolean;
}

const DEFAULT_COMMAND = "codex app-server";

/**
 * Config overrides that keep the operator's personal Codex setup out of a
 * unit: no `notify` program run at turn end, no personal MCP server,
 * no hook. terafactory's own context providers still reach the thread through
 * thread/start. Each key is checked by codex 0.154 (`--strict-config` refuses
 * an unknown one); sign-in in CODEX_HOME is untouched.
 */
export const CODEX_ISOLATION = ["-c", "notify=[]", "-c", "mcp_servers={}", "-c", "hooks={}", "-c", "features.codex_hooks=false"] as const;

/** The command with the isolation overrides right after `codex app-server`; unchanged, and so not isolated, when it runs something else. */
export function isolatedCodexCommand(command: string, overrides: readonly string[] = [], isolation: readonly string[] = CODEX_ISOLATION): { readonly command: string; readonly isolated: boolean } {
  // `codex app-server`, a path to codex, or `npx [-y] @openai/codex app-server`.
  const m = /^(\s*(?:npx\s+(?:-y\s+)?)?\S*codex\s+app-server)(?=\s|$)/.exec(command);
  if (!m) return { command, isolated: false };
  // Each value single-quoted for bash; the provider overrides of a saved credential hold no quote of their own but JSON's double quotes.
  const args = [...isolation, ...overrides.flatMap((o) => ["-c", o])].map((a) => (a === "-c" ? a : `'${a.replace(/'/g, "'\\''")}'`));
  return { command: `${m[1]} ${args.join(" ")}${command.slice(m[1]!.length)}`, isolated: true };
}
// A session's TMPDIR, the one temporary place its sandbox may write.
const SCRATCH_PREFIX = "tera-agent-tmp-";
const DEFAULT_READ_TIMEOUT_MS = 5000;
// Listing models may start the agent cold (npx fetching it the first time); Settings waits longer than a unit's handshake.
const LIST_READ_TIMEOUT_MS = 30_000;
// model/list pages; Codex lists a handful of models, so more pages than this is a runaway cursor.
const MAX_MODEL_PAGES = 10;

/** A model as Codex's model/list gives it (app-server v2). */
interface CodexModel {
  readonly model?: unknown;
  readonly displayName?: unknown;
  readonly description?: unknown;
  readonly isDefault?: unknown;
  readonly defaultReasoningEffort?: unknown;
  readonly supportedReasoningEfforts?: readonly { readonly reasoningEffort?: unknown; readonly description?: unknown }[];
}

/** Codex's model/list as a catalog: each model with the efforts it supports, and the one it runs by default. */
export function codexCatalog(listed: readonly CodexModel[]): ModelCatalog {
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  const efforts = new Map<string, CatalogChoice>();
  const models = listed.flatMap((m) => {
    const id = str(m.model);
    if (!id) return [];
    const own = (m.supportedReasoningEfforts ?? []).flatMap((e) => {
      const effort = str(e.reasoningEffort);
      if (effort && !efforts.has(effort)) efforts.set(effort, { id: effort, label: effort, ...(str(e.description) ? { detail: str(e.description)! } : {}) });
      return effort ? [effort] : [];
    });
    return [{ id, label: str(m.displayName) ?? id, ...(str(m.description) ? { detail: str(m.description)! } : {}), efforts: own, ...(str(m.defaultReasoningEffort) ? { default_effort: str(m.defaultReasoningEffort)! } : {}) }];
  });
  const fallback = listed.find((m) => m.isDefault === true);
  const chosen = models.find((m) => m.id === str(fallback?.model));
  return { models, efforts: [...efforts.values()], ...(chosen ? { default_model: { id: chosen.id, label: chosen.label }, ...(chosen.default_effort ? { default_effort: chosen.default_effort } : {}) } : {}) };
}
const DEFAULT_TURN_TIMEOUT_MS = 3_600_000;

interface TurnOutcome {
  readonly threadId: string;
  readonly turnId: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly finalMessage: string;
  readonly filesWritten: string[];
  readonly usage: { tokensIn: number; tokensOut: number } | null;
  /** The account, not the task, stopped the turn. */
  readonly failureKind?: AgentFailureKind;
}

// Without it Codex sends reasoning items with an empty summary (seen against codex-cli 0.154); "auto" asks for the summary it would show a person.
const REASONING_SUMMARY = "auto";

/** Appends one line to the transcript this attempt will write to disk (redacted before persistence, W3-RUNNER-005). */
type TranscriptSink = (line: string) => void;

interface CodexInitialize { readonly userAgent?: unknown }
interface CodexThread { readonly id: string; readonly model?: unknown; readonly modelProvider?: unknown; readonly reasoningEffort?: unknown }

/** The model and effort of every turn (TurnStartParams model, effort), as policy asks: they hold for this turn and the ones after it. */
function turnModel(m: AgentModel | undefined): { model?: string; effort?: string } {
  return { ...(m?.model ? { model: m.model } : {}), ...(m?.reasoning_effort ? { effort: m.reasoning_effort } : {}) };
}

/** The thread reports the effort it started with; each turn runs at the one policy set on it. */
function withAskedEffort(reported: ReturnType<typeof reportedByCodex>, m: AgentModel | undefined): ReturnType<typeof reportedByCodex> {
  if (!m?.reasoning_effort) return reported;
  return { ...reported, model: { ...reported.model, reasoning_effort: m.reasoning_effort } };
}

/**
 * A thread or turn Codex refuses to start on the model or effort policy
 * asked for is a policy it cannot honour, not an agent that is down
 *: only its own refusal of the request counts, never a failure
 * later in the turn.
 */
async function refusedModel<T>(m: AgentModel | undefined, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (err) {
    const asked = [m?.model ? `model "${m.model}"` : "", m?.reasoning_effort ? `reasoning effort "${m.reasoning_effort}"` : ""].filter(Boolean).join(" and ");
    if (asked && err instanceof RpcRemoteError && /model|effort/i.test(err.message)) throw new HarnessPolicyUnsupportedError(`Codex refused ${asked}: ${err.message.slice(0, 300)}`);
    throw err;
  }
}

/** The agent's version (from initialize's `userAgent`, "<client>/<version> (...)") and model (from the thread), as Codex reports them. */
export function reportedByCodex(init: CodexInitialize | undefined, thread: CodexThread | undefined): Pick<HarnessClientResult, "agent_version" | "model"> {
  const version = typeof init?.userAgent === "string" ? /^[^/\s]+\/([^\s]+)/.exec(init.userAgent)?.[1] : undefined;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  const model = { ...(str(thread?.modelProvider) ? { provider: str(thread?.modelProvider)! } : {}), ...(str(thread?.model) ? { name: str(thread?.model)! } : {}), ...(str(thread?.reasoningEffort) ? { reasoning_effort: str(thread?.reasoningEffort)! } : {}) };
  return { ...(version ? { agent_version: version } : {}), ...(Object.keys(model).length > 0 ? { model } : {}) };
}

/**
 * Starts watching for a turn's notifications. Must be called before
 * `turn/start` is sent: the server may emit `turn/completed` in the same
 * stdout chunk as the `turn/start` response, and a listener attached after
 * awaiting that response would miss it and wait out the whole turn timeout.
 * A subprocess that exits mid-turn settles it as failed.
 */
function watchTurn(session: JsonRpcStdioSession, threadId: string, worktree: string, turnTimeoutMs: number, transcript: TranscriptSink) {
  let finalMessage = "";
  const filesWritten: string[] = [];
  let usage: { tokensIn: number; tokensOut: number } | null = null;
  let failureKind: AgentFailureKind | undefined;
  let settle: (status: TurnOutcome["status"]) => void = () => undefined;
  const settled = new Promise<TurnOutcome["status"]>((resolve) => {
    let done = false;
    const timer = setTimeout(() => settle("failed"), turnTimeoutMs);
    settle = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(status);
    };
  });

  session.onNotification((msg: RpcNotification) => {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    // Codex may spawn sub-agents on their own threads; only this thread's events belong to this turn —
    // a sub-agent's turn/completed must not end it (found against codex-cli 0.154).
    if (typeof params.threadId === "string" && params.threadId !== threadId) return;
    if (msg.method === "item/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        finalMessage = item.text;
        transcript(`[agent] ${item.text}`);
      }
      if (item?.type === "fileChange" && Array.isArray(item.changes)) {
        const paths = (item.changes as { path?: unknown }[]).map((c) => c.path).filter((p): p is string => typeof p === "string").map((p) => worktreeRelative(worktree, p));
        // Codex reports a file once per change to it; the attempt wrote it once.
        for (const path of paths) if (!filesWritten.includes(path)) filesWritten.push(path);
        transcript(`[file-change] ${paths.join(", ")}`);
      }
      if (item?.type === "commandExecution") {
        transcript(`[command] ${String(item.command)} status=${String(item.status)} exit=${String(item.exitCode ?? "")}`);
      }
      // The reasoning summary Codex shares; the raw reasoning content is not asked for.
      if (item?.type === "reasoning" && Array.isArray(item.summary)) {
        const line = reasoningLine((item.summary as unknown[]).filter((t): t is string => typeof t === "string").join(" "));
        if (line) transcript(line);
      }
    } else if (msg.method === "turn/plan/updated") {
      const plan = codexPlan(params);
      if (plan && plan.length > 0) transcript(planLine(plan));
    } else if (msg.method === "thread/tokenUsage/updated") {
      // Cumulative for the thread; the turn's usage is the last value seen.
      const total = (params.tokenUsage as { total?: { inputTokens?: number; outputTokens?: number } } | undefined)?.total;
      if (total) usage = { tokensIn: total.inputTokens ?? 0, tokensOut: total.outputTokens ?? 0 };
    } else if (msg.method === "turn/completed") {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = (turn?.status as string) ?? "failed";
      transcript(`[turn/completed] status=${status}`);
      // A failed turn's own reason (e.g. usageLimitExceeded) is the only account of why it failed.
      const error = turn?.error as { message?: unknown; codexErrorInfo?: unknown } | null | undefined;
      const errorMessage = error?.message;
      if (status !== "completed" && typeof errorMessage === "string" && errorMessage.length > 0) {
        transcript(`[turn/error] ${errorMessage}`);
        if (finalMessage === "") finalMessage = errorMessage;
      }
      if (status !== "completed") failureKind = codexFailureKind(error?.codexErrorInfo) ?? (typeof errorMessage === "string" ? messageFailureKind(errorMessage) : undefined);
      // An account failure is why the turn ended; the agent's last words before it are in the transcript, not the halt.
      if (failureKind && typeof errorMessage === "string" && errorMessage.length > 0) finalMessage = errorMessage;
      settle(status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed");
    }
  });
  session.onExit(() => {
    transcript("[session] subprocess exited before turn/completed");
    settle("failed");
  });

  return {
    /** Stops waiting (e.g. `turn/start` itself failed). */
    cancel: () => settle("failed"),
    outcome: async (threadId: string, turnId: string): Promise<TurnOutcome> => {
      const status = await settled;
      return { threadId, turnId, status, finalMessage, filesWritten, usage, ...(failureKind ? { failureKind } : {}) };
    },
  };
}

async function startTurn(
  session: JsonRpcStdioSession,
  threadId: string,
  worktree: string,
  params: Record<string, unknown>,
  readTimeoutMs: number,
  turnTimeoutMs: number,
  transcript: TranscriptSink,
): Promise<TurnOutcome> {
  const watch = watchTurn(session, threadId, worktree, turnTimeoutMs, transcript);
  let turnId: string;
  try {
    const turnStart = await session.request<{ turn: { id: string } }>("turn/start", { threadId, ...params }, readTimeoutMs);
    turnId = turnStart.turn.id;
  } catch (err) {
    watch.cancel();
    throw err;
  }
  return watch.outcome(threadId, turnId);
}

/**
 * Non-interactive Codex session over the app-server protocol (stdio,
 * never a PTY). `factory.autonomy` is translated into the session's
 * sandboxPolicy/approvalPolicy (permission-tier.ts, W3-RUNNER-003) —
 * never a bypass-all mode. Still auto-approves
 * command/file-change approval requests once Codex actually raises one
 * (the spec's own documented "example high-trust behavior") — per-kind
 * approval discrimination by tier is a further refinement this story's
 * acceptance criteria don't require.
 */
export class CodexAppServerClient implements HarnessClient {
  /** Context providers as Codex config overrides; nothing when none are declared. */
  private mcpConfig(unitId: string): { config?: { readonly mcp_servers: Record<string, unknown> } } {
    const config = codexMcpConfig([...(this.options.contextProviders ?? []), ...(this.options.unitContextProviders?.(unitId) ?? [])]);
    return config ? { config } : {};
  }

  private readonly sessionsByThreadId = new Map<string, JsonRpcStdioSession>();
  // session_id -> the thread and worktree it runs in; a resume must run in the unit's worktree, never the caller's cwd.
  private readonly sessions = new Map<string, { readonly threadId: string; readonly worktree: string; readonly unitId: string }>();

  constructor(private readonly options: CodexClientOptions) {}

  /**
   * Checks a command/file-change request against the worktree/network
   * allowlist before it can execute; a violation is rejected and
   * audited as a `forbidden_command` halt-log entry (W3-RUNNER-004).
   * Requests that pass are auto-accepted (the spec's documented
   * high-trust behavior) — per-request tier discrimination beyond the
   * allowlist is W3-RUNNER-003's declared sandbox, not this hook.
   */
  private wireApprovals(
    session: JsonRpcStdioSession,
    worktree: string,
    networkAccess: boolean,
    traceId: string,
    transcript: TranscriptSink,
    boundary: SessionBoundary = "host",
  ): void {
    // Inside a sandbox Codex runs without approvals; one it still raises is the container's to bound, not this client's (ADR-092).
    if (boundary === "sandbox") {
      for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
        session.onRequest(method, (_params, respond) => {
          transcript(`[approval] ${method} -> accept (sandbox)`);
          respond({ decision: "accept" });
        });
      }
      session.onUnhandledRequest((method) => transcript(`[request:unhandled] ${method} -> method not found`));
      return;
    }
    // 0.154's file-change approval names only the item; its paths arrive on that item's item/started.
    const fileChangePaths = new Map<string, string[]>();
    session.onNotification((msg) => {
      if (msg.method !== "item/started") return;
      const item = ((msg.params ?? {}) as { item?: { type?: unknown; id?: unknown; changes?: unknown } }).item;
      if (item?.type !== "fileChange" || typeof item.id !== "string" || !Array.isArray(item.changes)) return;
      fileChangePaths.set(item.id, (item.changes as { path?: unknown }[]).map((c) => c.path).filter((p): p is string => typeof p === "string"));
    });
    const decline = (context: Record<string, string>, violation: AllowlistViolation, line: string, respond: (result: unknown) => void) => {
      writeHaltLogEntry(this.options.consumerRoot, { failureMode: "forbidden_command", traceId, context: { kind: violation.kind, detail: violation.detail, ...context } });
      transcript(`${line} -> decline (${violation.kind})`);
      respond({ decision: "decline" });
    };
    session.onRequest("item/commandExecution/requestApproval", (params, respond) => {
      const p = (params ?? {}) as { command?: unknown; cwd?: unknown };
      const commandStr = typeof p.command === "string" ? p.command : "";
      const violation = checkCommandExecution({ worktree, networkAccess }, commandStr.trim().split(/\s+/), typeof p.cwd === "string" ? p.cwd : undefined);
      if (violation) return decline({ command: commandStr }, violation, `[approval:command] ${commandStr}`, respond);
      transcript(`[approval:command] ${commandStr} -> accept`);
      respond({ decision: "accept" });
    });
    session.onRequest("item/fileChange/requestApproval", (params, respond) => {
      const p = (params ?? {}) as { itemId?: unknown; grantRoot?: unknown };
      const known = typeof p.itemId === "string" ? fileChangePaths.get(p.itemId) : undefined;
      const paths = [...(known ?? []), ...(typeof p.grantRoot === "string" ? [p.grantRoot] : [])];
      const line = `[approval:file] ${paths.join(", ")}`;
      // Fail closed: a change whose targets were never announced cannot be checked.
      if (known === undefined) return decline({ item_id: String(p.itemId) }, { kind: "unannounced_file_change", detail: `file change ${String(p.itemId)} has no announced paths to check` }, line, respond);
      for (const path of paths) {
        const violation = checkFileChange({ worktree, networkAccess }, path);
        if (violation) return decline({ path }, violation, line, respond);
      }
      transcript(`${line} -> accept`);
      respond({ decision: "accept" });
    });
    session.onUnhandledRequest((method) => transcript(`[request:unhandled] ${method} -> method not found`));
  }

  /** Codex's own model list (model/list), with no thread started. */
  async listModels(cwd: string): Promise<ModelCatalog> {
    const { command } = isolatedCodexCommand(this.options.command ?? DEFAULT_COMMAND, this.options.credentials?.codexOverrides);
    const session = new JsonRpcStdioSession(command, cwd, this.sessionOptions(undefined));
    try {
      const readTimeoutMs = Math.max(this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS, LIST_READ_TIMEOUT_MS);
      await session.request<CodexInitialize>("initialize", { clientInfo: { name: "terafactory", version: "0.1.0" }, capabilities: {} }, readTimeoutMs);
      session.notify("initialized", {});
      const listed: CodexModel[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        const r: { data?: CodexModel[]; nextCursor?: string | null } = await session.request("model/list", cursor ? { cursor } : {}, readTimeoutMs);
        listed.push(...(r.data ?? []));
        cursor = r.nextCursor ?? null;
        if (!cursor) break;
      }
      return codexCatalog(listed);
    } finally {
      session.close();
    }
  }

  async run(unitId: string, worktree: string, promptPath: string, _policyDigest: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    const start = Date.now();
    const boundary = this.boundaryOf(unitId);
    const { command } = this.commandFor(boundary);
    // On the host never a bypass-all mode (FR-EXEC-02): the sandbox/approval policy sent below is one of translateForCodex's
    // conservative shapes; inside a sandbox the runner enforces, Codex is told the environment is the sandbox (ADR-092).
    // Validated before spawning — never leaves an orphaned subprocess on an unsupported policy.
    const scratch = this.scratch();
    const { sandboxPolicy, approvalPolicy } = translateForCodex(this.options.policy, worktree, scratch, boundary);
    const session = new JsonRpcStdioSession(this.options.launch?.(unitId, command, Object.keys(this.options.credentials?.set ?? {}), this.options.credentials?.set) ?? command, worktree, this.sessionOptions(unitId, scratch));
    // Every exit — a rejected request, a timeout, a throw — shuts the agent down.
    try {
      return await recordingAgentStderr(session, promptPath, () => stoppable(session, signal, () => this.runSession(session, unitId, worktree, promptPath, start, sandboxPolicy, approvalPolicy)));
    } finally {
      session.close();
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Where the unit's session runs: inside a sandbox only when its runner puts the agent's process there (ADR-092). */
  private boundaryOf(unitId: string | undefined): SessionBoundary {
    return unitId !== undefined && this.options.launch !== undefined && this.options.sandboxed?.(unitId) === true ? "sandbox" : "host";
  }

  /** The app-server command: in a sandbox Codex reads its own settings (the unit's home holds nothing of the operator's); on the host they are kept out. */
  private commandFor(boundary: SessionBoundary): { readonly command: string; readonly isolated: boolean } {
    return isolatedCodexCommand(this.options.command ?? DEFAULT_COMMAND, this.options.credentials?.codexOverrides, boundary === "sandbox" ? [] : CODEX_ISOLATION);
  }

  /** The agent process's extra environment for one unit, when the loop gives one. */
  private sessionOptions(unitId: string | undefined, scratch?: string): { readonly env?: Readonly<Record<string, string>>; readonly unset?: readonly string[] } {
    const env = { ...(unitId !== undefined ? this.options.hookEnv?.(unitId) : {}), ...(scratch !== undefined ? { TMPDIR: scratch } : {}), ...(this.options.credentials?.set ?? {}) };
    return { ...(Object.keys(env).length > 0 ? { env } : {}), ...(this.options.credentials ? { unset: this.options.credentials.unset } : {}) };
  }

  /** A session's own temporary directory on the host, its TMPDIR; none in a container, which is its own boundary. */
  private scratch(): string | undefined {
    return this.options.launch ? undefined : realpathSync(mkdtempSync(join(tmpdir(), SCRATCH_PREFIX)));
  }

  private async runSession(session: JsonRpcStdioSession, unitId: string, worktree: string, promptPath: string, start: number, sandboxPolicy: CodexSandboxPolicy, approvalPolicy: CodexApprovalPolicy): Promise<HarnessClientResult> {
    const traceId = newTraceId();
    const live = liveTranscript(promptPath, `[thread/start] worktree=${worktree}`, (line) => this.options.onActivity?.(unitId, line), this.options.station);
    const transcript: TranscriptSink = live.write;
    this.wireApprovals(session, worktree, sandboxPolicy.type === "workspaceWrite" ? sandboxPolicy.networkAccess : false, traceId, transcript, sandboxPolicy.type === "externalSandbox" ? "sandbox" : "host");

    const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    const init = await session.request<CodexInitialize>("initialize", { clientInfo: { name: "terafactory", version: "0.1.0" }, capabilities: {} }, readTimeoutMs);
    session.notify("initialized", {});

    let threadStart: { thread: CodexThread };
    try {
      threadStart = await refusedModel(this.options.model, session.request<{ thread: CodexThread }>("thread/start", { cwd: worktree, ...this.mcpConfig(unitId), ...(this.options.model?.model ? { model: this.options.model.model } : {}) }, readTimeoutMs));
    } catch (err) {
      // The attempt ends here: its transcript is final, so the agent's exit cannot add to it.
      live.finish();
      throw err;
    }
    const threadId = threadStart.thread.id;
    const reported = withAskedEffort(reportedByCodex(init, threadStart.thread), this.options.model);
    this.sessionsByThreadId.set(threadId, session);

    const prompt = readFileSync(promptPath, "utf8");
    let outcome;
    try {
      outcome = await refusedModel(this.options.model, startTurn(
        session,
        threadId,
        worktree,
        { input: [{ type: "text", text: prompt }], sandboxPolicy, approvalPolicy, summary: REASONING_SUMMARY, ...turnModel(this.options.model) },
        readTimeoutMs,
        this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
        transcript,
      ));
    } catch (err) {
      // A refused turn ends the attempt: its transcript is final.
      live.finish();
      throw err;
    } finally {
      this.sessionsByThreadId.delete(threadId);
    }
    const transcriptPath = live.finish();
    const sessionId = `${outcome.threadId}-${outcome.turnId}`;
    this.sessions.set(sessionId, { threadId, worktree, unitId });

    return {
      exit_code: outcome.status === "completed" ? 0 : 1,
      terminal_state: outcome.status,
      session_id: sessionId,
      transcript_path: transcriptPath,
      final_message: redactText(outcome.finalMessage),
      ...(outcome.failureKind ? { failure_kind: outcome.failureKind } : {}),
      agent: "codex",
      protocol: "codex-app-server",
      agent_settings: sandboxPolicy.type === "externalSandbox" ? "repository" : isolatedCodexCommand(this.options.command ?? DEFAULT_COMMAND).isolated ? "isolated" : "operator",
      ...reported,
      ...(this.options.model ? { model_asked: modelAsked(this.options.model) } : {}),
      cost: { tokens_in: outcome.usage?.tokensIn ?? 0, tokens_out: outcome.usage?.tokensOut ?? 0, usd: 0, usd_reported: false }, // app-server reports tokens, never dollars
      duration_ms: Date.now() - start,
      files_written: outcome.filesWritten,
    };
  }

  async resume(sessionId: string, promptPath: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    const known = this.sessions.get(sessionId);
    if (!known) throw new UnknownSessionError(sessionId);
    const { threadId, worktree, unitId } = known;
    const start = Date.now();
    const boundary = this.boundaryOf(unitId);
    const { command } = this.commandFor(boundary);
    const scratch = this.scratch();
    const { sandboxPolicy, approvalPolicy } = translateForCodex(this.options.policy, worktree, scratch, boundary);
    const session = new JsonRpcStdioSession(this.options.launch?.(unitId, command, Object.keys(this.options.credentials?.set ?? {}), this.options.credentials?.set) ?? command, worktree, this.sessionOptions(unitId, scratch));
    try {
      return await recordingAgentStderr(session, promptPath, () => stoppable(session, signal, () => this.resumeSession(session, unitId, threadId, worktree, promptPath, start, sandboxPolicy, approvalPolicy)));
    } finally {
      session.close();
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    }
  }

  private async resumeSession(session: JsonRpcStdioSession, unitId: string, threadId: string, worktree: string, promptPath: string, start: number, sandboxPolicy: CodexSandboxPolicy, approvalPolicy: CodexApprovalPolicy): Promise<HarnessClientResult> {
    const traceId = newTraceId();
    const live = liveTranscript(promptPath, `[thread/resume] threadId=${threadId}`, (line) => this.options.onActivity?.(unitId, line), this.options.station);
    const transcript: TranscriptSink = live.write;
    this.wireApprovals(session, worktree, sandboxPolicy.type === "workspaceWrite" ? sandboxPolicy.networkAccess : false, traceId, transcript, sandboxPolicy.type === "externalSandbox" ? "sandbox" : "host");

    const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    const init = await session.request<CodexInitialize>("initialize", { clientInfo: { name: "terafactory", version: "0.1.0" }, capabilities: {} }, readTimeoutMs);
    session.notify("initialized", {});
    const resumed = await session.request<{ thread?: CodexThread }>("thread/resume", { threadId, ...this.mcpConfig(unitId) }, readTimeoutMs);
    const reported = withAskedEffort(reportedByCodex(init, resumed?.thread), this.options.model);
    this.sessionsByThreadId.set(threadId, session);

    const prompt = readFileSync(promptPath, "utf8");
    let outcome;
    try {
      outcome = await refusedModel(this.options.model, startTurn(
        session,
        threadId,
        worktree,
        { input: [{ type: "text", text: prompt }], sandboxPolicy, approvalPolicy, summary: REASONING_SUMMARY, ...turnModel(this.options.model) },
        readTimeoutMs,
        this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
        transcript,
      ));
    } catch (err) {
      // A refused turn ends the attempt: its transcript is final.
      live.finish();
      throw err;
    } finally {
      this.sessionsByThreadId.delete(threadId);
    }
    const transcriptPath = live.finish();
    const resumedId = `${outcome.threadId}-${outcome.turnId}`;
    this.sessions.set(resumedId, { threadId, worktree, unitId });

    return {
      exit_code: outcome.status === "completed" ? 0 : 1,
      terminal_state: outcome.status,
      session_id: resumedId,
      transcript_path: transcriptPath,
      final_message: redactText(outcome.finalMessage),
      ...(outcome.failureKind ? { failure_kind: outcome.failureKind } : {}),
      agent: "codex",
      protocol: "codex-app-server",
      agent_settings: sandboxPolicy.type === "externalSandbox" ? "repository" : isolatedCodexCommand(this.options.command ?? DEFAULT_COMMAND).isolated ? "isolated" : "operator",
      ...reported,
      ...(this.options.model ? { model_asked: modelAsked(this.options.model) } : {}),
      cost: { tokens_in: outcome.usage?.tokensIn ?? 0, tokens_out: outcome.usage?.tokensOut ?? 0, usd: 0, usd_reported: false }, // app-server reports tokens, never dollars
      duration_ms: Date.now() - start,
      files_written: outcome.filesWritten,
    };
  }

  async stop(sessionId: string): Promise<void> {
    const threadId = this.sessions.get(sessionId)?.threadId;
    if (threadId === undefined) return;
    this.sessionsByThreadId.get(threadId)?.close();
    this.sessionsByThreadId.delete(threadId);
  }

  async *events(_sessionId: string): AsyncIterable<never> {
    // Event replay from a persisted stream is a run-registry concern
    // (events.jsonl, W3-CORE-008); this client only emits live
    // notifications during run()/resume(), which the caller forwards.
  }
}
