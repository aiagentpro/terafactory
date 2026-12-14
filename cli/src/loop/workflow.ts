// WORKFLOW.md discovery, front-matter parsing, and strict prompt-template
// rendering (W3-CORE-002, FR-LOOP-02). Design: docs/design.md §3, §11.1;
// normative source: openai/symphony SPEC.md §5 (Workflow Specification),
// §5.4 (Prompt Template Contract), §6.2 (Dynamic Reload Semantics).
//
// Implementation-defined choice (docs/symphony-conformance.md): the spec
// requires "Liquid-compatible semantics" without mandating the Liquid
// engine itself. This module implements the minimal subset the spec
// actually requires — `{{ path.to.value }}` interpolation and a
// `{{ value | filter }}` / `{{ value | filter: "arg" }}` pipeline — rather
// than vendoring a full Liquid implementation, so every failure mode
// (unknown variable, unknown filter) is exactly and only what §5.4 demands.

import { readFileSync, existsSync, statSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { STANDARD_WORK } from "./standard-work.ts";

export interface BlockerRef {
  readonly id: string | null;
  readonly identifier: string | null;
  readonly state: string | null;
  /** The tracker counts it finished by its status category, whatever the status is named (ADR-097). */
  readonly done?: boolean;
}

// Normalized tracker work item (Symphony SPEC.md §4.1.1).
export interface Issue {
  readonly id: string;
  readonly native_ref: Record<string, unknown> | null;
  readonly identifier: string;
  readonly title: string;
  readonly description: string | null;
  readonly priority: number | null;
  readonly state: string;
  readonly branch_name: string | null;
  readonly url: string | null;
  readonly assignee_id: string | null;
  readonly labels: readonly string[];
  readonly blocked_by: readonly BlockerRef[];
  readonly dispatchable: boolean;
  readonly created_at: string | null;
  readonly updated_at: string | null;
  /**
   * terafactory extension: who asked for the ticket and who else is assigned
   * it, as the tracker names them; undefined when the tracker does not say
   * (kanban.md), so intake keeps what it recorded (W7-AUTH-005).
   */
  readonly relationship?: { readonly requester: string | null; readonly assignees: readonly string[] };
}

export interface WorkflowFrontMatter {
  readonly tracker?: Record<string, unknown>;
  readonly polling?: Record<string, unknown>;
  readonly workspace?: Record<string, unknown>;
  readonly hooks?: Record<string, unknown>;
  readonly agent?: Record<string, unknown>;
  readonly codex?: Record<string, unknown>;
  // Extensions (ADR-054's `agent.protocol`/`agent.command`, etc.) and any
  // other top-level key are preserved verbatim (SPEC.md §5.3: "Unknown
  // keys SHOULD be ignored for forward compatibility" by consumers that
  // don't understand them — never dropped by the parser).
  readonly [key: string]: unknown;
}

export interface WorkflowDefinition {
  readonly config: WorkflowFrontMatter;
  readonly promptTemplate: string;
}

// Error classes exactly as enumerated in SPEC.md §5.5.
export class MissingWorkflowFileError extends Error {
  readonly code = "missing_workflow_file";
  constructor(path: string) {
    super(`WORKFLOW.md not found at ${path}`);
    this.name = "MissingWorkflowFileError";
  }
}
export class WorkflowParseError extends Error {
  readonly code = "workflow_parse_error";
  override readonly cause?: unknown;
  constructor(path: string, cause: unknown) {
    super(`WORKFLOW.md at ${path} could not be parsed: ${String(cause)}`);
    this.name = "WorkflowParseError";
    this.cause = cause;
  }
}
export class WorkflowFrontMatterNotAMapError extends Error {
  readonly code = "workflow_front_matter_not_a_map";
  constructor(path: string) {
    super(`WORKFLOW.md front matter at ${path} did not decode to a map`);
    this.name = "WorkflowFrontMatterNotAMapError";
  }
}
export class TemplateParseError extends Error {
  readonly code = "template_parse_error";
  constructor(detail: string) {
    super(`prompt template parse error: ${detail}`);
    this.name = "TemplateParseError";
  }
}
export class TemplateRenderError extends Error {
  readonly code = "template_render_error";
  constructor(detail: string) {
    super(`prompt template render error: ${detail}`);
    this.name = "TemplateRenderError";
  }
}

const FRONT_MATTER_DELIMITER = /^---\s*$/;

/** SPEC.md §5.1/§5.2 — load and parse WORKFLOW.md at `path`. */
export function loadWorkflow(path: string): WorkflowDefinition {
  if (!existsSync(path)) {
    throw new MissingWorkflowFileError(path);
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (cause) {
    throw new WorkflowParseError(path, cause);
  }

  const lines = raw.split(/\r?\n/);
  if (lines.length === 0 || !FRONT_MATTER_DELIMITER.test(lines[0] ?? "")) {
    // No front matter: entire file is the prompt body, config is {} (§5.2).
    return { config: {}, promptTemplate: raw.trim() };
  }

  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (FRONT_MATTER_DELIMITER.test(lines[i] ?? "")) {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    throw new WorkflowParseError(path, "opening --- has no matching closing ---");
  }

  const frontMatterYaml = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");

  let parsed: unknown;
  try {
    parsed = frontMatterYaml.trim() === "" ? {} : parseYaml(frontMatterYaml);
  } catch (cause) {
    throw new WorkflowParseError(path, cause);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new WorkflowFrontMatterNotAMapError(path);
  }

  return { config: parsed as WorkflowFrontMatter, promptTemplate: body.trim() };
}

// The standard work's first line: a body that opens with it is a copy an earlier `terafactory init` wrote.
const STANDARD_WORK_OPENING = STANDARD_WORK.split("\n")[0]!;

/** Whether a WORKFLOW.md body is a copy of the standard work, of any version, rather than what is particular to the repository. */
export function isStandardWorkCopy(body: string): boolean {
  return body.startsWith(STANDARD_WORK_OPENING);
}

/** Where a WORKFLOW.md body takes terafactory's current standard work. */
export const STANDARD_WORK_TOKEN = /\{\{\s*standard_work\s*\}\}/g;

/**
 * The prompt template an attempt renders. The body is the prompt (SPEC.md
 * §5.4); `{{ standard_work }}` in it stands for the standard work terafactory
 * ships now, so a repository that adds its own text keeps following the
 * current version. An empty body is the standard work alone; a body
 * that is a copy of an earlier version is used as it is, and `terafactory
 * doctor` flags it.
 */
export function effectivePromptTemplate(def: WorkflowDefinition): string {
  if (def.promptTemplate === "") return STANDARD_WORK;
  return def.promptTemplate.replace(STANDARD_WORK_TOKEN, () => STANDARD_WORK.trim());
}

// ─── Strict template rendering (SPEC.md §5.4) ──────────────────────────────

export interface TemplateVars {
  readonly issue: Issue;
  readonly attempt: number | null;
}

type Filter = (value: unknown, arg: string | undefined) => unknown;

const FILTERS: Record<string, Filter> = {
  upcase: (v) => String(v).toUpperCase(),
  downcase: (v) => String(v).toLowerCase(),
  default: (v, arg) => (v === null || v === undefined || v === "" ? (arg ?? "") : v),
  join: (v, arg) => (Array.isArray(v) ? v.join(arg ?? ", ") : v),
};

const TAG_PATTERN = /\{\{\s*([^}]*?)\s*\}\}/g;

function resolvePath(root: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".");
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      throw new TemplateRenderError(`unknown variable "${path}" (failed at segment "${segment}")`);
    }
    if (!(segment in (current as Record<string, unknown>))) {
      throw new TemplateRenderError(`unknown variable "${path}" (no field "${segment}")`);
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Renders `template` against `vars`. Throws TemplateParseError for a
 * malformed tag, TemplateRenderError for an unknown variable or filter —
 * exactly the two failure classes SPEC.md §5.4 requires. Never returns a
 * partially-rendered or silently-blanked template.
 */
export function renderPrompt(template: string, vars: TemplateVars): string {
  const varsRecord = vars as unknown as Record<string, unknown>;
  return template.replace(TAG_PATTERN, (_match, expr: string) => {
    const parts = expr.split("|").map((p) => p.trim());
    const pathExpr = parts[0];
    if (!pathExpr || !/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(pathExpr)) {
      throw new TemplateParseError(`invalid variable expression "${pathExpr ?? ""}"`);
    }
    let value = resolvePath(varsRecord, pathExpr);
    for (const filterExpr of parts.slice(1)) {
      const [nameRaw, argRaw] = filterExpr.split(":").map((s) => s.trim());
      const name = nameRaw ?? "";
      const filter = FILTERS[name];
      if (!filter) {
        throw new TemplateRenderError(`unknown filter "${name}"`);
      }
      const arg = argRaw?.replace(/^["']|["']$/g, "");
      value = filter(value, arg);
    }
    return value === null || value === undefined ? "" : String(value);
  });
}

// ─── Dynamic reload (SPEC.md §6.2) ─────────────────────────────────────────
//
// Implementation-defined choice (docs/symphony-conformance.md): mtime-based
// polling rather than `fs.watch`. §6.2 itself anticipates this — "also
// re-validate/reload defensively... in case filesystem watch events are
// missed" — because native watch APIs are unreliable across platforms and
// filesystems (missed events on overlay/network filesystems, no event for
// some atomic-rename patterns, double-fires on others). Polling mtime is
// simpler, portable, and exactly the defensive behavior the spec names.

const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface WorkflowWatcher {
  readonly current: WorkflowDefinition;
  /** Synchronously checks for a change right now; returns true if `current` was reloaded. Never throws — an invalid reload calls onError and keeps the last known good definition (§6.2). */
  checkNow(): boolean;
  close(): void;
}

export function watchWorkflow(
  path: string,
  onError: (error: Error) => void,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
): WorkflowWatcher {
  const state: { current: WorkflowDefinition; lastCheckedMtimeMs: number } = {
    current: loadWorkflow(path),
    lastCheckedMtimeMs: statSync(path).mtimeMs,
  };

  function checkNow(): boolean {
    let stat;
    try {
      stat = statSync(path);
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
    // Only re-attempt when the file changed since the last check (good or
    // bad) — a still-broken file is reported once, not spammed every tick.
    if (stat.mtimeMs === state.lastCheckedMtimeMs) return false;
    state.lastCheckedMtimeMs = stat.mtimeMs;
    try {
      state.current = loadWorkflow(path);
      return true;
    } catch (err) {
      // `current` is untouched: the last known good definition keeps
      // serving (§6.2: "keep operating with the last known good
      // effective configuration").
      onError(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  }

  const interval = setInterval(checkNow, pollIntervalMs);
  interval.unref?.();

  return {
    get current(): WorkflowDefinition {
      return state.current;
    },
    checkNow,
    close(): void {
      clearInterval(interval);
    },
  };
}
