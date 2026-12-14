// `terafactory skill <name>` — escape hatch invoker (per ADR-032 §4.4).
// Resolves a logical name (or `framework:name`) to a physical skill
// directory across all installed skill frameworks declared in the
// consumer's agentic.config.yaml.
//
// Currently this command exists in two roles:
//   - "skill"          — the v1 escape hatch invocation surface.
//   - "resolve-skill"  — backwards-compatible alias for harness adapters
//                        that pipe stdout into bash. Both route here.
//
// In its current form, the command resolves the path and prints it on
// stdout. Full skill execution (loading SKILL.md, running the LLM,
// writing artifacts under `.terafactory/artifacts/skills/<trace_id>/`)
// is out of scope for this implementation pass.

import { resolveSkillPath } from "../skills/resolver.ts";
import { loadConfig, type SkillsConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";

const HELP = `terafactory skill — resolve a logical skill name to a path

Usage:
  terafactory skill <name>
  terafactory skill <framework>:<name>

Examples:
  terafactory skill analyst             # search every declared framework
  terafactory skill bmad:agent-analyst  # only look in skills.bmad.install_path
  terafactory skill gstack:investigate

Resolution order (per ADR-032):
  1. Explicit namespace prefix → that framework's install_path
  2. Bare name → search each declared skills.<framework>.install_path
                 in declaration order, then factory/skills/
  3. Not found → exit 1

Spec authoring (FR-PLAN-04): run the skill in your own agent, commit the
spec it produces, and link it from the ticket with a line
\`Spec: <repo-relative path>\`. The loop never invokes a framework.
`;

export async function runResolveSkillCommand(args: readonly string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  const name = args[0];
  if (!name) {
    process.stderr.write(HELP);
    return 64;
  }

  const consumerRoot = process.cwd();
  let skills: SkillsConfig;
  try {
    const config = await loadConfig(consumerRoot, terafactoryRoot());
    skills = config.skills;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`terafactory skill: ${msg}\n`);
    return 1;
  }

  const path = resolveSkillPath({
    name,
    consumerRoot,
    factoryRoot: terafactoryRoot(),
    skills,
  });

  if (!path) {
    process.stderr.write(
      `terafactory skill: '${name}' not found in any declared skill framework.\n` +
        `Declared frameworks: ${Object.keys(skills).join(", ") || "(none)"}.\n` +
        `Run \`terafactory install\` if a framework is declared but not yet installed.\n`,
    );
    return 1;
  }

  process.stdout.write(path + "\n");
  return 0;
}
