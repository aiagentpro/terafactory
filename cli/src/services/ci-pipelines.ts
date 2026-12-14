// CI systems other than GitHub Actions. Setup took its
// checks from .github/workflows alone, so a repository built by Azure
// Pipelines or GitLab CI was proven on its manifests' commands, which may not
// be what its pipeline runs. This reads the commands those two pipelines run,
// job by job, naming what it cannot resolve (a template, an include, a
// variable it does not know) instead of guessing it; and it says which checks
// each CI system the repository defines runs, so a repository whose systems
// disagree, or whose CI leaves out a check its manifests declare, is told.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export type CiSystem = "GitHub Actions" | "Azure Pipelines" | "GitLab CI" | "Jenkins" | "CircleCI" | "Bitbucket Pipelines" | "Buildkite" | "Google Cloud Build" | "Travis CI" | "Drone" | "TeamCity";

/** One command a pipeline job runs, where it runs it, with the job's plain variables. */
export interface PipelineCommand {
  readonly name: string;
  readonly run: string;
  readonly dir: string;
}

export interface PipelineJob {
  readonly system: CiSystem;
  readonly file: string;
  readonly id: string;
  /** The job's display name, else its id. */
  readonly name: string;
  readonly commands: readonly PipelineCommand[];
  readonly env: Readonly<Record<string, string>>;
}

export interface PipelineRead {
  readonly jobs: readonly PipelineJob[];
  /** Jobs, or whole files, not read, and why. */
  readonly skipped: readonly { readonly file: string; readonly job: string; readonly reason: string }[];
  readonly files: readonly string[];
}

type Doc = Record<string, unknown>;

const isDoc = (v: unknown): v is Doc => v !== null && typeof v === "object" && !Array.isArray(v);
const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();

function yamlAt(root: string, file: string): Doc | { readonly unreadable: string } {
  try {
    const doc = parseYaml(readFileSync(join(root, file), "utf8"), { logLevel: "silent" }) as unknown;
    return isDoc(doc) ? doc : { unreadable: "it holds no pipeline" };
  } catch (err) {
    return { unreadable: `it is not YAML this can read (${(err as Error).message.split("\n")[0]})` };
  }
}

// The files each CI system is defined by, from the repository root.
const SINGLE_FILES: readonly (readonly [string, CiSystem])[] = [
  ["azure-pipelines.yml", "Azure Pipelines"], ["azure-pipelines.yaml", "Azure Pipelines"], [".gitlab-ci.yml", "GitLab CI"], ["Jenkinsfile", "Jenkins"],
  [".circleci/config.yml", "CircleCI"], ["bitbucket-pipelines.yml", "Bitbucket Pipelines"], [".buildkite/pipeline.yml", "Buildkite"],
  // a deploy pipeline is CI/CD too, and a check one system runs that another does not is what the client asked to see.
  ["cloudbuild.yaml", "Google Cloud Build"], ["cloudbuild.yml", "Google Cloud Build"], [".travis.yml", "Travis CI"], [".drone.yml", "Drone"], [".teamcity", "TeamCity"],
];

const yamlFilesIn = (root: string, dir: string): string[] => (isDir(join(root, dir)) ? readdirSync(join(root, dir)).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => `${dir}/${f}`) : []);

/** Every CI definition the repository holds, with its system. */
export function ciDefinitions(root: string): readonly { readonly system: CiSystem; readonly file: string }[] {
  return [
    ...yamlFilesIn(root, ".github/workflows").map((file) => ({ system: "GitHub Actions" as const, file })),
    ...SINGLE_FILES.filter(([f]) => existsSync(join(root, f))).map(([file, system]) => ({ system, file })),
    ...yamlFilesIn(root, ".azure-pipelines").map((file) => ({ system: "Azure Pipelines" as const, file })),
  ];
}

// --- Azure Pipelines ---------------------------------------------------------

// Tasks that only install a tool the CI machine lacks: the sandbox brings its own.
const AZURE_TOOL_TASK = /^(NodeTool|UseNode|UsePythonVersion|UseDotNet|JavaToolInstaller|GoTool|UseRubyVersion|NuGetToolInstaller)@/;
// Tasks that only publish or copy what the job made: they check nothing.
const AZURE_REPORT_TASK = /^(PublishTestResults|PublishCodeCoverageResults|PublishBuildArtifacts|PublishPipelineArtifact|CopyFiles|ArchiveFiles|DownloadPipelineArtifact|DownloadBuildArtifacts|Cache)@/;
// Azure's own variables a command may name that mean the checkout itself.
const AZURE_CHECKOUT_VARS = new Set(["Build.SourcesDirectory", "System.DefaultWorkingDirectory", "Build.Repository.LocalPath", "Pipeline.Workspace"]);
// A condition that only runs a step after a failure or always, as cleanup: for a change under test the job's checks still run.
const AFTER_CONDITION = /^(always\(\)|failed\(\)|succeededOrFailed\(\))$/;

/** Plain variables a pipeline or job defines, as a map or as a list of name/value; a group or a template is unresolved. */
function azureVariables(v: unknown): { readonly vars: Record<string, string>; readonly unresolved?: string } {
  const vars: Record<string, string> = {};
  if (isDoc(v)) {
    for (const [k, value] of Object.entries(v)) if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") vars[k] = String(value);
    return { vars };
  }
  if (!Array.isArray(v)) return { vars };
  for (const item of v) {
    if (!isDoc(item)) continue;
    if (typeof item["group"] === "string") return { vars, unresolved: `variable group ${item["group"]}` };
    if (typeof item["template"] === "string") return { vars, unresolved: `variable template ${item["template"]}` };
    if (typeof item["name"] === "string" && item["value"] !== undefined) vars[item["name"]] = String(item["value"]);
  }
  return { vars };
}

/** `text` with the pipeline's variables put in, or why it cannot be. */
function azureResolve(text: string, vars: Readonly<Record<string, string>>): { readonly text: string } | { readonly reason: string } {
  if (/\$\{\{|\$\[/.test(text)) return { reason: "a step uses template expressions it cannot resolve here" };
  let unknown: string | null = null;
  const out = text.replace(/\$\(([A-Za-z_][\w.]*)\)/g, (whole, name: string) => {
    if (Object.hasOwn(vars, name)) return vars[name]!;
    if (AZURE_CHECKOUT_VARS.has(name)) return ".";
    // $(name) without a dot is the shell's own command substitution; a dotted one is Azure's.
    if (name.includes(".")) unknown ??= name;
    return whole;
  });
  return unknown ? { reason: `a step uses the pipeline variable ${unknown}, which it cannot resolve here` } : { text: out };
}

/** The commands an Azure step runs, nothing for one that checks nothing, or why the job cannot be read. */
function azureStep(step: Doc, vars: Readonly<Record<string, string>>): { readonly commands: PipelineCommand[] } | { readonly reason: string } {
  if (step["checkout"] !== undefined) return { commands: [] };
  if (typeof step["template"] === "string") return { reason: `it uses the step template ${step["template"]}, not read here` };
  const condition = typeof step["condition"] === "string" ? step["condition"].trim() : undefined;
  if (condition !== undefined && AFTER_CONDITION.test(condition)) return { commands: [] };
  if (condition !== undefined) return { reason: `a step runs only when ${condition}` };
  if (typeof step["powershell"] === "string" || typeof step["pwsh"] === "string") return { reason: "a step runs in PowerShell" };
  const name = typeof step["displayName"] === "string" ? step["displayName"] : "";
  const dirOf = (): string => (typeof step["workingDirectory"] === "string" ? step["workingDirectory"] : ".");
  const command = (run: string): { readonly commands: PipelineCommand[] } | { readonly reason: string } => {
    const r = azureResolve(run, vars);
    if ("reason" in r) return r;
    const d = azureResolve(dirOf(), vars);
    if ("reason" in d) return d;
    return { commands: [{ name: name || r.text.trim().split("\n")[0]!, run: r.text.trim(), dir: d.text }] };
  };
  if (typeof step["script"] === "string") return command(step["script"]);
  if (typeof step["bash"] === "string") return command(step["bash"]);
  if (typeof step["task"] === "string") {
    const task = step["task"];
    if (AZURE_TOOL_TASK.test(task) || AZURE_REPORT_TASK.test(task)) return { commands: [] };
    const inputs = isDoc(step["inputs"]) ? step["inputs"] : {};
    const input = (k: string): string => (typeof inputs[k] === "string" ? inputs[k] : "");
    if (/^DotNetCoreCLI@/.test(task) && /^(build|test|restore)$/.test(input("command"))) return command(["dotnet", input("command"), input("projects"), input("arguments")].filter(Boolean).join(" "));
    if (/^Npm@/.test(task)) {
      const c = input("command") || "install";
      if (c === "ci" || c === "install") return command(`npm ${c}`);
      if (c === "custom" && input("customCommand")) return command(`npm ${input("customCommand")}`);
    }
    return { reason: `it uses the task ${task}, which runs only on Azure Pipelines` };
  }
  return { commands: [] };
}

/** The jobs an Azure pipeline runs, at its root, in its jobs, or in its stages' jobs. */
export function azurePipelines(root: string): PipelineRead {
  const jobs: PipelineJob[] = [];
  const skipped: { file: string; job: string; reason: string }[] = [];
  const files = ciDefinitions(root).filter((d) => d.system === "Azure Pipelines").map((d) => d.file);
  for (const file of files) {
    const doc = yamlAt(root, file);
    if ("unreadable" in doc) { skipped.push({ file, job: file, reason: doc.unreadable as string }); continue; }
    if (doc["extends"] !== undefined) { skipped.push({ file, job: file, reason: "it extends a template, not read here" }); continue; }
    const top = azureVariables(doc["variables"]);
    const pool = JSON.stringify(doc["pool"] ?? "");
    const raw: { job: Doc; stage: string | null }[] = [];
    if (Array.isArray(doc["stages"])) {
      for (const s of doc["stages"]) {
        if (!isDoc(s)) continue;
        if (typeof s["template"] === "string") { skipped.push({ file, job: `stage ${s["template"]}`, reason: "it is a stage template, not read here" }); continue; }
        for (const j of Array.isArray(s["jobs"]) ? s["jobs"] : []) if (isDoc(j)) raw.push({ job: j, stage: typeof s["stage"] === "string" ? s["stage"] : null });
      }
    } else if (Array.isArray(doc["jobs"])) {
      for (const j of doc["jobs"]) if (isDoc(j)) raw.push({ job: j, stage: null });
    } else if (Array.isArray(doc["steps"])) raw.push({ job: { job: "build", steps: doc["steps"] }, stage: null });
    for (const { job, stage } of raw) {
      const id = typeof job["job"] === "string" ? job["job"] : typeof job["deployment"] === "string" ? job["deployment"] : typeof job["template"] === "string" ? job["template"] : "job";
      const named = typeof job["displayName"] === "string" ? job["displayName"] : id;
      const skip = (reason: string): void => void skipped.push({ file, job: stage ? `${stage}.${id}` : id, reason });
      if (typeof job["template"] === "string") { skip("it is a job template, not read here"); continue; }
      if (job["deployment"] !== undefined) { skip("it is a deployment, not a check of one change"); continue; }
      if (typeof job["condition"] === "string") { skip(`it runs only when ${job["condition"]}`); continue; }
      if (job["container"] !== undefined) { skip("it runs in a container"); continue; }
      if (/windows|macos|vs20\d\d/i.test(`${pool}${JSON.stringify(job["pool"] ?? "")}`)) { skip(`it runs on ${JSON.stringify(job["pool"] ?? doc["pool"])}`); continue; }
      const own = azureVariables(job["variables"]);
      const unresolved = top.unresolved ?? own.unresolved;
      if (unresolved) { skip(`it uses a ${unresolved}, not read here`); continue; }
      const vars = { ...top.vars, ...own.vars };
      const commands: PipelineCommand[] = [];
      let reason: string | null = null;
      for (const step of Array.isArray(job["steps"]) ? job["steps"] : []) {
        if (!isDoc(step)) continue;
        const r = azureStep(step, vars);
        if ("reason" in r) { reason = r.reason; break; }
        commands.push(...r.commands);
      }
      if (reason) { skip(reason); continue; }
      jobs.push({ system: "Azure Pipelines", file, id: stage ? `${stage}-${id}` : id, name: named, commands, env: vars });
    }
  }
  return { jobs, skipped, files };
}

// --- GitLab CI ---------------------------------------------------------------

// Top-level keys of .gitlab-ci.yml that are not jobs.
const GITLAB_RESERVED = new Set(["image", "services", "stages", "types", "variables", "cache", "before_script", "after_script", "include", "workflow", "default"]);
// How deep `extends` is followed within the file.
const MAX_EXTENDS = 3;

const scriptLines = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(scriptLines) : []);
const plainVars = (v: unknown): Record<string, string> => (isDoc(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string" || typeof x === "number" || typeof x === "boolean").map(([k, x]) => [k, String(x)])) : {});

/** The job with what it extends from the same file put under it, or why that cannot be. */
function gitlabExtended(doc: Doc, job: Doc, depth = 0): Doc | { readonly reason: string } {
  const parents = typeof job["extends"] === "string" ? [job["extends"]] : Array.isArray(job["extends"]) ? job["extends"].map(String) : [];
  if (parents.length === 0) return job;
  if (depth >= MAX_EXTENDS) return { reason: "it extends more deeply than is read here" };
  let merged: Doc = {};
  for (const p of parents) {
    const parent = doc[p];
    if (!isDoc(parent)) return { reason: `it extends ${p}, which is not in this file` };
    const resolved = gitlabExtended(doc, parent, depth + 1);
    if ("reason" in resolved) return resolved;
    merged = { ...merged, ...resolved, variables: { ...plainVars(merged["variables"]), ...plainVars(resolved["variables"]) } };
  }
  const own = Object.fromEntries(Object.entries(job).filter(([k]) => k !== "extends"));
  return { ...merged, ...own, variables: { ...plainVars(merged["variables"]), ...plainVars(own["variables"]) } };
}

/** The jobs a .gitlab-ci.yml runs, each with its before_script as setup and its script. */
export function gitlabCi(root: string): PipelineRead {
  const file = ".gitlab-ci.yml";
  if (!existsSync(join(root, file))) return { jobs: [], skipped: [], files: [] };
  const doc = yamlAt(root, file);
  if ("unreadable" in doc) return { jobs: [], skipped: [{ file, job: file, reason: doc.unreadable as string }], files: [file] };
  const jobs: PipelineJob[] = [];
  const skipped: { file: string; job: string; reason: string }[] = [];
  if (doc["include"] !== undefined) skipped.push({ file, job: "include", reason: "jobs it includes from other files are not read here" });
  const defaults = isDoc(doc["default"]) ? doc["default"] : {};
  const before = scriptLines(defaults["before_script"] ?? doc["before_script"]);
  const topVars = plainVars(doc["variables"]);
  for (const [id, value] of Object.entries(doc)) {
    if (GITLAB_RESERVED.has(id) || id.startsWith(".") || !isDoc(value)) continue;
    const job = gitlabExtended(doc, value);
    if ("reason" in job) { skipped.push({ file, job: id, reason: job.reason as string }); continue; }
    if (job["trigger"] !== undefined) { skipped.push({ file, job: id, reason: "it starts another pipeline" }); continue; }
    const rules = Array.isArray(job["rules"]) ? job["rules"].filter(isDoc) : [];
    if (job["when"] === "manual" || (rules.length > 0 && rules.every((r) => r["when"] === "manual" || r["when"] === "never"))) { skipped.push({ file, job: id, reason: "it runs only when a person starts it" }); continue; }
    const script = scriptLines(job["script"]);
    if (script.length === 0) { skipped.push({ file, job: id, reason: "it runs no script" }); continue; }
    const setup = job["before_script"] !== undefined ? scriptLines(job["before_script"]) : before;
    const commands = [...setup, ...script].map((run) => ({ name: run.trim().split("\n")[0]!, run: run.trim(), dir: "." }));
    jobs.push({ system: "GitLab CI", file, id, name: `${id}${typeof job["stage"] === "string" ? ` ${job["stage"]}` : ""}`, commands, env: { ...topVars, ...plainVars(job["variables"]) } });
  }
  return { jobs, skipped, files: [file] };
}

// --- What each CI system runs ------------------------------

export type CheckKind = "test" | "lint" | "build" | "type_check";
export const CHECK_KINDS: readonly CheckKind[] = ["build", "type_check", "lint", "test"];

// What a command checks, by the tools and script names it runs.
const KIND_OF: Readonly<Record<CheckKind, RegExp>> = {
  test: /\b(test|tests|pytest|jest|vitest|mocha|rspec|phpunit|ctest|tox|nox)\b/i,
  lint: /\b(lint|eslint|ruff|flake8|pylint|golangci-lint|rubocop|stylelint|prettier --check|black --check|dotnet format)\b/i,
  build: /\b(build|compile|package|assemble)\b|\bskaffold (run|build)\b/i,
  type_check: /\b(typecheck|type-check|tsc|mypy|pyright)\b/i,
};
// A compiled stack's test command builds what it tests.
const TEST_BUILDS = /\b(dotnet|go|mvn|gradlew?|cargo)\s+test\b/;

/** The kinds of check a list of commands runs. */
export function kindsRun(commands: readonly string[]): ReadonlySet<CheckKind> {
  const text = commands.join("\n");
  const kinds = new Set(CHECK_KINDS.filter((k) => KIND_OF[k].test(text)));
  if (TEST_BUILDS.test(text)) kinds.add("build");
  return kinds;
}

/** One step a CI runs: its commands as one text, and the folder it runs in, from the repository root. */
export interface CiStep {
  readonly text: string;
  readonly dir: string;
}

const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : []);

/** The steps of a GitHub Actions workflow file's jobs, each in its working directory. */
function workflowSteps(root: string, file: string): CiStep[] {
  const doc = yamlAt(root, file);
  if ("unreadable" in doc) return [];
  const dirOf = (d: unknown): string | undefined => (isDoc(d) && isDoc(d["run"]) && typeof d["run"]["working-directory"] === "string" ? d["run"]["working-directory"] : undefined);
  return Object.values(isDoc(doc["jobs"]) ? doc["jobs"] : {}).flatMap((j) => (isDoc(j) && Array.isArray(j["steps"])
    ? j["steps"].filter(isDoc).filter((st) => typeof st["run"] === "string").map((st) => ({ text: st["run"] as string, dir: typeof st["working-directory"] === "string" ? st["working-directory"] : dirOf(j["defaults"]) ?? dirOf(doc["defaults"]) ?? "." }))
    : []));
}

/** A Google Cloud Build file's steps: each step's script, else its entrypoint or image with its arguments. */
function cloudBuildSteps(root: string, file: string): CiStep[] {
  const doc = yamlAt(root, file);
  if ("unreadable" in doc) return [];
  return (Array.isArray(doc["steps"]) ? doc["steps"] : []).filter(isDoc).map((st) => ({
    text: typeof st["script"] === "string" ? st["script"] : [typeof st["entrypoint"] === "string" ? st["entrypoint"] : String(st["name"] ?? "").split("/").pop()!.split(":")[0]!, ...strings(st["args"])].join(" "),
    dir: typeof st["dir"] === "string" ? st["dir"] : ".",
  }));
}

/** A Travis CI file's install and script phases, at the repository root. */
function travisSteps(root: string, file: string): CiStep[] {
  const doc = yamlAt(root, file);
  if ("unreadable" in doc) return [];
  const included = isDoc(doc["jobs"]) && Array.isArray(doc["jobs"]["include"]) ? doc["jobs"]["include"].filter(isDoc) : [];
  return [doc, ...included].flatMap((d) => ["before_script", "script"].flatMap((k) => strings(d[k]))).map((text) => ({ text, dir: "." }));
}

/** A Drone file's steps: each step's commands. */
function droneSteps(root: string, file: string): CiStep[] {
  const doc = yamlAt(root, file);
  if ("unreadable" in doc) return [];
  return (Array.isArray(doc["steps"]) ? doc["steps"] : []).filter(isDoc).map((st) => ({ text: strings(st["commands"]).join("\n"), dir: "." })).filter((st) => st.text !== "");
}

/** A kind of check a manifest declares, the file that declares it, and the folder it belongs to, all from the repository root. */
export interface DeclaredCheck {
  readonly kind: CheckKind;
  readonly by: string;
  readonly dir: string;
}

export interface CiCoverage {
  /** Each CI system the repository defines, with the checks its commands run and its steps, or null when its steps are not read here. */
  readonly systems: readonly { readonly system: CiSystem; readonly files: readonly string[]; readonly kinds: readonly CheckKind[] | null; readonly steps?: readonly CiStep[] }[];
  /** The checks the manifests declare, each with the file that declares it: package.json, Python's, .NET's and Go's. */
  readonly declared: readonly DeclaredCheck[];
  /** The folders with a manifest of their own: more than one is a monorepo, each compared on its own. */
  readonly workspaces: readonly string[];
}

// The package.json scripts that declare each kind of check.
const DECLARED_BY: Readonly<Record<CheckKind, readonly string[]>> = { build: ["build"], type_check: ["typecheck", "type-check"], lint: ["lint"], test: ["test"] };

const at = (dir: string, file: string): string => (dir === "." ? file : `${dir}/${file}`);

const textOf = (root: string, file: string): string => {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch {
    // A file that is not there declares nothing.
    return "";
  }
};

/** The checks a folder's package.json scripts declare. */
function packageDeclares(root: string, dir: string): DeclaredCheck[] {
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    // No package.json, or one that is not JSON: it declares nothing to compare.
    scripts = {};
  }
  return CHECK_KINDS.filter((k) => DECLARED_BY[k].some((x) => typeof scripts[x] === "string" && !/no test specified/i.test(scripts[x] as string))).map((kind) => ({ kind, by: at(dir, "package.json"), dir }));
}

// The test folders Python projects keep, and how their test files are named.
const PY_TEST_DIRS = ["tests", "test"];
const PY_TEST_FILE = /^(test_.*|.*_test)\.py$/;

/** Whether a Python test folder holds a test file, at its top or one folder down. */
function pythonTestsIn(root: string, dir: string): string | null {
  for (const t of PY_TEST_DIRS) {
    const there = join(root, dir, t);
    if (!isDir(there)) continue;
    const entries = readdirSync(there);
    if (entries.some((f) => PY_TEST_FILE.test(f)) || entries.some((d) => isDir(join(there, d)) && readdirSync(join(there, d)).some((f) => PY_TEST_FILE.test(f)))) return `${at(dir, t)}/`;
  }
  return null;
}

/** The checks a folder's Python configuration declares: pytest, a linter, a type checker; the first file that says so names each. */
function pythonDeclares(root: string, dir: string): DeclaredCheck[] {
  const py = textOf(root, at(dir, "pyproject.toml"));
  const cfg = textOf(root, at(dir, "setup.cfg"));
  const tox = textOf(root, at(dir, "tox.ini"));
  const has = (f: string): boolean => existsSync(join(root, dir, f));
  const first = (kind: CheckKind, candidates: readonly (readonly [string, boolean])[]): DeclaredCheck[] => {
    const hit = candidates.find(([, yes]) => yes);
    return hit ? [{ kind, by: hit[0].endsWith("/") ? hit[0] : at(dir, hit[0]), dir }] : [];
  };
  const tests = pythonTestsIn(root, dir);
  return [
    ...first("type_check", [["pyproject.toml", /^\[tool\.(mypy|pyright)\]/m.test(py)], ["mypy.ini", has("mypy.ini")], [".mypy.ini", has(".mypy.ini")], ["pyrightconfig.json", has("pyrightconfig.json")], ["setup.cfg", /^\[mypy\]/m.test(cfg)]]),
    ...first("lint", [["pyproject.toml", /^\[tool\.(ruff|pylint|flake8)\b/m.test(py)], ["ruff.toml", has("ruff.toml")], [".ruff.toml", has(".ruff.toml")], [".flake8", has(".flake8")], [".pylintrc", has(".pylintrc")], ["setup.cfg", /^\[flake8\]/m.test(cfg)], ["tox.ini", /^\[flake8\]/m.test(tox)]]),
    ...first("test", [["pyproject.toml", /^\[tool\.pytest\.ini_options\]/m.test(py)], ["pytest.ini", has("pytest.ini")], ["setup.cfg", /^\[tool:pytest\]/m.test(cfg)], ["tox.ini", /^\[pytest\]/m.test(tox)], [tests ?? "", tests !== null]]),
  ];
}

// Folders that hold what was installed or built, never the project's own manifests.
const NOT_SOURCE = new Set(["node_modules", "bin", "obj", ".git", ".venv", "venv", "dist", "build", "packages", "target", "vendor"]);
// How deep manifests are looked for; deeper ones are a monorepo's, better read from its CI.
const MANIFEST_DEPTH = 3;
const DOTNET_FILE = /\.(sln|csproj|fsproj|vbproj)$/;
const DOTNET_TEST_PROJECT = /tests?\.(csproj|fsproj|vbproj)$/i;
const PYTHON_MANIFEST = /^(pyproject\.toml|setup\.cfg|setup\.py|pytest\.ini|tox\.ini)$/;

/** Every file under the repository, to a bounded depth, outside what was installed or built: its manifests are among them. */
function filesUnder(root: string, dir = "", depth = 0): string[] {
  if (depth > MANIFEST_DEPTH) return [];
  let entries: string[];
  try {
    entries = readdirSync(join(root, dir)).sort();
  } catch {
    // A folder that cannot be listed holds nothing to compare.
    return [];
  }
  return entries.flatMap((e) => {
    const rel = dir ? `${dir}/${e}` : e;
    if (e.startsWith(".") || NOT_SOURCE.has(e)) return [];
    return isDir(join(root, rel)) ? filesUnder(root, rel, depth + 1) : [rel];
  });
}

const folderOf = (file: string): string => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".");
const within = (file: string, dir: string): boolean => dir === "." || file === dir || file.startsWith(`${dir}/`);

/** What the repository's manifests declare, folder by folder, and the folders that have one. */
function manifests(root: string): { readonly declared: DeclaredCheck[]; readonly workspaces: string[] } {
  const files = filesUnder(root);
  const declared: DeclaredCheck[] = [];
  const workspaces = new Set<string>();
  for (const f of files.filter((x) => x.split("/").pop() === "package.json")) {
    workspaces.add(folderOf(f));
    declared.push(...packageDeclares(root, folderOf(f)));
  }
  for (const dir of new Set(files.filter((x) => PYTHON_MANIFEST.test(x.split("/").pop()!)).map(folderOf))) { workspaces.add(dir); declared.push(...pythonDeclares(root, dir)); }
  // A .NET solution is one workspace with every project under it; a project under no solution is its own.
  const dotnet = files.filter((x) => DOTNET_FILE.test(x));
  const solutions = dotnet.filter((x) => x.endsWith(".sln"));
  const loose = dotnet.filter((x) => !x.endsWith(".sln") && !solutions.some((sl) => within(x, folderOf(sl))));
  for (const top of [...solutions, ...loose]) {
    const dir = folderOf(top);
    workspaces.add(dir);
    const projects = dotnet.filter((x) => !x.endsWith(".sln") && within(x, dir));
    const test = projects.find((x) => DOTNET_TEST_PROJECT.test(x) || textOf(root, x).includes("Microsoft.NET.Test.Sdk"));
    declared.push({ kind: "build", by: top, dir }, ...(test ? [{ kind: "test" as const, by: test, dir }] : []));
  }
  // Go tests are a package's: each folder with test files declares its own, since a bare `go test` runs one folder; the build is the image's or the CI's to say.
  for (const dir of new Set(files.filter((x) => x.endsWith("_test.go")).map(folderOf))) {
    workspaces.add(dir);
    declared.push({ kind: "test", by: at(dir, "*_test.go"), dir });
  }
  // Each kind once per folder, named by the first manifest that declares it there.
  const once: DeclaredCheck[] = [];
  for (const d of declared) if (!once.some((x) => x.kind === d.kind && x.dir === d.dir)) once.push(d);
  return { declared: once, workspaces: [...workspaces].sort() };
}

/** What each CI system the repository defines checks, its steps, and what its manifests declare, folder by folder. */
export function ciCoverage(root: string): CiCoverage {
  const bySystem = new Map<CiSystem, string[]>();
  for (const d of ciDefinitions(root)) bySystem.set(d.system, [...(bySystem.get(d.system) ?? []), d.file]);
  const azure = azurePipelines(root);
  const gitlab = gitlabCi(root);
  const pipelineSteps = (r: PipelineRead): CiStep[] => r.jobs.flatMap((j) => j.commands.map((c) => ({ text: c.run, dir: c.dir })));
  const systems = [...bySystem.entries()].map(([system, files]) => {
    const steps: CiStep[] | null = system === "GitHub Actions" ? files.flatMap((f) => workflowSteps(root, f))
      : system === "Azure Pipelines" ? pipelineSteps(azure)
      : system === "GitLab CI" ? pipelineSteps(gitlab)
      : system === "Google Cloud Build" ? files.flatMap((f) => cloudBuildSteps(root, f))
      : system === "Travis CI" ? files.flatMap((f) => travisSteps(root, f))
      : system === "Drone" ? files.flatMap((f) => droneSteps(root, f))
      : null;
    return { system, files, kinds: steps === null ? null : CHECK_KINDS.filter((k) => kindsRun(steps.map((st) => st.text)).has(k)), ...(steps ? { steps } : {}) };
  });
  const { declared, workspaces } = manifests(root);
  return { systems, declared, workspaces };
}

// --- Whether they agree ------------------------------------------------------

// A loop over named values: `for X in a "b" c; do`.
const LOOP = /\bfor\s+(\w+)\s+in\s+([^;\n]+?)\s*;?\s*(?:\n\s*)?do\b/g;
// Tools that run every package of a monorepo from its root.
const ALL_WORKSPACES = /\b(npm|yarn|pnpm)\b[^\n]*(--workspaces|\s-ws\b|\s-r\b|--recursive)|\b(turbo|nx|lerna)\s+run\b/;

/** A step's text with each loop's values put in for its variable, so the folders it walks are named. */
export function withLoopsExpanded(text: string): string {
  let out = text;
  for (const m of text.matchAll(LOOP)) {
    const variable = m[1]!;
    const values = m[2]!.trim().split(/\s+/).map((v) => v.replace(/^["']|["']$/g, "")).filter(Boolean);
    const ref = new RegExp(`\\$\\{?${variable}\\}?`, "g");
    out += values.map((v) => `\n${text.replace(ref, v)}`).join("");
  }
  return out;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a CI step reaches a folder: it runs there, names it, walks it in a loop, or covers its parent with a wildcard. */
export function stepReaches(step: CiStep, dir: string, workspaces: readonly string[]): boolean {
  const runIn = step.dir.replace(/^\.\//, "").replace(/\/$/, "") || ".";
  if (dir === ".") return runIn === "." && !workspaces.some((w) => w !== "." && new RegExp(`(^|[\\s"'=(/])(\\./)?${escape(w)}(?=$|[\\s"'/;)&|])`).test(withLoopsExpanded(step.text)));
  if (within(runIn, dir) && runIn !== ".") return true;
  const text = withLoopsExpanded(step.text);
  if (new RegExp(`(^|[\\s"'=(])(\\./)?${escape(dir)}(?=$|[\\s"'/;)&|])`).test(text)) return true;
  // A wildcard over a parent (src/*, src/**) or Go's recursive pattern (./src/...) reaches every folder under it.
  const parents = [...text.matchAll(/(?:^|[\s"'=(])(?:\.\/)?([\w./-]+)\/(?:\*{1,2}|\.\.\.)(?=$|[\s"'/;)&|])/g)].map((m) => m[1]!);
  if (parents.some((p) => dir.startsWith(`${p}/`) || dir === p)) return true;
  // `go test ./...` reaches every folder under where it runs: the step's folder, or one it changes into.
  if (/(^|\s)\.\/\.\.\.(?=$|\s)/m.test(text)) {
    const into = [...text.matchAll(/\b(?:cd|pushd)\s+["']?(?:\.\/)?([\w./-]+)/g)].map((m) => m[1]!.replace(/\/$/, ""));
    if ([runIn, ...into].some((a) => a === "." || within(dir, a))) return true;
  }
  return runIn === "." && ALL_WORKSPACES.test(step.text);
}

const KIND_WORDS: Readonly<Record<CheckKind, string>> = { build: "build", type_check: "type check", lint: "lint", test: "tests" };

/**
 * What the CI systems and manifests disagree on, in words: a kind one system
 * runs that another does not, and a check a manifest declares that no CI
 * runs. A repository of one folder is compared as a whole;
 * a monorepo folder by folder, a check counting only where a CI step of its
 * kind reaches the folder.
 */
export function ciGaps(cov: CiCoverage): string[] {
  const read = cov.systems.filter((x) => x.kinds !== null);
  const runBySome = new Set(read.flatMap((x) => x.kinds!));
  const gaps: string[] = [];
  if (read.length > 1) for (const k of CHECK_KINDS.filter((c) => runBySome.has(c))) for (const x of read.filter((r) => !r.kinds!.includes(k))) gaps.push(`${x.system} runs no ${KIND_WORDS[k]}, which ${read.filter((r) => r.kinds!.includes(k)).map((r) => r.system).join(" and ")} runs`);
  if (read.length === 0) return gaps;
  if (cov.workspaces.length <= 1) {
    for (const d of cov.declared.filter((c) => !runBySome.has(c.kind))) gaps.push(`${d.by} declares ${KIND_WORDS[d.kind]}, which no CI runs`);
    return gaps;
  }
  const steps = read.flatMap((x) => x.steps ?? []);
  for (const d of cov.declared) {
    const reached = steps.some((st) => kindsRun([st.text]).has(d.kind) && stepReaches(st, d.dir, cov.workspaces));
    if (!reached) gaps.push(`${d.by} declares ${KIND_WORDS[d.kind]}, which no CI runs there`);
  }
  return gaps;
}
