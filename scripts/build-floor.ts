// Builds the floor client into factory/floor/ (design.md §13.1, §13.6):
// one bundled module, one stylesheet, the landing page's script and its
// captures of the floor, the self-hosted Geist fonts and the notices their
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

const FONTS: readonly [string, string][] = [
  [join(GEIST, "dist", "fonts", "geist-sans", "Geist-Variable.woff2"), "geist.woff2"],
  [join(GEIST, "dist", "fonts", "geist-mono", "GeistMono-Variable.woff2"), "geist-mono.woff2"],
];

const FONT_FACES = `@font-face{font-family:"Geist";src:url("/assets/fonts/geist.woff2") format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"Geist Mono";src:url("/assets/fonts/geist-mono.woff2") format("woff2");font-weight:100 900;font-display:swap}
`;

/** The brand mark: hazard tape in a rounded square, the andon colour on the page colour. */
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><pattern id="t" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="10" fill="#F2C230"/></pattern></defs><rect width="24" height="24" rx="6" fill="#101318"/><rect width="24" height="24" rx="6" fill="url(#t)"/><rect x="1" y="1" width="22" height="22" rx="5" fill="none" stroke="#F2C230" stroke-width="2"/></svg>
`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>terafactory floor</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/app.css">
<script type="module" src="/assets/app.js"></script>
</head>
<body>
<div id="app"></div>
</body>
</html>
`;

const LANDING = join(ROOT, "floor-client", "src", "legacy", "landing.ts");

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
  const registered = entries.length > 0 ? readFileSync(join(ROOT, "floor-client", "src", "legacy", "pages.css"), "utf8") : "";
  const css = FONT_FACES + tokenCss() + readFileSync(join(ROOT, "floor-client", "src", "styles.css"), "utf8") + registered;
  writeFileSync(join(assets, "app.css"), css);
  for (const [from, to] of FONTS) copyFileSync(from, join(assets, "fonts", to));
  writeFileSync(join(assets, "favicon.svg"), FAVICON);
  const notices = [
    "Third-party software shipped in the terafactory floor client.",
    "",
    "Geist and Geist Mono fonts (geist@1.7.2)",
    readFileSync(join(GEIST, "LICENSE.txt"), "utf8"),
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
