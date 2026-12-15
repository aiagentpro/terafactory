// `terafactory init` — one-time consumer-project setup.
// Writes agentic.config.yaml, AGENTS.md (or appends fenced block),
// WORKFLOW.md (the agent's standard work), AGENTS.memory.md, .gitignore,
// .env.example.tera, docs/decisions/ and renovate.json.
// Idempotent — re-runs update generated sections; never overwrite
// human-edited files.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOW_MD } from "../config/default-workflow.ts";


// Markdown files (AGENTS.md) use HTML comment markers.
const MD_FENCE_START = "<!-- terafactory:start -->";
const MD_FENCE_END = "<!-- terafactory:end -->";

// .gitignore only recognises # as comments; HTML markers would be literal patterns.
const GI_FENCE_START = "# terafactory:start";
const GI_FENCE_END = "# terafactory:end";

const AGENTS_BLOCK = `${MD_FENCE_START}
## terafactory

This project uses terafactory, an autonomous software factory that
implements the OpenAI Symphony orchestration contract for any coding agent
and any tracker. The factory loop (\`terafactory run\`) reads ready tickets,
gives each one an isolated workspace, runs a coding-agent session from the
repository's \`WORKFLOW.md\`, and iterates on CI and review feedback until
the change merges or the line stops with a typed reason.

\`terafactory run\` runs the loop, \`terafactory floor\` serves the factory
floor, and \`terafactory certify verify\` checks a change's certificate;
\`terafactory --help\` lists every command.

When working in this repository as a coding agent:

- Read \`WORKFLOW.md\` before starting a ticket; its standard work is the
  factory's instruction to you and wins over this file.
- Never push, open pull requests, or move tickets yourself; the factory
  does that through its adapters after your session ends.
- Record durable lessons in \`AGENTS.memory.md\` only through
  \`terafactory record-outcome\`; never edit it by hand.
${MD_FENCE_END}`;

// The Symphony WORKFLOW.md a new project starts with: tracker settings for
// \`tracker: none\` and an empty body, so every agent gets the standard work
// terafactory ships now, whatever version wrote the file.

const GITIGNORE_BLOCK = `${GI_FENCE_START}
.terafactory/
# The learn step's lessons live on terafactory's records branch, not this one (ADR-082).
AGENTS.memory.md
# Rendered from AGENTS.memory.md by the learn step, so it follows the same rule.
project-context.md
_bmad/
_gstack/
.env
.env.*
${GI_FENCE_END}`;

// ─── Config template ──────────────────────────────────────────────────────────

// The generated config never depends on what happens to be installed on the
// operator's machine (principle M: same inputs → same artifact hash). gstack
// is a real, registered skill framework (cli/src/skills/gstack.ts) but it is
// opt-in only — the template shows how to add it, never auto-detects it.
function defaultConfig(projectName: string, defaultBase: string, languages: readonly string[]): string {
  // A repository with no code yet shows no language: none is guessed, and applying setup's checks sets them once it has some.
  const shown = languages.length > 0;
  const listed = shown ? languages.join(", ") : "other";
  return `# Terafactory project profile.
# Schema: factory/schema/agentic.config.schema.yaml in the terafactory package.
# Secrets are never stored here — adapters read them from the environment
# variables listed in .env.example.tera.

project:
  name: "${projectName}"
  languages: [${listed}]${" ".repeat(Math.max(1, 31 - 13 - listed.length))}# ${shown ? "as the repository's manifests showed; add more: [typescript, python]" : "no code yet: set from the repository when its checks are applied"}
  default_base: ${defaultBase}

  tracker: none                   # none | github | jira | linear | custom
  # tracker_key: "ENG"            # Jira / Linear project key; required when tracker is jira or linear.
  # tracker_issue_types:          # Override when your tracker uses non-default type names.
  #   epic: "Epic"
  #   story: "Story"
  git_host: none                  # none | github — github needs GH_TOKEN, or gh auth login
  deploy: none
  observability: none
  secrets: env-file
  notify: none

  environments: []

  # The project's checks by name; certify.required_gates lists command.<name> for each one
  # certification needs. A check is its command, or { run, report: { format, path } } when its
  # test runner writes a per-test report (junit-xml | tap | json-test-reporter | go-test).
  # e.g.  lint: "npm run lint"
  #       unit: { run: "npm test", report: { format: junit-xml, path: test-results.xml } }
  commands: {}                    # run through \`terafactory run-command <name>\`

# The loop's policy (design §3.3). Read at dispatch; never a runtime flag.
factory:
  harness: none                   # none | codex | claude-code | cline | opencode | kimi-code | dsh | auto
  autonomy: medium                # low | medium | high — translated into each agent's own permissions; never bypass-all
  allowed_commands: []            # optional tightening, e.g. [npm, git]
  runner: local                   # local | docker | github-actions | kubernetes | fargate
  max_concurrent: 5               # tickets built at once; overlapping ones still wait for each other
  max_attempts: 3
  timeout_minutes: 45
  budget:
    tokens_per_ticket: 2000000
    usd_per_ticket: 10
  auto_merge: true                # the factory merges each certified change; false = a person merges (ADR-084)

# Per-ticket-class runner overrides, beyond factory.runner's default (design §11.7).
runner:
  by_ticket_class: {}             # e.g. { migration: docker }
  max_concurrent: {}              # e.g. { docker: 4 }

# Certification policy — read from a trusted ref, never the revision under test (design §9.4).
certify:
  # trusted_policy_ref: "refs/heads/main:agentic.config.yaml"   # defaults to "<default_base>:agentic.config.yaml" when unset
  required_gates: []              # replaces the hardcoded required set
  on_inconclusive: not_certified  # fail | not_certified
  on_not_run: not_certified       # fail | not_certified
  freshness_ttl_s: 86400
  refuse_unsigned: false
  criteria_missing: fail          # fail | allow — a ticket with no acceptance criteria is not certified

# Production-eligibility release policy (design §10.2). Empty health[] = no canary gate configured yet.
release:
  health: []                      # [{ signal_id, adapter, threshold, window_s, soak_s }]
  on_inconclusive_health: rollback # rollback | halt

# Evidence-record continuity (design §9.2).
evidence:
  commit: false                   # true = also copy evidence records to docs/evidence/

# Halt-log and audit-chain retention (design §14.5).
audit:
  retention_days: 365

# Gate adapters used by the certificate station when the repo's CI lacks a check.
security:
  sast: none                      # terafactory; semgrep, snyk or sonar on an account
  # secrets: gitleaks or trivy; left unset, the platform scans with gitleaks (ADR-117 D5)
  deps: none                      # trivy, or snyk on an account
  halt_on_high: false

test:
  e2e: none                       # playwright
  contract: none                  # schemathesis

perf:
  provider: none                  # k6

db:
  provider: none                  # atlas

container:
  provider: none                  # docker

research:
  provider: jina                  # zero-key default

telemetry:
  share: false                    # opt-in aggregate outcome statistics; never code or prompts

context:
  providers: []                   # e.g. { id: codebase-memory, kind: mcp, command: "npx codebase-memory-mcp" }

skills:
  bmad:
    version: "6.6.0"
    install_path: _bmad           # spec-authoring escape hatch; never invoked by the loop
  # gstack:                       # optional Claude Code power-tool suite; add explicitly if wanted
  #   version: "0.11.1.0"         # pin from ~/.claude/skills/gstack/VERSION, or "latest"
  #   install_path: _gstack
`;
}

const DEFAULT_AGENTS_MD = (projectName: string): string =>
  `# AGENTS.md — ${projectName}

Project conventions, architecture notes, and harness instructions for AI
agents working in this repository. Machine-generated deltas go into
\`AGENTS.memory.md\` — never this file.

## Project conventions

<!-- How this project is built, tested and styled; setup adds what it found in the repository below. -->

## Architecture notes

<!-- Fill in as the project grows. Terafactory agents read this at every phase. -->

${AGENTS_BLOCK}
`;

const DEFAULT_AGENTS_MEMORY = `# AGENTS.memory.md

Machine-appended deltas from terafactory workflow exits.

## Decisions
## Patterns
## Anti-patterns
## Profile drift
## Release outcomes
## Run outcomes
`;

// ─── .env.example.tera ────────────────────────────────────────────────────────
// Template committed to the repo. Copy to .env and fill in only the vars your
// adapter choices require. Never commit the filled-in .env.
const ENV_EXAMPLE_TERA = `# terafactory environment variables
# Copy this file to .env, fill in the values for your active adapters, and
# add .env to your .gitignore. Never commit real secrets.
#
# An agent signs in with its own tool (claude auth login, codex login); no
# model key goes here for a local run. Only the variables for the tracker and
# git host you chose are needed; where to get each, and the least it may do,
# is in docs/credentials.md.

# ── Tracker ───────────────────────────────────────────────────────────────────

# GitHub  (tracker: github, git_host: github): or run gh auth login and leave blank
GH_TOKEN=
GH_REPO=

# Jira  (tracker: jira)
JIRA_API_TOKEN=
JIRA_BASE_URL=
JIRA_USER_EMAIL=

# Linear  (tracker: linear)
LINEAR_API_KEY=
LINEAR_TEAM_ID=

# ── Signing ───────────────────────────────────────────────────────────────────

# Written by terafactory signing init: the SSH key that signs certificates
TERA_SIGNING_SSH_KEY=

# ── Deploy ────────────────────────────────────────────────────────────────────

# Vercel  (deploy: vercel)
VERCEL_TOKEN=
VERCEL_ORG_ID=
VERCEL_PROJECT_ID=

# Fly.io  (deploy: fly)
FLY_API_TOKEN=
FLY_APP_NAME=

# ── Observability ─────────────────────────────────────────────────────────────

# Sentry  (observability: sentry)
SENTRY_AUTH_TOKEN=
SENTRY_ORG=
SENTRY_PROJECT=

# Langfuse  (observability: langfuse)
LANGFUSE_PUBLIC_KEY=
LANGFUSE_SECRET_KEY=

# ── Research ──────────────────────────────────────────────────────────────────

# Firecrawl  (research: firecrawl)
FIRECRAWL_API_KEY=

# ── Notify ────────────────────────────────────────────────────────────────────

# Slack  (notify: slack)
SLACK_BOT_TOKEN=
SLACK_CHANNEL=

# Discord  (notify: discord)
DISCORD_WEBHOOK_URL=
`;

const RENOVATE_CONFIG = JSON.stringify(
  {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: ["config:recommended"],
    packageRules: [
      {
        matchUpdateTypes: ["patch"],
        automerge: true,
      },
    ],
    ignorePaths: ["_bmad/**", "_gstack/**", ".terafactory/**"],
  },
  null,
  2,
) + "\n";

// ─── Core helpers ─────────────────────────────────────────────────────────────

function applyFenced(existing: string, block: string, fenceStart: string, fenceEnd: string): string {
  const startIdx = existing.indexOf(fenceStart);
  const endIdx = existing.indexOf(fenceEnd);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + fenceEnd.length);
    return before + block + after;
  }
  const sep = existing.endsWith("\n") ? "" : "\n";
  return existing + sep + "\n" + block + "\n";
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface InitOptions {
  readonly cwd: string;
  readonly projectName?: string;
  /** The branch policy is read from and changes land on; the repository's own when not given (`detectDefaultBase`). */
  readonly defaultBase?: string;
  /** The languages the repository's manifests show; none for a repository with no code yet. */
  readonly languages?: readonly string[];
  readonly forceOverwrite?: boolean;
}

export interface InitResult {
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly skipped: readonly string[];
}

/**
 * The branch changes land on, from the repository itself: origin's own HEAD
 * (what a clone checked out), else the first conventional name that exists
 * here or on origin, else main. `main` written for a repository whose default
 * is `dev` made the first bootstrap fail on a reference that was not there
 * (a consumer project's onboarding smoke).
 */
export function detectDefaultBase(cwd: string): string {
  const git = (...args: string[]): string => {
    const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 });
    return run.status === 0 ? run.stdout.trim() : "";
  };
  const head = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "");
  if (head !== "") return head;
  for (const name of ["main", "master", "dev", "develop", "trunk"]) {
    if (git("rev-parse", "--verify", "--quiet", `refs/heads/${name}`) !== "" || git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`) !== "") return name;
  }
  return "main";
}

export function runInit(opts: InitOptions): InitResult {
  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  const projectName = opts.projectName ?? "your-project";

  // 1. agentic.config.yaml
  const configPath = join(opts.cwd, "agentic.config.yaml");
  if (existsSync(configPath) && !opts.forceOverwrite) {
    skipped.push("agentic.config.yaml (already exists; use --force to overwrite)");
  } else {
    writeFileSync(configPath, defaultConfig(projectName, opts.defaultBase ?? detectDefaultBase(opts.cwd), opts.languages ?? []));
    opts.forceOverwrite ? updated.push("agentic.config.yaml") : created.push("agentic.config.yaml");
  }

  // 2. AGENTS.md — append fenced block if exists, create otherwise.
  const agentsPath = join(opts.cwd, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const existing = readFileSync(agentsPath, "utf8");
    const merged = applyFenced(existing, AGENTS_BLOCK, MD_FENCE_START, MD_FENCE_END);
    if (merged !== existing) {
      writeFileSync(agentsPath, merged);
      updated.push("AGENTS.md (harness block refreshed)");
    } else {
      skipped.push("AGENTS.md (harness block unchanged)");
    }
  } else {
    writeFileSync(agentsPath, DEFAULT_AGENTS_MD(projectName));
    created.push("AGENTS.md");
  }

  // 2b. WORKFLOW.md — the agent's instructions; never overwrite a project's own.
  const workflowPath = join(opts.cwd, "WORKFLOW.md");
  if (existsSync(workflowPath)) {
    skipped.push("WORKFLOW.md (preserved)");
  } else {
    writeFileSync(workflowPath, WORKFLOW_MD);
    created.push("WORKFLOW.md");
  }

  // 3. AGENTS.memory.md — never overwrite.
  const memoryPath = join(opts.cwd, "AGENTS.memory.md");
  if (existsSync(memoryPath)) {
    skipped.push("AGENTS.memory.md (preserved)");
  } else {
    writeFileSync(memoryPath, DEFAULT_AGENTS_MEMORY);
    created.push("AGENTS.memory.md");
  }

  // 4. .gitignore
  const gitignorePath = join(opts.cwd, ".gitignore");
  if (existsSync(gitignorePath)) {
    const existing = readFileSync(gitignorePath, "utf8");
    const fenced = existing.includes(GI_FENCE_START);
    const next = applyFenced(existing, GITIGNORE_BLOCK, GI_FENCE_START, GI_FENCE_END);
    if (fenced && next === existing) {
      skipped.push(".gitignore (terafactory block already present)");
    } else {
      // A block an older version wrote is replaced, so the files a later version generates are ignored in old projects too.
      writeFileSync(gitignorePath, next);
      updated.push(fenced ? ".gitignore (terafactory block refreshed)" : ".gitignore (terafactory block appended)");
    }
  } else {
    writeFileSync(gitignorePath, GITIGNORE_BLOCK + "\n");
    created.push(".gitignore");
  }

  // 5. .env.example.tera — committed template; real .env is gitignored.
  const envExamplePath = join(opts.cwd, ".env.example.tera");
  if (existsSync(envExamplePath) && !opts.forceOverwrite) {
    skipped.push(".env.example.tera (already exists; use --force to overwrite)");
  } else {
    writeFileSync(envExamplePath, ENV_EXAMPLE_TERA);
    opts.forceOverwrite ? updated.push(".env.example.tera") : created.push(".env.example.tera");
  }

  // 7. .terafactory/runtime/
  const runtimeDir = join(opts.cwd, ".terafactory", "runtime");
  if (!existsSync(runtimeDir)) {
    mkdirSync(runtimeDir, { recursive: true });
    created.push(".terafactory/runtime/");
  }

  // 8. docs/decisions/
  const decisionsDir = join(opts.cwd, "docs", "decisions");
  if (!existsSync(decisionsDir)) {
    mkdirSync(decisionsDir, { recursive: true });
    writeFileSync(
      join(decisionsDir, ".gitkeep"),
      "# Architecture decision records for this project.\n",
    );
    created.push("docs/decisions/");
  }

  // 9. renovate.json — dependency-update automation config. Never overwrite
  //    the consumer's existing config (they may have project-specific rules).
  const renovatePath = join(opts.cwd, "renovate.json");
  if (existsSync(renovatePath)) {
    skipped.push("renovate.json (already exists; consumer config preserved)");
  } else {
    writeFileSync(renovatePath, RENOVATE_CONFIG);
    created.push("renovate.json");
  }

  return { created, updated, skipped };
}
