// The environment recipe (BOOT.1, docs/bootstrap-loop.md §5): how a
// repository is installed, built and tested in the sandbox. It is
// configuration, not code: it lives under `runner.environment` in
// agentic.config.yaml, is changed only through the policy branch, and is read
// from the trusted ref. It says how to run the project and never which gates
// are required (FR-CERT-01), and it holds names, never secret values
// (principle B). Everything that reads or writes a recipe goes through
// `parseRecipe`, so a recipe from a config, an agent's patch or a baseline
// is judged by the same rules.

import { parse as parseYaml } from "yaml";

import type { CheckReport } from "../config/config-loader.ts";
import { detectSecretKinds } from "../harness/redaction.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";

export const RECIPE_SCHEMA_VERSION = 1 as const;

export interface RecipeCommand {
  readonly run: string;
  /** From the repository root; the workspace's own folder when absent. */
  readonly dir?: string;
  readonly timeout_s?: number;
}

export interface RecipeTest extends RecipeCommand {
  readonly report?: CheckReport;
}

export interface RecipeHoldout {
  /** The glob of files the inspector writes, as `test_commands` takes it. */
  readonly files: string;
  /** Runs one file: `{file}` stands for it. */
  readonly run: string;
  readonly dir?: string;
  /** An existing test run through `run` to prove the command works before it is trusted. */
  readonly canary?: string;
}

export interface RecipeWorkspace {
  readonly dir: string;
  /** The stack's name as the survey or the agent gives it: typescript, python, c, ... */
  readonly stack: string;
  /** The image this workspace's commands run in when it needs a toolchain the sandbox's own image lacks (swift, dotnet, ...). */
  readonly image?: string;
  readonly install?: RecipeCommand;
  readonly build?: RecipeCommand;
  readonly test?: RecipeTest;
  readonly holdout?: RecipeHoldout;
}

export interface RecipeService {
  readonly name: string;
  readonly image: string;
  readonly container_port: number;
  readonly port?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface RecipeToolchain {
  readonly name: "node" | "python" | "go" | "rust" | "java" | "dotnet" | "ruby" | "php";
  readonly version: string;
  /** The file the repository states it in. */
  readonly source?: string;
}

export type RecipeEnvSpec =
  | { readonly kind: "dummy" }
  /** A plain value the repository's own CI file states for its tests; never a secret (those become `dummy`). */
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "derived_from_service"; readonly service: string }
  | { readonly kind: "external"; readonly why?: string };

export interface RecipeProvenance {
  readonly derived_by?: "seed" | "agent" | "mixed";
  readonly iterations?: number;
  readonly base_revision?: string;
  readonly recipe_digest?: string;
}

export interface Recipe {
  readonly schema_version: typeof RECIPE_SCHEMA_VERSION;
  readonly system_packages: readonly string[];
  readonly toolchains: readonly RecipeToolchain[];
  readonly workspaces: readonly RecipeWorkspace[];
  readonly services: readonly RecipeService[];
  readonly env: Readonly<Record<string, RecipeEnvSpec>>;
  readonly provenance?: RecipeProvenance;
}

export function emptyRecipe(): Recipe {
  return { schema_version: RECIPE_SCHEMA_VERSION, system_packages: [], toolchains: [], workspaces: [], services: [], env: {} };
}

// Bounds a recipe a person can read and review; a larger one is a different problem.
export const MAX_RECIPE_WORKSPACES = 40;
const MAX_COMMAND_CHARS = 4_000;
const MAX_LIST = 200;
const PACKAGE = /^[a-z0-9][a-z0-9.+-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const VERSION = /^[0-9][0-9A-Za-z._+-]{0,31}$/;
const TOOLCHAINS: ReadonlySet<string> = new Set(["node", "python", "go", "rust", "java", "dotnet", "ruby", "php"]);
const REPORT_FORMATS: ReadonlySet<string> = new Set(["junit-xml", "tap", "json-test-reporter", "go-test"]);
const ENV_KINDS: ReadonlySet<string> = new Set(["dummy", "value", "derived_from_service", "external"]);
const MAX_ENV_VALUE_CHARS = 500;

// What a command a recipe runs must not do, wherever it came from: the sandbox contains the rest.
// Pipes into a shell, privilege escalation, and writes outside the repository are refused outright.
const UNSAFE_COMMAND: readonly (readonly [RegExp, string])[] = [
  [/(^|[\s;&|(])sudo(\s|$)/, "uses sudo"],
  [/\|\s*(sh|bash|zsh|dash)\b/, "pipes into a shell"],
  [/\bcurl\b[^\n|]*\|\s*\S*(sh|bash)\b/, "pipes a download into a shell"],
  [/\brm\s+(-[a-zA-Z]*\s+)*(\/|~|\$HOME|\.\.)(\s|$|\/)/, "removes outside the repository"],
  [/\bgit\s+push\b/, "pushes"],
  [/\b(ssh|scp)\s/, "reaches another machine over ssh"],
  [/\bchmod\s+(-R\s+)?[0-7]*7[0-7]*\s+\//, "changes permissions outside the repository"],
];

/** Why a command may not be in a recipe, or null. */
export function unsafeCommand(run: string): string | null {
  if (run.length > MAX_COMMAND_CHARS) return `is longer than ${MAX_COMMAND_CHARS} characters`;
  for (const [pattern, why] of UNSAFE_COMMAND) if (pattern.test(run)) return why;
  return null;
}

export type RecipeParse = { readonly ok: true; readonly recipe: Recipe } | { readonly ok: false; readonly problems: readonly string[] };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string, problems: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) problems.push(`${where}: unknown key "${k}"`);
}

function relativeDir(value: unknown, where: string, problems: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    problems.push(`${where}: a folder name`);
    return undefined;
  }
  if (value.startsWith("/") || value.split("/").includes("..")) {
    problems.push(`${where}: "${value}" is outside the repository`);
    return undefined;
  }
  return value;
}

function command(value: unknown, where: string, problems: string[], withReport = false): RecipeTest | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    problems.push(`${where}: an object with run`);
    return undefined;
  }
  onlyKeys(value, withReport ? ["run", "dir", "timeout_s", "report"] : ["run", "dir", "timeout_s"], where, problems);
  const run = value["run"];
  if (typeof run !== "string" || run.trim() === "") {
    problems.push(`${where}.run: a command`);
    return undefined;
  }
  const unsafe = unsafeCommand(run);
  if (unsafe) problems.push(`${where}.run: the command ${unsafe}`);
  const dir = relativeDir(value["dir"], `${where}.dir`, problems);
  const timeout = value["timeout_s"];
  if (timeout !== undefined && (!Number.isInteger(timeout) || (timeout as number) < 1)) problems.push(`${where}.timeout_s: a whole number of seconds`);
  let report: CheckReport | undefined;
  if (withReport && value["report"] !== undefined) {
    const r = value["report"];
    if (!isObject(r) || typeof r["format"] !== "string" || !REPORT_FORMATS.has(r["format"]) || typeof r["path"] !== "string" || r["path"] === "") problems.push(`${where}.report: a format and a path`);
    else report = { format: r["format"] as CheckReport["format"], path: r["path"] };
  }
  return { run, ...(dir ? { dir } : {}), ...(typeof timeout === "number" ? { timeout_s: timeout } : {}), ...(report ? { report } : {}) };
}

/**
 * A recipe from untrusted data (a config, an agent's patch, a stored file):
 * every field checked, unknown keys refused, commands refused when unsafe,
 * and no string allowed to carry a secret. Never throws.
 */
export function parseRecipe(value: unknown): RecipeParse {
  const problems: string[] = [];
  if (!isObject(value)) return { ok: false, problems: ["the recipe is not an object"] };
  onlyKeys(value, ["schema_version", "system_packages", "toolchains", "workspaces", "services", "env", "provenance"], "recipe", problems);
  if (value["schema_version"] !== RECIPE_SCHEMA_VERSION) problems.push(`recipe.schema_version: ${RECIPE_SCHEMA_VERSION} is the one this version reads`);

  const packages = value["system_packages"] ?? [];
  const systemPackages: string[] = [];
  if (!Array.isArray(packages) || packages.length > MAX_LIST) problems.push("recipe.system_packages: a list of package names");
  else for (const p of packages) {
    if (typeof p === "string" && PACKAGE.test(p)) systemPackages.push(p);
    else problems.push(`recipe.system_packages: "${String(p)}" is not a package name`);
  }

  const toolchains: RecipeToolchain[] = [];
  const tc = value["toolchains"] ?? [];
  if (!Array.isArray(tc) || tc.length > MAX_LIST) problems.push("recipe.toolchains: a list");
  else tc.forEach((t, i) => {
    const where = `recipe.toolchains[${i}]`;
    if (!isObject(t)) return void problems.push(`${where}: an object`);
    onlyKeys(t, ["name", "version", "source"], where, problems);
    if (typeof t["name"] !== "string" || !TOOLCHAINS.has(t["name"])) return void problems.push(`${where}.name: one of ${[...TOOLCHAINS].join(", ")}`);
    if (typeof t["version"] !== "string" || !VERSION.test(t["version"])) return void problems.push(`${where}.version: a version number`);
    toolchains.push({ name: t["name"] as RecipeToolchain["name"], version: t["version"], ...(typeof t["source"] === "string" && t["source"] !== "" ? { source: t["source"] } : {}) });
  });

  const workspaces: RecipeWorkspace[] = [];
  const ws = value["workspaces"] ?? [];
  if (!Array.isArray(ws) || ws.length > MAX_RECIPE_WORKSPACES) problems.push(`recipe.workspaces: a list of at most ${MAX_RECIPE_WORKSPACES}`);
  else ws.forEach((w, i) => {
    const where = `recipe.workspaces[${i}]`;
    if (!isObject(w)) return void problems.push(`${where}: an object`);
    onlyKeys(w, ["dir", "stack", "image", "install", "build", "test", "holdout"], where, problems);
    const dir = typeof w["dir"] === "string" && w["dir"] !== "" ? (relativeDir(w["dir"], `${where}.dir`, problems) ?? null) : null;
    if (dir === null) return void problems.push(`${where}.dir: a folder, "." for the root`);
    if (typeof w["stack"] !== "string" || w["stack"] === "") return void problems.push(`${where}.stack: a stack name`);
    let image: string | undefined;
    if (w["image"] !== undefined) {
      if (typeof w["image"] === "string" && IMAGE.test(w["image"])) image = w["image"];
      else problems.push(`${where}.image: an image reference`);
    }
    const install = command(w["install"], `${where}.install`, problems);
    const build = command(w["build"], `${where}.build`, problems);
    const test = command(w["test"], `${where}.test`, problems, true);
    let holdout: RecipeHoldout | undefined;
    if (w["holdout"] !== undefined) {
      const h = w["holdout"];
      if (!isObject(h) || typeof h["files"] !== "string" || typeof h["run"] !== "string" || h["files"] === "" || h["run"] === "") problems.push(`${where}.holdout: files and run`);
      else {
        onlyKeys(h, ["files", "run", "dir", "canary"], `${where}.holdout`, problems);
        const unsafe = unsafeCommand(h["run"]);
        if (unsafe) problems.push(`${where}.holdout.run: the command ${unsafe}`);
        const hd = relativeDir(h["dir"], `${where}.holdout.dir`, problems);
        holdout = { files: h["files"], run: h["run"], ...(hd ? { dir: hd } : {}), ...(typeof h["canary"] === "string" && h["canary"] !== "" ? { canary: h["canary"] } : {}) };
      }
    }
    workspaces.push({ dir, stack: w["stack"], ...(image ? { image } : {}), ...(install ? { install } : {}), ...(build ? { build } : {}), ...(test ? { test } : {}), ...(holdout ? { holdout } : {}) });
  });

  const services: RecipeService[] = [];
  const sv = value["services"] ?? [];
  if (!Array.isArray(sv) || sv.length > MAX_LIST) problems.push("recipe.services: a list");
  else sv.forEach((s, i) => {
    const where = `recipe.services[${i}]`;
    if (!isObject(s)) return void problems.push(`${where}: an object`);
    onlyKeys(s, ["name", "image", "container_port", "port", "env"], where, problems);
    if (typeof s["name"] !== "string" || !SERVICE_NAME.test(s["name"])) return void problems.push(`${where}.name: a service name`);
    if (typeof s["image"] !== "string" || !IMAGE.test(s["image"])) return void problems.push(`${where}.image: an image reference`);
    const port = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65_535;
    if (!port(s["container_port"])) return void problems.push(`${where}.container_port: a port`);
    if (s["port"] !== undefined && !port(s["port"])) return void problems.push(`${where}.port: a port`);
    let env: Record<string, string> | undefined;
    if (s["env"] !== undefined) {
      if (!isObject(s["env"]) || !Object.entries(s["env"]).every(([k, v]) => ENV_NAME.test(k) && typeof v === "string")) problems.push(`${where}.env: names and string values`);
      else env = s["env"] as Record<string, string>;
    }
    services.push({ name: s["name"], image: s["image"], container_port: s["container_port"], ...(typeof s["port"] === "number" ? { port: s["port"] } : {}), ...(env ? { env } : {}) });
  });

  const env: Record<string, RecipeEnvSpec> = {};
  const ev = value["env"] ?? {};
  if (!isObject(ev) || Object.keys(ev).length > MAX_LIST) problems.push("recipe.env: names mapped to how each is satisfied");
  else for (const [name, spec] of Object.entries(ev)) {
    const where = `recipe.env.${name}`;
    if (!ENV_NAME.test(name)) { problems.push(`${where}: not a variable name`); continue; }
    if (!isObject(spec) || typeof spec["kind"] !== "string" || !ENV_KINDS.has(spec["kind"])) { problems.push(`${where}.kind: dummy, derived_from_service or external`); continue; }
    onlyKeys(spec, ["kind", "service", "why", "value"], where, problems);
    if (spec["kind"] === "value") {
      if (typeof spec["value"] !== "string" || spec["value"].length > MAX_ENV_VALUE_CHARS || spec["value"].includes("\n")) problems.push(`${where}.value: a single-line value of at most ${MAX_ENV_VALUE_CHARS} characters`);
      else env[name] = { kind: "value", value: spec["value"] };
    } else if (spec["kind"] === "derived_from_service") {
      if (typeof spec["service"] !== "string" || spec["service"] === "") problems.push(`${where}.service: the service it comes from`);
      else env[name] = { kind: "derived_from_service", service: spec["service"] };
    } else if (spec["kind"] === "external") env[name] = { kind: "external", ...(typeof spec["why"] === "string" && spec["why"] !== "" ? { why: spec["why"] } : {}) };
    else env[name] = { kind: "dummy" };
  }
  for (const [name, spec] of Object.entries(env)) {
    if (spec.kind === "derived_from_service" && !services.some((s) => s.name === spec.service)) problems.push(`recipe.env.${name}: no service named "${spec.service}"`);
  }

  let provenance: RecipeProvenance | undefined;
  if (value["provenance"] !== undefined) {
    const p = value["provenance"];
    if (!isObject(p)) problems.push("recipe.provenance: an object");
    else {
      onlyKeys(p, ["derived_by", "iterations", "base_revision", "recipe_digest"], "recipe.provenance", problems);
      const by = p["derived_by"];
      provenance = {
        ...(by === "seed" || by === "agent" || by === "mixed" ? { derived_by: by } : {}),
        ...(Number.isInteger(p["iterations"]) ? { iterations: p["iterations"] as number } : {}),
        ...(typeof p["base_revision"] === "string" ? { base_revision: p["base_revision"] } : {}),
        ...(typeof p["recipe_digest"] === "string" ? { recipe_digest: p["recipe_digest"] } : {}),
      };
    }
  }

  // No string of a recipe may carry a secret: a recipe is read by people and committed (principle B.3).
  const kinds = detectSecretKinds(JSON.stringify(value), []);
  if (kinds.length > 0) problems.push(`the recipe carries a secret (${kinds.join(", ")})`);

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, recipe: { schema_version: RECIPE_SCHEMA_VERSION, system_packages: [...new Set(systemPackages)].sort(), toolchains, workspaces, services, env, ...(provenance ? { provenance } : {}) } };
}

/** The recipe in config text (`runner.environment`), or null when it has none; throws nothing. */
export function recipeFromConfigText(text: string): RecipeParse | null {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const runner = isObject(doc) ? doc["runner"] : undefined;
  const env = isObject(runner) ? runner["environment"] : undefined;
  return env === undefined || env === null ? null : parseRecipe(env);
}

/** The recipe without its provenance: everything that decides how the project runs. */
export function recipeBody(recipe: Recipe): Omit<Recipe, "provenance"> {
  return { schema_version: recipe.schema_version, system_packages: recipe.system_packages, toolchains: recipe.toolchains, workspaces: recipe.workspaces, services: recipe.services, env: recipe.env };
}

/**
 * The digest a recipe is cached and compared by: everything that decides how
 * the project runs, and none of its provenance, so a run that changed nothing
 * keeps the digest (NFR-BOOT-03).
 */
export function recipeDigest(recipe: Recipe): string {
  return canonicalDigest(recipeBody(recipe));
}

/** A recipe with its provenance stamped: who derived it, how many repairs, which revision, and its digest. */
export function withProvenance(recipe: Recipe, p: { readonly derived_by: "seed" | "agent" | "mixed"; readonly iterations: number; readonly base_revision: string }): Recipe {
  return { ...recipe, provenance: { ...p, recipe_digest: recipeDigest(recipe) } };
}
