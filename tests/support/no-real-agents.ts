/**
 * Loaded before every unit test (`npm test`, `npm run ci:quick`): puts stand-ins
 * for the real coding agents first on PATH, and fails the test file if any of
 * them ran, since a test that falls back to the developer's own agent starts
 * real sessions on their account and passes or fails by what is installed
 * (CLAUDE.md D: fixtures use none adapters only). Integration tests that need a
 * real agent run without it (`npm run test:integration`).
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** The agent binaries the harness clients and readiness checks launch by name. */
const AGENT_BINARIES = ["codex", "claude", "claude-agent-acp", "opencode", "kimi", "kimi-code", "gemini"] as const;

/** Exit code of a stand-in, distinct from an agent's own failures. */
const LEAK_EXIT = 97;
/** The shell's command-not-found code. */
const NOT_INSTALLED_EXIT = 127;

const dir = mkdtempSync(join(tmpdir(), "tera-no-agents-"));
const log = join(dir, "started.log");
for (const name of AGENT_BINARIES) {
  const shim = join(dir, name);
  // A version probe sees the agent as not installed, so detection never depends on the machine.
  writeFileSync(shim, `#!/bin/sh\n[ "$*" = "--version" ] && exit ${NOT_INSTALLED_EXIT}\nprintf '%s\\n' "${name} $*" >> '${log}'\necho 'a unit test started the real ${name}; inject a fake harness' >&2\nexit ${LEAK_EXIT}\n`);
  chmodSync(shim, 0o755);
}
process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;

process.on("exit", () => {
  const started = existsSync(log) ? readFileSync(log, "utf8").trim() : "";
  rmSync(dir, { recursive: true, force: true });
  if (started) {
    process.stderr.write(`\nA unit test started a real coding agent; inject a fake harness (inspectorHarness, agents) instead:\n${started}\n`);
    process.exitCode = 1;
  }
});
