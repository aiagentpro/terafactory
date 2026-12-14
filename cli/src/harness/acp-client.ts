// ACP (Agent Client Protocol) harness client (W3-RUNNER-002, FR-EXEC-01,
// ADR-054). Design: docs/design.md §11.1; interface: cli/src/harness/
// CONTRACT.md. Covers Claude Code (via its ACP adapter), Cline,
// OpenCode, Kimi Code and DeepSeek Harness with one client — no
// per-vendor shell adapter, per ADR-054. Built on the transport shared
// with the Codex client (jsonrpc-stdio.ts); the ACP verification spike
// (docs/symphony-conformance.md §2a) confirmed that sharing is valid at
// the wire-framing level, not just architecturally convenient.
//
// Protocol built against the real ACP spec (agentclientprotocol.com,
// fetched fresh for the verification spike this story required):
// initialize, session/new, session/prompt, session/update
// notifications, session/request_permission.

import { liveTranscript } from "./transcript.ts";
import { acpMcpServers, readOnlyProviderTool, type ContextProvider } from "./context-providers.ts";
import { readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { recordingAgentStderr } from "./agent-output.ts";
import { acpPlan, planLine, reasoningLine } from "./plan.ts";
import { JsonRpcStdioSession, RpcRemoteError, RpcTimeoutError, type RpcNotification } from "./jsonrpc-stdio.ts";
import { ACP_AUTH_REQUIRED, messageFailureKind, type AgentFailureKind } from "./agent-failure.ts";
import { agentBinary, signInHint } from "./readiness.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";
import { HarnessPolicyUnsupportedError, translateForAcp, type FactoryExecPolicy, type SessionBoundary } from "./permission-tier.ts";
import type { AgentModel } from "../config/stations.ts";
import { checkFileChange, worktreeRelative } from "./allowlist.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import { redactText } from "./redaction.ts";
import type { SessionCredentials } from "./agent-credentials.ts";
import { UnknownSessionError, stoppable, type CatalogChoice, type HarnessClient, type ModelCatalog } from "./harness-client.ts";

export interface AcpClientOptions {
  readonly command: string; // e.g. "claude-code-acp", "cline --acp" — agent-specific, no default
  readonly agent: AgentId;
  readonly readTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  /** factory.autonomy + factory.allowed_commands, resolved by the caller from the trusted policy the `policyDigest` argument identifies. */
  readonly policy: FactoryExecPolicy;
  /** Repo root under which .terafactory/runtime/halt-log/ lives, for auditing a blocked tool call (W3-RUNNER-004). */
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
  /** The model and reasoning effort policy asks for (factory.models), set on every session; absent: the agent's own default. */
  readonly model?: AgentModel;
  /** Whether a unit's session runs inside a sandbox the runner enforces, where the agent works at full strength (ADR-092); on the host when absent. */
  readonly sandboxed?: (unitId: string) => boolean;
}

/** Agents terafactory runs over ACP; each needs its command in WORKFLOW.md agent.commands, unless its own CLI speaks ACP (nativeAcpCommand) or terafactory pins its adapter (Claude Code). */
export const ACP_AGENTS: ReadonlySet<string> = new Set(["claude-code", "cline", "opencode", "kimi-code", "dsh"]);
/**
 * Agents whose own installed CLI serves ACP, as Codex serves app-server: they
 * need no WORKFLOW.md command. Claude Code, reached through
 * an adapter package, runs terafactory's pinned CLAUDE_CODE_ACP_COMMAND.
 */
const NATIVE_ACP_ARGS: Readonly<Record<string, string>> = { opencode: "acp", "kimi-code": "acp" };
/** Quoted for the shell the session starts the agent in; a plain path is left as it is. */
const shellWord = (s: string): string => (/^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** The ACP entry point of an agent whose own CLI serves one, found where its installer put it; undefined for any other agent. */
export function nativeAcpCommand(agent: string, locate: (agent: string) => string | undefined = agentBinary): string | undefined {
  const args = NATIVE_ACP_ARGS[agent];
  const bin = args ? locate(agent) : undefined;
  return args && bin ? `${shellWord(bin)} ${args}` : undefined;
}
// Claude Code's ACP adapter, pinned to the version proven by the conformance suite and moved with each release,
// so a project names it in WORKFLOW.md only to hold another version. The server image installs the same version.
export const CLAUDE_CODE_ACP_VERSION = "0.88.0";
const CLAUDE_CODE_ACP_BIN = "claude-agent-acp";
export const CLAUDE_CODE_ACP_COMMAND = `npx -y @agentclientprotocol/claude-agent-acp@${CLAUDE_CODE_ACP_VERSION}`;

/** The installed adapter's version, read from the package its binary on PATH belongs to; undefined when none is installed. */
function installedAdapterVersion(): string | undefined {
  const where = spawnSync("sh", ["-c", `command -v ${CLAUDE_CODE_ACP_BIN}`], { encoding: "utf8", timeout: ADAPTER_PROBE_TIMEOUT_MS }).stdout.trim();
  if (!where) return undefined;
  try {
    // The binary links to <package>/dist/index.js.
    return (JSON.parse(readFileSync(join(dirname(realpathSync(where)), "..", "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    // Not laid out as npm installs it: treated as not installed, so the pinned npx command runs instead.
    return undefined;
  }
}
// Finding a program on PATH is a shell builtin; a second is ample.
const ADAPTER_PROBE_TIMEOUT_MS = 1000;

/**
 * How Claude Code is started when WORKFLOW.md names no command: the adapter
 * installed here when it is the pinned version (the server image installs it,
 * so a sandbox fetches nothing), else the pinned version through npx.
 */
export function claudeCodeAcpCommand(installed: () => string | undefined = installedAdapterVersion): string {
  return installed() === CLAUDE_CODE_ACP_VERSION ? CLAUDE_CODE_ACP_BIN : CLAUDE_CODE_ACP_COMMAND;
}
const DEFAULT_READ_TIMEOUT_MS = 5000;
// Listing models may start the agent cold (npx fetching it the first time); Settings waits longer than a unit's handshake.
const LIST_READ_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 3_600_000;
const PROTOCOL_VERSION = 1;

interface TurnUpdates {
  readonly finalMessage: string;
  readonly filesWritten: string[];
  /** The session's cumulative cost in USD from the agent's latest usage_update, when it reports one. */
  readonly sessionUsd?: number;
}

interface TurnUpdateCollector {
  /** Resolves once `finish()` is called (normally: once session/prompt's response arrives). */
  readonly result: Promise<TurnUpdates>;
  finish(): void;
}

/** Appends one line to the transcript this attempt will write to disk (redacted before persistence, W3-RUNNER-005). */
type TranscriptSink = (line: string) => void;

interface AcpInitialize { readonly agentInfo?: { readonly name?: unknown; readonly version?: unknown } }
interface AcpSession {
  readonly modes?: { readonly currentModeId?: unknown; readonly availableModes?: readonly { readonly id?: unknown; readonly _meta?: { readonly kind?: unknown } }[] };
  readonly models?: { readonly currentModelId?: unknown };
  readonly configOptions?: readonly AcpConfigOption[];
}

/** One of a session's config options (ACP): the model, the reasoning effort, the mode, with the values it offers. */
interface AcpConfigOption {
  readonly id?: unknown;
  readonly category?: unknown;
  readonly currentValue?: unknown;
  readonly options?: readonly AcpOptionValue[];
}

/** A value an option offers; ACP may group values, each group holding its own `options`. */
interface AcpOptionValue {
  readonly value?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly options?: readonly AcpOptionValue[];
}

// The value ACP agents (claude-agent-acp) list for "whatever the agent runs by default"; the catalog's default, not a choice of its own.
const ACP_DEFAULT_VALUE = "default";

/** An option's values, groups opened. */
const flatValues = (values: readonly AcpOptionValue[]): AcpOptionValue[] => values.flatMap((v) => (v.options ? flatValues(v.options) : [v]));

/**
 * An ACP session's model and effort options as a catalog. The
 * agent's "default" value is its default, named by its own description (the
 * model it stands for); the effort a session starts on is the default effort.
 */
export function acpCatalog(session: AcpSession | undefined): ModelCatalog {
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  const choices = (key: (typeof MODEL_SETTINGS)[number]): { all: CatalogChoice[]; current?: string; fallback?: CatalogChoice } => {
    const [, id, category] = key;
    const option = session?.configOptions?.find((o) => o.id === id || o.category === category);
    const all = flatValues(option?.options ?? []).flatMap((v): CatalogChoice[] => {
      const value = str(v.value) ?? str(v.id);
      return value ? [{ id: value, label: str(v.name) ?? value, ...(str(v.description) ? { detail: str(v.description)! } : {}) }] : [];
    });
    const named = all.find((c) => c.id === ACP_DEFAULT_VALUE);
    const current = str(option?.currentValue);
    return { all: all.filter((c) => c.id !== ACP_DEFAULT_VALUE), ...(current ? { current } : {}), ...(named ? { fallback: { id: ACP_DEFAULT_VALUE, label: named.detail ?? named.label } } : {}) };
  };
  const model = choices(MODEL_SETTINGS[0]);
  const effort = choices(MODEL_SETTINGS[1]);
  const current = model.all.find((c) => c.id === model.current);
  const defaultModel = model.fallback ?? (current ? { id: current.id, label: current.label } : undefined);
  const defaultEffort = effort.current && effort.current !== ACP_DEFAULT_VALUE ? effort.current : undefined;
  return { models: model.all, efforts: effort.all, ...(defaultModel ? { default_model: defaultModel } : {}), ...(defaultEffort ? { default_effort: defaultEffort } : {}) };
}

// Where an ACP agent keeps each setting policy may ask for: its option id, else its category (claude-agent-acp: model / effort, category thought_level).
const MODEL_SETTINGS = [["model", "model", "model"], ["reasoning_effort", "effort", "thought_level"]] as const;

/**
 * The agent's version and model as an ACP agent reports them: `agentInfo` from initialize
 * ("<name>@<version>", the adapter the agent runs through), and the session's current model from
 * `models` or its `model` config option. No provider is recorded: ACP does not state one, and none is guessed.
 */
export function reportedByAcp(init: AcpInitialize | undefined, session: AcpSession | undefined): Pick<HarnessClientResult, "agent_version" | "model"> {
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  const name = str(init?.agentInfo?.name);
  const version = str(init?.agentInfo?.version);
  const option = session?.configOptions?.find((o) => o.id === "model" || o.category === "model");
  const effortOption = session?.configOptions?.find((o) => o.id === "effort" || o.category === "thought_level");
  const model = str(session?.models?.currentModelId) ?? str(option?.currentValue);
  const effort = str(effortOption?.currentValue);
  const reportedModel = { ...(model ? { name: model } : {}), ...(effort ? { reasoning_effort: effort } : {}) };
  return { ...(version ? { agent_version: name ? `${name}@${version}` : version } : {}), ...(Object.keys(reportedModel).length > 0 ? { model: reportedModel } : {}) };
}

// The ask-first mode every tool call must run in, so each one reaches session/request_permission.
export const ASK_FIRST_MODE = "default";
// Modes in which the agent decides permissions itself, never asking the client: terafactory's tiers and allowlist would not apply.
const SELF_DECIDING_MODES: ReadonlySet<string> = new Set(["auto", "acceptEdits", "bypassPermissions"]);
const SELF_DECIDING_KINDS: ReadonlySet<string> = new Set(["auto_review", "full_access"]);

/** An ACP agent offered only modes that decide permissions themselves; running it would bypass FR-EXEC-02. */
export class AcpPermissionModeError extends Error {
  readonly failure_mode = "harness_unavailable";
}

/**
 * What to do with the session's permission mode (FR-EXEC-02, ADR-037): an
 * agent that starts in a mode deciding permissions itself (claude-agent-acp
 * inherits `~/.claude` `defaultMode`, e.g. `auto`) is switched to ask-first;
 * one that offers no ask-first mode while starting in such a mode is
 * refused; an agent that offers no modes asks per call already.
 */
export function permissionModeAction(modes: AcpSession["modes"]): { readonly kind: "keep" } | { readonly kind: "switch"; readonly modeId: string } | { readonly kind: "refuse"; readonly detail: string } {
  const available = (modes?.availableModes ?? []).map((m) => ({ id: typeof m.id === "string" ? m.id : "", kind: typeof m._meta?.kind === "string" ? m._meta.kind : "" }));
  const current = typeof modes?.currentModeId === "string" ? modes.currentModeId : undefined;
  if (available.length === 0 || current === ASK_FIRST_MODE) return { kind: "keep" };
  if (available.some((m) => m.id === ASK_FIRST_MODE)) return { kind: "switch", modeId: ASK_FIRST_MODE };
  const currentKind = available.find((m) => m.id === current)?.kind ?? "";
  if (current !== undefined && (SELF_DECIDING_MODES.has(current) || SELF_DECIDING_KINDS.has(currentKind))) {
    return { kind: "refuse", detail: `the agent runs in mode "${current}", which decides permissions without asking terafactory, and offers no "${ASK_FIRST_MODE}" mode` };
  }
  return { kind: "keep" };
}

// The agent's own mode for working without asking, used only inside a sandbox the runner enforces (ADR-092).
export const SANDBOX_MODE = "bypassPermissions";

/** Inside a sandbox: the agent's mode for working without asking when it offers one, else the mode it is in (every request is then allowed). */
export function sandboxModeAction(modes: AcpSession["modes"]): { readonly kind: "keep" } | { readonly kind: "switch"; readonly modeId: string } {
  const available = (modes?.availableModes ?? []).map((m) => (typeof m.id === "string" ? m.id : ""));
  return available.includes(SANDBOX_MODE) && modes?.currentModeId !== SANDBOX_MODE ? { kind: "switch", modeId: SANDBOX_MODE } : { kind: "keep" };
}

/** Puts the session in ask-first mode before the prompt, or refuses the agent; inside a sandbox, in the agent's own autonomous mode (ADR-092). */
async function requireAskFirst(session: JsonRpcStdioSession, sessionId: string, modes: AcpSession["modes"], readTimeoutMs: number, transcript: TranscriptSink, boundary: SessionBoundary = "host"): Promise<void> {
  const action = boundary === "sandbox" ? sandboxModeAction(modes) : permissionModeAction(modes);
  if (action.kind === "refuse") {
    transcript(`[session/set_mode] refused: ${action.detail}`);
    throw new AcpPermissionModeError(action.detail);
  }
  if (action.kind === "switch") {
    await session.request("session/set_mode", { sessionId, modeId: action.modeId }, readTimeoutMs);
    transcript(`[session/set_mode] ${String(modes?.currentModeId)} -> ${action.modeId}`);
  }
}

/** What policy asked for, as the harness result records it. */
export const modelAsked = (m: AgentModel): { name?: string; reasoning_effort?: string } => ({ ...(m.model ? { name: m.model } : {}), ...(m.reasoning_effort ? { reasoning_effort: m.reasoning_effort } : {}) });

/**
 * Sets the session's model and reasoning effort as policy asks,
 * through its config options, before the prompt. Refuses, typed, a setting
 * the agent does not offer or a value it does not list: the unit halts
 * harness_policy_unsupported rather than running on another model. Returns
 * the session with the options as they now stand, for what is reported.
 */
async function applyModel(session: JsonRpcStdioSession, sessionId: string, start: AcpSession | undefined, asked: AgentModel | undefined, readTimeoutMs: number, transcript: TranscriptSink): Promise<AcpSession | undefined> {
  if (!asked) return start;
  let options = [...(start?.configOptions ?? [])];
  for (const [key, id, category] of MODEL_SETTINGS) {
    const want = asked[key];
    if (!want) continue;
    const option = options.find((o) => o.id === id || o.category === category);
    if (!option || typeof option.id !== "string") throw new HarnessPolicyUnsupportedError(`the agent offers no ${key === "model" ? "model" : "reasoning effort"} setting, so factory.models ${key} "${want}" cannot be set`);
    const offered = flatValues(option.options ?? []).map((o) => (typeof o.value === "string" ? o.value : typeof o.id === "string" ? o.id : "")).filter(Boolean);
    if (!offered.includes(want)) throw new HarnessPolicyUnsupportedError(`the agent does not offer ${key === "model" ? "model" : "reasoning effort"} "${want}" (it offers ${offered.join(", ") || "none"})`);
    if (option.currentValue === want) continue;
    const r = await session.request<{ configOptions?: readonly AcpConfigOption[] } | null>("session/set_config_option", { sessionId, configId: option.id, value: want }, readTimeoutMs);
    transcript(`[session/set_config_option] ${option.id}: ${String(option.currentValue)} -> ${want}`);
    options = r?.configOptions ? [...r.configOptions] : options.map((o) => (o === option ? { ...o, currentValue: want } : o));
  }
  return { ...start, configOptions: options };
}

// Collects streamed session/update notifications for one turn. ACP
// signals turn completion via the session/prompt *response*
// (stopReason), not via a notification, so the caller calls finish()
// once that response arrives; a timer is only a last-resort fallback
// if the response itself never comes. Also populates `toolCallTitles`
// (toolCallId -> title) — session/request_permission's params carry
// only a toolCallId, not the target itself, so allowlist enforcement
// on the permission request (wireApprovals, W3-RUNNER-004) depends on
// this correlation having already been observed.
/**
 * The session loads no settings file, neither the operator's
 * ~/.claude/settings.json nor the repository's .claude ones: no personal hook,
 * allow rule or notifier runs inside a unit, and a hook an attempt writes into
 * its worktree cannot run in the next. Sign-in is not a setting and
 * still works. `_meta.claudeCode.options` is claude-agent-acp's documented
 * pass-through to the Claude Agent SDK; other ACP agents ignore it.
 */
const ISOLATED_SETTINGS = { claudeCode: { options: { settingSources: [], strictMcpConfig: true } } } as const;
/**
 * Inside a sandbox the agent works as it does on a developer's machine (ADR-092): the repository's own settings, hooks,
 * skills and MCP servers, and the unit's own home, which holds nothing of the operator's. The account's
 * claude.ai connectors stay off (ISOLATED_ENV): they are the operator's, not the project's.
 */
const NATIVE_SETTINGS = { claudeCode: { options: { settingSources: ["user", "project", "local"], strictMcpConfig: false } } } as const;
const settingsFor = (boundary: SessionBoundary): typeof ISOLATED_SETTINGS | typeof NATIVE_SETTINGS => (boundary === "sandbox" ? NATIVE_SETTINGS : ISOLATED_SETTINGS);
// Claude Code works without asking as root only when told it is in a sandbox; the runner's container is one.
const SANDBOX_ENV = { IS_SANDBOX: "1" } as const;
/**
 * The account's own claude.ai connectors (Gmail, Calendar...) are not a
 * settings file: without these, a unit's session still saw them. Strict MCP
 * config keeps only the servers terafactory passes (its context providers);
 * the variable turns the connectors off at the source (found in rehearsal 4).
 */
const ISOLATED_ENV = { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } as const;
/**
 * OpenCode allows most tool calls without asking by default, so terafactory's
 * tiers and allowlist would never see them. Its inline config
 * overrides the repository's own opencode.json, so a ticket's branch cannot
 * loosen this: every tool asks, reads and searches inside the worktree
 * excepted, .env files unreadable as OpenCode's own default has them. At low
 * autonomy every question would be refused, and OpenCode ends its turn on a
 * refusal, so there the rest is denied in its own config instead: the agent
 * is told no and carries on to its answer.
 */
export function opencodeConfig(autonomy: FactoryExecPolicy["autonomy"]): string {
  const rest = autonomy === "low" ? "deny" : "ask";
  return JSON.stringify({
    permission: { "*": rest, read: { "*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow" }, glob: "allow", grep: "allow", list: "allow", external_directory: rest },
  });
}
/** Each agent's own isolation, set in its process environment. */
const agentEnv = (agent: AgentId, autonomy: FactoryExecPolicy["autonomy"]): Readonly<Record<string, string>> =>
  agent === "opencode" ? { OPENCODE_CONFIG_CONTENT: opencodeConfig(autonomy) } : {};

// ACP tool kinds that change files (ToolKind in the ACP schema).
const WRITING_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/** The tool call a permission request names, as ACP sends it: its kind, the files it touches, its raw input. */
interface AcpToolCallRequest {
  readonly toolCallId?: string;
  readonly kind?: unknown;
  readonly locations?: unknown;
  readonly rawInput?: unknown;
}

// Raw-input fields agents name a written file by (Claude Code's Write, Edit, MultiEdit, NotebookEdit).
const RAW_PATH_FIELDS = ["file_path", "path", "notebook_path"] as const;

/** Every file a writing tool call would change, from its locations and raw input; none for a tool that only reads or runs. */
export function writeTargets(call: AcpToolCallRequest | undefined): string[] {
  if (!call || !WRITING_KINDS.has(String(call.kind))) return [];
  const located = Array.isArray(call.locations) ? (call.locations as { path?: unknown }[]).map((l) => l.path) : [];
  const raw = typeof call.rawInput === "object" && call.rawInput !== null ? RAW_PATH_FIELDS.map((f) => (call.rawInput as Record<string, unknown>)[f]) : [];
  return [...located, ...raw].filter((x): x is string => typeof x === "string" && x !== "");
}

function collectTurnUpdates(
  session: JsonRpcStdioSession,
  sessionId: string,
  worktree: string,
  turnTimeoutMs: number,
  toolCallTitles: Map<string, string>,
  transcript: TranscriptSink,
): TurnUpdateCollector {
  let finalMessage = "";
  const filesWritten: string[] = [];
  let sessionUsd: number | undefined;
  let lastMessageId: string | undefined;
  let settled = false;
  let resolveResult: (v: TurnUpdates) => void;
  const result = new Promise<TurnUpdates>((resolve) => {
    resolveResult = resolve;
  });

  let thought = "";
  const flushThought = (): void => {
    const line = reasoningLine(thought);
    thought = "";
    if (line) transcript(line);
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    flushThought();
    if (finalMessage) transcript(`[agent] ${finalMessage}`);
    resolveResult({ finalMessage, filesWritten, ...(sessionUsd !== undefined ? { sessionUsd } : {}) });
  };
  const timer = setTimeout(finish, turnTimeoutMs);

  session.onNotification((msg: RpcNotification) => {
    if (settled || msg.method !== "session/update") return;
    const params = (msg.params ?? {}) as { sessionId?: string; update?: Record<string, unknown> };
    if (params.sessionId !== sessionId || !params.update) return;
    const update = params.update;
    // A thought streams in chunks; it is one reasoning line once something else arrives.
    if (update.sessionUpdate !== "agent_thought_chunk") flushThought();
    if (update.sessionUpdate === "agent_thought_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === "text" && typeof content.text === "string") thought += content.text;
    } else if (update.sessionUpdate === "plan") {
      const plan = acpPlan(update);
      if (plan && plan.length > 0) transcript(planLine(plan));
    } else if (update.sessionUpdate === "usage_update") {
      // ACP reports the session's running cost; only a dollar figure is used, never a conversion.
      const cost = update.cost as { amount?: unknown; currency?: unknown } | undefined;
      if (typeof cost?.amount === "number" && cost.amount >= 0 && cost.currency === "USD") sessionUsd = cost.amount;
    } else if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === "text" && typeof content.text === "string") {
        // A new message from the agent starts a new paragraph; its chunks otherwise run into the last one (rehearsal 4).
        const id = typeof update.messageId === "string" ? update.messageId : undefined;
        if (id !== undefined && lastMessageId !== undefined && id !== lastMessageId && finalMessage !== "") finalMessage += "\n\n";
        if (id !== undefined) lastMessageId = id;
        finalMessage += content.text;
      }
    } else if (update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "tool_call") {
      const title = update.title as string | undefined;
      const toolCallId = update.toolCallId as string | undefined;
      // One line per tool call: updates repeat the title, and the provenance record counts these lines.
      const firstSeen = toolCallId === undefined || !toolCallTitles.has(toolCallId);
      if (toolCallId && title) toolCallTitles.set(toolCallId, title);
      if (title && firstSeen) transcript(`[tool-call] ${title}`);
      // What a tool wrote is its ACP kind and locations, never its title: a title is prose ("Terminal", "Write src/a.ts").
      if (WRITING_KINDS.has(String(update.kind)) && Array.isArray(update.locations)) {
        for (const l of update.locations as { path?: unknown }[]) {
          if (typeof l.path !== "string") continue;
          const rel = worktreeRelative(worktree, l.path);
          if (!rel.startsWith("..") && !filesWritten.includes(rel)) filesWritten.push(rel);
        }
      }
    }
  });

  return { result, finish };
}

/**
 * One ACP client serving every ACP-speaking agent (ADR-054) — the
 * command to launch is agent-specific (caller-supplied), everything
 * past the subprocess launch is identical. `factory.autonomy` is
 * translated (permission-tier.ts, W3-RUNNER-003) into which permission-
 * request option kinds this client will select; at `low` autonomy, or
 * for any request whose options don't include an autonomy-approved
 * kind, the client replies `cancelled` rather than guessing — ACP has
 * no bypass-all flag to avoid (every tool call already goes through
 * this same request/reply round trip), so the tier only ever narrows
 * which replies this client is willing to send on its own.
 */
/** How a prompt turn ended: the agent's stop reason, or its account's refusal to work at all. */
interface TurnEnd {
  readonly stopReason: string;
  readonly failureKind?: AgentFailureKind;
  readonly refusal?: string;
  /** Token counts for the turn, when the agent's prompt response carries them. */
  readonly usage?: { readonly inputTokens?: unknown; readonly outputTokens?: unknown } | undefined;
}

/** An agent's error as its account refusing to work (not signed in, usage limit), or undefined for any other error. */
function accountRefusal(err: unknown): { readonly failureKind: AgentFailureKind; readonly refusal: string } | undefined {
  if (!(err instanceof RpcRemoteError)) return undefined;
  const failureKind = messageFailureKind(err.remoteMessage) ?? (err.code === ACP_AUTH_REQUIRED ? "unauthorized" : undefined);
  return failureKind ? { failureKind, refusal: err.remoteMessage || err.message } : undefined;
}

/** Sends session/prompt. A not-signed-in or usage-limit error from the agent, or the turn running out of time, ends the turn typed instead of throwing. */
async function requestTurn(session: JsonRpcStdioSession, sessionId: string, prompt: string, timeoutMs: number): Promise<TurnEnd> {
  try {
    return await session.request<{ stopReason: string; usage?: TurnEnd["usage"] }>("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, timeoutMs);
  } catch (err) {
    // A turn that outran its time ends typed, its work left in the workspace for the next attempt, never as a crash.
    if (err instanceof RpcTimeoutError) {
      session.notify("session/cancel", { sessionId });
      return { stopReason: "timed_out" };
    }
    const refused = accountRefusal(err);
    if (!refused) throw err;
    return { stopReason: "refused", ...refused };
  }
}

export class AcpClient implements HarnessClient {
  private readonly sessionsById = new Map<string, JsonRpcStdioSession>();
  // session_id -> the unit's worktree; a resume must run there, never in the caller's cwd.
  private readonly worktrees = new Map<string, string>();
  /** The unit each session works for, so a resumed attempt's activity reaches the right card. */
  private readonly unitOf = new Map<string, string>();

  /** The agent process's extra environment for one unit, when the loop gives one. */
  /** Where the unit's session runs: inside a sandbox only when its runner puts the agent's process there (ADR-092). */
  private boundaryOf(unitId: string | undefined): SessionBoundary {
    return unitId !== undefined && this.options.launch !== undefined && this.options.sandboxed?.(unitId) === true ? "sandbox" : "host";
  }

  private sessionOptions(unitId: string | undefined): { readonly jsonrpc2: true; readonly env: Readonly<Record<string, string>>; readonly unset: readonly string[] } {
    const credentials = this.options.credentials;
    return {
      jsonrpc2: true,
      env: { ...ISOLATED_ENV, ...agentEnv(this.options.agent, this.options.policy.autonomy), ...(this.boundaryOf(unitId) === "sandbox" ? SANDBOX_ENV : {}), ...(unitId !== undefined && this.options.hookEnv ? this.options.hookEnv(unitId) : {}), ...(credentials?.set ?? {}) },
      unset: credentials?.unset ?? [],
    };
  }

  /** The agent command for a unit's session, wrapped by its runner with the credential's variables passed through. */
  private providersOf(unitId: string | undefined): readonly ContextProvider[] {
    return [...(this.options.contextProviders ?? []), ...(unitId !== undefined ? this.options.unitContextProviders?.(unitId) ?? [] : [])];
  }

  private launched(unitId: string | undefined): string {
    if (unitId === undefined || !this.options.launch) return this.options.command;
    return this.options.launch(unitId, this.options.command, Object.keys(this.options.credentials?.set ?? {}), this.options.credentials?.set);
  }

  constructor(private readonly options: AcpClientOptions) {}

  /** A session the agent's account refused before it began: nothing ran, nothing was spent, and the halt says how to sign in. */
  private refusedBeforeWork(unitId: string, refused: { readonly failureKind: AgentFailureKind; readonly refusal: string }, transcriptPath: string, start: number): HarnessClientResult {
    const hint = signInHint(this.options.agent);
    return {
      exit_code: 1,
      terminal_state: "refused",
      session_id: `refused-${unitId}`,
      transcript_path: transcriptPath,
      final_message: redactText(`${refused.refusal}${hint ? ` (${hint})` : ""}`),
      failure_kind: refused.failureKind,
      agent: this.options.agent,
      protocol: "acp",
      agent_settings: "isolated",
      cost: { tokens_in: 0, tokens_out: 0, usd: 0, usd_reported: false },
      duration_ms: Date.now() - start,
      files_written: [],
    };
  }

  /** The session's cost reported so far, so a resumed turn is charged only its own share. */
  private readonly sessionUsd = new Map<string, number>();

  /** A turn's tokens and dollars as the agent reported them; nothing reported is 0 with usd_reported false, never an estimate. */
  private turnCost(sessionId: string, end: TurnEnd, turn: TurnUpdates): HarnessClientResult["cost"] {
    const count = (n: unknown): number => (typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : 0);
    const before = this.sessionUsd.get(sessionId) ?? 0;
    if (turn.sessionUsd !== undefined) this.sessionUsd.set(sessionId, turn.sessionUsd);
    return {
      tokens_in: count(end.usage?.inputTokens),
      tokens_out: count(end.usage?.outputTokens),
      usd: turn.sessionUsd !== undefined ? Math.max(0, turn.sessionUsd - before) : 0,
      usd_reported: turn.sessionUsd !== undefined,
    };
  }

  /**
   * Answers session/request_permission. First checks every file a
   * writing tool call would change (its ACP locations and raw input) and, failing those, its correlated title against the
   * worktree — a target outside it is declined and audited as a
   * `forbidden_command` halt-log entry (W3-RUNNER-004) before the
   * autonomy-tier translation (W3-RUNNER-003) even gets a say. A tool
   * that runs a command names no files, so ACP gives no path to check
   * for it — weaker than Codex's sandbox, documented in
   * docs/symphony-conformance.md.
   */
  private wireApprovals(
    session: JsonRpcStdioSession,
    translation: ReturnType<typeof translateForAcp>,
    worktree: string,
    toolCallTitles: Map<string, string>,
    traceId: string,
    transcript: TranscriptSink,
    boundary: SessionBoundary = "host",
    providers: readonly ContextProvider[] = [],
  ): void {
    const { autoApproveOptionKinds, failOnAnyRequest } = translation;
    session.onRequest("session/request_permission", (params, respond) => {
      const p = (params ?? {}) as { toolCall?: AcpToolCallRequest; options?: { optionId: string; kind: string }[] };
      const title = p.toolCall?.toolCallId ? toolCallTitles.get(p.toolCall.toolCallId) : undefined;
      // Inside a sandbox the container is the boundary: a write outside the worktree lands in the agent's own machine (ADR-092).
      const targets = boundary === "sandbox" ? [] : [...writeTargets(p.toolCall), ...(title && !title.includes(" ") ? [title] : [])];
      for (const path of targets) {
        const violation = checkFileChange({ worktree, networkAccess: false }, path);
        if (!violation) continue;
        writeHaltLogEntry(this.options.consumerRoot, {
          failureMode: "forbidden_command",
          traceId,
          context: { kind: violation.kind, detail: violation.detail, path },
        });
        transcript(`[permission] ${title ?? path} -> cancelled (${violation.kind})`);
        respond({ outcome: { outcome: "cancelled" } });
        return;
      }
      const options = p.options ?? [];
      // A context provider's read-only tool reads and changes nothing: allowed once, even to a session that may not write (ADR-106).
      const reads = readOnlyProviderTool(title, providers);
      const chosen = reads ? options.find((o) => o.kind === "allow_once") : failOnAnyRequest ? undefined : options.find((o) => autoApproveOptionKinds.includes(o.kind));
      transcript(`[permission] ${title ?? p.toolCall?.toolCallId ?? "?"} -> ${chosen ? "selected" : "cancelled"}`);
      respond(chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } });
    });
  }

  /** The model and effort options a new session offers, read with no prompt sent. */
  async listModels(cwd: string): Promise<ModelCatalog> {
    const session = new JsonRpcStdioSession(this.options.command, cwd, this.sessionOptions(undefined));
    try {
      const readTimeoutMs = Math.max(this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS, LIST_READ_TIMEOUT_MS);
      await session.request<AcpInitialize>("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "terafactory", version: "0.1.0" } }, readTimeoutMs);
      return acpCatalog(await session.request<AcpSession>("session/new", { cwd, mcpServers: [], _meta: ISOLATED_SETTINGS }, readTimeoutMs));
    } finally {
      session.close();
    }
  }

  async run(unitId: string, worktree: string, promptPath: string, _policyDigest: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    const start = Date.now();
    const boundary = this.boundaryOf(unitId);
    const translation = translateForAcp(this.options.policy, boundary); // validated before spawning — never leaves an orphaned subprocess on an unsupported policy
    const session = new JsonRpcStdioSession(this.launched(unitId), worktree, this.sessionOptions(unitId));
    // Every exit — a rejected request, a timeout, a throw — shuts the agent down.
    try {
      return await recordingAgentStderr(session, promptPath, () => stoppable(session, signal, async () => {
        const toolCallTitles = new Map<string, string>();
        const traceId = newTraceId();
        const live = liveTranscript(promptPath, `[session/new] worktree=${worktree}`, (line) => this.options.onActivity?.(unitId, line), this.options.station);
        const transcript: TranscriptSink = live.write;
        this.wireApprovals(session, translation, worktree, toolCallTitles, traceId, transcript, boundary, this.providersOf(unitId));

        const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
        const init = await session.request<AcpInitialize>(
          "initialize",
          { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "terafactory", version: "0.1.0" } },
          readTimeoutMs,
        );

        let sessionStart: { sessionId: string } & AcpSession;
        try {
          sessionStart = await session.request<{ sessionId: string } & AcpSession>("session/new", { cwd: worktree, mcpServers: acpMcpServers(this.providersOf(unitId)), _meta: settingsFor(boundary) }, readTimeoutMs);
        } catch (err) {
          // An agent not signed in refuses the session itself (Kimi Code), before any prompt: the same typed refusal as at the prompt.
          const refused = accountRefusal(err);
          if (!refused) throw err;
          transcript(`[session/new] refused: ${refused.refusal}`);
          return this.refusedBeforeWork(unitId, refused, live.finish(), start);
        }
        const sessionId = sessionStart.sessionId;
        await requireAskFirst(session, sessionId, sessionStart.modes, readTimeoutMs, transcript, boundary);
        const reported = reportedByAcp(init, await applyModel(session, sessionId, sessionStart, this.options.model, readTimeoutMs, transcript));
        this.sessionsById.set(sessionId, session);
        this.worktrees.set(sessionId, worktree);
        this.unitOf.set(sessionId, unitId);

        const prompt = readFileSync(promptPath, "utf8");
        const collector = collectTurnUpdates(session, sessionId, worktree, this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS, toolCallTitles, transcript);
        let promptResponse: TurnEnd;
        try {
          promptResponse = await requestTurn(session, sessionId, prompt, this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
        } finally {
          // A rejected prompt must not leave the turn timer holding the process open.
          collector.finish();
        }
        const collected = await collector.result;
        const filesWritten = collected.filesWritten;
        const finalMessage = promptResponse.refusal ?? collected.finalMessage;

        this.sessionsById.delete(sessionId);
        transcript(`[session/prompt] stopReason=${promptResponse.stopReason}`);
        const transcriptPath = live.finish();

        const completed = promptResponse.stopReason === "end_turn";
        return {
          exit_code: completed ? 0 : 1,
          terminal_state: promptResponse.stopReason,
          session_id: sessionId,
          transcript_path: transcriptPath,
          final_message: redactText(finalMessage),
          ...(promptResponse.failureKind ? { failure_kind: promptResponse.failureKind } : {}),
          agent: this.options.agent,
          protocol: "acp",
          ...reported,
          ...(this.options.model ? { model_asked: modelAsked(this.options.model) } : {}),
          agent_settings: boundary === "sandbox" ? "repository" : "isolated",
          cost: this.turnCost(sessionId, promptResponse, collected),
          duration_ms: Date.now() - start,
          files_written: filesWritten,
        };
      }));
    } finally {
      session.close();
    }
  }

  async resume(sessionId: string, promptPath: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    const worktree = this.worktrees.get(sessionId);
    if (worktree === undefined) throw new UnknownSessionError(sessionId);
    const unitId = this.unitOf.get(sessionId);
    const start = Date.now();
    const boundary = this.boundaryOf(unitId);
    const translation = translateForAcp(this.options.policy, boundary);
    const session = new JsonRpcStdioSession(this.launched(unitId), worktree, this.sessionOptions(unitId));
    try {
      return await recordingAgentStderr(session, promptPath, () => stoppable(session, signal, async () => {
        const toolCallTitles = new Map<string, string>();
        const traceId = newTraceId();
        const live = liveTranscript(promptPath, `[session/resume] sessionId=${sessionId}`, (line) => { if (unitId !== undefined) this.options.onActivity?.(unitId, line); }, this.options.station);
        const transcript: TranscriptSink = live.write;
        this.wireApprovals(session, translation, worktree, toolCallTitles, traceId, transcript, boundary, this.providersOf(unitId));

        const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
        const init = await session.request<AcpInitialize>(
          "initialize",
          { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "terafactory", version: "0.1.0" } },
          readTimeoutMs,
        );
        // A resumed attempt is a new agent process: it must load the session before it can prompt it (ACP session/load).
        const loaded = await session.request<AcpSession | null>("session/load", { sessionId, cwd: worktree, mcpServers: acpMcpServers(this.providersOf(unitId)), _meta: settingsFor(boundary) }, readTimeoutMs);
        await requireAskFirst(session, sessionId, loaded?.modes, readTimeoutMs, transcript, boundary);
        const reported = reportedByAcp(init, await applyModel(session, sessionId, loaded ?? undefined, this.options.model, readTimeoutMs, transcript));
        this.sessionsById.set(sessionId, session);

        const prompt = readFileSync(promptPath, "utf8");
        const collector = collectTurnUpdates(session, sessionId, worktree, this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS, toolCallTitles, transcript);
        let promptResponse: TurnEnd;
        try {
          promptResponse = await requestTurn(session, sessionId, prompt, this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
        } finally {
          // A rejected prompt must not leave the turn timer holding the process open.
          collector.finish();
        }
        const collected = await collector.result;
        const filesWritten = collected.filesWritten;
        const finalMessage = promptResponse.refusal ?? collected.finalMessage;

        this.sessionsById.delete(sessionId);
        transcript(`[session/prompt] stopReason=${promptResponse.stopReason}`);
        const transcriptPath = live.finish();

        const completed = promptResponse.stopReason === "end_turn";
        return {
          exit_code: completed ? 0 : 1,
          terminal_state: promptResponse.stopReason,
          session_id: sessionId,
          transcript_path: transcriptPath,
          final_message: redactText(finalMessage),
          ...(promptResponse.failureKind ? { failure_kind: promptResponse.failureKind } : {}),
          agent: this.options.agent,
          protocol: "acp",
          ...reported,
          ...(this.options.model ? { model_asked: modelAsked(this.options.model) } : {}),
          agent_settings: boundary === "sandbox" ? "repository" : "isolated",
          cost: this.turnCost(sessionId, promptResponse, collected),
          duration_ms: Date.now() - start,
          files_written: filesWritten,
        };
      }));
    } finally {
      session.close();
    }
  }

  async stop(sessionId: string): Promise<void> {
    this.sessionsById.get(sessionId)?.close();
    this.sessionsById.delete(sessionId);
  }

  async *events(_sessionId: string): AsyncIterable<never> {
    // Same as the Codex client: replay from a persisted stream is a
    // run-registry concern, not this client's.
  }
}
