// vitest collects only what its `include` names, so a project whose include
// is `src/**` never runs a holdout test under `holdout/`: "No test files
// found", every criterion unproven. The copy the holdout runs in gets a
// config that is the project's own plus `holdout/` in its include, so the
// project's aliases, plugins and environment still apply.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file written in the holdout copy; never in the repository under test. */
export const HOLDOUT_VITEST_CONFIG = ".tera-holdout.vitest.config.mts";
// The project's config, the first that exists: vitest's own, then vite's.
const PROJECT_CONFIGS = ["vitest.config", "vite.config"].flatMap((n) => ["ts", "mts", "cts", "js", "mjs", "cjs"].map((e) => `${n}.${e}`));
const HOLDOUT_INCLUDE = "holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";
// A run that already names its config is the policy's to follow.
const NAMES_CONFIG = /(^|\s)(--config|-c)(\s|=)/;
const VITEST = /\bvitest(\s+run)?\b/;

/**
 * `run` with vitest told to collect `holdout/` too, in the copy at `cwd`; `run`
 * itself when it is not vitest, names its own config, or the project has none
 * (vitest's default include already takes a `holdout/` test).
 */
export function collectsHoldout(run: string, cwd: string): string {
  if (!VITEST.test(run) || NAMES_CONFIG.test(run)) return run;
  const base = PROJECT_CONFIGS.find((f) => existsSync(join(cwd, f)));
  if (base === undefined) return run;
  writeFileSync(join(cwd, HOLDOUT_VITEST_CONFIG), [
    "import { mergeConfig } from 'vitest/config';",
    `import base from './${base}';`,
    "export default async (env) => {",
    "  const resolved = typeof base === 'function' ? await base(env) : await base;",
    `  return mergeConfig(resolved, { test: { include: [${JSON.stringify(HOLDOUT_INCLUDE)}] } });`,
    "};",
    "",
  ].join("\n"));
  return run.replace(VITEST, (m) => `${m} --config ${HOLDOUT_VITEST_CONFIG}`);
}
