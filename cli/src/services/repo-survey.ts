// What setup learns of a repository before anything is written:
// the guidance its people already wrote for agents and contributors, and a
// map of its shape read from its manifests. Deterministic: only what files
// show, nothing an agent guessed. The guidance files stay the source; every
// agent session reads them (cli/src/loop/prompt.ts), whichever agent it is.

import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { extensions } from "../extension/registry.ts";
import type { SurveyFound } from "../extension/setup.ts";
import type { TerafactoryProjectProfile } from "../types/generated/config/agentic.config.ts";

type ConfigLanguage = TerafactoryProjectProfile["project"]["languages"][number];

// Files a repository with no code yet may hold: its readme, licence, ignore file and docs, and terafactory's own settings.
const NOT_CODE = /^(readme|license|licence|contributing|code_of_conduct|changelog|agents)(\.[\w.]+)?$|^\.git(ignore|attributes)$|^docs\/|^(agentic\.config\.yaml|WORKFLOW\.md|kanban\.md)$|^\.terafactory|^renovate\.json$/i;
// Listing a checkout's tracked files is local and quick.
const LS_FILES_TIMEOUT_MS = 30_000;

/** Whether the repository has no code yet (R4, FR-GREEN-03): every tracked file is a readme, licence, ignore file, doc or terafactory's own. */
export function hasNoCode(root: string): boolean {
  const r = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8", timeout: LS_FILES_TIMEOUT_MS });
  return r.status === 0 && r.stdout.split("\n").filter(Boolean).every((f) => NOT_CODE.test(f));
}

/** Guidance files by their usual places; a directory is read for its Markdown files. */
const GUIDANCE_FILES: readonly string[] = [
  "CLAUDE.md", ".claude/CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".cursorrules", ".windsurfrules",
  "CONVENTIONS.md", "CONTRIBUTING.md", "docs/CONTRIBUTING.md", ".github/CONTRIBUTING.md",
];
const GUIDANCE_DIRS: readonly string[] = [".cursor/rules", ".github/instructions", ".clinerules", ".windsurf/rules"];
// Enough rule files for any repository; more is a folder of something else.
const MAX_GUIDANCE_FILES = 30;
const TITLE_MAX = 90;
// Folders that hold dependencies or build output, never the project's own manifests.
export const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "vendor", "dist", "build", "target", ".venv", "venv", "__pycache__", ".next", "out", "coverage"]);
// Folders that hold no service of the project's own: what it depends on, builds, documents, samples or tests with.
export const NOT_SERVICES: ReadonlySet<string> = new Set([...SKIP_DIRS, "fixtures", "__fixtures__", "testdata", "test-fixtures", "examples", "example", "third_party", "third-party", "docs", "doc", "site-packages", "bench", "benchmark", "benchmarks", "corpus", "samples", "sample", "playground", "tmp", "temp"]);
// Manifests are looked for as deep as setup proves services (services/payments/api/go.mod and deeper), so the sandbox and the hidden-test runners know each one it proves.
export const MANIFEST_DEPTH = 5;
const TOP_FOLDERS_MAX = 20;

export interface GuidanceFile {
  readonly path: string;
  /** Its first heading, else its first line of text. */
  readonly title: string;
  readonly bytes: number;
}

/** The repository's guidance for agents and contributors, in a stable order; none invented. */
export function findGuidance(root: string): GuidanceFile[] {
  const found: string[] = [];
  for (const f of GUIDANCE_FILES) if (isFile(join(root, f))) found.push(f);
  for (const d of GUIDANCE_DIRS) {
    if (isFile(join(root, d))) found.push(d);
    else if (isDir(join(root, d))) found.push(...markdownUnder(root, d).sort());
  }
  return found.slice(0, MAX_GUIDANCE_FILES).map((path) => {
    const text = readFileSync(join(root, path), "utf8");
    return { path, title: titleOf(text), bytes: Buffer.byteLength(text) };
  });
}

function markdownUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...markdownUnder(root, rel));
    else if (/\.(md|mdc|txt)$/i.test(e.name)) out.push(rel);
  }
  return out;
}

function titleOf(text: string): string {
  // Cursor's .mdc rules open with front matter; its description is their title.
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const description = front ? /^description:\s*(.+)$/m.exec(front[1]!)?.[1]?.trim().replace(/^["']|["']$/g, "") : undefined;
  const body = front ? text.slice(front[0].length) : text;
  const heading = /^#{1,3}\s+(.+)$/m.exec(body)?.[1];
  const line = body.split("\n").map((l) => l.trim()).find((l) => l !== "");
  const title = description || heading || line || "(empty)";
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

export interface StackFound {
  /** javascript, typescript, python, go, rust, java, dotnet, ruby, php. */
  readonly language: string;
  /** The folder it was found in, from the root ("." for the root). */
  readonly dir: string;
  readonly manager: string | null;
  readonly test: readonly string[];
  /** A workspace's member folders, when this is one. */
  readonly workspace?: readonly string[];
  /** For .NET: the folder of the test project (one referencing Microsoft.NET.Test.Sdk) at or below `dir`, from the root (ADR-097). */
  readonly testProject?: string;
}

export interface RepoMap {
  readonly stacks: readonly StackFound[];
  /** What a registered extension read in the repository beyond the core's stacks, or null (ADR-121 D5). */
  readonly extension: SurveyFound | null;
  readonly ci: readonly string[];
  readonly folders: readonly string[];
  /** How the project runs and what it talks to, from its container, deploy and example-environment files. */
  readonly runtime: RuntimeFacts;
}

export interface RuntimeFacts {
  /** Container files at the root: Dockerfiles, compose files, a dev container. */
  readonly containers: readonly string[];
  /** The services the compose files start, as "name (image)". */
  readonly compose_services: readonly string[];
  /** Deploy manifests and the target each is for. */
  readonly deploy: readonly { readonly file: string; readonly target: string }[];
  /** Example environment files and the variable names they list; a value is never read. */
  readonly env_files: readonly { readonly file: string; readonly names: readonly string[] }[];
  /** The outside services those names and images imply, each with what implied it. */
  readonly talks_to: readonly { readonly service: string; readonly from: readonly string[] }[];
}

// Deploy manifests by file name, and what each deploys to.
const DEPLOY_FILES: readonly (readonly [string, string])[] = [
  ["vercel.json", "Vercel"], ["fly.toml", "Fly.io"], ["netlify.toml", "Netlify"], ["render.yaml", "Render"], ["railway.json", "Railway"], ["railway.toml", "Railway"],
  ["serverless.yml", "Serverless Framework"], ["serverless.yaml", "Serverless Framework"], ["app.yaml", "Google App Engine"], ["Procfile", "a Procfile host (Heroku-style)"],
  ["wrangler.toml", "Cloudflare Workers"], ["amplify.yml", "AWS Amplify"], ["cdk.json", "AWS CDK"], ["Pulumi.yaml", "Pulumi"], ["Chart.yaml", "a Helm chart"], ["skaffold.yaml", "Skaffold"],
];
// Deploy folders by name, and what each holds.
const DEPLOY_DIRS: readonly (readonly [string, string])[] = [["k8s", "Kubernetes"], ["kubernetes", "Kubernetes"], ["helm", "Helm charts"], ["charts", "Helm charts"], ["terraform", "Terraform"], ["infra", "infrastructure code"], ["ansible", "Ansible"], ["deploy", "deploy scripts"]];
// Container files at the root.
const CONTAINER_FILE = /^(Dockerfile(\..+)?|.+\.Dockerfile|docker-compose(\..+)?\.ya?ml|compose(\..+)?\.ya?ml)$/;
const COMPOSE_FILE = /^(docker-compose(\..+)?|compose(\..+)?)\.ya?ml$/;
// Example environment files: committed, with names and placeholders, never the real values.
const ENV_EXAMPLE_FILE = /^(\.env(\..+)?\.(example|sample|template|dist)|\.env\.example|env\.example)$/;
const ENV_NAME_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
// Enough names to show what a project needs; a longer file is summarised.
const ENV_NAMES_MAX = 60;
// What a variable's name says the project talks to; the first match names it.
const SERVICE_BY_NAME: readonly (readonly [RegExp, string])[] = [
  [/^DATABASE_URL$/, "a database"], [/^(POSTGRES|PG)(_|HOST|USER|PASSWORD|DB)/, "PostgreSQL"], [/^MYSQL/, "MySQL"], [/^MONGO/, "MongoDB"], [/^REDIS/, "Redis"],
  [/^(RABBITMQ|AMQP)/, "RabbitMQ"], [/^KAFKA/, "Kafka"], [/^(ELASTIC|OPENSEARCH)/, "Elasticsearch or OpenSearch"], [/^(S3_|AWS_)/, "AWS"], [/^(GCP_|GOOGLE_)/, "Google Cloud"], [/^AZURE/, "Azure"],
  [/^SENTRY/, "Sentry"], [/^(DATADOG|DD_)/, "Datadog"], [/^LANGFUSE/, "Langfuse"], [/^OPENAI/, "OpenAI"], [/^ANTHROPIC/, "Anthropic"], [/^OLLAMA/, "Ollama"], [/^STRIPE/, "Stripe"], [/^TWILIO/, "Twilio"],
  [/^SENDGRID/, "SendGrid"], [/^(SMTP_|MAIL_|EMAIL_)/, "email (SMTP)"], [/^SLACK/, "Slack"], [/^DISCORD/, "Discord"], [/^GITHUB/, "GitHub"], [/^GITLAB/, "GitLab"], [/^JIRA/, "Jira"], [/^LINEAR/, "Linear"],
  [/^SUPABASE/, "Supabase"], [/^FIREBASE/, "Firebase"], [/^AUTH0/, "Auth0"], [/^CLERK/, "Clerk"], [/^OKTA/, "Okta"], [/^VERCEL/, "Vercel"], [/^CLOUDFLARE/, "Cloudflare"], [/^MINIO/, "MinIO"],
  [/^(ALGOLIA|MEILISEARCH)/, "a search service"], [/^(PINECONE|WEAVIATE|QDRANT)/, "a vector store"],
];
// What a compose image is; the first match names it.
const SERVICE_BY_IMAGE: readonly (readonly [RegExp, string])[] = [
  [/postgres|pgvector|timescale/, "PostgreSQL"], [/mysql|mariadb/, "MySQL"], [/mongo/, "MongoDB"], [/redis|valkey/, "Redis"], [/rabbitmq/, "RabbitMQ"], [/kafka|redpanda/, "Kafka"],
  [/elasticsearch|opensearch/, "Elasticsearch or OpenSearch"], [/minio/, "MinIO"], [/nats/, "NATS"], [/mailhog|mailpit/, "email (SMTP)"], [/localstack/, "AWS (LocalStack)"], [/meilisearch/, "a search service"], [/qdrant|weaviate|chroma/, "a vector store"],
];

/** How the project runs and what it talks to, read from the tree's root files; no value of any variable is read. */
export function runtimeOf(view: TreeView): RuntimeFacts {
  const entries = view.isDir(".") ? view.list(".") : [];
  const names = entries.filter((e) => !e.dir).map((e) => e.name);
  const dirs = entries.filter((e) => e.dir).map((e) => e.name);
  const containers = [...names.filter((n) => CONTAINER_FILE.test(n)).sort(), ...(view.isFile(".devcontainer/devcontainer.json") ? [".devcontainer/devcontainer.json"] : [])];
  const talks = new Map<string, string[]>();
  const add = (service: string, from: string): void => { talks.set(service, [...(talks.get(service) ?? []), from]); };
  const composeServices: string[] = [];
  for (const file of names.filter((n) => COMPOSE_FILE.test(n)).sort()) {
    let doc: unknown;
    try {
      doc = parseYaml(view.read(file));
    } catch {
      continue;
    }
    const services = ((doc ?? {}) as { services?: Record<string, { image?: unknown }> }).services ?? {};
    for (const [name, svc] of Object.entries(services)) {
      const image = typeof svc?.image === "string" ? svc.image : null;
      composeServices.push(image ? `${name} (${image})` : name);
      const known = image ? SERVICE_BY_IMAGE.find(([re]) => re.test(image.toLowerCase()))?.[1] : undefined;
      if (known) add(known, `${file}: ${name}`);
    }
  }
  const deploy = [
    ...DEPLOY_FILES.filter(([f]) => names.includes(f)).map(([file, target]) => ({ file, target })),
    ...DEPLOY_DIRS.filter(([d]) => dirs.includes(d)).map(([d, target]) => ({ file: `${d}/`, target })),
    ...(names.some((n) => n.endsWith(".tf")) ? [{ file: "*.tf", target: "Terraform" }] : []),
  ];
  const envFiles = names.filter((n) => ENV_EXAMPLE_FILE.test(n)).sort().map((file) => {
    const found = new Set<string>();
    for (const line of view.read(file).split("\n")) {
      const m = ENV_NAME_LINE.exec(line);
      if (m) found.add(m[1]!);
    }
    const list = [...found];
    for (const n of list) {
      const known = SERVICE_BY_NAME.find(([re]) => re.test(n))?.[1];
      if (known) add(known, n);
    }
    return { file, names: list };
  });
  return { containers, compose_services: composeServices, deploy, env_files: envFiles, talks_to: [...talks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([service, from]) => ({ service, from })) };
}

const read = (path: string): string => (isFile(path) ? readFileSync(path, "utf8") : "");

/** The repository's shape: its stacks by manifest, its CI, its top folders. */
export function mapRepository(root: string): RepoMap {
  const stacks = stacksOf(fsView(root));
  const ci = [
    ...(isDir(join(root, ".github", "workflows")) ? readdirSync(join(root, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `GitHub Actions (.github/workflows/${f})`) : []),
    ...([[".gitlab-ci.yml", "GitLab CI"], [".circleci/config.yml", "CircleCI"], ["Jenkinsfile", "Jenkins"], ["azure-pipelines.yml", "Azure Pipelines"], ["bitbucket-pipelines.yml", "Bitbucket Pipelines"], [".buildkite/pipeline.yml", "Buildkite"]] as const)
      .filter(([f]) => isFile(join(root, f))).map(([f, name]) => `${name} (${f})`),
  ];
  const folders = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).map((e) => e.name).sort().slice(0, TOP_FOLDERS_MAX);
  return { stacks, extension: extensions.setup()?.survey?.(fsView(root)) ?? null, ci, folders, runtime: runtimeOf(fsView(root)) };
}

/** Every folder the survey reads: the root, then folders up to MANIFEST_DEPTH below it, past dependency and hidden ones. */
export function surveyedFolders(v: TreeView): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    out.push(dir);
    if (depth >= MANIFEST_DEPTH) return;
    for (const e of v.list(dir)) if (e.dir && !e.name.startsWith(".") && !NOT_SERVICES.has(e.name)) walk(dir === "." ? e.name : `${dir}/${e.name}`, depth + 1);
  };
  walk(".", 0);
  return out;
}

/**
 * Stacks no sandbox of terafactory carries yet: the file that marks
 * each, and the extensions its tests are written in. Setup names each one it
 * finds; a hidden test in one is the machine's to leave unrun, never the change's.
 */
export const UNSUPPORTED_STACKS: readonly { readonly stack: string; readonly marks: (name: string) => boolean; readonly ext: RegExp }[] = [
  { stack: "Scala", marks: (n) => n === "build.sbt" || n === "build.sc", ext: /\.(scala|sc)$/ },
  { stack: "Zig", marks: (n) => n === "build.zig", ext: /\.zig$/ },
  { stack: "Clojure", marks: (n) => n === "project.clj" || n === "deps.edn", ext: /\.clj[cs]?$/ },
  { stack: "OCaml", marks: (n) => n === "dune-project" || n.endsWith(".opam"), ext: /\.mli?$/ },
  { stack: "Erlang", marks: (n) => n === "rebar.config", ext: /\.erl$/ },
  { stack: "Julia", marks: (n) => n === "JuliaProject.toml" || n === "Manifest.toml", ext: /\.jl$/ },
];

/** Each stack of UNSUPPORTED_STACKS the folders the survey reads show, with those folders. */
export function unsupportedStacksOf(v: TreeView): { readonly stack: string; readonly dirs: readonly string[] }[] {
  const found = new Map<string, string[]>();
  for (const dir of surveyedFolders(v)) {
    const names = v.list(dir).filter((e) => !e.dir).map((e) => e.name);
    for (const u of UNSUPPORTED_STACKS) if (names.some(u.marks)) found.set(u.stack, [...(found.get(u.stack) ?? []), dir]);
  }
  return [...found].map(([stack, dirs]) => ({ stack, dirs }));
}

/** Folders holding a manifest: the root, then folders up to MANIFEST_DEPTH below it. */
function manifestDirs(v: TreeView): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    const entries = v.list(dir);
    if (MANIFESTS.some((m) => (m.startsWith("*") ? entries.some((e) => !e.dir && e.name.endsWith(m.slice(1))) : entries.some((e) => !e.dir && e.name === m)))) out.push(dir);
    if (depth >= MANIFEST_DEPTH) return;
    for (const e of entries) {
      if (e.dir && !e.name.startsWith(".") && !NOT_SERVICES.has(e.name)) walk(dir === "." ? e.name : `${dir}/${e.name}`, depth + 1);
    }
  };
  walk(".", 0);
  return out;
}

// A git read of one manifest; the lockfiles are the largest, well under this.
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
// A revision's tree listing with sizes: a large repository lists a few hundred thousand paths.
const MAX_TREE_LISTING_BYTES = 256 * 1024 * 1024;

const MANIFESTS: readonly string[] = ["package.json", "pyproject.toml", "requirements.txt", "setup.py", "Pipfile", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "*.csproj", "*.sln", "*.slnx", "*.slnf", "Gemfile", "composer.json"];

/** A repository's files as the survey reads them: the working tree, or one revision of its history (ADR-083). */
export interface TreeView {
  readonly isFile: (path: string) => boolean;
  readonly isDir: (path: string) => boolean;
  readonly read: (path: string) => string;
  /** The entries of a folder, by name and kind. */
  readonly list: (dir: string) => readonly { readonly name: string; readonly dir: boolean }[];
  /** A file's size in bytes, without reading it; absent where the view cannot tell. */
  readonly size?: (path: string) => number;
}

/** The working tree under `root`. */
export function fsView(root: string): TreeView {
  return {
    isFile: (p) => isFile(join(root, p)),
    isDir: (p) => isDir(join(root, p)),
    read: (p) => read(join(root, p)),
    list: (dir) => readdirSync(join(root, dir), { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() })),
    size: (p) => statSync(join(root, p)).size,
  };
}

/**
 * One revision of the repository, read through git alone (`ls-tree`, `show`),
 * so a survey of the base revision sees nothing the working tree changed.
 */
export function gitTreeView(repoRoot: string, ref: string): TreeView {
  // One listing gives every path and its size: "<mode> <type> <object> <size>\t<path>".
  const sizes = new Map(execFileSync("git", ["ls-tree", "-r", "-l", ref], { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_TREE_LISTING_BYTES }).split("\n").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    return [line.slice(tab + 1), Number(line.slice(0, tab).trim().split(/\s+/)[3]) || 0] as const;
  }));
  const paths = [...sizes.keys()];
  const files = new Set(paths);
  const dirs = new Set<string>(["."]);
  for (const f of paths) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  const norm = (p: string): string => p.replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  return {
    isFile: (p) => files.has(norm(p)),
    isDir: (p) => dirs.has(norm(p)),
    read: (p) => (files.has(norm(p)) ? execFileSync("git", ["show", `${ref}:${norm(p)}`], { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_MANIFEST_BYTES }) : ""),
    size: (p) => sizes.get(norm(p)) ?? 0,
    list: (dir) => {
      const d = norm(dir);
      const prefix = d === "." ? "" : `${d}/`;
      const seen = new Map<string, boolean>();
      for (const f of paths) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const name = rest.split("/")[0]!;
        seen.set(name, rest.includes("/") || seen.get(name) === true);
      }
      return [...seen].map(([name, isDirectory]) => ({ name, dir: isDirectory }));
    },
  };
}

// How far below a .NET solution its test project is looked for: `tests/`, or `tests/<Name>.Tests/`.
const TEST_PROJECT_DEPTH = 2;

/** The folder of the first test project (a .csproj referencing Microsoft.NET.Test.Sdk) at or below `dir`, or null. */
function dotnetTestProject(v: TreeView, dir: string): string | null {
  const at = (d: string, name: string): string => (d === "." ? name : `${d}/${name}`);
  const walk = (d: string, depth: number): string | null => {
    const entries = v.list(d);
    if (entries.some((e) => !e.dir && e.name.endsWith(".csproj") && v.read(at(d, e.name)).includes("Microsoft.NET.Test.Sdk"))) return d;
    if (depth >= TEST_PROJECT_DEPTH) return null;
    for (const e of entries.filter((x) => x.dir && !x.name.startsWith(".") && !SKIP_DIRS.has(x.name) && x.name !== "bin" && x.name !== "obj").sort((a, b) => a.name.localeCompare(b.name))) {
      const found = walk(at(d, e.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(dir, 0);
}

/** The stacks a whole tree's manifests show, the root first, then folders below it. */
export function stacksOf(view: TreeView): StackFound[] {
  const all = manifestDirs(view).flatMap((dir) => stacksIn(view, dir));
  // A .NET project inside a folder with a .NET stack belongs to that solution, which finds its test project itself, as setup's seed does.
  const within = (outer: string, dir: string): boolean => outer !== dir && (outer === "." || dir.startsWith(`${outer}/`));
  return all.filter((s) => s.language !== "dotnet" || !all.some((o) => o.language === "dotnet" && within(o.dir, s.dir)));
}

/** The stacks one folder's manifests show. `root` as a path reads the working tree. */
export function stacksIn(root: string | TreeView, dir: string): StackFound[] {
  const v = typeof root === "string" ? fsView(root) : root;
  const at = (f: string): string => (dir === "." ? f : `${dir}/${f}`);
  const has = (f: string): boolean => v.isFile(at(f));
  const read = (f: string): string => v.read(at(f));
  const out: StackFound[] = [];
  if (has("package.json")) {
    const pkg = safeJson(read("package.json"));
    const deps = { ...(pkg["dependencies"] as object | undefined), ...(pkg["devDependencies"] as object | undefined) } as Record<string, unknown>;
    const test = ["vitest", "jest", "mocha", "ava", "@playwright/test", "cypress"].filter((d) => d in deps).map((d) => d.replace("@playwright/test", "playwright"));
    // Node's own runner, with or without flags before --test (`node --experimental-strip-types --test`).
    const script = String((pkg["scripts"] as Record<string, unknown> | undefined)?.["test"] ?? "");
    if (/\bnode\b[^&|;]*\s--test\b/.test(script)) test.push("node:test");
    // TypeScript run through the tsx loader (`node --import tsx --test`), which works on any Node the project allows.
    if (/\bnode\b[^&|;]*--(?:import|loader|require)[ =]tsx\b/.test(script)) test.push("tsx");
    const ws = Array.isArray(pkg["workspaces"]) ? (pkg["workspaces"] as string[]) : Array.isArray((pkg["workspaces"] as { packages?: unknown } | undefined)?.packages) ? (pkg["workspaces"] as { packages: string[] }).packages : has("pnpm-workspace.yaml") ? (read("pnpm-workspace.yaml").match(/^\s*-\s*['"]?([^'"\n]+)['"]?\s*$/gm) ?? []).map((l) => l.replace(/^\s*-\s*['"]?|['"]?\s*$/g, "")) : [];
    const manager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
    out.push({ language: has("tsconfig.json") || "typescript" in deps ? "typescript" : "javascript", dir, manager: [manager, has("turbo.json") ? "turbo" : null, has("nx.json") ? "nx" : null].filter(Boolean).join(" + "), test, ...(ws.length > 0 ? { workspace: ws } : {}) });
  }
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py") || has("Pipfile")) {
    const py = read("pyproject.toml");
    const manager = has("poetry.lock") || /^\[tool\.poetry\]/m.test(py) ? "poetry" : has("uv.lock") ? "uv" : has("Pipfile") ? "pipenv" : has("pdm.lock") ? "pdm" : "pip";
    const all = py + read("requirements.txt") + read("requirements-dev.txt");
    const test = [/pytest/.test(all) || has("pytest.ini") || has("conftest.py") ? "pytest" : null, /\bunittest\b/.test(all) ? "unittest" : null].filter((t): t is string => t !== null);
    const ws = /^\[tool\.uv\.workspace\][\s\S]*?members\s*=\s*\[([^\]]*)\]/m.exec(py)?.[1]?.match(/["']([^"']+)["']/g)?.map((m) => m.slice(1, -1));
    out.push({ language: "python", dir, manager, test, ...(ws && ws.length > 0 ? { workspace: ws } : {}) });
  }
  if (has("go.mod")) out.push({ language: "go", dir, manager: "go modules", test: ["go test"], ...(has("go.work") ? { workspace: (read("go.work").match(/^\s*\.\/?[^\s)]+/gm) ?? []).map((l) => l.trim()) } : {}) });
  if (has("Cargo.toml")) {
    const cargo = read("Cargo.toml");
    const members = /^\[workspace\][\s\S]*?members\s*=\s*\[([^\]]*)\]/m.exec(cargo)?.[1]?.match(/"([^"]+)"/g)?.map((m) => m.slice(1, -1));
    out.push({ language: "rust", dir, manager: "cargo", test: ["cargo test"], ...(members && members.length > 0 ? { workspace: members } : {}) });
  }
  if (has("pom.xml")) out.push({ language: "java", dir, manager: has("mvnw") ? "maven (wrapper)" : "maven", test: ["mvn verify"] });
  if (has("build.gradle") || has("build.gradle.kts")) out.push({ language: read("build.gradle.kts").includes("kotlin") ? "kotlin" : "java", dir, manager: has("gradlew") ? "gradle (wrapper)" : "gradle", test: ["gradle check"] });
  if (v.list(dir).some((e) => !e.dir && (e.name.endsWith(".csproj") || e.name.endsWith(".sln") || e.name.endsWith(".slnx") || e.name.endsWith(".slnf")))) {
    const tests = dotnetTestProject(v, dir);
    out.push({ language: "dotnet", dir, manager: "dotnet", test: ["dotnet test"], ...(tests ? { testProject: tests } : {}) });
  }
  if (has("Gemfile")) out.push({ language: "ruby", dir, manager: "bundler", test: [has(".rspec") || v.isDir(at("spec")) ? "rspec" : null, has("Rakefile") ? "rake" : null].filter((t): t is string => t !== null) });
  if (has("composer.json")) out.push({ language: "php", dir, manager: "composer", test: /phpunit/.test(read("composer.json")) ? ["phpunit"] : [] });
  return out;
}

/** The survey's names that `project.languages` spells differently. */
const CONFIG_LANGUAGE: Readonly<Record<string, string>> = { dotnet: "csharp" };

/** What `project.languages` should say for these stacks: each language once, in the order found. */
export function languagesOf(stacks: readonly StackFound[]): string[] {
  return [...new Set(stacks.map((s) => CONFIG_LANGUAGE[s.language] ?? s.language))];
}

// The languages the config schema names; anything else the survey finds is `other` there.
const CONFIG_LANGUAGES: ReadonlySet<string> = new Set<ConfigLanguage>(["typescript", "javascript", "python", "go", "rust", "java", "kotlin", "ruby", "csharp", "php", "swift", "other"]);

/** `found` as `project.languages` may say it: each the schema names, the rest as `other`, each once. */
export function configLanguages(found: readonly string[]): string[] {
  const named = new Set([...CONFIG_LANGUAGES, ...(extensions.setup()?.languages ?? [])]);
  return [...new Set(found.map((l) => (named.has(l) ? l : "other")))];
}

/** What `project.languages` should say for the whole repository: its stacks' languages, then an extension's. */
export function projectLanguages(map: Pick<RepoMap, "stacks" | "extension">): string[] {
  return [...new Set([...languagesOf(map.stacks), ...(map.extension?.languages ?? [])])];
}

export const REPOSITORY_FENCE_START = "<!-- terafactory:repository:start -->";
export const REPOSITORY_FENCE_END = "<!-- terafactory:repository:end -->";

// How a package manager runs a locally installed tool.
const EXEC_OF: Readonly<Record<string, string>> = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" };

/** A JavaScript test runner that selects the tests related to given files itself. */
export type RelatedTestRunner = "vitest" | "jest";

/**
 * The runner's own selection of the tests related to `files`, run as the package manager runs a local tool: what the builder is
 * told to check with, and what setup proposes as a check's `narrow` command.
 */
export function relatedTests(runner: RelatedTestRunner, manager: string | null, files: string): string {
  const exec = EXEC_OF[(manager ?? "npm").split(" ")[0]!] ?? "npx";
  return runner === "vitest" ? `${exec} vitest related --run ${files}` : `${exec} jest --findRelatedTests ${files}`;
}

/**
 * The command that runs only the tests covering a change, for the runners it
 * knows: a session in a slow sandbox that runs the whole suite spends
 * its time on it, and the factory runs the whole suite afterwards. Null for a
 * stack whose runner has no such command to name.
 */
export function narrowCheck(stack: StackFound): string | null {
  const at = (cmd: string): string => (stack.dir === "." ? cmd : `cd ${stack.dir} && ${cmd}`);
  switch (stack.language) {
    case "javascript":
    case "typescript": {
      const runner = stack.test.includes("vitest") ? "vitest" : stack.test.includes("jest") ? "jest" : null;
      return runner ? at(relatedTests(runner, stack.manager, "<the files you changed>")) : null;
    }
    case "python":
      return stack.test.includes("pytest") ? at("pytest <the test files of what you changed>") : null;
    case "go":
      return at("go test ./<the package you changed>/...");
    case "rust":
      return at("cargo test <the name of a test of what you changed>");
    case "ruby":
      return stack.test.includes("rspec") ? at("bundle exec rspec <the spec files of what you changed>") : null;
    case "php":
      return stack.test.includes("phpunit") ? at("vendor/bin/phpunit <the test file of what you changed>") : null;
    case "dotnet":
      return at("dotnet test --filter <the name of a test of what you changed>");
    default:
      return null;
  }
}

/** The survey line for what an extension read, as it words it. */
export function extensionSummary(found: SurveyFound): string {
  return extensions.setup()?.surveyLine?.(found) ?? "Other code";
}

/** The section setup writes into AGENTS.md: the map, and where the repository's own guidance is. */
export function surveyMarkdown(map: RepoMap, guidance: readonly GuidanceFile[]): string {
  const lines = [REPOSITORY_FENCE_START, "## This repository (found by terafactory setup)", "", "Read from the repository's manifests and CI when it was set up; correct it here if it is wrong.", ""];
  if (map.stacks.length === 0 && !map.extension) lines.push("- Stack: no manifest found.");
  if (map.extension) lines.push(`- ${extensionSummary(map.extension)}.`);
  for (const s of map.stacks) {
    lines.push(`- ${s.dir === "." ? "Root" : `\`${s.dir}/\``}: ${s.language}${s.manager ? `, ${s.manager}` : ""}${s.test.length > 0 ? `; tests with ${s.test.join(", ")}` : ""}${s.workspace ? `; workspace of ${s.workspace.map((w) => `\`${w}\``).join(", ")}` : ""}`);
  }
  // Which tests to run while working: the whole suite is the factory's to run on the final state.
  for (const s of map.stacks) {
    const narrow = narrowCheck(s);
    if (narrow) lines.push(`- Check a change narrowly in ${s.dir === "." ? "the root" : `\`${s.dir}/\``}: \`${narrow}\`; the factory runs the whole suite on your final state.`);
  }
  if (map.ci.length > 0) lines.push(`- CI: ${map.ci.join("; ")}`);
  if (map.folders.length > 0) lines.push(`- Top folders: ${map.folders.map((f) => `\`${f}/\``).join(", ")}`);
  lines.push(...runtimeLines(map.runtime).map((l) => `- ${l}`));
  if (guidance.length > 0) {
    lines.push("", "### The repository's own guidance", "", "Its people's instructions for agents and contributors. Every terafactory agent session is given them, whichever agent runs; they stay the source.", "");
    for (const g of guidance) lines.push(`- \`${g.path}\`: ${g.title}`);
  }
  lines.push(REPOSITORY_FENCE_END);
  return lines.join("\n");
}

/** How the project runs and what it talks to, one line each, for AGENTS.md, the setup screen and Settings. */
export function runtimeLines(r: RuntimeFacts): string[] {
  const lines: string[] = [];
  if (r.containers.length > 0) lines.push(`Runs in containers: ${r.containers.map((c) => `\`${c}\``).join(", ")}${r.compose_services.length > 0 ? `; compose starts ${r.compose_services.join(", ")}` : ""}`);
  if (r.deploy.length > 0) lines.push(`Deploys with: ${r.deploy.map((d) => `${d.target} (\`${d.file}\`)`).join(", ")}`);
  if (r.talks_to.length > 0) lines.push(`Talks to: ${r.talks_to.map((t) => `${t.service} (${t.from.join(", ")})`).join("; ")}`);
  for (const e of r.env_files) {
    const shown = e.names.slice(0, ENV_NAMES_MAX);
    lines.push(`Environment (\`${e.file}\`, names only): ${shown.length > 0 ? shown.join(", ") : "no variables"}${e.names.length > shown.length ? `, and ${e.names.length - shown.length} more` : ""}`);
  }
  return lines;
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    // Not JSON: a manifest that says nothing.
    return {};
  }
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
