#!/usr/bin/env node
// Generates TypeScript types from every frozen JSON Schema contract
// (docs/design.md §15, principle C.3). Source of truth is always the
// .schema.yaml file; never hand-edit output under cli/src/types/generated/.
//
// Usage: node scripts/generate-types.mjs

import { compileFromFile } from "json-schema-to-typescript";
import { readdirSync, statSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname, relative, basename } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// Override target only for the freshness test (tests/types/generated-types.test.ts),
// which regenerates into a scratch directory to compare against committed output.
const OUT_DIR = process.env.TERA_TYPES_OUT_DIR ?? join(REPO_ROOT, "cli", "src", "types", "generated");

const SOURCES = [
  { root: join(REPO_ROOT, "factory", "schema", "contracts"), outSubdir: "" },
];
const STANDALONE_SOURCES = [
  join(REPO_ROOT, "factory", "schema", "agentic.config.schema.yaml"),
  join(REPO_ROOT, "factory", "schema", "epic-plan.schema.yaml"),
];

function walkSchemaFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkSchemaFiles(full));
    } else if (entry.endsWith(".schema.yaml")) {
      out.push(full);
    }
  }
  return out;
}

function outputPathFor(schemaPath, root, outSubdir) {
  const rel = relative(root, schemaPath).replace(/\.schema\.yaml$/, ".ts");
  return join(OUT_DIR, outSubdir, rel);
}

async function generateOne(schemaPath, outPath) {
  const banner = `/* eslint-disable */
/**
 * Generated from ${relative(REPO_ROOT, schemaPath)} by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (\`npm run generate:types\`).
 */
`;
  const ts = await compileFromFile(schemaPath, {
    cwd: dirname(schemaPath),
    unreachableDefinitions: true,
    bannerComment: "",
    style: { singleQuote: false },
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, banner + "\n" + ts);
}

async function main() {
  if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const jobs = [];
  for (const { root, outSubdir } of SOURCES) {
    for (const schemaPath of walkSchemaFiles(root)) {
      jobs.push([schemaPath, outputPathFor(schemaPath, root, outSubdir)]);
    }
  }
  for (const schemaPath of STANDALONE_SOURCES) {
    jobs.push([schemaPath, join(OUT_DIR, "config", basename(schemaPath).replace(/\.schema\.yaml$/, ".ts"))]);
  }

  for (const [schemaPath, outPath] of jobs) {
    await generateOne(schemaPath, outPath);
    console.log(`generated ${relative(REPO_ROOT, outPath)}`);
  }
  console.log(`\n${jobs.length} type files generated under cli/src/types/generated/.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
