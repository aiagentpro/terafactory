// Run-path audit: no orchestrator code path invokes an interactive
// planning framework (W4-PLAN-005, FR-PLAN-04, ADR-053). Spec authoring —
// BMad, Spec Kit or anything else — is a human-run escape hatch
// (`terafactory skill`); the loop only ever sees the spec file a ticket
// links. This walks every module reachable from the run-path roots and
// reports (1) any import of the skill-framework layer, (2) any import of
// a planning-framework package, (3) any code — comments excluded — that
// names a planning framework or the escape hatch.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** Directories whose modules form the orchestrator's run path. */
export const RUN_PATH_ROOTS = ["cli/src/loop", "cli/src/harness", "cli/src/runtime"] as const;

// The escape-hatch layer: only `terafactory skill` / `install` may reach it.
const SKILL_LAYER = [/^cli\/src\/skills\//, /^cli\/src\/cli\/skill\.ts$/];
const PLANNING_PACKAGE = /(^|[/@-])(bmad|bmad-method|spec-kit|speckit|specify-cli|openspec)([/-]|$)/i;
const PLANNING_NAME = /\b_?bmad\b|\bbmad:|spec[- ]?kit|\bspecify\s+(init|plan|tasks|implement)\b|\bopenspec\b|terafactory\s+skill\b|\bresolveSkillPath\b/i;

export type RunPathViolationKind = "imports_skill_layer" | "imports_planning_package" | "names_planning_framework";

export interface RunPathViolation {
  readonly module: string;
  readonly kind: RunPathViolationKind;
  readonly detail: string;
  /** Import chain from a run-path root to `module`. */
  readonly via: readonly string[];
}

// Group 1 is `type ` for a type-only import/export (erased at runtime — not a code path).
const IMPORT_PATTERN = /(?:^|[;\s])(?:import|export)\s+(type\s+)?(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

// A `/` after one of these (or at the start) begins a regex literal, not division.
const REGEX_PRECEDERS = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;

function startsRegex(code: string): boolean {
  const trimmed = code.trimEnd();
  const prev = trimmed.slice(-1);
  return REGEX_PRECEDERS.has(prev) || REGEX_KEYWORDS.test(trimmed);
}

/**
 * Removes // and block comments while leaving string, template and regex
 * literals (and any `//` or quote inside them) intact — a regex such as
 * /"?([^"]+)"?/ must not be mistaken for the start of a string.
 */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
    } else if (ch === "/" && startsRegex(out)) {
      let inClass = false;
      out += source[i++];
      while (i < source.length && source[i] !== "\n") {
        const c = source[i]!;
        if (c === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += c;
        i++;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\") out += source[i++];
        if (i < source.length) out += source[i++];
      }
      if (i < source.length) out += source[i++];
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function tsFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...tsFilesUnder(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

function resolveRelative(fromFile: string, spec: string): string | null {
  const base = resolve(dirname(fromFile), spec);
  for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Audits every module reachable from `roots` (repo-relative directories)
 * under `repoRoot`. Returns violations sorted by module then kind; an
 * empty list means the run path never reaches a planning framework.
 */
export function auditRunPath(repoRoot: string, roots: readonly string[] = RUN_PATH_ROOTS): RunPathViolation[] {
  const rel = (p: string) => relative(repoRoot, p).split("\\").join("/");
  const via = new Map<string, readonly string[]>();
  const queue: string[] = [];
  for (const root of roots) {
    for (const file of tsFilesUnder(join(repoRoot, root))) {
      if (!via.has(file)) {
        via.set(file, [rel(file)]);
        queue.push(file);
      }
    }
  }

  const violations: RunPathViolation[] = [];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const module = rel(file);
    const chain = via.get(file)!;
    if (SKILL_LAYER.some((re) => re.test(module))) {
      violations.push({ module, kind: "imports_skill_layer", detail: "the run path reaches the skill-framework escape hatch", via: chain });
      continue; // its own imports are the escape hatch's business, not the loop's
    }
    const code = stripComments(readFileSync(file, "utf8"));
    const named = code.match(PLANNING_NAME);
    if (named) violations.push({ module, kind: "names_planning_framework", detail: `code names a planning framework: ${JSON.stringify(named[0])}`, via: chain });

    for (const m of code.matchAll(IMPORT_PATTERN)) {
      const spec = m[2] ?? m[3];
      if (!spec || m[1] !== undefined) continue;
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (target !== null && !via.has(target)) {
          via.set(target, [...chain, rel(target)]);
          queue.push(target);
        }
      } else if (PLANNING_PACKAGE.test(spec)) {
        violations.push({ module, kind: "imports_planning_package", detail: `imports ${spec}`, via: chain });
      }
    }
  }
  return violations.sort((a, b) => (a.module === b.module ? a.kind.localeCompare(b.kind) : a.module.localeCompare(b.module)));
}
