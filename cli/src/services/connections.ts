// Connections from the floor: which tracker and git host the
// factory uses, their settings and credentials, and a live test. Secrets go
// only to the git-ignored .env (principle B) and are never sent back — the
// page sees only whether each is set. Non-secret settings go to
// agentic.config.yaml and WORKFLOW.md and are committed as a policy change
// on its own branch bound for the default branch, because the certifier and the loop read policy from there.

import { recordManagedFile } from "./settings-history.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

import { callAdapter, AdapterError, platformGithubAppInUse, type AdapterCategory } from "../adapters/loader.ts";
import { GIT_HOST_ENV_REQS, TRACKER_ENV_REQS, type EnvVarReq } from "../config/adapter-env.ts";
import { loadDotEnv } from "../config/dotenv.ts";
import { ignoreEnvFile, removeEnvVar, setEnvVar } from "../config/env-file.ts";
import { deleteYamlPath, setYamlValue, YamlEditError } from "../config/yaml-edit.ts";
import { needsFactoryAccount } from "./backlog.ts";
import { commitPolicy, ConfigCommitError, defaultBase, type ConfigChangeActor } from "./config-commit.ts";
import { configPathFor, settingsManaged, managedFilePath } from "../config/managed-settings.ts";
import { registerSecretValues, redactText } from "../harness/redaction.ts";
import { sealingScoped, writeSealedEnv } from "../secrets/credential-store.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import { ghWhoAmI, githubSignIn, savedToken, type GithubSignIn, type WhoAmI } from "./github-sign-in.ts";

export type ConnectionCategory = "tracker" | "git_host";

/** What the page can choose; each has an adapter on disk with the list_available/assign or pr operations it needs. */
export const CONNECTION_OPTIONS: Readonly<Record<ConnectionCategory, readonly string[]>> = {
  tracker: ["none", "jira", "linear", "github"],
  git_host: ["none", "github"],
};

const ENV_REQS: Readonly<Record<ConnectionCategory, typeof TRACKER_ENV_REQS>> = { tracker: TRACKER_ENV_REQS, git_host: GIT_HOST_ENV_REQS };
// One adapter round trip for a connection test; a slow tracker must not hang the page.
const TEST_TIMEOUT_MS = 20_000;
const TRACKER_KEY = /^[A-Z][A-Z0-9_]*$/;

export interface EnvStatus {
  readonly name: string;
  readonly hint: string;
  readonly secret: boolean;
  readonly optional: boolean;
  readonly set: boolean;
  /** Where to get the value and the least it may do. */
  readonly url?: string;
  readonly permissions?: string;
  /** The value, only for settings that are not secret. */
  readonly value?: string;
}

export interface ConnectionView {
  readonly category: ConnectionCategory;
  readonly impl: string;
  readonly settings: Readonly<Record<string, string | readonly string[]>>;
  readonly env: readonly EnvStatus[];
  /** Every required variable is set. */
  readonly ready: boolean;
}

export interface ConnectionsView {
  readonly options: typeof CONNECTION_OPTIONS;
  readonly connections: readonly ConnectionView[];
  /** With GitHub as the git host or tracker: which sign-in terafactory works as, and whether GitHub accepts it (ADR-066 D6). */
  readonly github?: GithubSignIn;
  readonly env_for: Readonly<Record<ConnectionCategory, Readonly<Record<string, readonly Omit<EnvStatus, "set" | "value">[]>>>>;
  /** On the managed platform: secrets are kept encrypted per organization, not in the project's .env. */
  readonly managed?: boolean;
}

export interface ConnectionInput {
  readonly category: ConnectionCategory;
  readonly impl: string;
  /** Tracker only: tracker_key, assignee, active_states, backlog_states. */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Variable name → value; only the names the chosen adapter reads are accepted. */
  readonly env?: Readonly<Record<string, string>>;
}

export class ConnectionError extends Error {
  constructor(message: string, readonly failure_mode: "connections.invalid" | "connections.write_failed") {
    super(message);
    this.name = "ConnectionError";
  }
}

function effectiveEnv(consumerRoot: string): Record<string, string | undefined> {
  return { ...loadDotEnv(consumerRoot, process.env["TERA_TARGET_ENV"]), ...process.env };
}

// A variable the table marks non-secret (a URL, an account email) is shown as set; the redaction registry holds every .env value, so it is not applied here.
function envStatus(reqs: readonly EnvVarReq[], env: Record<string, string | undefined>): EnvStatus[] {
  return reqs.map((r) => {
    const value = env[r.var] ?? "";
    return { name: r.var, hint: r.hint, secret: r.secret === true, optional: r.optional === true, set: value !== "", ...(r.url ? { url: r.url } : {}), ...(r.permissions ? { permissions: r.permissions } : {}), ...(r.secret !== true && value !== "" ? { value } : {}) };
  });
}

function workflowTracker(consumerRoot: string): Record<string, unknown> {
  const path = managedFilePath(consumerRoot, "WORKFLOW.md");
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  const m = /^---\s*\n([\s\S]*?)\n---\s*(\n|$)/.exec(text);
  const doc = m ? (parseDocument(m[1]!).toJS() as { tracker?: Record<string, unknown> } | null) : null;
  return doc?.tracker ?? {};
}

const PLATFORM_APP_VARS: ReadonlySet<string> = new Set(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]);

/** The current tracker and git-host connections as the page shows them; secret values are never included. */
export function describeConnections(consumerRoot: string, config: LoadedConfig, deps: { readonly githubSignIn?: () => GithubSignIn; readonly platformApp?: boolean } = {}): ConnectionsView {
  const env = effectiveEnv(consumerRoot);
  // The platform's registered App holds its ID and key itself; a project that set its own would stop using it, so they are not asked for.
  const platformApp = deps.platformApp ?? platformGithubAppInUse(env);
  const notPlatformOwned = (e: EnvStatus): boolean => !(platformApp && PLATFORM_APP_VARS.has(e.name));
  const wf = workflowTracker(consumerRoot);
  // The person's own GitHub sign-in is used when it works; no token is asked for then (ADR-066 D6).
  const onGithub = config.project.git_host === "github" || config.project.tracker === "github";
  const github = onGithub ? (deps.githubSignIn ?? (() => githubSignIn(consumerRoot)))() : undefined;
  const byOwnSignIn = github?.ok === true && github.source !== "saved";
  const needsNoToken = (e: EnvStatus): EnvStatus => (byOwnSignIn && e.name === "GH_TOKEN" && !e.set ? { ...e, optional: true, hint: `Not needed: ${github!.detail}` } : e);
  const trackerEnv = envStatus(TRACKER_ENV_REQS[config.project.tracker] ?? [], env).filter(notPlatformOwned).map(needsNoToken);
  const gitEnv = envStatus(GIT_HOST_ENV_REQS[config.project.git_host] ?? [], env).filter(notPlatformOwned).map(needsNoToken);
  const list = (v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const describeOptions = (map: typeof TRACKER_ENV_REQS, impls: readonly string[]) =>
    Object.fromEntries(impls.map((impl) => [impl, (map[impl] ?? []).map((r) => ({ name: r.var, hint: r.hint, secret: r.secret === true, optional: r.optional === true, ...(r.url ? { url: r.url } : {}), ...(r.permissions ? { permissions: r.permissions } : {}) }))]));
  return {
    options: CONNECTION_OPTIONS,
    connections: [
      {
        category: "tracker", impl: config.project.tracker, env: trackerEnv, ready: trackerEnv.every((e) => e.optional || e.set),
        settings: { tracker_key: config.project.tracker_key, assignee: config.factory.assignee ?? "", active_states: list(wf["active_states"]), backlog_states: list(wf["backlog_states"]) },
      },
      { category: "git_host", impl: config.project.git_host, env: gitEnv, ready: gitEnv.every((e) => e.optional || e.set), settings: { default_base: config.project.default_base } },
    ],
    env_for: { tracker: describeOptions(TRACKER_ENV_REQS, CONNECTION_OPTIONS.tracker), git_host: describeOptions(GIT_HOST_ENV_REQS, CONNECTION_OPTIONS.git_host) },
    ...(github ? { github } : {}),
    ...(settingsManaged(consumerRoot) ? { managed: true } : {}),
  };
}

interface Validated {
  readonly category: ConnectionCategory;
  readonly impl: string;
  readonly env: Readonly<Record<string, string>>;
  readonly trackerKey?: string;
  readonly assignee?: string;
  readonly activeStates?: readonly string[];
  readonly backlogStates?: readonly string[];
}

const invalid = (why: string) => new ConnectionError(why, "connections.invalid");

/** The category, the adapter and the variables it reads; nothing unknown or multi-line gets through. */
function validateEnv(input: ConnectionInput): Readonly<Record<string, string>> {
  if (input.category !== "tracker" && input.category !== "git_host") throw invalid("category must be tracker or git_host");
  if (!CONNECTION_OPTIONS[input.category].includes(input.impl)) throw invalid(`${input.category} must be one of ${CONNECTION_OPTIONS[input.category].join(", ")}`);
  const allowed = new Set((ENV_REQS[input.category][input.impl] ?? []).map((r) => r.var));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.env ?? {})) {
    if (!allowed.has(k)) throw invalid(`${input.impl} does not read ${k}`);
    if (k === "GITHUB_APP_PRIVATE_KEY" && typeof v === "string" && v.trim() !== "") {
      env[k] = onePemLine(v);
      continue;
    }
    if (typeof v !== "string" || /[\r\n]/.test(v)) throw invalid(`${k} must be a single line`);
    if (v.trim() !== "") env[k] = v.trim();
  }
  return env;
}

/**
 * A PEM key as one .env line with "\\n" escapes, which the adapter expands:
 * pasted with its line breaks, or with them dropped by a one-line field.
 */
export function onePemLine(pasted: string): string {
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(pasted.replace(/\\n/g, "\n"));
  if (!m) throw invalid("GITHUB_APP_PRIVATE_KEY must be the App's .pem private key, from -----BEGIN to -----END");
  const body = m[2]!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) throw invalid("GITHUB_APP_PRIVATE_KEY is not a PEM key");
  // PEM's own line length.
  const lines = body.match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${m[1]}-----`, ...lines, `-----END ${m[1]}-----`].join("\\n");
}

/** Checks the input against what the chosen adapter reads; nothing unknown or multi-line gets through. */
export function validateConnection(input: ConnectionInput): Validated {
  const env = validateEnv(input);
  if (input.category === "git_host") return { category: "git_host", impl: input.impl, env };
  const s = input.settings ?? {};
  const str = (k: string): string | undefined => (typeof s[k] === "string" && (s[k] as string).trim() !== "" ? (s[k] as string).trim() : undefined);
  const states = (k: string): readonly string[] | undefined => {
    const v = s[k];
    if (v === undefined) return undefined;
    const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
    if (!list || !list.every((x) => typeof x === "string")) throw invalid(`${k} must be a list of state names`);
    return (list as string[]).map((x) => x.trim()).filter((x) => x !== "");
  };
  const trackerKey = str("tracker_key");
  if (trackerKey !== undefined && (input.impl === "jira" || input.impl === "linear") && !TRACKER_KEY.test(trackerKey)) throw invalid("tracker_key must be the short uppercase project key, e.g. KAN");
  // GitHub takes issues by label, not by account (ADR-100): any account sent is ignored.
  const assignee = needsFactoryAccount(input.impl) ? str("assignee") : undefined;
  if (needsFactoryAccount(input.impl) && assignee === undefined) throw invalid(`${input.impl} needs the account terafactory works as (assignee)`);
  const activeStates = states("active_states");
  const backlogStates = states("backlog_states");
  return { category: "tracker", impl: input.impl, env, ...(trackerKey ? { trackerKey } : {}), ...(assignee ? { assignee } : {}), ...(activeStates ? { activeStates } : {}), ...(backlogStates ? { backlogStates } : {}) };
}

/** A live, read-only round trip through the adapter with the given (possibly unsaved) values. */
export async function testConnection(consumerRoot: string, input: ConnectionInput): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const v = validateConnection(input);
  if (v.impl === "none") return { ok: true, detail: v.category === "tracker" ? "kanban.md needs no account." : "No git host: branches stay local." };
  registerSecretValues(Object.values(v.env));
  const env: NodeJS.ProcessEnv = { ...process.env, ...v.env };
  const wf = workflowTracker(consumerRoot);
  const call: { category: AdapterCategory; fn: string; args: string[] } = v.category === "tracker"
    ? { category: "tracker", fn: "tera_tracker_list_available", args: [v.trackerKey ?? "", (v.backlogStates ?? (Array.isArray(wf["backlog_states"]) ? (wf["backlog_states"] as string[]) : [])).join(","), v.assignee ?? ""] }
    : { category: "git", fn: "tera_git_pr_list_open", args: [defaultBase(consumerRoot)] };
  try {
    const r = await callAdapter({ category: call.category, impl: v.impl, fn: call.fn, args: call.args, repoRoot: consumerRoot, env, timeoutMs: TEST_TIMEOUT_MS });
    const body = r.parsed as { ok?: boolean; reason?: string; detail?: string; issues?: unknown[]; prs?: unknown[] } | undefined;
    if (body?.ok !== true) {
      const raw = redactText(`${body?.reason ?? "no answer"}${body?.detail ? `: ${body.detail}` : ""}`).slice(0, 500);
      // GitHub refusing a token nobody typed now is the saved one: say so, and what it hides, instead of gh's own words.
      const refusedSaved = v.impl === "github" && !v.env["GH_TOKEN"] && /401|Bad credentials/i.test(raw) && savedToken(consumerRoot) !== undefined;
      return { ok: false, detail: refusedSaved ? githubSignIn(consumerRoot).detail : raw };
    }
    return { ok: true, detail: v.category === "tracker" ? `Connected: ${body.issues?.length ?? 0} ticket(s) waiting in the backlog states.` : `Connected: ${body.prs?.length ?? 0} open pull request(s).` };
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { ok: false, detail: redactText(err.message).slice(0, 500) };
  }
}


/** What the tracker's login can see, and the settings the page fills in from it. */
export type Discovery =
  | { readonly ok: true; readonly account: { readonly id: string; readonly name: string }; readonly projects: readonly { readonly key: string; readonly name: string }[]; readonly project: string | null; readonly settings: { readonly tracker_key?: string; readonly assignee: string; readonly backlog_states: readonly string[]; readonly active_states: readonly string[] } }
  | { readonly ok: false; readonly detail: string };

interface Discovered {
  readonly account: { readonly id: string; readonly name: string };
  readonly projects: readonly { readonly key: string; readonly name: string }[];
  readonly project: string | null;
  readonly statuses: readonly { readonly name: string; readonly category: string }[];
}

// A status whose name says the work is being done, preferred as the one the factory moves a ticket to.
const WORKING_STATUS = /^(in progress|doing|in development|in dev|development)$/i;
// In-progress statuses that come after the building (a review, a test, a hold): the factory's own work waits there, so they are never active.
const AFTER_THE_WORK = /review|qa|test|verif|accept|block|hold|wait|deploy|release|staging/i;

/**
 * The settings a person would otherwise type, from what the login sees: the
 * login's own account works the tickets, tickets wait in the not-started
 * statuses, and the first in-progress status is where the factory takes them.
 */
export function settingsFromDiscovery(d: Discovered): Extract<Discovery, { ok: true }>["settings"] {
  const waiting = d.statuses.filter((st) => st.category === "new").map((st) => st.name);
  const inProgress = d.statuses.filter((st) => st.category === "indeterminate");
  // Jira lists statuses in workflow-editor order, so "In Review" can come first; the one named for doing the work wins.
  const working = (inProgress.find((st) => WORKING_STATUS.test(st.name)) ?? inProgress[0])?.name;
  // Every other status where the work is being done is active too, so a ticket in one is taken, not left unseen (ADR-097); the first is where the factory moves a ticket.
  const alsoWorking = inProgress.map((st) => st.name).filter((n) => n !== working && !AFTER_THE_WORK.test(n));
  return { ...(d.project ? { tracker_key: d.project } : {}), assignee: d.account.id, backlog_states: waiting, active_states: working ? [working, ...alsoWorking] : [] };
}

/** A read-only look-up through the tracker adapter with the typed (or saved) login; nothing is written. */
export async function discoverConnection(consumerRoot: string, input: ConnectionInput): Promise<Discovery> {
  const env = validateEnv(input);
  if (input.category !== "tracker" || input.impl !== "jira") return { ok: false, detail: "only Jira is looked up from its login; fill the fields in" };
  registerSecretValues(Object.values(env));
  const key = typeof input.settings?.["tracker_key"] === "string" ? (input.settings["tracker_key"] as string).trim() : "";
  if (key !== "" && !TRACKER_KEY.test(key)) throw invalid("tracker_key must be the short uppercase project key, e.g. KAN");
  try {
    const r = await callAdapter({ category: "tracker", impl: "jira", fn: "tera_tracker_discover", args: key ? [key] : [], repoRoot: consumerRoot, env: { ...process.env, ...env }, timeoutMs: TEST_TIMEOUT_MS });
    const body = r.parsed as ({ ok?: boolean; reason?: string; detail?: string } & Partial<Discovered>) | undefined;
    if (body?.ok !== true || !body.account || !body.projects || body.statuses === undefined) {
      return { ok: false, detail: body?.reason === "login_refused" ? "Jira refused the login: check the site, email and API token" : redactText(`${body?.reason ?? "no answer"}${body?.detail ? `: ${body.detail}` : ""}`).slice(0, 500) };
    }
    const d = body as Discovered;
    return { ok: true, account: d.account, projects: d.projects, project: d.project, settings: settingsFromDiscovery(d) };
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { ok: false, detail: redactText(err.message).slice(0, 500) };
  }
}

/**
 * Saves a connection: secrets to .env, settings to agentic.config.yaml and
 * WORKFLOW.md (comments kept), committed as a policy change when the default
 * branch or an open policy branch is checked out. Returns what changed and whether it was committed.
 */
export function saveConnection(consumerRoot: string, input: ConnectionInput, who?: ConfigChangeActor, deps: { readonly whoAmI?: WhoAmI; readonly env?: NodeJS.ProcessEnv } = {}): { readonly changed: readonly string[]; readonly committed: boolean; readonly note: string } {
  const env = deps.env ?? process.env;
  const v = validateConnection(input);
  // A GitHub token is checked before it is saved: saved, it takes the place of the person's gh sign-in (ADR-066 D6).
  const token = v.env["GH_TOKEN"];
  if (token) {
    const answer = (deps.whoAmI ?? ghWhoAmI)({ ...env, GH_TOKEN: token });
    if ("refused" in answer) throw new ConnectionError(`GitHub refuses this token (${answer.refused.replace(/^GitHub refuses it \((.*)\)$/, "$1")}); it was not saved`, "connections.invalid");
  }
  try {
    const saved = save(consumerRoot, v, who);
    // The running floor reads the environment it started with; the saved token is used from now, not from its next start.
    // On the platform the process serves every organization: the token stays in this one's sealed store.
    if (token && !sealingScoped()) env["GH_TOKEN"] = token;
    return saved;
  } catch (err) {
    if (err instanceof YamlEditError || err instanceof ConfigCommitError) throw new ConnectionError(err.message, "connections.write_failed");
    throw err;
  }
}

function save(consumerRoot: string, v: Validated, who?: ConfigChangeActor): { readonly changed: readonly string[]; readonly committed: boolean; readonly note: string } {
  const changed: string[] = [];
  const configPath = configPathFor(consumerRoot);
  const original = readFileSync(configPath, "utf8");
  let configText = setYamlValue(original, "project", v.category === "tracker" ? "tracker" : "git_host", v.impl);
  if (v.trackerKey) configText = setYamlValue(configText, "project", "tracker_key", v.trackerKey);
  if (v.category === "tracker" && v.assignee) configText = setYamlValue(configText, "factory", "assignee", v.assignee);
  // An account left from before would read as the factory's on a tracker that takes tickets by label.
  if (v.category === "tracker" && !needsFactoryAccount(v.impl)) configText = deleteYamlPath(configText, ["factory", "assignee"]);
  if (configText !== original) {
    writeFileSync(configPath, configText);
    changed.push("agentic.config.yaml");
  }
  if (v.category === "tracker" && (v.activeStates || v.backlogStates) && writeWorkflowStates(consumerRoot, v.activeStates, v.backlogStates, who)) changed.push("WORKFLOW.md");
  if (Object.keys(v.env).length > 0 && sealingScoped()) {
    writeSealedEnv(consumerRoot, v.env);
    changed.push("connections (sealed, not committed)");
  } else if (Object.keys(v.env).length > 0) {
    registerSecretValues(Object.values(v.env));
    for (const [k, val] of Object.entries(v.env)) setEnvVar(join(consumerRoot, ".env"), k, val);
    ignoreEnvFile(join(consumerRoot, ".gitignore"));
    changed.push(".env (not committed)");
  }
  const committable = changed.filter((c) => !c.includes("not committed")).concat(existsSync(join(consumerRoot, ".gitignore")) ? [".gitignore"] : []);
  // The commit names who connected it: the audit record of a change to policy (docs/improvements-plan.md D5).
  const committed = commitPolicy(consumerRoot, committable, `Connect ${v.impl} as the ${v.category === "tracker" ? "tracker" : "git host"} (terafactory floor)`, who);
  // On the platform every file is a version it keeps, applied at once: nothing is committed or merged (ADR-085, ADR-090).
  const note = settingsManaged(consumerRoot) ? "Saved; the next pass uses it." : committed ? "Saved and committed; the next pass uses it." : changed.some((c) => !c.includes("not committed")) ? "Saved. Commit agentic.config.yaml and WORKFLOW.md and merge them into the default branch: the certifier reads policy from there." : "Saved.";
  return { changed, committed, note };
}

/**
 * Removes the GH_TOKEN saved in the repository's .env, so terafactory works
 * as the person's own gh sign-in again, in this floor at once (ADR-066 D6).
 * True when there was one.
 */
export function forgetSavedGithubToken(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const saved = savedToken(consumerRoot);
  if (saved === undefined) return false;
  if (sealingScoped()) writeSealedEnv(consumerRoot, { GH_TOKEN: null });
  else removeEnvVar(join(consumerRoot, ".env"), "GH_TOKEN");
  // Only the copy the floor took from .env goes; a token the person set in their shell is theirs.
  if (env["GH_TOKEN"] === saved) delete env["GH_TOKEN"];
  return true;
}

function writeWorkflowStates(consumerRoot: string, active?: readonly string[], backlog?: readonly string[], who?: ConfigChangeActor): boolean {
  const path = managedFilePath(consumerRoot, "WORKFLOW.md");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "---\ntracker: {}\n---\n";
  const m = /^---\s*\n([\s\S]*?)\n---\s*(\n|$)/.exec(text);
  let front = m ? m[1]! : "tracker:";
  if (active) front = setYamlValue(front, "tracker", "active_states", active);
  if (backlog) front = setYamlValue(front, "tracker", "backlog_states", backlog);
  front = front.replace(/\n$/, "");
  const next = m ? `---\n${front}\n---${m[2]}${text.slice(m[0].length)}` : `---\n${front}\n---\n${text}`;
  if (next === text) return false;
  recordManagedFile(consumerRoot, "WORKFLOW.md", next, "the tracker's states, from Connections", who);
  return true;
}

