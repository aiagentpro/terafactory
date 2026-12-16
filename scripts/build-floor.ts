// Builds the floor client into factory/floor/:
// one bundled module, one stylesheet, the landing page's script and its
// captures of the floor, the self-hosted Geist and JetBrains Mono fonts, the brand marks and the notices their
// licences require. Deterministic: the same sources give
// the same bytes (CLAUDE.md M.3), so no timestamps or hashes of the clock.
// The open client is main.tsx alone (ADR-121); TERA_FLOOR_ENTRIES, a comma list of
// modules, adds the pages they register (the Enterprise build) and the landing script.

import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tokenCss } from "../floor-client/src/tokens.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "factory", "floor");
const GEIST = join(ROOT, "node_modules", "geist");
const JETBRAINS = join(ROOT, "node_modules", "@fontsource-variable", "jetbrains-mono");
const BRAND = join(ROOT, "docs", "brand");

const FONTS: readonly [string, string][] = [
  [join(GEIST, "dist", "fonts", "geist-sans", "Geist-Variable.woff2"), "geist.woff2"],
  [join(JETBRAINS, "files", "jetbrains-mono-latin-wght-normal.woff2"), "jetbrains-mono-latin.woff2"],
  [join(JETBRAINS, "files", "jetbrains-mono-latin-ext-wght-normal.woff2"), "jetbrains-mono-latin-ext.woff2"],
];

/** The logo and mark the floor draws, copied from the brand folder so the floor and the documentation share one source. */
const BRAND_FILES: readonly string[] = ["terafactory-primary.svg", "terafactory-inverse.svg", "terafactory-mark.svg", "favicon.svg", "favicon-16.png", "favicon-32.png", "favicon-64.png"];

// Unicode ranges as the fontsource stylesheet declares them, so a browser fetches the extended face only for text that needs it.
const FONT_FACES = `@font-face{font-family:"Geist";src:url("/assets/fonts/geist.woff2") format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"JetBrains Mono";src:url("/assets/fonts/jetbrains-mono-latin.woff2") format("woff2");font-weight:100 800;font-display:swap;unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:"JetBrains Mono";src:url("/assets/fonts/jetbrains-mono-latin-ext.woff2") format("woff2");font-weight:100 800;font-display:swap;unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Terafactory floor</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/assets/brand/favicon-32.png" type="image/png" sizes="32x32">
<meta name="theme-color" content="#000000">
<link rel="stylesheet" href="/assets/app.css">
<script type="module" src="/assets/app.js"></script>
</head>
<body>
<div id="app"></div>
</body>
</html>
`;

const LANDING = join(ROOT, "floor-client", "src", "extension", "landing.ts");

/** The extra modules bundled ahead of the client, from TERA_FLOOR_ENTRIES (repository-relative paths). */
export const floorEntries = (env: NodeJS.ProcessEnv = process.env): string[] => (env["TERA_FLOOR_ENTRIES"] ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "");

export async function buildFloor(outDir: string = OUT, entries: readonly string[] = floorEntries()): Promise<void> {
  const assets = join(outDir, "assets");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(assets, "fonts"), { recursive: true });
  // Registering modules run first, so every page is known before the client renders.
  const modules = [...entries.map((e) => resolve(ROOT, e)), join(ROOT, "floor-client", "src", "main.tsx")];
  await build({
    stdin: { contents: modules.map((m) => `import ${JSON.stringify(m)};`).join("\n"), resolveDir: ROOT, loader: "ts" },
    outfile: join(assets, "app.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: false,
    legalComments: "none",
    jsx: "automatic",
    jsxImportSource: "preact",
    logLevel: "warning",
  });
  if (entries.length > 0) {
    // The landing page's script runs before the body paints (it sets the theme), so it is a classic script, not a module.
    await build({
      entryPoints: [LANDING],
      outfile: join(assets, "landing.js"),
      bundle: true,
      format: "iife",
      target: "es2022",
      minify: true,
      sourcemap: false,
      legalComments: "none",
      logLevel: "warning",
    });
  }
  // Static files the pages reference as they are: the landing page's captures of the floor.
  cpSync(join(ROOT, "floor-client", "public"), assets, { recursive: true });
  // The registered pages bring their own styles with them, after the client's.
  const registered = entries.length > 0 ? readFileSync(join(ROOT, "floor-client", "src", "extension", "pages.css"), "utf8") : "";
  const css = FONT_FACES + tokenCss() + readFileSync(join(ROOT, "floor-client", "src", "styles.css"), "utf8") + registered;
  writeFileSync(join(assets, "app.css"), css);
  for (const [from, to] of FONTS) copyFileSync(from, join(assets, "fonts", to));
  mkdirSync(join(assets, "brand"), { recursive: true });
  for (const f of BRAND_FILES) copyFileSync(join(BRAND, f), join(assets, "brand", f));
  copyFileSync(join(BRAND, "favicon.svg"), join(assets, "favicon.svg"));
  const notices = [
    "Third-party software shipped in the Terafactory floor client.",
    "",
    "Geist font (geist@1.7.2)",
    readFileSync(join(GEIST, "LICENSE.txt"), "utf8"),
    "",
    "JetBrains Mono font (@fontsource-variable/jetbrains-mono@5.3.1)",
    readFileSync(join(JETBRAINS, "LICENSE"), "utf8"),
    "",
    "Preact (preact@10.29.8)",
    readFileSync(join(ROOT, "node_modules", "preact", "LICENSE"), "utf8"),
  ].join("\n");
  writeFileSync(join(assets, "THIRD_PARTY_NOTICES.txt"), notices);
  writeFileSync(join(outDir, "index.html"), PAGE);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await buildFloor();
  process.stdout.write(`floor client built into ${OUT}${floorEntries().length > 0 ? " with " + floorEntries().join(", ") : " (open)"}\n`);
}
