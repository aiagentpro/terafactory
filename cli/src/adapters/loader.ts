// Adapter loader. Resolves <category, impl> to a shell script path and
// invokes it as a subprocess with the named function + args.
// All output is JSON; we parse and validate against the per-function
// schema (TODO once schema/adapters/<cat>/ schemas land in phase 6).
//
// Principle H — workflows reference adapters by category, never by impl.

import { appTokenCache, appTokenFrom, githubAppConfigured, GithubAppError, type AppToken } from "./github-app.ts";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDotEnv } from "../config/dotenv.ts";
import { sealingScoped } from "../secrets/credential-store.ts";
import { registerSecretValues } from "../harness/redaction.ts";

export type AdapterCategory =
  | "tracker"
  | "git"
  | "deploy"
  | "observability"
  | "secrets"
  | "notify"
  | "security"
  | "test"
  | "perf"
  | "db"
  | "container"
  | "research"
  | "signing"
  | "review"
  | keyof ExtensionAdapterCategories;

/** Adapter categories a registered extension adds; it declares them by merging into this interface (ADR-121 D5). */
export interface ExtensionAdapterCategories {}

export interface AdapterCallResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly parsed?: unknown;
  readonly reason?: string;
}

export interface AdapterCallOptions {
  readonly category: AdapterCategory;
  readonly impl: string;
  readonly fn: string;
  readonly args: readonly string[];
  /**
   * Consumer project root. Adapters operate against this — `tera_root()`
   * returns it via the `TERA_ROOT` env var.
   */
  readonly repoRoot: string;
  /**
   * Terafactory package root (the dir containing `factory/`).
   * Per ADR-033, adapter shell scripts live at
   * `factory/adapters/<category>/<impl>.sh` under this root.
   * In production: `node_modules/terafactory/`. In dev: this repo.
   * Defaults to the resolved `terafactoryRoot()` if omitted.
   */
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export class AdapterError extends Error {
  constructor(
    message: string,
    readonly category: AdapterCategory,
    readonly impl: string,
    readonly fn: string,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

/**
 * Returns the terafactory package root — the directory containing
 * `factory/`, `cli/`, `package.json`, etc. Computed from this file's
 * location: cli/src/adapters/loader.ts → walk up 3 → repo root.
 *
 * Per ADR-033, all shippable runtime content lives under `factory/`
 * (workflows, agents, skills, adapters, schema). Use `factoryDir()`
 * when you need the path to that subdirectory specifically.
 */
export function terafactoryRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..");
}

/**
 * Returns the directory containing terafactory's shippable runtime
 * content (`factory/` under the package root). Per ADR-033.
 */
export function factoryDir(packageRoot?: string): string {
  return resolve(packageRoot ?? terafactoryRoot(), "factory");
}

export function adapterScriptPath(
  packageRoot: string,
  category: AdapterCategory,
  impl: string,
): string {
  return resolve(factoryDir(packageRoot), "adapters", category, `${impl}.sh`);
}

export const CUSTOM_IMPL = "custom";

/** `<repoRoot>/adapters/<category>/custom.sh` — where a project keeps its own adapter for `<category>: custom`. */
export function customAdapterScriptPath(repoRoot: string, category: AdapterCategory): string {
  return resolve(repoRoot, "adapters", category, `${CUSTOM_IMPL}.sh`);
}

export async function callAdapter(opts: AdapterCallOptions): Promise<AdapterCallResult> {
  const packageRoot = opts.terafactoryRoot ?? terafactoryRoot();
  // `custom` is the escape hatch (design §17.4): a project-owned adapter,
  // committed in the consumer repository, implementing the same contract.
  const scriptPath = opts.impl === CUSTOM_IMPL ? customAdapterScriptPath(opts.repoRoot, opts.category) : adapterScriptPath(packageRoot, opts.category, opts.impl);

  if (!existsSync(scriptPath)) {
    throw new AdapterError(
      `Adapter script not found: ${scriptPath}`,
      opts.category,
      opts.impl,
      opts.fn,
    );
  }

  const timeoutMs = opts.timeoutMs ?? 60_000;
  const baseEnv = opts.env ?? process.env;

  // Merge .env file vars so adapter subprocesses see credentials without
  // requiring the user to source .env in their shell. Shell env (baseEnv)
  // always wins — file values are only applied when the key is absent.
  const dotEnvVars = loadDotEnv(opts.repoRoot, baseEnv["TERA_TARGET_ENV"]);
  registerSecretValues(Object.values(dotEnvVars));
  const augmentedEnv: NodeJS.ProcessEnv = {
    ...dotEnvVars,
    ...baseEnv,
    TERA_ROOT: opts.repoRoot,
    TERA_TRACE_ID: baseEnv["TERA_TRACE_ID"] ?? "",
  };

  // The hosted platform's own App, when the environment names none.
  Object.assign(augmentedEnv, withPlatformGithubApp(augmentedEnv));
  // A server acting as a GitHub App calls GitHub on the App's short-lived token, never a person's sign-in.
  if ((opts.category === "git" || opts.category === "tracker") && opts.impl === "github" && opts.fn !== APP_TOKEN_FN && githubAppConfigured(augmentedEnv)) {
    augmentedEnv["GH_TOKEN"] = (await githubAppToken(opts, augmentedEnv)).token;
  }

  return new Promise<AdapterCallResult>((resolvePromise, rejectPromise) => {
    const proc = spawn("bash", [scriptPath, opts.fn, ...opts.args], {
      cwd: opts.repoRoot,
      env: augmentedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      proc.kill("SIGTERM");
      rejectPromise(
        new AdapterError(
          `Adapter call timed out after ${timeoutMs}ms`,
          opts.category,
          opts.impl,
          opts.fn,
        ),
      );
    }, timeoutMs);

    // A shell that cannot start (no bash on PATH) is the call's failure, never an uncaught error that takes the floor down.
    proc.on("error", (err: Error) => {
      clearTimeout(timer);
      rejectPromise(new AdapterError(`Adapter could not start: ${err.message}`, opts.category, opts.impl, opts.fn));
    });

    proc.on("close", (code: number | null) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      let parsed: unknown;
      let reason: string | undefined;
      try {
        const trimmed = stdout.trim();
        if (trimmed.length > 0) {
          parsed = JSON.parse(trimmed);
          if (
            parsed !== null &&
            typeof parsed === "object" &&
            "reason" in parsed &&
            typeof (parsed as { reason: unknown }).reason === "string"
          ) {
            reason = (parsed as { reason: string }).reason;
          }
        }
      } catch {
        // Non-JSON stdout is allowed but counts as a failure for parse-strict callers.
      }
      const result: AdapterCallResult = {
        ok: code === 0,
        stdout,
        stderr,
        exitCode: code,
        ...(parsed !== undefined ? { parsed } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      resolvePromise(result);
    });
  });
}

const APP_TOKEN_FN = "tera_git_app_token";
// One cache per App installation for the life of the process; tokens never touch the disk.
const appTokens = new Map<string, ReturnType<typeof appTokenCache>>();

/** The platform's GitHub App, registered from its admin console rather than set in the environment. */
export interface PlatformGithubApp { readonly appId: string; readonly privateKey: string; readonly apiUrl: string }
let platformApp: PlatformGithubApp | null = null;

/**
 * Makes the hosted platform's App the one adapter calls mint installation
 * tokens with, for projects whose connections name an installation and whose
 * environment names no App. Kept in this process, never in its environment,
 * so an App set by the host still reads as the host's. Null forgets it.
 */
export function usePlatformGithubApp(app: PlatformGithubApp | null): void {
  if (app) registerSecretValues([app.privateKey]);
  platformApp = app;
}

/** Whether `env` names no App of its own, so the platform's registered App is the one its GitHub calls use. */
export const platformGithubAppInUse = (env: NodeJS.ProcessEnv): boolean => platformApp !== null && !env["GITHUB_APP_ID"];

/**
 * `env` with the hosted platform's own App, when it names none: a
 * project's installation is in its sealed connections, the App in this process.
 */
export function withPlatformGithubApp(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!platformApp || !platformGithubAppInUse(env)) return env;
  return { ...env, GITHUB_APP_ID: platformApp.appId, GITHUB_APP_PRIVATE_KEY: platformApp.privateKey, GITHUB_API_URL: env["GITHUB_API_URL"] || platformApp.apiUrl };
}

/**
 * The GitHub App's installation token for `env`'s App, minted through the git
 * adapter and reused until it nears expiry. A refusal is an AdapterError
 * naming the typed reason and its fix.
 */
export async function githubAppToken(opts: Pick<AdapterCallOptions, "repoRoot" | "terafactoryRoot" | "category" | "impl" | "fn">, env: NodeJS.ProcessEnv): Promise<AppToken> {
  const key = `${env["GITHUB_API_URL"] ?? ""}/${env["GITHUB_APP_ID"]}/${env["GITHUB_APP_INSTALLATION_ID"]}`;
  let cache = appTokens.get(key);
  if (!cache) {
    cache = appTokenCache(async () => {
      const r = await callAdapter({ category: "git", impl: "github", fn: APP_TOKEN_FN, args: [], repoRoot: opts.repoRoot, env, ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}) });
      return appTokenFrom((r.parsed ?? { ok: false, reason: "app_token_failed", detail: r.stderr.trim().split("\n")[0] ?? "" }) as Record<string, unknown>);
    });
    appTokens.set(key, cache);
  }
  try {
    const token = await cache.get();
    // The process's own git fetches and gh calls go through gh's credential helper, which reads GH_TOKEN.
    // Not on the platform, whose one process serves every organization: each checkout asks its own helper.
    if (!sealingScoped()) process.env["GH_TOKEN"] = token.token;
    return token;
  } catch (e) {
    if (e instanceof GithubAppError) throw new AdapterError(`${e.message} (${e.failure_mode})`, opts.category, opts.impl, opts.fn);
    throw e;
  }
}
