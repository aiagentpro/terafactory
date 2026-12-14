// An inspector proof that calls an interface nobody named. In the
// Track A run Codex's proofs for DEMO-3 imported mergeOperations from
// src/conflict.ts, a name neither the ticket, the PRD nor the repository
// gives; the builder, who never sees the proofs, had built mergeFieldEdits,
// and could not have satisfied them. Such a failure is the inspector's to
// correct, never the builder's: this finds the names a proof imports from the
// project's own modules that the change and the ticket both lack.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";

// Local git on an existing worktree; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// How many of a module's own names the inspector is shown; enough to choose from, never a whole file.
const MAX_EXPORTS = 20;

export interface InventedName {
  /** The module the proof imports it from, relative to the repository root. */
  readonly module: string;
  readonly name: string;
}

/** The names `proof` imports from modules inside the repository, by repository-relative module path. */
export function importedNames(proof: string, proofPath: string, root: string): InventedName[] {
  const out: InventedName[] = [];
  const local = (spec: string): string | null => {
    if (spec.startsWith(".")) {
      const path = normalize(join(dirname(proofPath), spec));
      return path.startsWith("..") || path.startsWith(sep) ? null : path;
    }
    // A Python dotted module that is a file or package in the repository.
    const asPath = spec.replace(/\./g, "/");
    return existsSync(join(root, `${asPath}.py`)) ? `${asPath}.py` : existsSync(join(root, asPath, "__init__.py")) ? `${asPath}/__init__.py` : null;
  };
  // JavaScript and TypeScript: import { a, b as c } from "./x".
  for (const m of proof.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const module = local(m[2]!);
    if (!module) continue;
    for (const part of m[1]!.split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (/^\w+$/.test(name)) out.push({ module, name });
    }
  }
  // A module held in a variable from a dynamic import, then read by property: m.name.
  for (const m of proof.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?import\(\s*["']([^"']+)["']\s*\)/g)) {
    const module = local(m[2]!);
    if (!module) continue;
    for (const use of proof.matchAll(new RegExp(`\\b${m[1]}\\.(\\w+)`, "g"))) out.push({ module, name: use[1]! });
  }
  // (await import("./x")).name
  for (const m of proof.matchAll(/\(\s*await\s+import\(\s*["']([^"']+)["']\s*\)\s*\)\s*\.(\w+)/g)) {
    const module = local(m[1]!);
    if (module) out.push({ module, name: m[2]! });
  }
  // Python: from pkg.mod import a, b as c
  for (const m of proof.matchAll(/^\s*from\s+([\w.]+)\s+import\s+\(?([\w,\s]+?)\)?\s*$/gm)) {
    const module = local(m[1]!);
    if (!module) continue;
    for (const part of m[2]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]!.trim();
      if (/^\w+$/.test(name)) out.push({ module, name });
    }
  }
  const seen = new Set<string>();
  return out.filter((n) => !seen.has(`${n.module}\0${n.name}`) && seen.add(`${n.module}\0${n.name}`));
}

/** Whether `name` appears as a word in any file tracked at the worktree's HEAD. */
function inRepository(worktree: string, name: string): boolean {
  return spawnSync("git", ["grep", "-q", "-w", "-F", name, "HEAD", "--"], { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).status === 0;
}

/**
 * The names a failing proof imports from the project's modules that neither
 * the change (the worktree's HEAD, which holds the base too) nor the ticket's
 * text names anywhere: an interface the inspector invented.
 */
export function inventedNames(proof: string, proofPath: string, worktree: string, ticket: string): InventedName[] {
  const words = new Set(ticket.match(/\w+/g) ?? []);
  return importedNames(proof, proofPath, worktree).filter((n) => !words.has(n.name) && !inRepository(worktree, n.name));
}

/** The names `module` defines at the worktree's HEAD, for the inspector to prove through instead. */
export function moduleNames(worktree: string, module: string): string[] {
  const shown = spawnSync("git", ["show", `HEAD:${module.split(sep).join("/")}`], { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (shown.status !== 0) return [];
  const text = shown.stdout;
  const js = [...text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+(\w+)/gm)].map((m) => m[1]!);
  const py = [...text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm)].map((m) => m[1]!).filter((n) => !n.startsWith("_"));
  return [...new Set([...js, ...py])].slice(0, MAX_EXPORTS);
}

/** What the inspector is told: each invented name, where its proof imports it, and what the change defines there. */
export function inventedText(found: readonly { readonly ac_id: string; readonly file: string; readonly names: readonly InventedName[] }[], worktree: string): string {
  return found.map((f) => {
    const byModule = new Map<string, string[]>();
    for (const n of f.names) byModule.set(n.module, [...(byModule.get(n.module) ?? []), n.name]);
    return [...byModule].map(([module, names]) => {
      const defined = moduleNames(worktree, module);
      const where = relative(".", module);
      return `- ${f.file} (${f.ac_id}) imports ${names.join(", ")} from ${where}, which neither the ticket nor the repository nor the change defines.${defined.length > 0 ? ` The change's ${where} defines: ${defined.join(", ")}.` : existsSync(join(worktree, module)) ? "" : ` The change has no ${where}.`}`;
    }).join("\n");
  }).join("\n");
}

/** The proof file's text, or "" when it cannot be read. */
export function proofText(filesDir: string, file: string): string {
  try {
    return readFileSync(join(filesDir, file), "utf8");
  } catch {
    // A proof that cannot be read invents nothing that can be named.
    return "";
  }
}

// How a proof lists a module's or an object's own names to find what it checks, in Python (ACQA-17: a test searched each module
// for "a list named like fixture/example/sample", and the builder added constants named to match). Each is read as code, not prose.
const PY_LISTING: readonly { readonly pattern: RegExp; readonly how: string }[] = [
  { pattern: /(?<![\w.])dir\(\s*[A-Za-z_]/, how: "dir()" },
  { pattern: /(?<![\w.])vars\(\s*[A-Za-z_]/, how: "vars()" },
  { pattern: /\bgetmembers\(/, how: "inspect.getmembers()" },
  { pattern: /\.__dict__\b/, how: "__dict__" },
];
// JavaScript's ways to list what a module exports, applied to a module the proof imported whole.
const JS_LISTING = (name: string): RegExp => new RegExp(`(?:Object\\.(?:keys|entries|values|getOwnPropertyNames)|Reflect\\.ownKeys)\\(\\s*${name}\\s*\\)|for\\s*\\(\\s*(?:const|let|var)\\s+\\w+\\s+in\\s+${name}\\b`);

/**
 * How `proof` finds what it checks by listing a module's or an object's own
 * names rather than calling what the ticket or the repository names: a
 * guess at how the change is built, which the builder, who never sees the
 * proof, can satisfy only by naming its internals to match. Empty when it
 * does no such thing.
 */
export function probedStructure(proof: string): string[] {
  const code = proof.split("\n").filter((l) => !/^\s*(?:#|\/\/|\*)/.test(l)).join("\n");
  const found = PY_LISTING.filter((l) => l.pattern.test(code)).map((l) => l.how);
  // A module bound whole: imported as a namespace, imported dynamically, or required (boutique #20: `m = require('./server.js')`, then `Reflect.ownKeys(m)`).
  const modules = [
    ...code.matchAll(/import\s+\*\s+as\s+(\w+)\s+from\s/g),
    ...code.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?import\(/g),
    ...code.matchAll(/(?<![\w.$])(\w+)\s*=\s*require\(\s*['"`]/g),
  ].map((m) => m[1]!);
  if (modules.some((m) => JS_LISTING(m).test(code)) || /(?:Object\.(?:keys|entries|values|getOwnPropertyNames)|Reflect\.ownKeys)\(\s*(?:(?:await\s+)?import|require)\(/.test(code)) found.push("the module's exported keys");
  return found;
}

/** What the inspector is told about a proof that lists names to find what it checks. */
export function probedStructureText(file: string, acId: string, how: readonly string[]): string {
  return `${file} (${acId}) finds what it checks by listing a module's or an object's names (${how.join(", ")}), so it guesses how the change is built: the builder never sees your tests and could satisfy it only by naming its internals to match. Call the function, command or endpoint the ticket or the repository names with an input, and assert on what it returns or does`;
}

// File names a proof asserts exist:a string literal that is a file name with an extension a project's documents and sources have.
const PATH_LITERAL = /["']([A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:md|markdown|rst|txt|json|ya?ml|toml|csv|html|ini|cfg|sql|sh|py|ts|tsx|js|jsx|mjs|go|rs|java|rb|php))["']/g;
// How many of the change's own files the inspector is shown beside a name it invented.
const MAX_SIBLINGS = 12;

export interface InventedPath {
  /** The file name the proof relies on, as the proof writes it. */
  readonly literal: string;
  /** Files at the change's HEAD of the same kind whose names share words with it: what the builder may have called it. */
  readonly siblings: readonly string[];
}

/** Tracked files at the worktree's HEAD (the change, which holds the base too). */
function trackedFiles(worktree: string): string[] {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

const words = (name: string): string[] => name.replace(/\.[^.]+$/, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);

/**
 * The file names a proof requires that neither the ticket, the repository nor
 * the change has anywhere (ACQA-12): the ticket asked for "the connector
 * verification document" and named no file, the inspector's test required
 * docs/square-connector-verification.md, and the builder, who never sees
 * the proof, published docs/square-acuity-connector-verification.md. A
 * failure of that kind is the inspector's to correct, never the builder's:
 * the builder cannot know a name nobody gave it.
 */
export function inventedPaths(proof: string, proofPath: string, worktree: string, ticket: string): InventedPath[] {
  const literals = [...new Set([...proof.matchAll(PATH_LITERAL)].map((m) => m[1]!))];
  if (literals.length === 0) return [];
  const tracked = trackedFiles(worktree);
  const have = new Set(tracked.map((f) => f.split("/").at(-1)!));
  const proofName = proofPath.split(/[\\/]/).at(-1)!;
  const out: InventedPath[] = [];
  for (const literal of literals) {
    const base = literal.split("/").at(-1)!;
    // The proof's own file, the holdout folder, and a name the change, the repository or the ticket gives are not invented.
    if (base === proofName || /(^|\/)holdout(\/|$)/.test(literal) || have.has(base) || ticket.includes(base) || ticket.includes(literal)) continue;
    const ext = base.split(".").at(-1)!;
    const mine = new Set(words(base));
    const siblings = tracked.filter((f) => f.endsWith(`.${ext}`) && words(f.split("/").at(-1)!).some((w) => mine.has(w))).slice(0, MAX_SIBLINGS);
    out.push({ literal, siblings });
  }
  return out;
}

/** What the inspector is told: each file name it required that nobody gave, and what the change has that it may mean. */
export function inventedPathText(found: readonly { readonly ac_id: string; readonly file: string; readonly paths: readonly InventedPath[] }[]): string {
  return found.flatMap((f) => f.paths.map((p) => {
    const near = p.siblings.length > 0 ? ` The change has: ${p.siblings.join(", ")}.` : " The change has no file of that kind with a similar name.";
    return `- ${f.file} (${f.ac_id}) requires the file ${p.literal}, a name neither the ticket nor the repository gives, so the builder, who never sees your tests, could not know it.${near} Do not require a name the ticket does not state: find the file by what it is about (search the folder the ticket names for the words the criterion uses) and say in the failure what you searched.`;
  })).join("\n");
}
