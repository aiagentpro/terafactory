// The toolchain versions a repository states itself (BOOT.3, docs/
// bootstrap-loop.md §5): `.nvmrc`, `engines`, `.tool-versions`, `go.mod`,
// `rust-toolchain`, `global.json`, `.python-version`, `requires-python`.
// design.md §5261 listed these as unread; a recipe that ignores them builds
// with whatever the sandbox image happens to carry. Only what a file says is
// returned, and only as a version number: a channel name ("stable", "lts/*")
// is not a version and is left out. Pure reads, never executed.

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";

import type { RecipeToolchain } from "./recipe.ts";

type Name = RecipeToolchain["name"];

const MAX_FILE_BYTES = 256 * 1024;

function read(root: string, rel: string): string | null {
  const path = join(root, rel);
  try {
    return existsSync(path) && statSync(path).isFile() && statSync(path).size <= MAX_FILE_BYTES ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** The first version number in `text` as `20`, `3.12` or `1.22.4`; null when it holds none ("lts/*", "stable", "latest"). */
export function versionIn(text: string): string | null {
  const m = /(?:^|[^0-9.])v?(\d+(?:\.\d+){0,2})(?![0-9A-Za-z_-])/.exec(text.trim().split("\n")[0] ?? "");
  return m ? m[1]! : null;
}

// `.tool-versions` (asdf, mise) names tools its own way.
const TOOL_VERSIONS_NAMES: Readonly<Record<string, Name>> = { nodejs: "node", node: "node", python: "python", golang: "go", go: "go", rust: "rust", java: "java", ruby: "ruby", dotnet: "dotnet", "dotnet-core": "dotnet", php: "php" };

/** The versions stated in `dir` (from the repository root), each with the file that states it. */
export function toolVersionsIn(root: string, dir: string): RecipeToolchain[] {
  const at = (f: string): string => (dir === "." ? f : `${dir}/${f}`);
  const out: RecipeToolchain[] = [];
  const add = (name: Name, version: string | null, source: string): void => {
    if (version && !out.some((t) => t.name === name)) out.push({ name, version, source });
  };

  const nvmrc = read(root, at(".nvmrc")) ?? null;
  if (nvmrc !== null) add("node", versionIn(nvmrc), at(".nvmrc"));
  const nodeVersion = read(root, at(".node-version"));
  if (nodeVersion !== null) add("node", versionIn(nodeVersion), at(".node-version"));
  const pkg = read(root, at("package.json"));
  if (pkg) {
    try {
      const engines = (JSON.parse(pkg) as { engines?: { node?: unknown } }).engines;
      if (typeof engines?.node === "string") add("node", versionIn(engines.node), at("package.json"));
    } catch {
      // Not JSON: it states nothing.
    }
  }
  const pyVersion = read(root, at(".python-version"));
  if (pyVersion !== null) add("python", versionIn(pyVersion), at(".python-version"));
  const pyproject = read(root, at("pyproject.toml"));
  if (pyproject) {
    const v = /requires-python\s*=\s*["']\s*[>=~^!<]*\s*(3\.\d+)/.exec(pyproject)?.[1] ?? /^python\s*=\s*["'][\^~>=]*\s*(3\.\d+)/m.exec(pyproject)?.[1];
    add("python", v ?? null, at("pyproject.toml"));
  }
  const gomod = read(root, at("go.mod"));
  // A `toolchain` line is the version the module asks to be built with; `go` is the language version it needs at least.
  if (gomod) add("go", /^toolchain\s+go(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(gomod)?.[1] ?? /^go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(gomod)?.[1] ?? null, at("go.mod"));
  const rustToolchain = read(root, at("rust-toolchain.toml")) ?? read(root, at("rust-toolchain"));
  if (rustToolchain) add("rust", versionIn(/channel\s*=\s*["']([^"']+)["']/.exec(rustToolchain)?.[1] ?? rustToolchain), read(root, at("rust-toolchain.toml")) ? at("rust-toolchain.toml") : at("rust-toolchain"));
  const globalJson = read(root, at("global.json"));
  if (globalJson) {
    try {
      const v = (JSON.parse(globalJson) as { sdk?: { version?: unknown } }).sdk?.version;
      if (typeof v === "string") add("dotnet", versionIn(v), at("global.json"));
    } catch {
      // Not JSON: it states nothing.
    }
  }
  const tools = read(root, at(".tool-versions"));
  if (tools) {
    for (const line of tools.split("\n")) {
      const [tool, version] = line.replace(/#.*/, "").trim().split(/\s+/);
      const name = tool ? TOOL_VERSIONS_NAMES[tool] : undefined;
      if (name && version) add(name, versionIn(version), at(".tool-versions"));
    }
  }
  const javaVersion = read(root, at(".java-version")) ?? read(root, at(".sdkmanrc"));
  if (javaVersion) add("java", versionIn(/java=([\d.]+)/.exec(javaVersion)?.[1] ?? javaVersion), at(".java-version"));
  const ruby = read(root, at(".ruby-version"));
  if (ruby) add("ruby", versionIn(ruby), at(".ruby-version"));
  const target = dotnetTarget(root, dir);
  if (target) add("dotnet", target.version, target.source);
  // What the project's own container image is built from names the runtime it is meant to run on.
  for (const t of dockerfileVersions(read(root, at("Dockerfile")), at("Dockerfile"))) add(t.name, t.version, t.source ?? at("Dockerfile"));
  return out;
}

// Folders that hold build output or other projects' code, never this project's own project file.
const SKIP_FOLDERS: ReadonlySet<string> = new Set(["node_modules", "bin", "obj", ".git", "vendor", "packages"]);

/** The .NET the project targets (`net10.0` as `10.0`), from the first project file at most two folders below `dir`. */
function dotnetTarget(root: string, dir: string): { readonly version: string; readonly source: string } | null {
  const walk = (rel: string, depth: number): { version: string; source: string } | null => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries.filter((x) => x.isFile() && x.name.endsWith(".csproj")).sort((a, b) => a.name.localeCompare(b.name))) {
      const text = read(root, `${rel === "." ? "" : `${rel}/`}${e.name}`);
      const m = text ? /<TargetFrameworks?>[^<]*?\bnet(\d+)\.(\d+)\b/.exec(text) : null;
      if (m) return { version: `${m[1]}.${m[2]}`, source: `${rel === "." ? "" : `${rel}/`}${e.name}` };
    }
    if (depth >= 2) return null;
    for (const e of entries.filter((x) => x.isDirectory() && !x.name.startsWith(".") && !SKIP_FOLDERS.has(x.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const found = walk(`${rel === "." ? "" : `${rel}/`}${e.name}`, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(dir, 0);
}

// The images a Dockerfile builds FROM that name a language runtime, and which tool each is.
const FROM_IMAGES: readonly (readonly [RegExp, Name, (m: RegExpExecArray) => string])[] = [
  [/(?:^|\/)node:(\d+)/, "node", (m) => m[1]!],
  [/(?:^|\/)python:(\d+\.\d+)/, "python", (m) => m[1]!],
  [/(?:^|\/)golang:(\d+\.\d+(?:\.\d+)?)/, "go", (m) => m[1]!],
  [/(?:^|\/)ruby:(\d+\.\d+)/, "ruby", (m) => m[1]!],
  [/(?:^|\/)php:(\d+\.\d+)/, "php", (m) => m[1]!],
  [/(?:^|\/)rust:(\d+\.\d+)/, "rust", (m) => m[1]!],
  [/(?:eclipse-temurin|openjdk|amazoncorretto|temurin):(\d+)/, "java", (m) => m[1]!],
  [/dotnet\/(?:sdk|aspnet|runtime):(\d+\.\d+)/, "dotnet", (m) => m[1]!],
];

/** The runtime versions a Dockerfile's FROM lines name; the first of each tool wins. */
export function dockerfileVersions(text: string | null, source: string): RecipeToolchain[] {
  if (!text) return [];
  const out: RecipeToolchain[] = [];
  for (const line of text.split("\n")) {
    const from = /^\s*FROM\s+(?:--\S+\s+)?(\S+)/i.exec(line)?.[1];
    if (!from || from.includes("$")) continue;
    for (const [re, name, version] of FROM_IMAGES) {
      const m = re.exec(from);
      if (m && !out.some((t) => t.name === name)) out.push({ name, version: version(m), source });
    }
  }
  return out;
}

/** The versions across `dirs`: the first folder to state a tool's version decides it (the root is listed first). */
export function toolVersionsOf(root: string, dirs: readonly string[]): RecipeToolchain[] {
  const out: RecipeToolchain[] = [];
  for (const dir of dirs) for (const t of toolVersionsIn(root, dir)) if (!out.some((x) => x.name === t.name)) out.push(t);
  return out;
}
