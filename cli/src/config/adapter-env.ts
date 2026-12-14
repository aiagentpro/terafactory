// The environment variables each tracker and git-host adapter reads
// (credentials and endpoints). Shared by `terafactory doctor`, which checks
// they are set, and the floor's Connections page, which asks for
// them. `secret` marks values that are shown only as "set", never echoed.

export interface EnvVarReq {
  readonly var: string;
  readonly hint: string;
  readonly secret?: boolean;
  /** Read when set but not required (doctor does not check it). */
  readonly optional?: boolean;
  /** Also met by the gh CLI signed in, which the GitHub adapters use when no token is set (ADR-066 D6). */
  readonly orGhSignIn?: boolean;
  /** Where a person gets the value. */
  readonly url?: string;
  /** The least the value must be allowed to do, and any note on whose account to use. */
  readonly permissions?: string;
}

export type AdapterEnvMap = Partial<Record<string, readonly EnvVarReq[]>>;

export const TRACKER_ENV_REQS: AdapterEnvMap = {
  jira: [
    { var: "JIRA_BASE_URL", hint: "Atlassian instance URL (https://your-org.atlassian.net)" },
    { var: "JIRA_USER_EMAIL", hint: "Atlassian account email" },
    {
      var: "JIRA_API_TOKEN",
      secret: true,
      hint: "Atlassian API token — Account Settings → Security → API tokens",
      url: "https://id.atlassian.com/manage-profile/security/api-tokens",
      permissions: "Create it as an account only the factory uses: every ticket assigned to that account in the active status is built. On the project the account needs Browse projects, Edit issues, Transition issues, Add comments and Assign issues.",
    },
  ],
  linear: [
    {
      var: "LINEAR_API_KEY",
      secret: true,
      hint: "Linear personal API key — Linear → Settings → API",
      url: "https://linear.app/settings/api",
      permissions: "A personal key acts as its owner: use a member only the factory uses, who may read and update issues in the team.",
    },
    { var: "LINEAR_TEAM_ID", optional: true, hint: "The team's id, when the project key does not find it (Linear → team settings)" },
  ],
  github: [
    {
      var: "GH_TOKEN",
      secret: true,
      orGhSignIn: true,
      hint: "GitHub token — Settings → Developer settings → Personal access tokens",
      url: "https://github.com/settings/personal-access-tokens/new",
      permissions: "A fine-grained token on the repository with Contents, Pull requests and Issues (read and write) and Metadata (read); or a classic token with the repo scope. Not needed when gh auth login is signed in as someone who may do this.",
    },
    { var: "GH_REPO", optional: true, hint: "owner/repo of the issues (defaults to this repository's remote)" },
    { var: "GITHUB_APP_ID", optional: true, hint: "To act as a GitHub App instead of a person (a Team Server): the App's ID, from its settings page" },
    { var: "GITHUB_APP_INSTALLATION_ID", optional: true, hint: "The App's installation ID on this repository's account: the number at the end of the installation's settings URL" },
    { var: "GITHUB_APP_PRIVATE_KEY", secret: true, optional: true, hint: "The App's private key: paste the whole .pem GitHub generated" },
  ],
};

export const GIT_HOST_ENV_REQS: AdapterEnvMap = {
  github: [
    {
      var: "GH_TOKEN",
      secret: true,
      orGhSignIn: true,
      hint: "GitHub token — Settings → Developer settings → Personal access tokens",
      url: "https://github.com/settings/personal-access-tokens/new",
      permissions: "A fine-grained token on the repository with Contents and Pull requests (read and write) and Metadata (read); or a classic token with the repo scope. Not needed when gh auth login is signed in as someone who may do this.",
    },
    { var: "GH_REPO", optional: true, hint: "owner/repo to open pull requests in (defaults to this repository's remote)" },
    { var: "GITHUB_APP_ID", optional: true, hint: "To act as a GitHub App instead of a person (a Team Server): the App's ID, from its settings page" },
    { var: "GITHUB_APP_INSTALLATION_ID", optional: true, hint: "The App's installation ID on this repository's account: the number at the end of the installation's settings URL" },
    { var: "GITHUB_APP_PRIVATE_KEY", secret: true, optional: true, hint: "The App's private key: paste the whole .pem GitHub generated" },
  ],
};
