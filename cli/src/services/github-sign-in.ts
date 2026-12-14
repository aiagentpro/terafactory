// Which GitHub sign-in terafactory works as, and whether GitHub accepts it
// (ADR-066 D6). gh and the GitHub adapters prefer a GH_TOKEN in the
// environment over gh's own sign-in, and the floor copies .env into its
// environment when it starts, so a token saved in .env silently replaces a
// working gh sign-in. This says which one is in force, as whom, and, when
// GitHub refuses a saved token, that the token is the cause and what the
// person's gh sign-in would be without it.

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { loadDotEnv, parseDotEnv } from "../config/dotenv.ts";
import { readSealedEnv, sealingScoped } from "../secrets/credential-store.ts";
import { githubAppConfigured } from "../adapters/github-app.ts";
import { AdapterError, githubAppToken, withPlatformGithubApp } from "../adapters/loader.ts";

// One call to GitHub's API through gh; its own timeout is longer, a hung call is not a sign-in.
const GH_TIMEOUT_MS = 15_000;

export type GithubSignIn = {
  /** app: the GitHub App the server acts as; gh: gh's own sign-in; shell: GH_TOKEN in the environment terafactory started in; saved: GH_TOKEN in the repository's .env; none: nothing. */
  readonly source: "app" | "gh" | "shell" | "saved" | "none";
  /** The GitHub login GitHub answers for it, or null when it refuses or cannot be asked. */
  readonly account: string | null;
  readonly ok: boolean;
  /** What the page says, in words. */
  readonly detail: string;
  /** With a saved token GitHub refuses: the gh sign-in that works without it, if any. */
  readonly without_saved?: string | null;
  /** For an App: the account it is installed on, whose login can be assigned issues (the App's own bot cannot). */
  readonly installed_on?: string | null;
  /** For an App: true when its installation does not hold Issues (read and write), which GitHub Issues as a tracker needs. */
  readonly lacks_issues?: boolean;
  /** For an App: its slug, which names its settings page on GitHub. */
  readonly app_slug?: string | null;
};

// On the platform nobody can run gh on the server: the project reaches GitHub through its organization's App installation.
const NO_GITHUB_ON_PLATFORM = "Not connected to GitHub: an Admin connects GitHub on the organization's Projects page (the App on an organization or a personal account, or a token), then adds this repository through it.";

/** The login GitHub answers for `env`'s sign-in, or why not. */
export type WhoAmI = (env: NodeJS.ProcessEnv) => { readonly login: string } | { readonly refused: string };

export const ghWhoAmI: WhoAmI = (env) => {
  const r = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8", timeout: GH_TIMEOUT_MS, env });
  const login = (r.stdout ?? "").trim();
  if (r.status === 0 && login !== "") return { login };
  const why = (r.stderr ?? "").trim().split("\n")[0] ?? "";
  return { refused: r.error ? `gh could not be run (${r.error.message})` : /401|Bad credentials/i.test(why) ? "GitHub refuses it (401 Bad credentials)" : why || "gh is not signed in" };
};

/** The saved GH_TOKEN of the repository's .env, or of its sealed connections on the platform, if any. */
export function savedToken(consumerRoot: string): string | undefined {
  const value = (sealingScoped() ? readSealedEnv(consumerRoot) : parseDotEnv(join(consumerRoot, ".env")))["GH_TOKEN"];
  return value ? value : undefined;
}

/** On the platform, the organization's GitHub connection the project was added through, as a person names it (ADR-108). */
export function connectionOfProject(consumerRoot: string): string | undefined {
  return sealingScoped() ? readSealedEnv(consumerRoot)["TERA_GITHUB_CONNECTION"] || undefined : undefined;
}

/** The environment without any GH_TOKEN: what gh's own sign-in answers. */
const withoutToken = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([k]) => k !== "GH_TOKEN"));

/**
 * The sign-in in force for the repository, as gh and the adapters use it:
 * GH_TOKEN from the environment (a shell's, or .env's copied in at start),
 * else gh's own sign-in; and whether GitHub accepts it, as whom.
 */
export function githubSignIn(consumerRoot: string, env: NodeJS.ProcessEnv = process.env, whoAmI: WhoAmI = ghWhoAmI): GithubSignIn {
  const saved = savedToken(consumerRoot);
  const token = env["GH_TOKEN"] || saved;
  const source = token ? (saved !== undefined && token === saved ? "saved" : "shell") : "gh";
  const answer = whoAmI(token ? { ...env, GH_TOKEN: token } : withoutToken(env));
  const connection = connectionOfProject(consumerRoot);
  if ("login" in answer) {
    const how = source === "gh" ? "the gh sign-in on this machine" : source === "shell" ? "GH_TOKEN in the environment terafactory started in" : connection ? `the organization's GitHub connection ${connection}` : "the GH_TOKEN saved in .env";
    return { source, account: answer.login, ok: true, detail: `Signed in to GitHub as ${answer.login}, with ${how}.` };
  }
  if (source !== "saved") return { source: source === "gh" ? "none" : source, account: null, ok: false, detail: source === "gh" ? (sealingScoped() ? NO_GITHUB_ON_PLATFORM : "Not signed in to GitHub: run gh auth login on this machine.") : `GH_TOKEN in the environment: ${answer.refused}.` };
  // A connection's token GitHub refuses is renewed where the organization connects GitHub, not on the project.
  if (connection) return { source, account: null, ok: false, detail: `GitHub refuses the organization's connection ${connection}: ${answer.refused}. An Admin connects it again on the organization's GitHub panel.` };
  // A saved token GitHub refuses hides whatever gh's own sign-in would give.
  const fallback = whoAmI(withoutToken(env));
  const without = "login" in fallback ? fallback.login : null;
  return {
    source, account: null, ok: false, without_saved: without,
    detail: `The GH_TOKEN saved in .env is refused: ${answer.refused}. It takes the place of ${without ? `your gh sign-in as ${without}` : "any gh sign-in"}; ${without ? "remove it to use that" : "remove it, then run gh auth login"}, or save a token GitHub accepts.`,
  };
}

const PERMISSION_WORDS: Readonly<Record<string, string>> = { write: "read and write", read: "read", admin: "admin" };

/**
 * The GitHub App the server acts as, when one is configured: which App, on
 * which account, with which permissions, and whether GitHub mints its token
 * now. Null when no App is configured (the person's sign-in is used).
 */
export async function githubAppSignIn(consumerRoot: string, given: NodeJS.ProcessEnv = { ...loadDotEnv(consumerRoot, process.env["TERA_TARGET_ENV"]), ...process.env }, terafactoryRoot?: string): Promise<GithubSignIn | null> {
  // On the platform the App is registered in this process and only the installation is the project's: check what the adapters will use.
  const env = withPlatformGithubApp(given);
  if (!githubAppConfigured(env)) return null;
  try {
    const t = await githubAppToken({ repoRoot: consumerRoot, category: "git", impl: "github", fn: "connections", ...(terafactoryRoot ? { terafactoryRoot } : {}) }, env);
    const perms = Object.entries(t.permissions).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k.replace(/_/g, " ")} ${PERMISSION_WORDS[v] ?? v}`).join(", ");
    const account = t.app ? `${t.app}[bot]` : null;
    return {
      source: "app", account, ok: true, installed_on: t.account ?? null, app_slug: t.app ?? null, lacks_issues: t.permissions["issues"] !== "write",
      detail: `${connectionOfProject(consumerRoot) ? `Through the organization's GitHub connection ${connectionOfProject(consumerRoot)}: ` : ""}terafactory works as the GitHub App ${t.app ?? "(unnamed)"}, installed on ${t.account ?? "an account GitHub did not name"} (${t.repository_selection === "all" ? "all repositories" : "chosen repositories"}; ${perms || "no permissions listed"}). Its tokens last an hour and are renewed; no person's sign-in is used.`,
    };
  } catch (e) {
    if (!(e instanceof AdapterError)) throw e;
    return { source: "app", account: null, ok: false, detail: `The GitHub App cannot sign in: ${e.message}` };
  }
}
