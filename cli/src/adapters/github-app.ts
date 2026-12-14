// The GitHub App a server acts as on the git host (design.md
// §11.12): when GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and the App's
// private key are set, every GitHub adapter call and every git push runs on
// a short-lived installation token instead of a person's gh sign-in or
// token. Tokens are minted through the git adapter (tera_git_app_token),
// kept in memory only, registered for redaction, and renewed before they
// expire.

import { registerSecretValues } from "../harness/redaction.ts";

/** The variables that make the server act as a GitHub App. */
export const GITHUB_APP_VARS = ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID"] as const;

// Installation tokens last an hour; one with less than this left is renewed before a call that may run long.
const RENEW_BEFORE_MS = 10 * 60_000;

export interface AppToken {
  readonly token: string;
  readonly expires_at: string;
  readonly app: string | null;
  readonly account: string | null;
  readonly repository_selection: string | null;
  readonly permissions: Readonly<Record<string, string>>;
}

export class GithubAppError extends Error {
  constructor(readonly failure_mode: "git_host.app_revoked" | "git_host.app_not_installed" | "git_host.app_key_invalid" | "git_host.app_unreachable", message: string) {
    super(message);
    this.name = "GithubAppError";
  }
}

export function githubAppConfigured(env: NodeJS.ProcessEnv): boolean {
  return GITHUB_APP_VARS.every((v) => (env[v] ?? "") !== "") && ((env["GITHUB_APP_PRIVATE_KEY"] ?? "") !== "" || (env["GITHUB_APP_PRIVATE_KEY_PATH"] ?? "") !== "");
}

/** What the adapter answered, as a token or the typed reason it could not mint one, with the fix. */
export function appTokenFrom(answer: Readonly<Record<string, unknown>>): AppToken {
  if (answer["ok"] === true && typeof answer["token"] === "string") {
    registerSecretValues([answer["token"]]);
    return {
      token: answer["token"], expires_at: String(answer["expires_at"] ?? ""), app: typeof answer["app"] === "string" ? answer["app"] : null,
      account: typeof answer["account"] === "string" ? answer["account"] : null, repository_selection: typeof answer["repository_selection"] === "string" ? answer["repository_selection"] : null,
      permissions: (answer["permissions"] ?? {}) as Record<string, string>,
    };
  }
  const reason = String(answer["reason"] ?? "app_token_failed");
  if (reason === "app_revoked") throw new GithubAppError("git_host.app_revoked", "GitHub refused the App's key (401): the key was revoked or the App ID is wrong. Generate a new private key for the App and save it on Connections");
  if (reason === "app_not_installed") throw new GithubAppError("git_host.app_not_installed", "the GitHub App is not installed with that installation ID, or was uninstalled: install it on the repository and save its installation ID on Connections");
  if (reason === "app_key_invalid") throw new GithubAppError("git_host.app_key_invalid", String(answer["detail"] ?? "the GitHub App private key could not sign"));
  throw new GithubAppError("git_host.app_unreachable", `GitHub could not mint the App's token (${String(answer["status"] ?? "")} ${String(answer["detail"] ?? reason)})`.trim());
}

/** A cache of one token per process, renewed when it nears its expiry. */
export function appTokenCache(mint: () => Promise<AppToken>, clock: () => number = Date.now): { readonly get: () => Promise<AppToken>; readonly forget: () => void } {
  let current: AppToken | undefined;
  let pending: Promise<AppToken> | undefined;
  return {
    get: async () => {
      if (current && Date.parse(current.expires_at) - clock() > RENEW_BEFORE_MS) return current;
      // Concurrent calls share one mint.
      pending ??= mint().then((t) => (current = t)).finally(() => (pending = undefined));
      return pending;
    },
    forget: () => {
      current = undefined;
    },
  };
}
