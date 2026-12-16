// Writes THIRD_PARTY_NOTICES.md: every package installed with terafactory
// (its runtime dependency tree in package-lock.json), each with its licence
// and licence text, so the notices their permissive licences require travel
// with the package (ADR-076). Maintainer tooling; run `npm run notices` after
// a dependency change. tests/release/licence.test.ts fails while the file
// misses a package or names an old version.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimePackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  /** Where it installs, relative to the package root; one per lockfile entry. */
  readonly path: string;
  /** Installed only on the platforms it is built for (an esbuild binary, fsevents). */
  readonly optional: boolean;
}

interface LockEntry {
  readonly version?: string;
  readonly license?: string;
  readonly dev?: boolean;
  readonly extraneous?: boolean;
  readonly optional?: boolean;
}

// esbuild ships one binary package per platform; they share esbuild's licence and copyright.
const ESBUILD_PLATFORM = /^@esbuild\//;

/** Every package that installs with terafactory, from the lockfile, sorted by name. */
export function runtimePackages(root: string): RuntimePackage[] {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, LockEntry> };
  return Object.entries(lock.packages)
    .filter(([path, e]) => path !== "" && e.dev !== true && e.extraneous !== true)
    .map(([path, e]) => ({ name: path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length), version: e.version ?? "", license: e.license ?? "UNKNOWN", path, optional: e.optional === true }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function licenceText(root: string, path: string): string | null {
  const dir = join(root, path);
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  return file ? readFileSync(join(dir, file), "utf8").trim() : null;
}

/** Code a package carries inside its own files, under its own licence, which the package's metadata does not name. */
const BUNDLED: Readonly<Record<string, string>> = {
  unpdf: "Bundles PDF.js by Mozilla (its `dist/pdfjs.mjs`), under the Apache License 2.0: https://github.com/mozilla/pdf.js/blob/master/LICENSE",
};

/** The notices file for `root`'s runtime packages; esbuild's platform binaries are one entry under esbuild's licence. */
export function renderNotices(root: string): string {
  const packages = runtimePackages(root);
  const platforms = packages.filter((p) => ESBUILD_PLATFORM.test(p.name));
  const esbuild = packages.find((p) => p.name === "esbuild");
  const sections = packages.filter((p) => !ESBUILD_PLATFORM.test(p.name)).map((p) => {
    const text = licenceText(root, p.path) ?? (p.optional ? null : `${p.license} (licence file not found in the installed package)`);
    const extra = p.name === "esbuild" && platforms.length > 0
      ? `\nAlso covers its per-platform binaries, one of which installs on each machine: ${platforms.map((x) => `${x.name}@${x.version}`).join(", ")}.\n`
      : BUNDLED[p.name] ? `\n${BUNDLED[p.name]}\n` : "";
    return `## ${p.name}@${p.version}\n\nLicence: ${p.license}${p.optional ? " (installed only on the platforms it is built for)" : ""}\n${extra}\n${text === null ? `Distributed under the ${p.license} licence; its text is in the package as installed on the platforms it is built for.` : "```\n" + text + "\n```"}\n`;
  });
  return [
    "# Third-party notices",
    "",
    "terafactory is proprietary software (see `LICENSE`). It installs the",
    "third-party packages below, each under its own licence, which applies to",
    "that package only. The floor's browser assets carry their own notices in",
    "`factory/floor/assets/THIRD_PARTY_NOTICES.txt` (the Geist and JetBrains Mono fonts, SIL OFL 1.1).",
    "",
    `Generated from \`package-lock.json\` by \`npm run notices\`; ${packages.length} packages${esbuild && platforms.length > 0 ? `, of which ${platforms.length} are esbuild's per-platform binaries` : ""}.`,
    "",
    ...sections,
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  writeFileSync(join(root, "THIRD_PARTY_NOTICES.md"), renderNotices(root));
  process.stdout.write(`wrote THIRD_PARTY_NOTICES.md (${runtimePackages(root).length} packages)\n`);
}
