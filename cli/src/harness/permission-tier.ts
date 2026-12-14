// Permission-tier translation (W3-RUNNER-003, FR-EXEC-02, ADR-092).
// Design: docs/design.md §11.1. On the host (no sandbox) `factory.autonomy`
// (low|medium|high) is translated into each agent protocol's own
// restriction mechanism; a policy limit that mechanism cannot express is a
// typed HALT (harness_policy_unsupported, factory/guardrails.md §3), never
// a silent widening, and no bypass-all mode is ever selected (ADR-037).
// Inside a sandbox the runner enforces, the sandbox and its egress proxy
// are the boundary and the agent runs its own autonomous mode (ADR-092):
// assertNeverBypassAll allows that only for a session in a sandbox.

/** Where a session's agent process runs: on this host under the tiers, or inside a sandbox the runner enforces (ADR-092). */
export type SessionBoundary = "host" | "sandbox";

export type AutonomyTier = "low" | "medium" | "high";

export class HarnessPolicyUnsupportedError extends Error {
  readonly code = "harness_policy_unsupported";
  // The HALT it raises (factory/guardrails.md §3): the loop reads failure_mode.
  readonly failure_mode = "harness_policy_unsupported";
  constructor(detail: string) {
    super(detail);
    this.name = "HarnessPolicyUnsupportedError";
  }
}

export interface FactoryExecPolicy {
  readonly autonomy: AutonomyTier;
  /** factory.allowed_commands — neither protocol below has a command-allowlist mechanism. */
  readonly allowedCommands: readonly string[];
}

function assertCommandAllowlistNotRequested(policy: FactoryExecPolicy, protocolName: string, boundary: SessionBoundary = "host"): void {
  if (policy.allowedCommands.length > 0 && boundary === "sandbox") {
    // In a sandbox the container is the boundary (ADR-092): a list no agent protocol can express is noted, never a stop (ADR-097).
    process.stderr.write(`${JSON.stringify({ event: "policy.allowed_commands_not_applied", protocol: protocolName, detail: "the sandbox is the boundary; factory.allowed_commands applies to sessions on the host" })}\n`);
    return;
  }
  if (policy.allowedCommands.length > 0) {
    throw new HarnessPolicyUnsupportedError(
      `${protocolName} has no command-allowlist mechanism (only path/network); factory.allowed_commands cannot be expressed`,
    );
  }
}

// ─── Codex app-server (design.md §16.9, SPEC.md §5.3.6) ────────────────────

export type CodexSandboxPolicy =
  | { readonly type: "readOnly" }
  | {
      readonly type: "workspaceWrite";
      readonly writableRoots: readonly string[];
      readonly networkAccess: boolean;
      // Codex otherwise lets every session write anywhere under $TMPDIR and /tmp, where a project may live too.
      readonly excludeTmpdirEnvVar?: boolean;
      readonly excludeSlashTmp?: boolean;
    }
  // The environment is the sandbox (ADR-092): only for a session the runner put in one.
  | { readonly type: "externalSandbox"; readonly networkAccess: "restricted" | "enabled" };

// Codex 0.154's AskForApproval accepts "untrusted" | "on-request" | "never"; "never" only inside a sandbox (ADR-092).
export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";

export interface CodexTranslation {
  readonly sandboxPolicy: CodexSandboxPolicy;
  readonly approvalPolicy: CodexApprovalPolicy;
}

// Bypass-all-shaped sandbox types Codex's own schema exposes: on the host no tier may select either (ADR-037).
const CODEX_BYPASS_ALL_TYPES: ReadonlySet<string> = new Set(["dangerFullAccess", "externalSandbox"]);
// Inside a sandbox the runner enforces, Codex is told the environment is the sandbox (ADR-092); full access to the machine it is on is never asked.
const CODEX_SANDBOXED_TYPES: ReadonlySet<string> = new Set(["externalSandbox"]);

export function assertNeverBypassAll(sandboxPolicy: CodexSandboxPolicy, boundary: SessionBoundary = "host"): void {
  if (boundary === "sandbox" && CODEX_SANDBOXED_TYPES.has(sandboxPolicy.type)) return;
  if (CODEX_BYPASS_ALL_TYPES.has(sandboxPolicy.type)) {
    throw new Error(`FR-EXEC-02 violation: sandbox policy type "${sandboxPolicy.type}" is a bypass-all mode and must never be selected ${boundary === "host" ? "on the host" : "even in a sandbox"}`);
  }
}

/**
 * Implementation-defined (docs/symphony-conformance.md): SPEC.md §5.3.6
 * says approval_policy/sandbox values are Codex-version-specific. Checked
 * against `codex app-server generate-json-schema` for codex-cli 0.154.0
 * (tests/fixtures/codex-app-server/, validated in the client's tests):
 * only `readOnly` or `workspaceWrite` sandboxes (never the bypass-all-
 * shaped `dangerFullAccess`/`externalSandbox`), and `untrusted` or
 * `on-request` approvals (never `never`). medium and high differ by
 * network access; every approval request still goes through the
 * worktree/network allowlist before the tier is consulted.
 */
export function translateForCodex(policy: FactoryExecPolicy, worktree: string, scratch?: string, boundary: SessionBoundary = "host"): CodexTranslation {
  assertCommandAllowlistNotRequested(policy, "the Codex app-server sandbox policy", boundary);
  // In a sandbox the runner enforces, the container is the boundary: Codex works without asking, with the network the proxy allows (ADR-092).
  if (boundary === "sandbox") {
    const sandboxed: CodexTranslation = { sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" }, approvalPolicy: "never" };
    assertNeverBypassAll(sandboxed.sandboxPolicy, boundary);
    return sandboxed;
  }

  // On the host: the worktree and the session's own temporary directory, nothing else. In a container, the container is the boundary.
  const roots = scratch === undefined ? [worktree] : [worktree, scratch];
  const tmp = scratch === undefined ? {} : { excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  let translation: CodexTranslation;
  switch (policy.autonomy) {
    case "low":
      translation = { sandboxPolicy: { type: "readOnly" }, approvalPolicy: "untrusted" };
      break;
    case "medium":
      translation = {
        sandboxPolicy: { type: "workspaceWrite", writableRoots: roots, networkAccess: false, ...tmp },
        approvalPolicy: "on-request",
      };
      break;
    case "high":
      translation = {
        sandboxPolicy: { type: "workspaceWrite", writableRoots: roots, networkAccess: true, ...tmp },
        approvalPolicy: "on-request",
      };
      break;
  }
  assertNeverBypassAll(translation.sandboxPolicy);
  return translation;
}

// ─── ACP (agentclientprotocol.com, verification spike §2a) ─────────────────
//
// ACP has no session-wide declared sandbox policy in the spec surface
// this implementation targets — in its ask-first mode every tool call goes
// through session/request_permission individually. An agent may start in
// a mode that decides permissions itself (claude-agent-acp inherits the
// user's defaultMode); acp-client.ts switches it to ask-first or refuses it
//. The autonomy tier then controls how liberally this client
// answers those requests.

export interface AcpTranslation {
  /** Option `kind`s this client will auto-select when offered (first match wins). */
  readonly autoApproveOptionKinds: readonly string[];
  /** low autonomy: any permission request at all is outside the granted tier — HALT rather than guess. */
  readonly failOnAnyRequest: boolean;
}

// What a session in a sandbox selects when the agent still asks: allowing for the session first (ADR-092).
const SANDBOX_APPROVE_KINDS: readonly string[] = ["allow_always", "allow_once"];

export function translateForAcp(policy: FactoryExecPolicy, boundary: SessionBoundary = "host"): AcpTranslation {
  assertCommandAllowlistNotRequested(policy, "ACP's per-call permission model", boundary);
  if (boundary === "sandbox") return { autoApproveOptionKinds: SANDBOX_APPROVE_KINDS, failOnAnyRequest: false };

  switch (policy.autonomy) {
    case "low":
      return { autoApproveOptionKinds: [], failOnAnyRequest: true };
    case "medium":
      return { autoApproveOptionKinds: ["allow_once"], failOnAnyRequest: false };
    case "high":
      return { autoApproveOptionKinds: ["allow_once", "allow_always"], failOnAnyRequest: false };
  }
}
