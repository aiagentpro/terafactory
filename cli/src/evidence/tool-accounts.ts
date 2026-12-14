// Whose account a scanner runs on (ADR-117 D4): the client's own, when the
// project's secrets hold its credentials (set in Settings); else the
// platform's own, which terafactory operates and configures once for every
// project; else none, and the gate is NOT_RUN not_configured. The platform's
// is never used for a tool the project did not choose.

/** A tool reached through an account or a server, the credentials it reads, and the platform's own for each. */
interface ToolAccount {
  /** The variables the adapter reads, each with the platform environment variable that stands in for it. */
  readonly credentials: readonly { readonly name: string; readonly platform: string | null; readonly secret: boolean; readonly optional?: true }[];
  /** Words for Settings: whose account, and what to add to use one's own. */
  readonly label: string;
}

export const TOOL_ACCOUNTS: Readonly<Record<string, ToolAccount>> = {
  semgrep: { label: "Semgrep", credentials: [{ name: "SEMGREP_APP_TOKEN", platform: null, secret: true }] },
  snyk: { label: "Snyk", credentials: [{ name: "SNYK_TOKEN", platform: "TERA_SNYK_TOKEN", secret: true }, { name: "SNYK_ORG", platform: "TERA_SNYK_ORG", secret: false }] },
  sonar: { label: "Sonar", credentials: [{ name: "SONAR_HOST_URL", platform: "TERA_SONAR_URL", secret: false }, { name: "SONAR_TOKEN", platform: "TERA_SONAR_TOKEN", secret: true }, { name: "SONAR_ORGANIZATION", platform: "TERA_SONAR_ORGANIZATION", secret: false, optional: true }] },
};

export type AccountOwner = "client" | "platform" | "none";

/**
 * The environment `impl` runs with and whose account it is: every
 * credential from the project's secrets when all of them are there, else
 * every one from the platform's environment when all of those are, else
 * none of them. Never a mix of the two, so a client's token never goes to
 * the platform's server.
 */
export function accountEnv(impl: string, projectSecrets: (names: readonly string[]) => Readonly<Record<string, string>>, platformEnv: NodeJS.ProcessEnv): { readonly env: Readonly<Record<string, string>>; readonly owner: AccountOwner } {
  const account = TOOL_ACCOUNTS[impl];
  if (!account) return { env: {}, owner: "none" };
  const names = account.credentials.map((c) => c.name);
  // An optional credential (SonarQube Cloud's organization) comes from the same side as the rest, when that side has it.
  const needed = account.credentials.filter((c) => !c.optional).map((c) => c.name);
  const own = projectSecrets(names);
  if (needed.every((n) => (own[n] ?? "") !== "")) return { env: Object.fromEntries(names.map((n) => [n, own[n] ?? ""])), owner: "client" };
  const platform = account.credentials.map((c) => [c.name, c.platform ? platformEnv[c.platform] ?? "" : ""] as const);
  if (platform.every(([n, v]) => v !== "" || !needed.includes(n))) return { env: Object.fromEntries(platform), owner: "platform" };
  // Neither is whole: the adapter gets none of them, so it says it is not configured.
  return { env: Object.fromEntries(names.map((n) => [n, ""])), owner: "none" };
}

/** Whether the platform offers its own account for `impl`: every stand-in variable set where the floor runs. */
export function platformOffers(impl: string, platformEnv: NodeJS.ProcessEnv): boolean {
  const account = TOOL_ACCOUNTS[impl];
  return Boolean(account && account.credentials.every((c) => c.optional || (c.platform !== null && (platformEnv[c.platform] ?? "") !== "")));
}
