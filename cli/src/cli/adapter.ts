// `terafactory adapter <category> <fn> [args...]` — harness-mode
// utility command. The harness LLM uses this to call any adapter
// from one place rather than knowing each impl's bash conventions.
//
// Reads the consumer's `agentic.config.yaml` to determine which
// impl is configured for the requested category, then dispatches
// via the adapter loader. Output is the adapter's JSON; exit code
// matches the adapter's success/failure.

import { callAdapter, terafactoryRoot, type AdapterCategory } from "../adapters/loader.ts";
import { loadConfig } from "../config/config-loader.ts";

const CATEGORIES: readonly AdapterCategory[] = [
  "tracker",
  "git",
  "deploy",
  "observability",
  "secrets",
  "notify",
];

function resolveImpl(category: AdapterCategory, project: { tracker: string; git_host: string; deploy: string; observability: string; secrets: string; notify: string }): string {
  switch (category) {
    case "tracker":      return project.tracker;
    case "git":          return project.git_host;
    case "deploy":       return project.deploy;
    case "observability": return project.observability;
    case "secrets":      return project.secrets;
    case "notify":       return project.notify;
    // security/test/perf/db/container/research/signing/review impls, and an extension's own categories, are resolved from their
    // own top-level config sections; harness callers pass --impl explicitly.
    // Fallback to "none" so the adapter lookup stays defined.
    case "security":
    case "test":
    case "perf":
    case "db":
    case "container":
    case "research":
    case "signing":
    case "review":
    default:
      return "none";
  }
}

const HELP = `terafactory adapter — call an adapter function from the harness

Usage:
  terafactory adapter <category> <function> [args...]

Categories: tracker | git | deploy | observability | secrets | notify

The impl is resolved from agentic.config.yaml (project.<category>).
Output is the adapter's JSON; non-zero exit on failure.

Examples:
  terafactory adapter tracker tera_tracker_get_issue ABC-1
  terafactory adapter tracker tera_tracker_add_comment ABC-1 "hello"
  terafactory adapter deploy tera_deploy_health_check prod
`;

export async function runAdapterCommand(args: readonly string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  const [category, fn, ...fnArgs] = args;
  if (!category || !fn) {
    process.stderr.write(HELP);
    return 64;
  }
  if (!(CATEGORIES as readonly string[]).includes(category)) {
    process.stderr.write(
      `terafactory adapter: unknown category "${category}". One of: ${CATEGORIES.join(", ")}\n`,
    );
    return 64;
  }

  const factoryRoot = terafactoryRoot();
  let impl: string;
  let trackerTypeEnv: NodeJS.ProcessEnv = {};
  try {
    const config = await loadConfig(process.cwd(), factoryRoot);
    impl = resolveImpl(category as AdapterCategory, {
      tracker: config.project.tracker,
      git_host: config.project.git_host,
      deploy: config.project.deploy,
      observability: config.project.observability,
      secrets: config.project.secrets,
      notify: config.project.notify,
    });
    const t = config.project.tracker_issue_types;
    trackerTypeEnv = {
      TERA_TRACKER_TYPE_EPIC: t.epic,
      TERA_TRACKER_TYPE_STORY: t.story,
      TERA_TRACKER_TYPE_TASK: t.task,
      TERA_TRACKER_TYPE_BUG: t.bug,
      TERA_TRACKER_TYPE_TEST: t.test,
    };
  } catch (err) {
    process.stderr.write(
      `terafactory adapter: cannot load agentic.config.yaml — ${err instanceof Error ? err.message : String(err)}\n` +
        `Run \`terafactory init\` first if this is a fresh project.\n`,
    );
    return 1;
  }

  const result = await callAdapter({
    category: category as AdapterCategory,
    impl,
    fn,
    args: fnArgs,
    repoRoot: process.cwd(),
    terafactoryRoot: factoryRoot,
    env: { ...process.env, ...trackerTypeEnv },
  });

  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  return result.exitCode ?? 1;
}
