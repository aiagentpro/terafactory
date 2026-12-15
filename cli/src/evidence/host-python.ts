// A check that runs on this machine's own Python never installs into it: the
// project's installs go into a virtual environment kept outside the checkout,
// so a gate or a bootstrap probe does not change the machine's global Python
// (a brownfield run left `pip --user` packages behind). In a sandbox the image
// is the isolation, so nothing is added there.

import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A script that runs Python or one of its tools; any other script is left untouched.
const PYTHON_USE = /(^|[\s;&|(])(python3?|pip3?|pytest|poetry|uv|pipenv|pdm|ruff|mypy|tox|nox|flake8|black)(\s|$)/;

/** The folder of the virtual environment for `worktree`: stable for one checkout, apart from every other. */
export function hostVenvDir(worktree: string): string {
  return join(tmpdir(), "tera-venvs", createHash("sha256").update(worktree).digest("hex").slice(0, 16));
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * `script` run inside the worktree's virtual environment: created on first
 * use, activated for the script, and `pip --user` (which a venv refuses)
 * dropped. A shell that already has one active is left to it. When python3
 * cannot make one the script stops and says what to install, rather than
 * writing into the machine's Python.
 */
export function inHostVenv(script: string, venvDir: string): string {
  if (!PYTHON_USE.test(script)) return script;
  const v = quote(venvDir);
  const prelude = [
    `if [ -z "\${VIRTUAL_ENV:-}" ]; then`,
    `  tera_venv=${v}`,
    `  [ -x "$tera_venv/bin/python" ] || python3 -m venv "$tera_venv" >/dev/null 2>&1 || { rm -rf "$tera_venv"; echo "terafactory: python3 -m venv failed, so the project's Python packages are not installed into this machine's Python; install the venv module (Debian: python3-venv) or use a sandbox" >&2; exit 1; }`,
    `  export VIRTUAL_ENV="$tera_venv" PATH="$tera_venv/bin:$PATH"`,
    `fi`,
  ].join("\n");
  return `${prelude}\n${script.replace(/(\bpip3?\s+install\b[^\n]*?)\s--user\b/g, "$1")}`;
}
