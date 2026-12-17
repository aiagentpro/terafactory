// The seed recipe (BOOT.1/BOOT.2, docs/bootstrap-loop.md §4 step 1): what
// the deterministic detectors can say of a repository before anything is
// run. It is a hint, never a gate: the probe proves it and the repair agent
// corrects it. It looks deeper than the survey (workspaces up to
// MAX_DISCOVERY_DEPTH folders down), knows stacks the survey does not (C/C++,
// Swift, Dart, Elixir, Scala, ...), prefers the commands the project's own CI
// runs, and reads the versions the repository states. A stack it cannot name
// seeds an empty workspace the agent derives from the README and build files.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { stepsScript, type CheckReport } from "../config/config-loader.ts";
import { detectSecretKinds } from "../harness/redaction.ts";
import { detectChecks, packageChecksAt, stackChecks } from "../services/detect-checks.ts";
import { fsView, mapRepository, MANIFEST_DEPTH, NOT_SERVICES, stacksIn, type StackFound } from "../services/repo-survey.ts";
import { ensureTools } from "./tools.ts";
import { emptyRecipe, MAX_RECIPE_WORKSPACES, type Recipe, type RecipeEnvSpec, type RecipeService, type RecipeTest, type RecipeWorkspace } from "./recipe.ts";
import { toolVersionsIn, toolVersionsOf } from "./version-files.ts";
import { STACK_TOOLCHAINS } from "../runtime/runner/stack-images.ts";

/** How many folders below the root a workspace is looked for; a service in `services/payments/api/` is three. The survey's own depth, so both see the same services. */
export const MAX_DISCOVERY_DEPTH = MANIFEST_DEPTH;


interface Exotic {
  readonly stack: string;
  readonly install?: string;
  readonly build?: string;
  readonly test?: string;
  readonly packages?: readonly string[];
  readonly image?: string;
}

// Build files of stacks the survey does not know, and what the stack's own tool runs; each only seeds.
// A stack proven in its own image is proven in the one the ticket sandbox copies its toolchain from.
function exoticIn(dir: string, names: readonly string[], read: (f: string) => string): Exotic[] {
  const has = (f: string): boolean => names.includes(f);
  const out: Exotic[] = [];
  const hasSource = names.some((n) => /\.(c|cc|cpp|cxx|h|hpp)$/.test(n));
  if (has("CMakeLists.txt")) out.push({ stack: "c-cpp", build: "cmake -S . -B build && cmake --build build", test: "ctest --test-dir build --output-on-failure", packages: ["build-essential", "cmake"] });
  else if (has("meson.build")) out.push({ stack: "c-cpp", build: "meson setup build && meson compile -C build", test: "meson test -C build", packages: ["build-essential", "meson", "ninja-build"] });
  else {
    const makefile = ["GNUmakefile", "makefile", "Makefile"].find((f) => has(f));
    if (makefile) {
      const text = read(makefile);
      const target = /^test\s*:/m.test(text) ? "test" : /^check\s*:/m.test(text) ? "check" : null;
      out.push({ stack: hasSource ? "c-cpp" : "make", build: /^all\s*:|^build\s*:/m.test(text) ? "make" : undefined, ...(target ? { test: `make ${target}` } : {}), packages: ["build-essential", "make"] } as Exotic);
    }
  }
  if (has("Package.swift")) out.push({ stack: "swift", build: "swift build", test: "swift test", image: STACK_TOOLCHAINS.swift.image });
  if (has("pubspec.yaml")) {
    const flutter = /^\s*flutter\s*:/m.test(read("pubspec.yaml"));
    out.push(flutter ? { stack: "dart", install: "flutter pub get", test: "flutter test", image: STACK_TOOLCHAINS.flutter.image } : { stack: "dart", install: "dart pub get", test: "dart test", image: STACK_TOOLCHAINS.dart.image });
  }
  if (has("mix.exs")) out.push({ stack: "elixir", install: "mix local.hex --force && mix local.rebar --force && mix deps.get", test: "mix test", image: STACK_TOOLCHAINS.elixir.image });
  if (has("build.sbt")) out.push({ stack: "scala", test: "sbt -batch test" });
  if (has("stack.yaml")) out.push({ stack: "haskell", test: "stack test", image: STACK_TOOLCHAINS.haskell.image });
  else if (names.some((n) => n.endsWith(".cabal"))) out.push({ stack: "haskell", test: "cabal update && cabal test", image: STACK_TOOLCHAINS.haskell.image });
  if (has("deno.json") || has("deno.jsonc")) out.push({ stack: "deno", test: "deno test", image: STACK_TOOLCHAINS.deno.image });
  if (has("build.zig")) out.push({ stack: "zig", test: "zig build test" });
  if (has("project.clj")) out.push({ stack: "clojure", test: "lein test" });
  else if (has("deps.edn")) out.push({ stack: "clojure", test: "clojure -X:test" });
  if (has("dune-project")) out.push({ stack: "ocaml", build: "dune build", test: "dune test" });
  if (has("rebar.config")) out.push({ stack: "erlang", test: "rebar3 eunit" });
  if (has("Project.toml")) out.push({ stack: "julia", test: "julia --project -e 'using Pkg; Pkg.test()'" });
  void dir;
  return out;
}

interface FoundDir {
  readonly dir: string;
  readonly stacks: readonly StackFound[];
  readonly exotic: readonly Exotic[];
}

/** Every folder up to MAX_DISCOVERY_DEPTH holding something the project is built or tested with, root first. */
export function discoverDirs(root: string): FoundDir[] {
  const view = fsView(root);
  const found: FoundDir[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= MAX_RECIPE_WORKSPACES) return;
    let entries: { name: string; dir: boolean }[];
    try {
      entries = [...view.list(dir)];
    } catch {
      return;
    }
    const files = entries.filter((e) => !e.dir).map((e) => e.name);
    // A project with both pom.xml and a Gradle build (petclinic) is one project built two ways: the wrapper Maven's is run.
    const raw = stacksIn(view, dir);
    const hasMaven = raw.some((x) => x.language === "java" && x.manager?.startsWith("maven"));
    const stacks = hasMaven ? raw.filter((x) => !((x.language === "java" || x.language === "kotlin") && x.manager?.startsWith("gradle"))) : raw;
    // A build file is a weaker signal than a manifest: it names a stack only where no manifest does.
    const exotic = stacks.length === 0 ? exoticIn(dir, files, (f) => view.read(dir === "." ? f : `${dir}/${f}`)) : [];
    if (stacks.length > 0 || exotic.length > 0) found.push({ dir, stacks, exotic });
    if (depth >= MAX_DISCOVERY_DEPTH) return;
    for (const e of entries.filter((x) => x.dir).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || NOT_SERVICES.has(e.name)) continue;
      walk(dir === "." ? e.name : `${dir}/${e.name}`, depth + 1);
    }
  };
  walk(".", 0);
  return pruneReactorMembers(found);
}

type BuildKind = "maven" | "gradle" | "cargo" | "dotnet" | "cmake" | "make";

/** The builds a folder is the root of, for deciding which folders are only members of another's. */
function buildKindsOf(f: FoundDir): BuildKind[] {
  const out: BuildKind[] = [];
  for (const s of f.stacks) {
    if (s.language === "java" && s.manager?.startsWith("maven")) out.push("maven");
    else if ((s.language === "java" || s.language === "kotlin") && s.manager?.startsWith("gradle")) out.push("gradle");
    else if (s.language === "rust") out.push("cargo");
    else if (s.language === "dotnet") out.push("dotnet");
  }
  for (const x of f.exotic) {
    if (x.stack === "c-cpp" && x.build?.startsWith("cmake")) out.push("cmake");
    else if (x.stack === "c-cpp" && x.build?.startsWith("meson")) out.push("cmake");
    else if (x.stack === "make" || x.stack === "c-cpp") out.push("make");
  }
  return out;
}

const isAncestor = (a: string, d: string): boolean => a !== d && (a === "." || d.startsWith(`${a}/`));

/**
 * A module of a Maven or Gradle reactor, a member of a Cargo workspace, a
 * project of a .NET solution and a subdirectory of a CMake build is built by
 * its root's one command; run on its own it has no parent to resolve against.
 * Such a folder is left out, and what is left is what can be run.
 */
function pruneReactorMembers(found: readonly FoundDir[]): FoundDir[] {
  const kept: FoundDir[] = [];
  for (const f of found) {
    const owned = (kind: BuildKind): boolean => kept.some((k) => isAncestor(k.dir, f.dir) && (kind === "make" ? buildKindsOf(k).some((x) => x === "cmake" || x === "make") : buildKindsOf(k).includes(kind)) && (kind !== "cargo" || k.stacks.some((s) => s.language === "rust" && (s.workspace?.length ?? 0) > 0)));
    const stacks = f.stacks.filter((s) => {
      const kind: BuildKind | null = s.language === "java" && s.manager?.startsWith("maven") ? "maven" : (s.language === "java" || s.language === "kotlin") && s.manager?.startsWith("gradle") ? "gradle" : s.language === "rust" ? "cargo" : s.language === "dotnet" ? "dotnet" : null;
      return kind === null || !owned(kind);
    });
    const exotic = f.exotic.filter((x) => !(x.stack === "c-cpp" && x.build?.startsWith("cmake") ? owned("cmake") : x.stack === "c-cpp" || x.stack === "make" ? owned("make") : false));
    if (stacks.length > 0 || exotic.length > 0) kept.push({ dir: f.dir, stacks, exotic });
  }
  return kept;
}

const stripCd = (run: string, dir: string): string => (dir !== "." && run.startsWith(`cd ${dir} && `) ? run.slice(`cd ${dir} && `.length) : run);

// An image whose own toolchain a stack's commands need, when the sandbox's default image does not carry it.
function imageFor(stack: string, manager: string | null, version: string | undefined): string | undefined {
  const major = version?.split(".")[0];
  switch (stack) {
    case "javascript":
    case "typescript": return major ? `node:${major}-bookworm` : undefined;
    case "python": return `python:${version ?? "3"}-bookworm`;
    case "go": return `golang:${version ?? "1"}`;
    case "rust": return `rust:${version ?? "1"}`;
    case "java": return manager?.startsWith("maven") ? `maven:3-eclipse-temurin-${version ?? "21"}` : undefined;
    case "kotlin":
    case "gradle": return `gradle:8-jdk${version ?? "21"}`;
    // Bookworm, as the sandbox is: a ticket's sandbox copies this same image's Ruby (runtime/runner/toolchain.ts).
    case "ruby": return `ruby:${version ?? "3"}-bookworm`;
    case "php": return "composer:2";
    case "dotnet": return `mcr.microsoft.com/dotnet/sdk:${version ?? "8.0"}`;
    default: return undefined;
  }
}

// A check's report path is from the repository root; a recipe's is from its workspace, where the step runs and the probe reads it.
function testFrom(report: { format: CheckReport["format"]; path: string } | undefined, run: string, dir: string): RecipeTest {
  const inside = dir !== "." && report?.path.startsWith(`${dir}/`) ? report.path.slice(dir.length + 1) : report?.path;
  return { run, ...(report ? { report: { ...report, path: inside! } } : {}) };
}

function workspaceFor(root: string, f: FoundDir, jsRootManagesMembers: boolean, rootVersions: ReadonlyMap<string, string>): RecipeWorkspace[] {
  const out: RecipeWorkspace[] = [];
  // What the workspace's own files say wins over what the repository's first folder said (each Go service has its own go.mod).
  const versions = new Map(rootVersions);
  for (const t of toolVersionsIn(root, f.dir)) versions.set(t.name === "node" ? "javascript" : t.name, t.version);
  for (const s of f.stacks) {
    const lang = s.language;
    const base = { dir: f.dir, stack: lang };
    if (lang === "javascript" || lang === "typescript") {
      const c = packageChecksAt(root, f.dir);
      const install = c["install"] && !(jsRootManagesMembers && f.dir !== ".") ? { run: stripCd(c["install"].run, f.dir) } : undefined;
      const build = c["build"] ? { run: stripCd(c["build"].run, f.dir) } : undefined;
      const test = c["test_unit"] ? testFrom(c["test_unit"].report, stripCd(c["test_unit"].run, f.dir), f.dir) : undefined;
      const jsImage = imageFor(lang, s.manager, versions.get("javascript"));
      out.push({ ...base, ...(jsImage ? { image: jsImage } : {}), ...(install ? { install } : {}), ...(build ? { build } : {}), ...(test ? { test } : {}) });
      continue;
    }
    const checks = stackChecks(root, f.dir).find(([language]) => language === lang || (language === "gradle" && lang === "kotlin"))?.[1] ?? {};
    const install = checks["install"] ? { run: stripCd(checks["install"].run, f.dir) } : undefined;
    const test = checks["test_unit"] ? testFrom(checks["test_unit"].report, stripCd(checks["test_unit"].run, f.dir), f.dir) : undefined;
    const image = imageFor(lang, s.manager, versions.get(lang));
    out.push({ ...base, ...(image ? { image } : {}), ...(install ? { install } : {}), ...(test ? { test } : {}) });
  }
  for (const x of f.exotic) {
    out.push({
      dir: f.dir,
      stack: x.stack,
      ...(x.image ? { image: x.image } : {}),
      ...(x.install ? { install: { run: x.install } } : {}),
      ...(x.build ? { build: { run: x.build } } : {}),
      ...(x.test ? { test: { run: x.test } } : {}),
    });
  }
  return out;
}

const SKIPPED_ENV = new Set(["CI", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"]);
// A test script that fans out over the workspace's packages through a task runner.
const ORCHESTRATES = /\b(turbo|nx|lerna|wireit|rush)\b|\bpnpm\s+(-r|--recursive|-w\b|run\s+-r)|\byarn\s+workspaces\s+foreach|--workspaces?\b/;
// A step that runs a project's tests, as its own runner names it.
const RUNS_TESTS = /\b(pytest|vitest|jest|mocha|ava|go test|cargo (test|nextest)|mvn\b.*\b(test|verify)|gradle\w* .*\b(test|check)|rspec|phpunit|dotnet test|ctest|make (test|check)|npm (run )?test|yarn (run )?test|pnpm (run )?test|bun (run )?test|node --test|unittest|tox|nox|mix test|swift test|dart test|flutter test|sbt\b.*test)\b/;
// A line the CI reading writes for a step's or a job's plain environment.
const EXPORT_LINE = /^export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'$/;

/**
 * Lifts `export NAME='value'` lines out of a script into recipe env entries:
 * a plain value is kept as `value`; one that reads as a secret becomes `dummy`,
 * so a recipe never carries a credential and a test fixture's placeholder
 * still gets a non-empty value.
 */
export function hoistExports(script: string): { readonly script: string; readonly env: Record<string, RecipeEnvSpec> } {
  const env: Record<string, RecipeEnvSpec> = {};
  const kept: string[] = [];
  for (const line of script.split("\n")) {
    const m = EXPORT_LINE.exec(line.trim());
    if (!m || SKIPPED_ENV.has(m[1]!)) {
      if (!m) kept.push(line);
      continue;
    }
    const value = m[2]!.replace(/'\\''/g, "'");
    const secretLike = detectSecretKinds(`${m[1]}='${value}'`, []).length > 0 || value.length > 500 || value.includes("\n");
    env[m[1]!] = secretLike ? { kind: "dummy" } : { kind: "value", value };
  }
  return { script: kept.join("\n").trim(), env };
}

// A job that checks something other than behavior: types, style, syntax, docs, a coverage upload.
const NOT_TESTS = /\b(typing|typecheck|type-check|types?|mypy|pyright|tsc|lint|linter|ruff|flake8|pylint|eslint|prettier|format|fmt|style|phpcs|php -l|rubocop|clippy|docs?|mkdocs|sphinx|coverage|codecov|secrets?|gitleaks|trufflehog|scan|scans|dependabot|release|publish|deploy|label|benchmark|hardcoded|drift|contract|validate)\b/i;
// Browser and end-to-end suites need the whole application running: not a unit baseline, and never "the tests" here.
const E2E = /\b(e2e|end-to-end|playwright|cypress|selenium|puppeteer|detox|appium)\b/i;
// A job that needs a Docker daemon of its own: the sandbox does not have one to give.
const NEEDS_DOCKER = /\bdocker[\s-]compose\b|\bdocker\s+(compose|build|run|buildx)\b/i;

/** How well a CI check looks like "the project's tests": a per-test report, a test runner in its steps; a job that checks something else, or needs Docker, is not one. */
function testScore(name: string, check: { run: string; report?: unknown }): number {
  if (NEEDS_DOCKER.test(check.run) || E2E.test(name)) return 0;
  const runs = RUNS_TESTS.test(check.run);
  if (!runs && !check.report) return 0;
  // A runner named "tox -e typing" or "ruff" is the job's name for what it checks: that wins over the runner's word.
  if (NOT_TESTS.test(name) || (/\btox\b|\bnox\b/.test(check.run) && NOT_TESTS.test(check.run.split("\n").find((l) => /\b(tox|nox)\b/.test(l)) ?? ""))) return 0;
  return (check.report ? 3 : 0) + (runs ? 2 : 0) + (/test|unit|spec/i.test(name) ? 1 : 0);
}

/**
 * The CI's own machine-setup lines as what a sandbox runs: `apt-get install X`
 * becomes system packages, `pip install X` and `npm i -g X` become an install
 * into HOME (a sandbox user cannot write the system's), and what is only about
 * a developer's machine (brew, sudo systemctl, rustup) is dropped.
 */
export function toolchainSteps(lines: readonly string[]): { readonly install: string[]; readonly packages: string[] } {
  const install: string[] = [];
  const packages: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const apt = /^(?:sudo\s+)?apt(?:-get)?\s+install\s+(.+)$/.exec(line);
    if (apt) {
      for (const w of apt[1]!.split(/\s+/)) if (/^[a-z0-9][a-z0-9.+-]*$/.test(w) && !w.startsWith("-") && !packages.includes(w)) packages.push(w);
      continue;
    }
    const pip = /^(?:python3?\s+-m\s+)?pip3?\s+install\s+(.+)$/.exec(line);
    if (pip && !/(^|\s)-(r|e)\b|--requirement|--editable/.test(pip[1]!)) {
      const pkgs = pip[1]!.split(/\s+/).filter((w) => !w.startsWith("-"));
      if (pkgs.length > 0) install.push(`python3 -m pip install --quiet --user ${pkgs.join(" ")}`);
      continue;
    }
    const npmG = /^npm\s+(?:i|install)\s+(?:-g|--global)\s+(.+)$/.exec(line);
    if (npmG) install.push(`npm install --silent --no-audit --no-fund --global --prefix "$HOME/.local" ${npmG[1]!.split(/\s+/).filter((w) => !w.startsWith("-")).join(" ")}`);
  }
  return { install, packages };
}

/** The commands the project's own CI runs for its tests, as one workspace at the root; null when the CI shows none this machine can run. */
function workspaceFromCi(root: string): { workspace: RecipeWorkspace; env: Record<string, RecipeEnvSpec>; services: RecipeService[]; packages: string[]; mentions: string } | null {
  const detected = detectChecks(root);
  if (!detected.source || !detected.source.startsWith(".github/")) return null;
  const scored = Object.entries(detected.checks).map(([name, c]) => ({ name, c, score: testScore(name, c) })).sort((a, b) => b.score - a.score);
  const pick = scored[0];
  // A CI job that runs no tests (lint, a secret scan, a typecheck) is not the project's tests: the manifests speak for it.
  if (!pick || pick.score < 2) return null;
  const check = pick.c;
  const env: Record<string, RecipeEnvSpec> = {};
  for (const [k, v] of Object.entries(check.env ?? {})) {
    if (SKIPPED_ENV.has(k)) continue;
    env[k] = detectSecretKinds(`${k}='${v}'`, []).length > 0 || v.length > 500 || v.includes("\n") ? { kind: "dummy" } : { kind: "value", value: v };
  }
  // The steps the CI leaves to "the machine" (pip install pyyaml, apt-get install jq) are exactly what a clean sandbox needs run.
  const machine = toolchainSteps(detected.toolchain);
  const setup = (check.steps ?? []).filter((s) => s.setup);
  // A job often bundles what is not a test in front of its tests (a secret scan, a type check, a lint, a coverage upload):
  // a step that fails there would hide the tests behind it, so only the steps that prepare or run tests are kept.
  const rest = (check.steps ?? []).filter((s) => !s.setup && !E2E.test(`${s.name}\n${s.run}`) && (RUNS_TESTS.test(s.run) || !(NOT_TESTS.test(s.name) || NOT_TESTS.test(s.run.split("\n").find((l) => l.trim() !== "" && !l.trim().startsWith("#") && !l.trim().startsWith("export ") && !l.trim().startsWith("set ")) ?? ""))));
  const hoisted = (script: string): string => {
    const h = hoistExports(script);
    Object.assign(env, h.env);
    return h.script;
  };
  const installScript = [...machine.install, ...(setup.length > 0 ? [hoisted(stepsScript(setup))] : [])].join("\n");
  const install = installScript !== "" ? installScript : undefined;
  // With the browser suites and the non-test steps taken out, something must still run tests.
  if (check.steps && !check.report && !rest.some((s) => RUNS_TESTS.test(s.run))) return null;
  const body = check.steps ? (rest.length > 0 ? hoisted(stepsScript(rest)) : undefined) : hoisted(check.run);
  if (!body) return null;
  const services: RecipeService[] = (check.needs ?? []).filter((n) => n.image).map((n) => ({ name: n.name, image: n.image!, container_port: n.container_port ?? n.port, port: n.port, ...(n.env ? { env: { ...n.env } } : {}) }));
  const stack = mapRepository(root).stacks[0]?.language ?? "unknown";
  return { workspace: { dir: ".", stack, ...(install ? { install: { run: install } } : {}), test: testFrom(check.report, body, ".") }, env, services, packages: machine.packages, mentions: `${install ?? ""}\n${body}` };
}

// The port a data service's image listens on, for a compose service that publishes none.
const DEFAULT_PORT: readonly (readonly [RegExp, number])[] = [
  [/postgres|pgvector|timescale|supabase\/postgres/i, 5432], [/mysql|mariadb/i, 3306], [/mongo/i, 27017], [/redis|valkey/i, 6379], [/rabbitmq/i, 5672],
  [/kafka|redpanda/i, 9092], [/elasticsearch|opensearch/i, 9200], [/minio/i, 9000], [/nats/i, 4222], [/memcached/i, 11211], [/localstack/i, 4566],
];

/** Services the repository's compose files start, with the port each image listens on. */
function composeServices(root: string): RecipeService[] {
  const out: RecipeService[] = [];
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => /^(docker-compose(\..+)?|compose(\..+)?)\.ya?ml$/.test(n)).sort();
  } catch {
    return out;
  }
  for (const file of names.slice(0, 3)) {
    let doc: unknown;
    try {
      doc = parseYaml(readFileSync(join(root, file), "utf8"));
    } catch {
      continue;
    }
    const services = ((doc ?? {}) as { services?: Record<string, { image?: unknown; ports?: unknown[]; expose?: unknown[]; environment?: unknown }> }).services ?? {};
    for (const [name, svc] of Object.entries(services)) {
      if (typeof svc?.image !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/.test(svc.image)) continue;
      // Only data services the project's tests plausibly reach: the app itself is what is under test.
      if (!/postgres|mysql|mariadb|mongo|redis|valkey|rabbitmq|kafka|elasticsearch|opensearch|minio|nats|localstack|memcached/i.test(svc.image)) continue;
      const published = (svc.ports ?? []).map((p) => Number(String(p).replace(/\/(tcp|udp)$/, "").split(":").at(-1))).find((n) => Number.isInteger(n) && n >= 1 && n <= 65_535);
      // A service that publishes nothing (it is reached on the compose network) listens where its image does.
      const exposed = Array.isArray(svc.expose) ? Number(String(svc.expose[0]).replace(/\/(tcp|udp)$/, "")) : NaN;
      const port = published ?? (Number.isInteger(exposed) && exposed >= 1 && exposed <= 65_535 ? exposed : DEFAULT_PORT.find(([re]) => re.test(svc.image as string))?.[1]);
      if (!port) continue;
      const rawEnv: Record<string, unknown> = Array.isArray(svc.environment)
        ? Object.fromEntries((svc.environment as unknown[]).filter((x): x is string => typeof x === "string" && x.includes("=")).map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]))
        : svc.environment && typeof svc.environment === "object" ? (svc.environment as Record<string, unknown>) : {};
      const env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => [k, String(v)]));
      if (!out.some((s) => s.name === name)) out.push({ name, image: svc.image, container_port: port, ...(Object.keys(env).length > 0 ? { env } : {}) });
    }
  }
  return out;
}

const ENV_FILE = /^(\.env(\..+)?\.(example|sample|template|dist)|\.env\.example|env\.example)$/;
const ENV_NAME_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
// A variable whose name says which service it points at.
const DERIVED_BY_NAME: readonly (readonly [RegExp, RegExp])[] = [
  [/^(DATABASE_URL|POSTGRES(QL)?_(URL|URI)|PG_?URL)$/, /postgres|pgvector|timescale/i],
  [/^(REDIS_URL|REDIS_URI)$/, /redis|valkey/i],
  [/^(MONGO(DB)?_(URL|URI))$/, /mongo/i],
  [/^(MYSQL_URL|DATABASE_URL)$/, /mysql|mariadb/i],
];

function envFrom(root: string, services: readonly RecipeService[]): Record<string, RecipeEnvSpec> {
  const env: Record<string, RecipeEnvSpec> = {};
  let files: string[];
  try {
    files = readdirSync(root).filter((n) => ENV_FILE.test(n) && statSync(join(root, n)).isFile()).sort();
  } catch {
    return env;
  }
  for (const file of files) {
    for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
      const name = ENV_NAME_LINE.exec(line)?.[1];
      if (!name || env[name]) continue;
      const via = DERIVED_BY_NAME.find(([re, img]) => re.test(name) && services.some((s) => img.test(s.image)));
      const svc = via ? services.find((s) => via[1].test(s.image)) : undefined;
      // A variable is set only when something says it must be: a service it points at, the CI's own value, or a failure that names it.
      // Setting every name an example file lists to a dummy changes what a project does (a script that sees an API key goes live),
      // and an unset variable is what a developer's machine and a clean CI both have.
      if (svc) env[name] = { kind: "derived_from_service", service: svc.name };
    }
  }
  return env;
}

// Builds proven for services with no tests, at most: each is a probe, and a monorepo of untested packages must not make setup an hour of builds.
const MAX_BUILD_ONLY = 12;

/**
 * The build a workspace's own build file implies, for a service with no tests
 *: proven after the recipe, never part of it, so a build that needs
 * what this machine lacks (generated code, a private registry) is a finding,
 * not a broken environment. Undefined where nothing in the folder builds it.
 */
export function derivedBuild(root: string, w: Pick<RecipeWorkspace, "dir" | "stack">): string | undefined {
  const has = (f: string): boolean => existsSync(join(root, w.dir, f));
  switch (w.stack) {
    case "go": return has("go.mod") ? "go build ./..." : undefined;
    case "rust": return has("Cargo.toml") ? "cargo build --quiet" : undefined;
    case "dotnet": return "dotnet build -nologo -v q";
    case "python": return "python3 -m compileall -q -x '(^|/)(\\.venv|venv|node_modules)/' .";
    case "java":
    case "kotlin":
      // The wrapper through sh: a wrapper committed without its execute bit still runs (ADR-097).
      if (has("pom.xml")) return has("mvnw") ? "sh ./mvnw -q -DskipTests compile" : "mvn -q -DskipTests compile";
      if (has("build.gradle") || has("build.gradle.kts")) return has("gradlew") ? "sh ./gradlew --no-daemon -q classes" : "gradle --no-daemon -q classes";
      return undefined;
    case "typescript": {
      if (!has("tsconfig.json")) return undefined;
      try {
        const pkg = JSON.parse(readFileSync(join(root, w.dir, "package.json"), "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
        return pkg.dependencies?.["typescript"] !== undefined || pkg.devDependencies?.["typescript"] !== undefined ? "npx --no-install tsc --noEmit -p ." : undefined;
      } catch {
        // No readable package.json: nothing says the compiler is the project's.
        return undefined;
      }
    }
    default: return undefined;
  }
}

export interface Seeded {
  readonly recipe: Recipe;
  /** Services with no tests whose build file implies a build: proven after the recipe, never in it, and proposed as their check when it passes. */
  readonly build_only: readonly RecipeWorkspace[];
  /** Packages a root's orchestrator (turbo, nx, pnpm -r) runs for itself: left out of the recipe because the root covers them. */
  readonly covered_by_root: readonly string[];
  /** Folders a build file or manifest names that have no test command: they are installed for nothing, so they are left out and reported. */
  readonly uncovered: readonly string[];
}

/** The recipe the repository at `root` shows, before anything is run, and what it left out. Never throws for what a repository holds. */
export function seedWithNotes(root: string): Seeded {
  const dirs = discoverDirs(root);
  const toolchains = toolVersionsOf(root, dirs.map((d) => d.dir));
  const versions = new Map(toolchains.map((t) => [t.name === "node" ? "javascript" : t.name, t.version]));
  const rootStacks = dirs.find((d) => d.dir === ".")?.stacks ?? [];
  const jsRootManagesMembers = rootStacks.some((s) => (s.language === "javascript" || s.language === "typescript") && (s.workspace?.length ?? 0) > 0);

  const ci = workspaceFromCi(root);
  let workspaces: RecipeWorkspace[] = [];
  for (const f of dirs) workspaces.push(...workspaceFor(root, f, jsRootManagesMembers, versions));
  const env: Record<string, RecipeEnvSpec> = {};
  if (ci) {
    // The CI's job covers the root; folders its commands do not mention keep their own.
    const own = workspaces.find((w) => w.dir === ".");
    const rootCi: RecipeWorkspace = { ...ci.workspace, stack: own?.stack ?? ci.workspace.stack, ...(own?.image ? { image: own.image } : {}) };
    workspaces = [rootCi, ...workspaces.filter((w) => w.dir !== "." && !ci.mentions.includes(w.dir))];
    Object.assign(env, ci.env);
  }
  // A root whose test script runs every package through an orchestrator (turbo, nx, lerna, pnpm -r) covers its members:
  // each one run on its own would need its siblings built first, and a monorepo of forty packages is forty probes.
  const orchestrated: string[] = [];
  if (jsRootManagesMembers) {
    const rootTest = workspaces.find((w) => w.dir === ".")?.test?.run ?? "";
    let script = "";
    try {
      script = String(((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {})["test"] ?? "");
    } catch {
      // No readable root package.json: the CI's command alone decides.
    }
    if (ORCHESTRATES.test(script) || ORCHESTRATES.test(rootTest)) {
      const members = workspaces.filter((w) => w.dir !== "." && (w.stack === "javascript" || w.stack === "typescript"));
      orchestrated.push(...members.map((m) => m.dir));
      workspaces = workspaces.filter((w) => !members.includes(w));
    }
  }
  // A package manager the sandbox image lacks is installed by the command that uses it, at terafactory's pinned version.
  workspaces = workspaces.map((w) => ({
    ...w,
    ...(w.install ? { install: { ...w.install, run: ensureTools(w.install.run) } } : {}),
    ...(w.build ? { build: { ...w.build, run: ensureTools(w.build.run) } } : {}),
    ...(w.test ? { test: { ...w.test, run: ensureTools(w.test.run) } } : {}),
  }));
  // A workspace that only installs proves nothing and costs a probe: kept only when nothing in the repository tests.
  const anyTests = workspaces.some((w) => w.test);
  const untested = anyTests ? workspaces.filter((w) => !w.test && !w.build) : [];
  const buildOnly = untested.flatMap((w) => {
    const run = derivedBuild(root, w);
    return run ? [{ ...w, build: { run: ensureTools(run) } }] : [];
  }).slice(0, MAX_BUILD_ONLY);
  const uncovered: string[] = untested.filter((w) => !buildOnly.some((b) => b.dir === w.dir && b.stack === w.stack)).map((w) => w.dir);
  if (anyTests) workspaces = workspaces.filter((w) => w.test || w.build);
  // Packages a stack's build needs beyond its image: only what a build file implies, never guessed.
  const system = new Set<string>();
  for (const f of dirs) for (const x of f.exotic) for (const p of x.packages ?? []) system.add(p);
  for (const p of ci?.packages ?? []) system.add(p);
  const services = [...(ci?.services ?? [])];
  for (const s of composeServices(root)) if (!services.some((x) => x.name === s.name)) services.push(s);
  const fromFiles = envFrom(root, services);
  const recipe: Recipe = {
    ...emptyRecipe(),
    system_packages: [...system].sort(),
    toolchains,
    workspaces: workspaces.slice(0, MAX_RECIPE_WORKSPACES),
    services,
    // What the CI states wins over a name read from an example file.
    env: { ...fromFiles, ...env },
  };
  return { recipe, uncovered, covered_by_root: orchestrated, build_only: buildOnly };
}

/** The recipe the repository shows, before anything is run. */
export function seedRecipe(root: string): Recipe {
  return seedWithNotes(root).recipe;
}

/** Whether `p` exists as a file under `root`; tests and the loop use it for canaries. */
export const hasFile = (root: string, p: string): boolean => existsSync(join(root, p)) && statSync(join(root, p)).isFile();
