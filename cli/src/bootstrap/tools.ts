// Package managers a project's commands call that a clean sandbox image does
// not carry (found by running the corpus: `uv: not found` in a python image).
// Each command runs in a container of its own, so a tool installed by the
// install step is gone by the test step: a command that uses a tool carries
// its own guard, which installs it at the version terafactory pins only when
// it is not already there. pnpm and yarn go through corepack, which a node
// image carries and which needs no write to the system's bin folder.

import { TOOL_VERSIONS } from "../runtime/runner/toolchain.ts";

// Put after the guards, so what they installed is found.
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

const PY_TOOLS = ["uv", "poetry", "pipenv", "pdm"] as const;
type PyTool = (typeof PY_TOOLS)[number];
const PINNED: Readonly<Record<PyTool, string | undefined>> = { uv: TOOL_VERSIONS.uv, poetry: TOOL_VERSIONS.poetry, pipenv: TOOL_VERSIONS.pipenv, pdm: undefined };

// A tool used as a command: at a line start, after `;`, `&&`, `||`, `|`, `(`, or as `poetry run`.
const usesTool = (script: string, tool: string): boolean => new RegExp(`(^|[\\n;&|(]|&&|\\|\\|)\\s*(?:\\w+=\\S+\\s+)*${tool}(\\s|$)`).test(script);

/** The guard that makes `tool` available in this container and on PATH, or nothing for a script that does not use it. */
function pythonToolGuard(tool: PyTool): string {
  const spec = PINNED[tool] ? `${tool}==${PINNED[tool]}` : tool;
  return `command -v ${tool} >/dev/null 2>&1 || python3 -m pip install --quiet --user ${spec} >/dev/null 2>&1 || python3 -m pip install --quiet --user --break-system-packages ${spec}`;
}

/**
 * `run` made self-sufficient for the package managers it calls. Idempotent:
 * a script that already carries a guard, or already goes through corepack, is
 * returned as it is.
 */
export function ensureTools(run: string): string {
  let script = run;
  // pnpm and yarn through corepack, which a node image has; an explicit corepack or npx call is left alone.
  script = script.replace(/(^|[\n;&|(]|&&|\|\|)(\s*)(?:(\w+=\S+\s+)*)(pnpm|yarn)(\s|$)/g, (m, lead: string, sp: string, envs: string | undefined, tool: string, tail: string) => {
    return `${lead}${sp}${envs ?? ""}corepack ${tool}${tail}`;
  });
  const guards: string[] = [];
  // bun comes from its npm package, which the registry allowlist reaches and which needs no write outside HOME.
  if ((usesTool(script, "bun") || usesTool(script, "bunx")) && !script.includes("command -v bun")) {
    guards.push('command -v bun >/dev/null 2>&1 || npm install --silent --no-audit --no-fund --global --prefix "$HOME/.local" bun');
  }
  for (const tool of PY_TOOLS) {
    if (usesTool(script, tool) && !script.includes(`command -v ${tool}`)) guards.push(pythonToolGuard(tool));
  }
  if (guards.length === 0) return script;
  return `${guards.join("\n")}\n${PATH_LINE}\n${script}`;
}

/** The first line of `run` that is the project's own command, past the guards ensureTools put before it: what a person is shown. */
export function ownCommand(run: string): string {
  const lines = run.split("\n");
  return lines.find((l) => l.trim() !== "" && !/^command -v \S+ >\/dev\/null 2>&1 \|\| /.test(l) && l !== PATH_LINE) ?? lines[0]!;
}
