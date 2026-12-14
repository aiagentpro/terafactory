#!/usr/bin/env node
// Terafactory CLI entry. Loads the TypeScript source via tsx.
//
// .mjs extension forces Node.js to treat this as ESM regardless of
// package.json proximity — prevents CJS parse errors when invoked from
// an arbitrary working directory via `node /path/to/terafactory.mjs`.
//
// We ship cli/src/ (per package.json `files`) and run TS directly via
// the tsx ESM loader — there is no `npm run build` step. tsx is a
// runtime dependency exactly so this works inside a consumer's
// node_modules without a compile pass.
//
// When the bin is invoked from a freshly cloned repo (no `npm install`
// run yet) the tsx import fails with ERR_MODULE_NOT_FOUND. To keep
// `node cli/bin/terafactory.mjs <cmd>` working from a clone, we detect
// that case and bootstrap production deps once before retrying.

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const packageRoot = resolve(__dirname, "../..");
const sourcePath = resolve(__dirname, "../src/cli/main.ts");

async function loadTsx() {
  return import("tsx/esm/api");
}

function bootstrapDeps() {
  const pkgJson = resolve(packageRoot, "package.json");
  if (!existsSync(pkgJson)) {
    throw new Error(
      `terafactory: cannot locate package.json at ${pkgJson} to bootstrap dependencies`,
    );
  }
  process.stderr.write(
    "terafactory: tsx not found, running `npm install --omit=dev` in package root (one-time bootstrap)…\n",
  );
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(
    npmCmd,
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: packageRoot, stdio: "inherit" },
  );
  if (result.status !== 0) {
    throw new Error(
      `terafactory: bootstrap \`npm install\` failed with exit code ${result.status}`,
    );
  }
}

let tsx;
try {
  tsx = await loadTsx();
} catch (err) {
  if (err && err.code === "ERR_MODULE_NOT_FOUND") {
    bootstrapDeps();
    tsx = await loadTsx();
  } else {
    throw err;
  }
}

await tsx.tsImport(sourcePath, import.meta.url);
