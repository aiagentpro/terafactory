// One reference of every credential terafactory asks for, written from the
// tables the doctor, the Connections page and the env template read, so it
// cannot drift from them. docs/credentials.md is this text.

import { GIT_HOST_ENV_REQS, TRACKER_ENV_REQS, type AdapterEnvMap, type EnvVarReq } from "./adapter-env.ts";
import { AGENT_CREDENTIAL_KINDS } from "../harness/agent-credentials.ts";
import { agentSignInCheck, signInHint } from "../harness/readiness.ts";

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

// The check and fix come from the same probes Settings and the doctor run.
function localAgentRows(): string[] {
  return Object.keys(AGENT_NAMES).map((agent) => {
    const check = agentSignInCheck(agent);
    const fix = (signInHint(agent) ?? "").split(": ").slice(1).join(": ");
    const extra = agent === "opencode" ? " (adds a provider), or a provider key in the environment" : "";
    return `| ${AGENT_NAMES[agent]} | ${check ? `\`${check}\`` : "none: its free models need no sign-in"} | ${fix ? `\`${fix}\`${extra}` : ""} |`;
  });
}

export function credentialsMarkdown(): string {
  const lines: string[] = [
    "# Credentials",
    "",
    "Every value terafactory asks for, where to get it and the least it needs. This page is generated from the tables the `doctor` and the Connections page read; change those, not this file (`npm run docs:credentials`).",
    "",
    "On a Team Server the organization enters these under **Connections**, which proves they work before saving and keeps them encrypted. The variable names below are the ones the engine reads from its environment.",
    "",
    "**GitHub on a Team Server** is a GitHub App, entered under Connections on the repositories you choose: no token is needed. The GitHub rows below are the engine's own way in, for local runs.",
    "",
    "## Trackers and the git host",
    "",
    ...rows("Tracker", TRACKER_ENV_REQS),
    ...rows("Git host", GIT_HOST_ENV_REQS),
    "## Agents",
    "",
    "### Running locally",
    "",
    "A local run (`terafactory run`, `terafactory floor` on one machine) uses the coding agent's own sign-in. Terafactory never signs anyone in, never stores that login and reads no keys from it. It only asks the agent whether it is signed in, with the vendor's own read-only command, and `terafactory doctor` and Settings show the result and the fix.",
    "",
    "| Agent | Check | Fix |",
    "|---|---|---|",
    ...localAgentRows(),
    "",
    "API keys and cloud accounts (the variables in the tables below) are optional on a local run: set them in the environment the run starts from if you prefer one. With no credential saved on a local floor, the session inherits that environment and the agent itself decides between a key and its own login by its vendor's rules; terafactory does not choose. An agent that is not signed in but has one of these in the environment (Claude Code: `ANTHROPIC_API_KEY` or a `CLAUDE_CODE_USE_*` switch; Codex: `OPENAI_API_KEY` or the Azure OpenAI endpoint and key) shows as ready on Settings and in `terafactory doctor`, saying it runs on a key in the environment; so does one with a credential saved on Connections. The check only sees that the variable is set, never its value, and does not ask the provider whether it works: a refused key still stops the ticket `agent_signin`. If you do save a credential for an agent on a local floor's Connections page, that session runs on it alone and the other credential variables in the environment are removed from it.",
    "",
    "A missing or refused sign-in stops the ticket `agent_signin` (or `agent_limit` when the account refused work), naming the agent and the vendor's own command; sign in, then `terafactory recover <unit> resume`.",
    "",
    "### On a Team Server",
    "",
    "On a Team Server (`TERA_SERVER_DATA` set) sessions run on a credential your organization saved under **Connections, Agent credentials**: each is tested with its provider before it is saved, and stored encrypted. A session with a saved credential gets that credential and none of the others the server may hold, and its spend is on that account's bill. Claude Code and Codex there are never run on one person's plan sign-in to the server's own CLI: with nothing saved, Claude Code runs only if the server's environment itself sets `ANTHROPIC_API_KEY` or a `CLAUDE_CODE_USE_*` cloud switch, Codex not at all, and Settings says to save one. OpenCode with nothing saved runs its free models. Every agent on a server also needs a model chosen in Settings.",
    "",
    "### Vendor terms",
    "",
    "Using a vendor's subscription login in automated or shared use is governed by that vendor's terms, which whoever operates Terafactory must check. Terafactory resells no model usage and takes no position on what any vendor's terms permit.",
    "",
    "### Keys and cloud accounts",
    "",
  ];
  for (const [agent, kinds] of Object.entries(AGENT_CREDENTIAL_KINDS)) {
    lines.push(`#### ${AGENT_NAMES[agent] ?? agent}`, "", "| Credential | Variables | Where to get it |", "|---|---|---|");
    for (const k of kinds) {
      const vars = k.fields.map((f) => `\`${f.name}\`${f.optional ? " (optional)" : ""}`).join(", ");
      lines.push(`| ${k.label} | ${vars} | ${k.help ? `<${k.help.url}> — ${k.help.note}` : ""} |`);
    }
    lines.push("");
  }
  lines.push("## Signing", "", "| Variable | What it is |", "|---|---|", "| `TERA_SIGNING_SSH_KEY` | The engine's path to the SSH key that signs certificates, written by `terafactory signing init` in development. On the platform the signing key is kept by the platform and published to the records branch; nothing is entered. |", "");
  return lines.join("\n");
}
