# Credentials

Every value terafactory asks for, where to get it and the least it needs. This page is generated from the tables the `doctor` and the Connections page read; change those, not this file (`npm run docs:credentials`).

On a Team Server the organization enters these under **Connections**, which proves they work before saving and keeps them encrypted. The variable names below are the ones the engine reads from its environment.

**GitHub on a Team Server** is a GitHub App, entered under Connections on the repositories you choose: no token is needed. The GitHub rows below are the engine's own way in, for local runs.

## Trackers and the git host

### Tracker: jira

| Variable | Required | What it is | Where to get it | Least it may do |
|---|---|---|---|---|
| `JIRA_BASE_URL` | yes | Atlassian instance URL (https://your-org.atlassian.net) | its provider's settings |  |
| `JIRA_USER_EMAIL` | yes | Atlassian account email | its provider's settings |  |
| `JIRA_API_TOKEN` | yes | Atlassian API token — Account Settings → Security → API tokens | <https://id.atlassian.com/manage-profile/security/api-tokens> | Create it as an account only the factory uses: every ticket assigned to that account in the active status is built. On the project the account needs Browse projects, Edit issues, Transition issues, Add comments and Assign issues. |

### Tracker: linear

| Variable | Required | What it is | Where to get it | Least it may do |
|---|---|---|---|---|
| `LINEAR_API_KEY` | yes | Linear personal API key — Linear → Settings → API | <https://linear.app/settings/api> | A personal key acts as its owner: use a member only the factory uses, who may read and update issues in the team. |
| `LINEAR_TEAM_ID` | no | The team's id, when the project key does not find it (Linear → team settings) | its provider's settings |  |

### Tracker: github

| Variable | Required | What it is | Where to get it | Least it may do |
|---|---|---|---|---|
| `GH_TOKEN` | yes (in development, or `gh auth login`) | GitHub token — Settings → Developer settings → Personal access tokens | <https://github.com/settings/personal-access-tokens/new> | A fine-grained token on the repository with Contents, Pull requests and Issues (read and write) and Metadata (read); or a classic token with the repo scope. Not needed when gh auth login is signed in as someone who may do this. |
| `GH_REPO` | no | owner/repo of the issues (defaults to this repository's remote) | its provider's settings |  |
| `GITHUB_APP_ID` | no | To act as a GitHub App instead of a person (a Team Server): the App's ID, from its settings page | its provider's settings |  |
| `GITHUB_APP_INSTALLATION_ID` | no | The App's installation ID on this repository's account: the number at the end of the installation's settings URL | its provider's settings |  |
| `GITHUB_APP_PRIVATE_KEY` | no | The App's private key: paste the whole .pem GitHub generated | its provider's settings |  |

### Git host: github

| Variable | Required | What it is | Where to get it | Least it may do |
|---|---|---|---|---|
| `GH_TOKEN` | yes (in development, or `gh auth login`) | GitHub token — Settings → Developer settings → Personal access tokens | <https://github.com/settings/personal-access-tokens/new> | A fine-grained token on the repository with Contents and Pull requests (read and write) and Metadata (read); or a classic token with the repo scope. Not needed when gh auth login is signed in as someone who may do this. |
| `GH_REPO` | no | owner/repo to open pull requests in (defaults to this repository's remote) | its provider's settings |  |
| `GITHUB_APP_ID` | no | To act as a GitHub App instead of a person (a Team Server): the App's ID, from its settings page | its provider's settings |  |
| `GITHUB_APP_INSTALLATION_ID` | no | The App's installation ID on this repository's account: the number at the end of the installation's settings URL | its provider's settings |  |
| `GITHUB_APP_PRIVATE_KEY` | no | The App's private key: paste the whole .pem GitHub generated | its provider's settings |  |

## Agents

### Running locally

A local run (`terafactory run`, `terafactory floor` on one machine) uses the coding agent's own sign-in. Terafactory never signs anyone in, never stores that login and reads no keys from it. It only asks the agent whether it is signed in, with the vendor's own read-only command, and `terafactory doctor` and Settings show the result and the fix.

| Agent | Check | Fix |
|---|---|---|
| Claude Code | `claude auth status` | `claude auth login` |
| Codex | `codex login status` | `codex login` |
| OpenCode | none: its free models need no sign-in | `opencode auth login` (adds a provider), or a provider key in the environment |

API keys and cloud accounts (the variables in the tables below) are optional on a local run: set them in the environment the run starts from if you prefer one. With no credential saved on a local floor, the session inherits that environment and the agent itself decides between a key and its own login by its vendor's rules; terafactory does not choose. An agent that is not signed in but has one of these in the environment (Claude Code: `ANTHROPIC_API_KEY` or a `CLAUDE_CODE_USE_*` switch; Codex: `OPENAI_API_KEY` or the Azure OpenAI endpoint and key) shows as ready on Settings and in `terafactory doctor`, saying it runs on a key in the environment; so does one with a credential saved on Connections. The check only sees that the variable is set, never its value, and does not ask the provider whether it works: a refused key still stops the ticket `agent_signin`. If you do save a credential for an agent on a local floor's Connections page, that session runs on it alone and the other credential variables in the environment are removed from it.

A missing or refused sign-in stops the ticket `agent_signin` (or `agent_limit` when the account refused work), naming the agent and the vendor's own command; sign in, then `terafactory recover <unit> resume`.

### On a Team Server

On a Team Server (`TERA_SERVER_DATA` set) sessions run on a credential your organization saved under **Connections, Agent credentials**: each is tested with its provider before it is saved, and stored encrypted. A session with a saved credential gets that credential and none of the others the server may hold, and its spend is on that account's bill. Claude Code and Codex there are never run on one person's plan sign-in to the server's own CLI: with nothing saved, Claude Code runs only if the server's environment itself sets `ANTHROPIC_API_KEY` or a `CLAUDE_CODE_USE_*` cloud switch, Codex not at all, and Settings says to save one. OpenCode with nothing saved runs its free models. Every agent on a server also needs a model chosen in Settings.

### Vendor terms

Using a vendor's subscription login in automated or shared use is governed by that vendor's terms, which whoever operates Terafactory must check. Terafactory resells no model usage and takes no position on what any vendor's terms permit.

### Keys and cloud accounts

#### Claude Code

| Credential | Variables | Where to get it |
|---|---|---|
| Anthropic API key | `ANTHROPIC_API_KEY` | <https://console.anthropic.com/settings/keys> — an API key of your organization's workspace; spend is on its bill |
| Amazon Bedrock | `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` (optional) | <https://console.aws.amazon.com/iam/> — an IAM user's keys that may invoke the Bedrock models in the region (bedrock:InvokeModel, bedrock:InvokeModelWithResponseStream) |
| Google Vertex AI | `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON` | <https://console.cloud.google.com/iam-admin/serviceaccounts> — a service account key with the Vertex AI User role on the project |
| Microsoft Foundry | `ANTHROPIC_FOUNDRY_RESOURCE`, `ANTHROPIC_FOUNDRY_API_KEY` | <https://ai.azure.com/> — the resource's name and one of its keys |

#### Codex

| Credential | Variables | Where to get it |
|---|---|---|
| OpenAI API key | `OPENAI_API_KEY` | <https://platform.openai.com/api-keys> — a project key; spend is on its bill |
| Azure OpenAI | `AZURE_OPENAI_BASE_URL`, `AZURE_OPENAI_API_KEY` | <https://portal.azure.com/> — the resource's endpoint and one of its keys |

#### OpenCode

| Credential | Variables | Where to get it |
|---|---|---|
| Anthropic API key | `ANTHROPIC_API_KEY` | <https://console.anthropic.com/settings/keys> — an API key of your organization's workspace; spend is on its bill |
| OpenAI API key | `OPENAI_API_KEY` | <https://platform.openai.com/api-keys> — a project key; spend is on its bill |
| OpenRouter API key | `OPENROUTER_API_KEY` | <https://openrouter.ai/keys> — a key with a credit limit set |
| Moonshot (Kimi) API key | `MOONSHOT_API_KEY` | <https://platform.moonshot.ai/console/api-keys> — an API key of your Moonshot account |
| Ollama Cloud API key | `OLLAMA_API_KEY` | <https://ollama.com/settings/keys> — an API key of your Ollama account |

## Signing

| Variable | What it is |
|---|---|
| `TERA_SIGNING_SSH_KEY` | The engine's path to the SSH key that signs certificates, written by `terafactory signing init` in development. On the platform the signing key is kept by the platform and published to the records branch; nothing is entered. |

