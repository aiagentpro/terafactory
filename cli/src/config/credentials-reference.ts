// One reference of every credential terafactory asks for, written from the
// tables the doctor, the Connections page and the env template read, so it
// cannot drift from them. docs/credentials.md is this text.

import { GIT_HOST_ENV_REQS, TRACKER_ENV_REQS, type AdapterEnvMap, type EnvVarReq } from "./adapter-env.ts";
import { AGENT_CREDENTIAL_KINDS } from "../harness/agent-credentials.ts";

const AGENT_NAMES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };

function rows(title: string, map: AdapterEnvMap): string[] {
  const out: string[] = [];
  for (const [impl, reqs] of Object.entries(map)) {
    out.push(`### ${title}: ${impl}`, "", "| Variable | Required | What it is | Where to get it | Least it may do |", "|---|---|---|---|---|");
    for (const r of reqs as readonly EnvVarReq[]) {
      const required = r.optional ? "no" : r.orGhSignIn ? "yes (in development, or `gh auth login`)" : "yes";
      out.push(`| \`${r.var}\` | ${required} | ${r.hint} | ${r.url ? `<${r.url}>` : "its provider's settings"} | ${r.permissions ?? ""} |`);
    }
    out.push("");
  }
  return out;
}

export function credentialsMarkdown(): string {
  const lines: string[] = [
    "# Credentials",
    "",
    "Every value terafactory asks for, where to get it and the least it needs. This page is generated from the tables the `doctor` and the Connections page read; change those, not this file (`npm run docs:credentials`).",
    "",
    "On the hosted platform you enter these under **Connections**, which proves they work before saving and keeps them in the platform's encrypted store. The variable names below are the ones the engine reads; they matter only to the people who operate and develop terafactory.",
    "",
    "**GitHub on the platform** is your company's GitHub App, installed under Connections on the repositories you choose: no token and no `GITHUB_APP_*` values are entered. The GitHub rows below are the engine's own way in, for operators and development.",
    "",
    "## Trackers and the git host",
    "",
    ...rows("Tracker", TRACKER_ENV_REQS),
    ...rows("Git host", GIT_HOST_ENV_REQS),
    "## Agents",
    "",
    "Agents run on your organization's own key or cloud account, saved under Connections, Agent credentials; spend is on its bill. A person's subscription sign-in is not used. (Developing the engine on a laptop, the agent's own sign-in works too.)",
    "",
  ];
  for (const [agent, kinds] of Object.entries(AGENT_CREDENTIAL_KINDS)) {
    lines.push(`### ${AGENT_NAMES[agent] ?? agent}`, "", "| Credential | Variables | Where to get it |", "|---|---|---|");
    for (const k of kinds) {
      const vars = k.fields.map((f) => `\`${f.name}\`${f.optional ? " (optional)" : ""}`).join(", ");
      lines.push(`| ${k.label} | ${vars} | ${k.help ? `<${k.help.url}> — ${k.help.note}` : ""} |`);
    }
    lines.push("");
  }
  lines.push("## Signing", "", "| Variable | What it is |", "|---|---|", "| `TERA_SIGNING_SSH_KEY` | The engine's path to the SSH key that signs certificates, written by `terafactory signing init` in development. On the platform the signing key is kept by the platform and published to the records branch; nothing is entered. |", "");
  return lines.join("\n");
}
