// The running terafactory version, bound into evidence and certificates as
// the producer's tool version (design.md §9.2, §9.5).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { terafactoryRoot } from "../adapters/loader.ts";

let cached: string | undefined;

/** `version` from the package's own package.json; throws if it cannot be read (an unversioned producer cannot be bound). */
export function terafactoryVersion(): string {
  if (cached === undefined) {
    const parsed = JSON.parse(readFileSync(join(terafactoryRoot(), "package.json"), "utf8")) as { version?: unknown };
    if (typeof parsed.version !== "string" || parsed.version === "") throw new Error("package.json has no version");
    cached = parsed.version;
  }
  return cached;
}

// What the factory runs: its own source and runtime files, as the package ships them.
const BUILD_DIRS = ["cli/src", "factory"];
let build: string | undefined;

/**
 * A digest of the factory's shipped source (`cli/src`, `factory/`), the same in every process of one release and
 * different after any change to it (ADR-097): a stop is recorded with the build that made it, so a release that
 * fixes the cause is a change Repair environment can act on, though the version string did not move.
 */
export function factoryBuild(): string {
  // A release that names its own build (its image digest) is taken at its word.
  const named = process.env["TERA_FACTORY_BUILD"] ?? "";
  if (/^sha256:[0-9a-f]{64}$/.test(named)) return named;
  if (build === undefined) {
    const root = terafactoryRoot();
    const h = createHash("sha256");
    const files = BUILD_DIRS.flatMap((d) => readdirSync(join(root, d), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name)))
      .sort();
    for (const f of files) h.update(relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
    build = `sha256:${h.digest("hex")}`;
  }
  return build;
}
